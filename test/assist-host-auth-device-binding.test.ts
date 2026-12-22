/**
 * Security regression tests for unified Assist host authorization policy
 * and cross-device confirmation binding.
 *
 * Covers:
 * 1. Unit tests for `authorizeAssistHost` across all 7 operations and all
 *    actor classes (owner, target agent, mismatched agent, controller share
 *    with canInput=true/false, viewer share, expired/revoked share, unrelated
 *    account, guest, unauthenticated).
 * 2. Unit tests for `GuestAssistEngine.acceptPending` / `rejectPending`
 *    requiring `expectedDeviceId` and rejecting mismatches without mutating state.
 * 3. Live server E2E tests (REST + WebSocket):
 *    - Read-only viewer (non-member AND in-room member) denied on every REST
 *      and WS Assist host endpoint (404 on GET info, 403 on REST mutations,
 *      PERMISSION_DENIED on WS).
 *    - Controller share (`canInput: true`) denied on credential ops and
 *      allowed on session management ops (`confirm`, `control_mode`, `cancel`)
 *      across REST and WS; owner & zero-account guest join flows remain intact.
 *    - Cross-device `assist.confirm` (Owner A / Agent A targeting Device B's
 *      `requestId`) rejected on WS and REST without mutating Device B's
 *      pending request or notifying its parked guest socket.
 *    - Structured audit events (`assist.auth.denied`,
 *      `assist.confirm.device_mismatch`) emitted for denied attempts.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import WebSocket from "ws";
import { ErrorCodes } from "@yoyoremote/protocol";
import { DeviceShareEngine } from "../packages/server/src/device-share.ts";
import { GuestAssistEngine } from "../packages/server/src/v8-guest-assist.ts";
import {
  authorizeAssistHost,
  assistHostScopeFor,
  type AssistHostOperation,
} from "../packages/server/src/assist-host-auth.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(ROOT, "packages/server/src/index.ts");
const PW = "AssistAuthPass42!";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = netServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

interface ServerHandle {
  child: ChildProcess;
  base: string;
  wsBase: string;
  dataDir: string;
  logs: () => string;
  stop: () => Promise<void>;
}

async function startServer(): Promise<ServerHandle> {
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-assist-auth-"));
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: "/tmp",
    HOST: "127.0.0.1",
    PORT: String(port),
    YOYO_DATA_DIR: dataDir,
    YOYO_STUN_PORT: "0",
    YOYO_TURN_PORT: "0",
    YOYO_REGION: "local",
  };
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logBuf = "";
  child.stdout?.on("data", (d) => (logBuf += d.toString()));
  child.stderr?.on("data", (d) => (logBuf += d.toString()));
  const base = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        return {
          child,
          base,
          wsBase,
          dataDir,
          logs: () => logBuf,
          stop: async () => {
            if (child.exitCode === null) child.kill("SIGTERM");
            await Promise.race([new Promise((r2) => child.once("exit", r2)), sleep(6_000)]);
            if (child.exitCode === null) try { child.kill("SIGKILL"); } catch {}
            try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
          },
        };
      }
    } catch {}
    await sleep(100);
  }
  try { child.kill("SIGKILL"); } catch {}
  throw new Error(`server not healthy\n${logBuf.slice(-2500)}`);
}

async function reqJson(base: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: any; text: string }> {
  const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, text };
}

const getReq = (token?: string): RequestInit => ({
  method: "GET",
  headers: token ? { authorization: `Bearer ${token}` } : {},
});

const postReq = (obj: unknown, token?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(obj),
});

async function registerAndLogin(base: string, username: string): Promise<string> {
  const reg = await reqJson(base, "/api/register", postReq({ username, password: PW }));
  assert.equal(reg.status, 200, `register ${username} failed: ${reg.text}`);
  const log = await reqJson(base, "/api/login", postReq({ username, password: PW }));
  assert.equal(log.status, 200, `login ${username} failed: ${log.text}`);
  return log.body.token as string;
}

interface WsClient {
  ws: WebSocket;
  msgs: any[];
  waitFor: (pred: (m: any) => boolean, ms?: number, fromIndex?: number) => Promise<any | null>;
  send: (obj: unknown) => void;
  close: () => void;
}

function connectWs(url: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs: any[] = [];
    const client: WsClient = {
      ws,
      msgs,
      waitFor: async (pred, ms = 4000, fromIndex = 0) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          for (let i = fromIndex; i < msgs.length; i++) if (pred(msgs[i])) return msgs[i];
          await sleep(15);
        }
        return null;
      },
      send: (obj) => { try { ws.send(JSON.stringify(obj)); } catch {} },
      close: () => { try { ws.close(); } catch {} },
    };
    ws.on("message", (d, isBinary) => {
      if (isBinary) return;
      try { msgs.push(JSON.parse(d.toString())); } catch { msgs.push({ __raw: d.toString() }); }
    });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}

async function connectFakeAgent(wsBase: string, username: string, deviceName: string): Promise<{ client: WsClient; deviceId: string }> {
  const client = await connectWs(`${wsBase}/ws/agent`);
  client.ws.on("message", (d, isBinary) => {
    if (isBinary) return;
    try {
      const m = JSON.parse(d.toString());
      if (m.type === "room.request" && typeof m.roomId === "string") {
        client.send({ v: 1, type: "room.ready", roomId: m.roomId, width: 1280, height: 720, fps: 30 });
      }
    } catch {}
  });
  client.send({ v: 1, type: "hello", username, password: PW, deviceName, os: "linux", width: 1280, height: 720 });
  const ok = await client.waitFor((m) => m.type === "auth.ok", 5000);
  assert.ok(ok?.deviceId, `agent hello failed: ${JSON.stringify(client.msgs)}`);
  return { client, deviceId: ok.deviceId as string };
}

async function connectController(wsBase: string, token: string): Promise<WsClient> {
  const client = await connectWs(`${wsBase}/ws/controller`);
  client.send({ v: 1, type: "login", token });
  const ok = await client.waitFor((m) => m.type === "auth.ok", 5000);
  assert.ok(ok, `controller auth failed: ${JSON.stringify(client.msgs)}`);
  return client;
}

// ---------------------------------------------------------------------------
// 1. Unit tests — authorizeAssistHost policy matrix
// ---------------------------------------------------------------------------

describe("authorizeAssistHost unified policy (unit)", () => {
  const CRED_OPS: AssistHostOperation[] = ["assist.info", "assist.refresh", "assist.pin", "assist.invite"];
  const SESSION_OPS: AssistHostOperation[] = ["assist.confirm", "assist.control_mode", "assist.cancel"];
  const ALL_OPS: AssistHostOperation[] = [...CRED_OPS, ...SESSION_OPS];

  test("classifies credential vs session operations accurately", () => {
    for (const op of CRED_OPS) assert.equal(assistHostScopeFor(op), "credential");
    for (const op of SESSION_OPS) assert.equal(assistHostScopeFor(op), "session");
  });

  test("enforces owner-only on credential ops and owner/agent/canInput on session ops", () => {
    const now = 1_700_000_000_000;
    const shares = new DeviceShareEngine();
    shares.grantShare({ deviceId: "dev-1", ownerId: "alice", targetUser: "viewer1", role: "viewer", nowMs: now });
    shares.grantShare({ deviceId: "dev-1", ownerId: "alice", targetUser: "ctrl1", role: "controller", nowMs: now });
    shares.grantShare({
      deviceId: "dev-1",
      ownerId: "alice",
      targetUser: "ctrlNoInput",
      role: "controller",
      permissions: { canInput: false },
      nowMs: now,
    });
    const expiring = shares.grantShare({
      deviceId: "dev-1",
      ownerId: "alice",
      targetUser: "ctrlExpired",
      role: "controller",
      ttlMs: 1_000,
      nowMs: now,
    });
    void expiring;
    const revocable = shares.grantShare({
      deviceId: "dev-1",
      ownerId: "alice",
      targetUser: "ctrlRevoked",
      role: "controller",
      nowMs: now,
    });
    shares.revokeShare(revocable.shareId, "alice");

    // Owner: allowed on all operations
    for (const op of ALL_OPS) {
      const d = authorizeAssistHost({ operation: op, deviceId: "dev-1", deviceOwnerId: "alice", actor: { kind: "account", username: "alice" }, shares, nowMs: now });
      assert.equal(d.allowed, true, `owner should be allowed on ${op}`);
      assert.equal(d.principal, "owner");
    }

    // Target-device agent: allowed on all operations; mismatched agent: denied on all
    for (const op of ALL_OPS) {
      const okAgent = authorizeAssistHost({
        operation: op,
        deviceId: "dev-1",
        deviceOwnerId: "alice",
        actor: { kind: "agent", agentDeviceId: "dev-1", isTargetAgent: true },
        shares,
        nowMs: now,
      });
      assert.equal(okAgent.allowed, true, `target agent should be allowed on ${op}`);
      assert.equal(okAgent.principal, "agent");

      const wrongAgent = authorizeAssistHost({
        operation: op,
        deviceId: "dev-1",
        deviceOwnerId: "alice",
        actor: { kind: "agent", agentDeviceId: "dev-2", isTargetAgent: false },
        shares,
        nowMs: now,
      });
      assert.equal(wrongAgent.allowed, false, `wrong agent must be denied on ${op}`);
      assert.equal(wrongAgent.reason, "AGENT_DEVICE_MISMATCH");
    }

    // Viewer share: denied on EVERY operation
    for (const op of ALL_OPS) {
      const d = authorizeAssistHost({ operation: op, deviceId: "dev-1", deviceOwnerId: "alice", actor: { kind: "account", username: "viewer1" }, shares, nowMs: now });
      assert.equal(d.allowed, false, `viewer must be denied on ${op}`);
      assert.equal(d.reason, CRED_OPS.includes(op) ? "OWNER_REQUIRED" : "CAN_INPUT_REQUIRED");
    }

    // Controller share with canInput=true: denied on credential ops, allowed on session ops
    for (const op of CRED_OPS) {
      const d = authorizeAssistHost({ operation: op, deviceId: "dev-1", deviceOwnerId: "alice", actor: { kind: "account", username: "ctrl1" }, shares, nowMs: now });
      assert.equal(d.allowed, false, `controller share must be denied on ${op}`);
      assert.equal(d.reason, "OWNER_REQUIRED");
    }
    for (const op of SESSION_OPS) {
      const d = authorizeAssistHost({ operation: op, deviceId: "dev-1", deviceOwnerId: "alice", actor: { kind: "account", username: "ctrl1" }, shares, nowMs: now });
      assert.equal(d.allowed, true, `controller share with canInput should be allowed on ${op}`);
      assert.equal(d.principal, "controller_share");
    }

    // Controller share with canInput=false, expired share, revoked share, unrelated user: denied on all
    for (const user of ["ctrlNoInput", "ctrlRevoked", "stranger"]) {
      for (const op of ALL_OPS) {
        const d = authorizeAssistHost({ operation: op, deviceId: "dev-1", deviceOwnerId: "alice", actor: { kind: "account", username: user }, shares, nowMs: now });
        assert.equal(d.allowed, false, `${user} must be denied on ${op}`);
      }
    }
    for (const op of SESSION_OPS) {
      const d = authorizeAssistHost({ operation: op, deviceId: "dev-1", deviceOwnerId: "alice", actor: { kind: "account", username: "ctrlExpired" }, shares, nowMs: now + 5_000 });
      assert.equal(d.allowed, false, `expired controller share must be denied on ${op}`);
      assert.equal(d.reason, "CAN_INPUT_REQUIRED");
    }

    // Guest and unauthenticated actors: denied with distinct reasons
    for (const op of ALL_OPS) {
      const g = authorizeAssistHost({ operation: op, deviceId: "dev-1", deviceOwnerId: "alice", actor: { kind: "guest", username: "guest:1" }, shares, nowMs: now });
      assert.equal(g.allowed, false);
      assert.equal(g.reason, "GUEST_FORBIDDEN");

      const u = authorizeAssistHost({ operation: op, deviceId: "dev-1", deviceOwnerId: "alice", actor: { kind: "unauthenticated" }, shares, nowMs: now });
      assert.equal(u.allowed, false);
      assert.equal(u.reason, "UNAUTHENTICATED");
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Unit tests — GuestAssistEngine expectedDeviceId binding
// ---------------------------------------------------------------------------

describe("GuestAssistEngine acceptPending/rejectPending device binding (unit)", () => {
  test("rejects cross-device expectedDeviceId without mutating pending state", () => {
    let seq = 0;
    const codes = ["111222333", "444555666"];
    const engine = new GuestAssistEngine({
      inviteSecret: "unit-secret",
      codeGenerator: () => codes[seq++] ?? "999888777",
    });
    const NOW = 1_700_000_000_000;
    engine.registerIdentity({ deviceId: "dev-A", pinMode: "none", joinPolicy: "by_confirmation", nowMs: NOW });
    engine.registerIdentity({ deviceId: "dev-B", pinMode: "none", joinPolicy: "by_confirmation", nowMs: NOW });

    const joinB = engine.requestJoin({ deviceCode: "444555666", guestId: "guest-b", nowMs: NOW });
    assert.equal(joinB.ok, true);
    if (!joinB.ok || !joinB.pending) return;
    const reqId = joinB.pending.requestId;

    // Cross-device accept fails without mutating pending or minting a ticket
    const badAccept = engine.acceptPending(reqId, { expectedDeviceId: "dev-A", mode: "control", nowMs: NOW + 100 });
    assert.equal(badAccept.ok, false);
    if (!badAccept.ok) assert.equal(badAccept.code, "DEVICE_MISMATCH");
    assert.equal(engine.getPending(reqId)?.state, "pending_confirm");
    assert.equal(engine.listLiveTicketsByDevice("dev-B", NOW + 100).length, 0);

    // Cross-device reject fails without mutating pending
    const badReject = engine.rejectPending(reqId, { expectedDeviceId: "dev-A", reason: "spoof", nowMs: NOW + 200 });
    assert.equal(badReject.ok, false);
    assert.equal(badReject.code, "DEVICE_MISMATCH");
    assert.equal(engine.getPending(reqId)?.state, "pending_confirm");

    // Empty expectedDeviceId fails without mutating pending
    const emptyAccept = engine.acceptPending(reqId, { expectedDeviceId: "", nowMs: NOW + 300 });
    assert.equal(emptyAccept.ok, false);
    assert.equal(engine.getPending(reqId)?.state, "pending_confirm");

    // Matching expectedDeviceId succeeds
    const goodAccept = engine.acceptPending(reqId, { expectedDeviceId: "dev-B", mode: "view", nowMs: NOW + 400 });
    assert.equal(goodAccept.ok, true);
    assert.equal(engine.getPending(reqId)?.state, "accepted");
  });
});

// ---------------------------------------------------------------------------
// 3. Live Server E2E — Viewer escalation blocked (non-member & in-room)
// ---------------------------------------------------------------------------

describe("Live Server E2E — Assist host authorization & device binding", () => {
  test("read-only viewer (non-member and in-room) is denied on every REST and WS Assist endpoint + audit emitted", async () => {
    const s = await startServer();
    try {
      const ownerToken = await registerAndLogin(s.base, "alice_admin");
      const viewerToken = await registerAndLogin(s.base, "bob_viewer");
      const { client: agent, deviceId } = await connectFakeAgent(s.wsBase, "alice_admin", "AliceHost");

      // Owner grants read-only viewer share to bob_viewer
      const shareRes = await reqJson(
        s.base,
        `/api/devices/${deviceId}/shares`,
        postReq({ targetUser: "bob_viewer", role: "viewer" }, ownerToken),
      );
      assert.equal(shareRes.status, 200, `grant viewer share failed: ${shareRes.text}`);

      // Owner reads baseline assist info
      const ownerInfo = await reqJson(s.base, `/api/v1/assist/info/${deviceId}`, getReq(ownerToken));
      assert.equal(ownerInfo.status, 200, `owner assist/info failed: ${ownerInfo.text}`);
      const originalCode = ownerInfo.body.deviceCode as string;
      const originalPinMode = ownerInfo.body.pinMode as string;
      assert.ok(/^\d{9}$/.test(originalCode));

      // --- REST checks as viewer ---
      const vInfo = await reqJson(s.base, `/api/v1/assist/info/${deviceId}`, getReq(viewerToken));
      assert.equal(vInfo.status, 404, `viewer GET assist/info must return 404, got ${vInfo.status}: ${vInfo.text}`);
      assert.equal(vInfo.body?.deviceCode, undefined);

      const vRefresh = await reqJson(s.base, "/api/v1/assist/refresh", postReq({ deviceId }, viewerToken));
      assert.equal(vRefresh.status, 403, `viewer POST assist/refresh must return 403, got ${vRefresh.status}`);

      const vPin = await reqJson(s.base, "/api/v1/assist/pin", postReq({ deviceId, mode: "none" }, viewerToken));
      assert.equal(vPin.status, 403, `viewer POST assist/pin must return 403, got ${vPin.status}`);

      const vInvite = await reqJson(s.base, "/api/v1/assist/invite", postReq({ deviceId, controlMode: "control" }, viewerToken));
      assert.equal(vInvite.status, 403, `viewer POST assist/invite must return 403, got ${vInvite.status}`);

      // --- WS checks as NON-MEMBER viewer (not joined to any room) ---
      const viewerWs = await connectController(s.wsBase, viewerToken);

      let mark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "assist.info", deviceId });
      const infoErr = await viewerWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, mark);
      assert.ok(infoErr, `non-member viewer WS assist.info not denied: ${JSON.stringify(viewerWs.msgs.slice(mark))}`);
      assert.equal(viewerWs.msgs.slice(mark).some((m) => m.type === "assist.info"), false);

      mark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "assist.refresh", deviceId, pinMode: "none" });
      const refreshErr = await viewerWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, mark);
      assert.ok(refreshErr, `non-member viewer WS assist.refresh not denied: ${JSON.stringify(viewerWs.msgs.slice(mark))}`);

      // Verify deviceCode and pinMode were NOT mutated
      const ownerInfoAfter = await reqJson(s.base, `/api/v1/assist/info/${deviceId}`, getReq(ownerToken));
      assert.equal(ownerInfoAfter.body.deviceCode, originalCode, "viewer mutated deviceCode");
      assert.equal(ownerInfoAfter.body.pinMode, originalPinMode, "viewer mutated pinMode");

      // Create a pending guest join via owner invite
      const invRes = await reqJson(s.base, "/api/v1/assist/invite", postReq({ deviceId, controlMode: "view" }, ownerToken));
      assert.equal(invRes.status, 200);
      const guestWs = await connectWs(`${s.wsBase}/ws/controller`);
      guestWs.send({ v: 1, type: "assist.join", invite: invRes.body.token, guestId: "g-esc-1", guestName: "GuestOne" });
      const pendingMsg = await guestWs.waitFor((m) => m.type === "assist.join.pending", 4000);
      assert.ok(pendingMsg?.requestId, `guest should park in pending_confirm: ${JSON.stringify(guestWs.msgs)}`);
      const requestId = pendingMsg.requestId as string;
      const roomId = pendingMsg.roomId as string;

      // Non-member viewer tries REST & WS assist.confirm
      const vConfirmRest = await reqJson(
        s.base,
        "/api/v1/assist/confirm",
        postReq({ requestId, approved: true, mode: "control" }, viewerToken),
      );
      assert.equal(vConfirmRest.status, 403, `viewer REST assist/confirm must return 403, got ${vConfirmRest.status}`);

      mark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "assist.confirm", roomId, requestId, approved: true, mode: "control" });
      const confirmErr = await viewerWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, mark);
      assert.ok(confirmErr, `non-member viewer WS assist.confirm not denied: ${JSON.stringify(viewerWs.msgs.slice(mark))}`);

      // Owner approves guest in view mode so we have a live ticket
      const ownerApprove = await reqJson(
        s.base,
        "/api/v1/assist/confirm",
        postReq({ requestId, approved: true, mode: "view" }, ownerToken),
      );
      assert.equal(ownerApprove.status, 200, `owner REST assist/confirm failed: ${ownerApprove.text}`);
      const ticketId = ownerApprove.body.ticket.ticketId as string;

      // Also test live WS session via a second guest approved by agent
      const inv2 = await reqJson(s.base, "/api/v1/assist/invite", postReq({ deviceId, controlMode: "view" }, ownerToken));
      const guest2 = await connectWs(`${s.wsBase}/ws/controller`);
      guest2.send({ v: 1, type: "assist.join", invite: inv2.body.token, guestId: "g-esc-2", guestName: "GuestTwo" });
      const pending2 = await guest2.waitFor((m) => m.type === "assist.join.pending", 4000);
      assert.ok(pending2?.requestId);
      agent.send({ v: 1, type: "assist.confirm", roomId, requestId: pending2.requestId, deviceId, guestId: "g-esc-2", approved: true, mode: "view" });
      const g2Joined = await guest2.waitFor((m) => m.type === "room.joined", 4000);
      assert.ok(g2Joined, "agent approval should attach guest2");

      // Non-member viewer tries REST & WS assist.control_mode and assist.cancel
      const vModeRest = await reqJson(s.base, "/api/v1/assist/control_mode", postReq({ ticketId, mode: "control" }, viewerToken));
      assert.equal(vModeRest.status, 403);

      mark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "assist.control_mode", roomId, guestId: "g-esc-2", mode: "control" });
      const modeErr = await viewerWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, mark);
      assert.ok(modeErr, `non-member viewer WS assist.control_mode not denied: ${JSON.stringify(viewerWs.msgs.slice(mark))}`);

      const vCancelRest = await reqJson(s.base, "/api/v1/assist/cancel", postReq({ roomId, deviceId }, viewerToken));
      assert.equal(vCancelRest.status, 403);

      mark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "assist.cancel", roomId, deviceId });
      const cancelErr = await viewerWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, mark);
      assert.ok(cancelErr, `non-member viewer WS assist.cancel not denied: ${JSON.stringify(viewerWs.msgs.slice(mark))}`);

      // --- Now viewer JOINS the room as an in-room viewer member and retries all WS ops ---
      mark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "room.join", deviceId, joinExisting: true });
      const vJoined = await viewerWs.waitFor((m) => m.type === "room.joined", 4000, mark);
      assert.ok(vJoined, `viewer room.join failed: ${JSON.stringify(viewerWs.msgs.slice(mark))}`);
      assert.equal(vJoined.role, "viewer");
      const activeRoomId = (vJoined.room?.roomId ?? roomId) as string;

      for (const payload of [
        { v: 1, type: "assist.info", deviceId },
        { v: 1, type: "assist.refresh", deviceId, pinMode: "none" },
        { v: 1, type: "assist.confirm", roomId: activeRoomId, requestId: pending2.requestId, approved: true, mode: "control" },
        { v: 1, type: "assist.control_mode", roomId: activeRoomId, guestId: "g-esc-2", mode: "control" },
        { v: 1, type: "assist.cancel", roomId: activeRoomId, deviceId },
      ]) {
        const m0 = viewerWs.msgs.length;
        viewerWs.send(payload);
        const err = await viewerWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, m0);
        assert.ok(err, `in-room viewer WS ${payload.type} not denied with PERMISSION_DENIED: ${JSON.stringify(viewerWs.msgs.slice(m0))}`);
      }

      // Verify structured audit events were recorded for both REST and WS denials
      const auditRes = await reqJson(s.base, "/api/v1/security/audit/export?kind=assist.auth.denied&limit=100", getReq(ownerToken));
      assert.equal(auditRes.status, 200, `audit export failed: ${auditRes.text}`);
      const entries: any[] = auditRes.body?.audit?.entries ?? auditRes.body?.audit ?? [];
      assert.ok(entries.some((e) => e.actor === "bob_viewer" && e.detail?.transport === "rest" && e.detail?.operation === "assist.info"),
        `expected rest assist.info denial audit, got: ${JSON.stringify(entries.slice(0, 5))}`);
      assert.ok(entries.some((e) => e.actor === "bob_viewer" && e.detail?.transport === "ws" && e.detail?.operation === "assist.refresh"),
        `expected ws assist.refresh denial audit, got: ${JSON.stringify(entries.slice(0, 5))}`);

      viewerWs.close();
      guestWs.close();
      guest2.close();
      agent.close();
    } finally {
      await s.stop();
    }
  });

  test("controller share (canInput=true) is denied credential ops but allowed session management ops across REST & WS", async () => {
    const s = await startServer();
    try {
      const ownerToken = await registerAndLogin(s.base, "owner_ctrl_test");
      const ctrlToken = await registerAndLogin(s.base, "shared_controller");
      const { client: agent, deviceId } = await connectFakeAgent(s.wsBase, "owner_ctrl_test", "CtrlHost");

      const shareRes = await reqJson(
        s.base,
        `/api/devices/${deviceId}/shares`,
        postReq({ targetUser: "shared_controller", role: "controller" }, ownerToken),
      );
      assert.equal(shareRes.status, 200);

      // Controller share MUST be denied credential ops (owner-only)
      assert.equal((await reqJson(s.base, `/api/v1/assist/info/${deviceId}`, getReq(ctrlToken))).status, 404);
      assert.equal((await reqJson(s.base, "/api/v1/assist/refresh", postReq({ deviceId }, ctrlToken))).status, 403);
      assert.equal((await reqJson(s.base, "/api/v1/assist/pin", postReq({ deviceId, mode: "temporary" }, ctrlToken))).status, 403);
      assert.equal((await reqJson(s.base, "/api/v1/assist/invite", postReq({ deviceId }, ctrlToken))).status, 403);

      const ctrlWs = await connectController(s.wsBase, ctrlToken);
      let mark = ctrlWs.msgs.length;
      ctrlWs.send({ v: 1, type: "assist.info", deviceId });
      assert.ok(await ctrlWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, mark));

      mark = ctrlWs.msgs.length;
      ctrlWs.send({ v: 1, type: "assist.refresh", deviceId });
      assert.ok(await ctrlWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, mark));

      // Owner can still read info, rotate code, set custom PIN, and create invite
      const ownerRefresh = await reqJson(s.base, "/api/v1/assist/refresh", postReq({ deviceId }, ownerToken));
      assert.equal(ownerRefresh.status, 200);
      const ownerPin = await reqJson(s.base, "/api/v1/assist/pin", postReq({ deviceId, pin: "123456" }, ownerToken));
      assert.equal(ownerPin.status, 200);
      const ownerInfo = await reqJson(s.base, `/api/v1/assist/info/${deviceId}`, getReq(ownerToken));
      assert.equal(ownerInfo.status, 200);
      const deviceCode = ownerInfo.body.deviceCode as string;

      // Zero-account guest joins by 9-digit deviceCode + custom PIN -> parks in pending_confirm
      const guestWs = await connectWs(`${s.wsBase}/ws/controller`);
      guestWs.send({ v: 1, type: "assist.join", deviceCode, pin: "123456", guestId: "g-ctrl-1", guestName: "GuestCtrl" });
      const pending = await guestWs.waitFor((m) => m.type === "assist.join.pending", 4000);
      assert.ok(pending?.requestId, `guest code+PIN join should park: ${JSON.stringify(guestWs.msgs)}`);
      const roomId = pending.roomId as string;

      // Controller share approves via WS assist.confirm
      ctrlWs.send({ v: 1, type: "assist.confirm", roomId, requestId: pending.requestId, approved: true, mode: "view" });
      const gJoined = await guestWs.waitFor((m) => m.type === "room.joined", 4000);
      assert.ok(gJoined, `controller share WS assist.confirm should attach guest: ${JSON.stringify(guestWs.msgs)}`);

      // Controller share upgrades via WS assist.control_mode
      const gModeMark = guestWs.msgs.length;
      ctrlWs.send({ v: 1, type: "assist.control_mode", roomId, guestId: "g-ctrl-1", mode: "control" });
      const gUpgraded = await guestWs.waitFor((m) => m.type === "assist.control_mode" && m.mode === "control", 4000, gModeMark);
      assert.ok(gUpgraded, `controller share WS assist.control_mode failed: ${JSON.stringify(guestWs.msgs.slice(gModeMark))}`);

      // Controller share cancels via WS assist.cancel
      const gCancelMark = guestWs.msgs.length;
      ctrlWs.send({ v: 1, type: "assist.cancel", roomId });
      const gCancelled = await guestWs.waitFor((m) => m.type === "assist.cancel", 4000, gCancelMark);
      assert.ok(gCancelled, `controller share WS assist.cancel failed: ${JSON.stringify(guestWs.msgs.slice(gCancelMark))}`);

      // Also verify REST session management by controller share (confirm -> control_mode -> cancel)
      const restJoin = await reqJson(
        s.base,
        "/api/v1/assist/join",
        postReq({ deviceCode, pin: "123456", guestName: "RestGuest" }),
      );
      assert.equal(restJoin.status, 200, `REST guest join failed: ${restJoin.text}`);
      const restReqId = restJoin.body.pending?.requestId as string;
      assert.ok(restReqId);

      const ctrlConfirmRest = await reqJson(
        s.base,
        "/api/v1/assist/confirm",
        postReq({ requestId: restReqId, approved: true, mode: "view" }, ctrlToken),
      );
      assert.equal(ctrlConfirmRest.status, 200, `controller REST confirm failed: ${ctrlConfirmRest.text}`);
      const restTicketId = ctrlConfirmRest.body.ticket.ticketId as string;

      const ctrlModeRest = await reqJson(
        s.base,
        "/api/v1/assist/control_mode",
        postReq({ ticketId: restTicketId, mode: "control" }, ctrlToken),
      );
      assert.equal(ctrlModeRest.status, 200, `controller REST control_mode failed: ${ctrlModeRest.text}`);

      const ctrlCancelRest = await reqJson(
        s.base,
        "/api/v1/assist/cancel",
        postReq({ deviceId }, ctrlToken),
      );
      assert.equal(ctrlCancelRest.status, 200, `controller REST cancel failed: ${ctrlCancelRest.text}`);

      ctrlWs.close();
      guestWs.close();
      agent.close();
    } finally {
      await s.stop();
    }
  });

  test("cross-device assist.confirm is rejected on WS and REST, leaving Device B's pending request and parked guest untouched", async () => {
    const s = await startServer();
    try {
      const ownerAToken = await registerAndLogin(s.base, "host_alice");
      const ownerBToken = await registerAndLogin(s.base, "host_bob");

      const { client: agentA, deviceId: deviceA } = await connectFakeAgent(s.wsBase, "host_alice", "DeviceA");
      const { client: agentB, deviceId: deviceB } = await connectFakeAgent(s.wsBase, "host_bob", "DeviceB");

      // Owner A creates an active room on Device A
      const ownerAWs = await connectController(s.wsBase, ownerAToken);
      ownerAWs.send({ v: 1, type: "room.join", deviceId: deviceA });
      const roomAJoined = await ownerAWs.waitFor((m) => m.type === "room.joined", 4000);
      assert.ok(roomAJoined?.room?.roomId);
      const roomAId = roomAJoined.room.roomId as string;

      // Guest B initiates assist.join to Device B -> parks in pending_confirm on roomB
      const invB = await reqJson(s.base, "/api/v1/assist/invite", postReq({ deviceId: deviceB, controlMode: "control" }, ownerBToken));
      assert.equal(invB.status, 200);
      const guestB = await connectWs(`${s.wsBase}/ws/controller`);
      guestB.send({ v: 1, type: "assist.join", invite: invB.body.token, guestId: "guest-b-1", guestName: "GuestB" });
      const pendingB = await guestB.waitFor((m) => m.type === "assist.join.pending", 4000);
      assert.ok(pendingB?.requestId && pendingB?.roomId);
      const requestIdB = pendingB.requestId as string;
      const roomBId = pendingB.roomId as string;
      const guestBMark = guestB.msgs.length;

      // (1) Owner A on roomA tries to ACCEPT Device B's requestIdB via WS
      let markA = ownerAWs.msgs.length;
      ownerAWs.send({ v: 1, type: "assist.confirm", roomId: roomAId, requestId: requestIdB, approved: true, mode: "control" });
      assert.ok(
        await ownerAWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, markA),
        `Owner A cross-device WS accept was not denied: ${JSON.stringify(ownerAWs.msgs.slice(markA))}`,
      );

      // (2) Owner A on roomA tries to REJECT Device B's requestIdB via WS
      markA = ownerAWs.msgs.length;
      ownerAWs.send({ v: 1, type: "assist.confirm", roomId: roomAId, requestId: requestIdB, approved: false, reason: "hijack" });
      assert.ok(
        await ownerAWs.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, markA),
        `Owner A cross-device WS reject was not denied: ${JSON.stringify(ownerAWs.msgs.slice(markA))}`,
      );

      // (3) Agent A on roomA tries to ACCEPT and REJECT Device B's requestIdB via WS
      let markAgentA = agentA.msgs.length;
      agentA.send({ v: 1, type: "assist.confirm", roomId: roomAId, deviceId: deviceA, requestId: requestIdB, guestId: "guest-b-1", approved: true, mode: "control" });
      assert.ok(
        await agentA.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, markAgentA),
        `Agent A cross-device WS accept was not denied: ${JSON.stringify(agentA.msgs.slice(markAgentA))}`,
      );

      markAgentA = agentA.msgs.length;
      agentA.send({ v: 1, type: "assist.confirm", roomId: roomAId, deviceId: deviceA, requestId: requestIdB, guestId: "guest-b-1", approved: false, mode: "disabled" });
      assert.ok(
        await agentA.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, markAgentA),
        `Agent A cross-device WS reject was not denied: ${JSON.stringify(agentA.msgs.slice(markAgentA))}`,
      );

      // (4) Agent A tries to spoof roomBId directly
      markAgentA = agentA.msgs.length;
      agentA.send({ v: 1, type: "assist.confirm", roomId: roomBId, deviceId: deviceB, requestId: requestIdB, guestId: "guest-b-1", approved: true, mode: "control" });
      assert.ok(
        await agentA.waitFor((m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED, 3000, markAgentA),
        `Agent A spoofed roomB WS confirm was not denied: ${JSON.stringify(agentA.msgs.slice(markAgentA))}`,
      );

      // (5) Owner A tries REST POST /api/v1/assist/confirm with mismatched deviceId=deviceA and requestId=requestIdB
      const restMismatch = await reqJson(
        s.base,
        "/api/v1/assist/confirm",
        postReq({ deviceId: deviceA, requestId: requestIdB, approved: true, mode: "control" }, ownerAToken),
      );
      assert.equal(restMismatch.status, 403, `REST cross-device confirm must return 403, got ${restMismatch.status}`);

      // Verify Guest B's parked socket was NOT touched or notified at all
      await sleep(150);
      assert.equal(
        guestB.msgs.slice(guestBMark).length,
        0,
        `Guest B's parked socket should remain untouched after cross-device attacks, got: ${JSON.stringify(guestB.msgs.slice(guestBMark))}`,
      );

      // Verify Device B's legitimate agent can still approve requestIdB cleanly
      agentB.send({ v: 1, type: "assist.confirm", roomId: roomBId, deviceId: deviceB, requestId: requestIdB, guestId: "guest-b-1", approved: true, mode: "view" });
      const guestBJoined = await guestB.waitFor((m) => m.type === "room.joined", 4000, guestBMark);
      assert.ok(guestBJoined, `Device B's legitimate confirm should still succeed: ${JSON.stringify(guestB.msgs)}`);

      // Verify structured audit events for cross-device confirmation mismatches
      const auditRes = await reqJson(
        s.base,
        "/api/v1/security/audit/export?kind=assist.confirm.device_mismatch&limit=100",
        getReq(ownerAToken),
      );
      assert.equal(auditRes.status, 200);
      const entries: any[] = auditRes.body?.audit?.entries ?? auditRes.body?.audit ?? [];
      assert.ok(
        entries.some((e) => e.detail?.transport === "ws" && e.detail?.expectedDeviceId === deviceA && e.detail?.pendingDeviceId === deviceB),
        `expected ws cross-device mismatch audit entry, got: ${JSON.stringify(entries)}`,
      );
      assert.ok(
        entries.some((e) => e.detail?.transport === "rest" && e.detail?.expectedDeviceId === deviceA && e.detail?.pendingDeviceId === deviceB),
        `expected rest cross-device mismatch audit entry, got: ${JSON.stringify(entries)}`,
      );

      ownerAWs.close();
      guestB.close();
      agentA.close();
      agentB.close();
    } finally {
      await s.stop();
    }
  });
});
