/**
 * Security regression tests for centralized fail-closed room authorization
 * and session lifecycle guards in `packages/server/src/hub.ts`.
 *
 * Covers all 5 vulnerability classes:
 * 1. Cross-tenant controller V2/V8 room injection (`clipboard.history.sync`,
 *    `chat.*`, `e2ee.rekey.ack`, `security.watermark.config`, unenumerated V2
 *    relay, and V8 relay) + read-only member & device-scoped preservation.
 * 2. Cross-room guest assist control ticket reuse (`canSocketHoldControl` /
 *    `isViewOnlySender` binding ticketId to `room.deviceId`, `room.id`, and
 *    room membership).
 * 3. Compromised agent `fleet.job.status` `deviceId` spoofing.
 * 4. Compromised agent cross-room relay (`e2ee.rekey`, `e2ee.rekey.ack`,
 *    V8/V2 relay) and cross-room `room.ended` teardown.
 * 5. Read-only viewer `room.join` switching devices detaches cleanly from the
 *    previous room without ending the owner's active session.
 * Plus unit tests for the declarative WS authorization classification map.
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
import {
  classifyControllerMessageAuth,
  classifyAgentMessageAuth,
} from "../packages/server/src/hub.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(ROOT, "packages/server/src/index.ts");
const PW = "RoomAuthGuardPass42!";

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
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-ws-room-auth-"));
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

async function joinDevice(ctrl: WsClient, deviceId: string, opts: { joinExisting?: boolean } = {}): Promise<string> {
  const mark = ctrl.msgs.length;
  ctrl.send({ v: 1, type: "room.join", deviceId, quality: "hd", ...(opts.joinExisting ? { joinExisting: true } : {}) });
  const joined = await ctrl.waitFor((m) => m.type === "room.joined", 5000, mark);
  assert.ok(joined?.room?.roomId, `room.join failed for ${deviceId}: ${JSON.stringify(ctrl.msgs.slice(mark))}`);
  return joined.room.roomId as string;
}

// ---------------------------------------------------------------------------
// 1. Unit tests — declarative authorization classification map
// ---------------------------------------------------------------------------

describe("Declarative WebSocket message authorization map (unit)", () => {
  test("classifies controller messages into auth-entry, device-scoped, room-member, and fail-closed room-controller", () => {
    for (const t of ["ping", "login", "guest.join", "assist.join"]) {
      assert.equal(classifyControllerMessageAuth(t), "auth-entry", `expected auth-entry for ${t}`);
    }
    for (const t of [
      "devices.list",
      "room.join",
      "guest.create",
      "agent.update.check",
      "agent.update.apply",
      "update",
      "assist.info",
      "assist.refresh",
      "app.pin",
      "fleet.job.dispatch",
    ]) {
      assert.equal(classifyControllerMessageAuth(t), "device-scoped", `expected device-scoped for ${t}`);
    }
    for (const t of ["e2ee.hello", "chat.message", "chat.ack", "chat.typing", "relay.nodes", "room.control_mode"]) {
      assert.equal(classifyControllerMessageAuth(t), "room-member", `expected room-member for ${t}`);
    }
    for (const t of [
      "clipboard.history.sync",
      "e2ee.rekey",
      "e2ee.rekey.ack",
      "security.watermark.config",
      "host.unlock",
      "input",
      "room.command",
      "fs.mkdir",
      "future.unenumerated.v99.op",
    ]) {
      assert.equal(classifyControllerMessageAuth(t), "room-controller", `expected room-controller for ${t}`);
    }
  });

  test("classifies agent messages into auth-entry, device-scoped, and fail-closed agent-owned-room", () => {
    for (const t of ["ping", "hello"]) {
      assert.equal(classifyAgentMessageAuth(t), "auth-entry", `expected auth-entry for ${t}`);
    }
    for (const t of ["heartbeat", "device.thumbnail", "agent.health", "agent.update.status", "fleet.job.status", "app.catalog.report"]) {
      assert.equal(classifyAgentMessageAuth(t), "device-scoped", `expected device-scoped for ${t}`);
    }
    for (const t of ["room.ready", "room.ended", "e2ee.rekey", "e2ee.rekey.ack", "fs.list.res", "chat.message", "future.agent.frame"]) {
      assert.equal(classifyAgentMessageAuth(t), "agent-owned-room", `expected agent-owned-room for ${t}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Live Server E2E — All 5 vulnerability classes
// ---------------------------------------------------------------------------

describe("Live Server E2E — Fail-closed WS room authorization & lifecycle guards", () => {
  test("Class 1: non-member controller V2/V8 room injection returns PERMISSION_DENIED; read-only member chat/e2ee.hello and room-less device ops still work", async () => {
    const s = await startServer();
    const clients: WsClient[] = [];
    try {
      const tokenA = await registerAndLogin(s.base, "alice");
      const tokenB = await registerAndLogin(s.base, "bob");

      const agentA = await connectFakeAgent(s.wsBase, "alice", "AliceBox");
      clients.push(agentA.client);
      const ownerA = await connectController(s.wsBase, tokenA);
      clients.push(ownerA);
      const roomA = await joinDevice(ownerA, agentA.deviceId);

      // Authenticated non-member attacker (Bob)
      const attackerB = await connectController(s.wsBase, tokenB);
      clients.push(attackerB);

      const attackProbes: Array<{ label: string; msg: Record<string, unknown> }> = [
        {
          label: "clipboard.history.sync",
          msg: { v: 1, type: "clipboard.history.sync", roomId: roomA, items: [{ id: "1", text: "INJECTED-CLIP", ts: Date.now() }] },
        },
        {
          label: "chat.message",
          msg: { v: 1, type: "chat.message", roomId: roomA, msgId: "m-1", senderId: "bob", senderName: "bob", senderRole: "controller", text: "INJECTED-CHAT", timestamp: Date.now() },
        },
        {
          label: "chat.ack",
          msg: { v: 1, type: "chat.ack", roomId: roomA, msgId: "m-1", status: "read" },
        },
        {
          label: "chat.typing",
          msg: { v: 1, type: "chat.typing", roomId: roomA, senderId: "bob", typing: true },
        },
        {
          label: "e2ee.rekey.ack",
          msg: { v: 1, type: "e2ee.rekey.ack", roomId: roomA, epoch: 1, ok: true },
        },
        {
          label: "security.watermark.config",
          msg: { v: 1, type: "security.watermark.config", roomId: roomA, enabled: false, text: "HACKED", opacity: 0.1, density: 0.2, rotateDeg: 0 },
        },
        {
          label: "default V2 relay (clipboard.sync)",
          msg: { v: 1, type: "clipboard.sync", roomId: roomA, text: "INJECTED-DEFAULT-V2" },
        },
        {
          label: "default V2 relay (display.list)",
          msg: { v: 1, type: "display.list", roomId: roomA },
        },
        {
          label: "V8 relay (fs.list)",
          msg: { v: 1, type: "fs.list", roomId: roomA, path: "/" },
        },
        {
          label: "e2ee.hello",
          msg: { v: 1, type: "e2ee.hello", roomId: roomA, pubKeyB64: "AAAA" },
        },
      ];

      const agentMark = agentA.client.msgs.length;
      const ownerMark = ownerA.msgs.length;

      for (const probe of attackProbes) {
        const bMark = attackerB.msgs.length;
        attackerB.send(probe.msg);
        const err = await attackerB.waitFor(
          (m) => m.type === "error" && m.code === ErrorCodes.PERMISSION_DENIED,
          3000,
          bMark,
        );
        assert.ok(
          err,
          `non-member ${probe.label} must receive PERMISSION_DENIED, got: ${JSON.stringify(attackerB.msgs.slice(bMark))}`,
        );
      }

      // Confirm zero injected frames reached Agent A or Owner A
      await sleep(150);
      const leakedToAgent = agentA.client.msgs.slice(agentMark).filter((m) =>
        ["clipboard.history.sync", "chat.message", "chat.ack", "chat.typing", "e2ee.rekey.ack", "security.watermark.config", "clipboard.sync", "display.list", "fs.list", "e2ee.hello"].includes(m.type),
      );
      assert.equal(leakedToAgent.length, 0, `injected frames leaked to Agent A: ${JSON.stringify(leakedToAgent)}`);
      const leakedToOwner = ownerA.msgs.slice(ownerMark).filter((m) =>
        ["clipboard.history.sync", "chat.message", "chat.ack", "chat.typing", "e2ee.rekey.ack", "security.watermark.config"].includes(m.type),
      );
      assert.equal(leakedToOwner.length, 0, `injected frames leaked to Owner A: ${JSON.stringify(leakedToOwner)}`);

      // Verified read-only viewer member retains chat.* and e2ee.hello access,
      // while mutating room-controller ops return VIEW_ONLY.
      const viewerA = await connectController(s.wsBase, tokenA);
      clients.push(viewerA);
      await joinDevice(viewerA, agentA.deviceId, { joinExisting: true });

      const chatMark = ownerA.msgs.length;
      viewerA.send({ v: 1, type: "chat.message", roomId: roomA, msgId: "v-1", senderId: "alice", senderName: "viewer", senderRole: "viewer", text: "VIEWER-CHAT-OK", timestamp: Date.now() });
      const deliveredChat = await ownerA.waitFor((m) => m.type === "chat.message" && m.text === "VIEWER-CHAT-OK", 3000, chatMark);
      assert.ok(deliveredChat, "verified read-only member chat.message should be delivered");

      const e2eeMark = agentA.client.msgs.length;
      viewerA.send({ v: 1, type: "e2ee.hello", roomId: roomA, pubKeyB64: "VIEWER_KEY" });
      const deliveredE2ee = await agentA.client.msgs.length && await agentA.client.waitFor((m) => m.type === "e2ee.hello" && m.pubKeyB64 === "VIEWER_KEY", 3000, e2eeMark);
      assert.ok(deliveredE2ee, "verified read-only member e2ee.hello should reach agent");

      const viewerBlockedMark = viewerA.msgs.length;
      viewerA.send({ v: 1, type: "security.watermark.config", roomId: roomA, enabled: false, text: "NO", opacity: 0.1, density: 0.2, rotateDeg: 0 });
      const viewOnlyErr = await viewerA.waitFor((m) => m.type === "error" && m.code === "VIEW_ONLY", 3000, viewerBlockedMark);
      assert.ok(viewOnlyErr, `read-only viewer security.watermark.config should receive VIEW_ONLY, got: ${JSON.stringify(viewerA.msgs.slice(viewerBlockedMark))}`);

      // Legitimate device-scoped (room-less) controller operations still work
      const roomlessOwner = await connectController(s.wsBase, tokenA);
      clients.push(roomlessOwner);
      const guestMark = roomlessOwner.msgs.length;
      roomlessOwner.send({ v: 1, type: "guest.create", deviceId: agentA.deviceId });
      const guestCreated = await roomlessOwner.waitFor((m) => m.type === "guest.created", 3000, guestMark);
      assert.ok(guestCreated?.code, `room-less owner guest.create must succeed: ${JSON.stringify(roomlessOwner.msgs.slice(guestMark))}`);

      const updMark = agentA.client.msgs.length;
      roomlessOwner.send({ v: 1, type: "agent.update.check", deviceId: agentA.deviceId });
      const updForwarded = await agentA.client.waitFor((m) => m.type === "agent.update.check" && m.deviceId === agentA.deviceId, 3000, updMark);
      assert.ok(updForwarded, "room-less owner agent.update.check must reach agent");
    } finally {
      for (const c of clients) c.close();
      await s.stop();
    }
  });

  test("Class 2: guest with control-mode assist ticket on Room A cannot control or inject into Room B", async () => {
    const s = await startServer();
    const clients: WsClient[] = [];
    try {
      const tokenA = await registerAndLogin(s.base, "alice");
      const tokenB = await registerAndLogin(s.base, "bob");

      const agentA = await connectFakeAgent(s.wsBase, "alice", "HostA");
      const agentB = await connectFakeAgent(s.wsBase, "bob", "HostB");
      clients.push(agentA.client, agentB.client);

      const ownerA = await connectController(s.wsBase, tokenA);
      const ownerB = await connectController(s.wsBase, tokenB);
      clients.push(ownerA, ownerB);

      const roomA = await joinDevice(ownerA, agentA.deviceId);
      const roomB = await joinDevice(ownerB, agentB.deviceId);

      // Mint a control-mode assist invite for Device A as owner A
      const invRes = await reqJson(
        s.base,
        "/api/v1/assist/invite",
        postReq({ deviceId: agentA.deviceId, controlMode: "control" }, tokenA),
      );
      assert.equal(invRes.status, 200, `assist invite failed: ${invRes.text}`);
      const inviteToken = invRes.body.token as string;
      assert.ok(inviteToken, "missing assist invite token");

      // Guest joins Device A requesting control mode
      const guest = await connectWs(`${s.wsBase}/ws/controller`);
      clients.push(guest);
      const agentAConfirmMark = agentA.client.msgs.length;
      guest.send({
        v: 1,
        type: "assist.join",
        invite: inviteToken,
        guestId: "guest-ctrl-a",
        guestName: "GuestA",
        requestedMode: "control",
      });

      // Handle either immediate join or pending confirmation
      const joinOrPending = await guest.waitFor((m) => m.type === "room.joined" || m.type === "assist.join.pending", 4000);
      assert.ok(joinOrPending, `guest assist.join failed: ${JSON.stringify(guest.msgs)}`);
      if (joinOrPending.type === "assist.join.pending") {
        const confirmReq = await agentA.client.waitFor((m) => m.type === "assist.confirm.request", 4000, agentAConfirmMark);
        assert.ok(confirmReq?.requestId, "missing assist.confirm.request on agentA");
        agentA.client.send({
          v: 1,
          type: "assist.confirm",
          roomId: roomA,
          deviceId: agentA.deviceId,
          requestId: confirmReq.requestId,
          guestId: "guest-ctrl-a",
          approved: true,
          mode: "control",
        });
        const joined = await guest.waitFor((m) => m.type === "room.joined", 4000);
        assert.ok(joined, `guest did not receive room.joined after confirm: ${JSON.stringify(guest.msgs)}`);
      }

      // Sanity check: Guest CAN send input to Room A
      const agentAInputMark = agentA.client.msgs.length;
      guest.send({ v: 1, type: "input", roomId: roomA, seq: 101, event: { kind: "key.down", key: "A" } });
      const gotInputA = await agentA.client.waitFor((m) => m.type === "input" && m.seq === 101, 3000, agentAInputMark);
      assert.ok(gotInputA, "control-mode guest should be able to send input to Room A");

      // Now Guest targets Room B with control/input/V2/V8 messages
      const agentBMark = agentB.client.msgs.length;
      const ownerBMark = ownerB.msgs.length;
      const crossRoomProbes: Array<{ label: string; msg: Record<string, unknown> }> = [
        { label: "input", msg: { v: 1, type: "input", roomId: roomB, seq: 202, event: { kind: "key.down", key: "X" } } },
        { label: "room.command", msg: { v: 1, type: "room.command", roomId: roomB, command: { kind: "lock" } } },
        { label: "clipboard.history.sync", msg: { v: 1, type: "clipboard.history.sync", roomId: roomB, items: [{ id: "g", text: "GUEST-CROSS", ts: Date.now() }] } },
        { label: "e2ee.rekey.ack", msg: { v: 1, type: "e2ee.rekey.ack", roomId: roomB, epoch: 2, ok: true } },
        { label: "security.watermark.config", msg: { v: 1, type: "security.watermark.config", roomId: roomB, enabled: false, text: "GUEST", opacity: 0.1, density: 0.1, rotateDeg: 0 } },
        { label: "fs.mkdir", msg: { v: 1, type: "fs.mkdir", roomId: roomB, path: "/tmp/pwn" } },
      ];

      for (const probe of crossRoomProbes) {
        const gMark = guest.msgs.length;
        guest.send(probe.msg);
        const err = await guest.waitFor(
          (m) => m.type === "error" && (m.code === ErrorCodes.PERMISSION_DENIED || m.code === "VIEW_ONLY"),
          3000,
          gMark,
        );
        assert.ok(err, `guest cross-room ${probe.label} must be rejected, got: ${JSON.stringify(guest.msgs.slice(gMark))}`);
      }

      await sleep(150);
      const leakedB = agentB.client.msgs.slice(agentBMark).filter((m) =>
        ["input", "room.command.set", "clipboard.history.sync", "e2ee.rekey.ack", "security.watermark.config", "fs.mkdir"].includes(m.type),
      );
      assert.equal(leakedB.length, 0, `guest cross-room frames leaked to Agent B: ${JSON.stringify(leakedB)}`);
      const leakedOwnerB = ownerB.msgs.slice(ownerBMark).filter((m) =>
        ["clipboard.history.sync", "e2ee.rekey.ack", "security.watermark.config"].includes(m.type),
      );
      assert.equal(leakedOwnerB.length, 0, `guest cross-room frames leaked to Owner B: ${JSON.stringify(leakedOwnerB)}`);
    } finally {
      for (const c of clients) c.close();
      await s.stop();
    }
  });

  test("Class 3 & 4: compromised agent cannot spoof fleet.job.status for another device or inject/end another tenant's room", async () => {
    const s = await startServer();
    const clients: WsClient[] = [];
    try {
      const tokenA = await registerAndLogin(s.base, "alice");
      const tokenB = await registerAndLogin(s.base, "bob");

      const agentA = await connectFakeAgent(s.wsBase, "alice", "DeviceA");
      const agentB = await connectFakeAgent(s.wsBase, "bob", "DeviceB");
      clients.push(agentA.client, agentB.client);

      const ownerA = await connectController(s.wsBase, tokenA);
      const ownerB = await connectController(s.wsBase, tokenB);
      clients.push(ownerA, ownerB);

      const roomA = await joinDevice(ownerA, agentA.deviceId);
      await joinDevice(ownerB, agentB.deviceId);

      // Owner A dispatches a legitimate fleet job on Device A
      const jobId = "job-tenant-a-1";
      const dispatchMark = ownerA.msgs.length;
      ownerA.send({
        v: 1,
        type: "fleet.job.dispatch",
        fleetId: "fleet-a",
        jobId,
        deviceId: agentA.deviceId,
        jobType: "reboot",
        payload: { delaySec: 0 },
      });
      const queued = await ownerA.waitFor(
        (m) => m.type === "fleet.job.status" && m.jobId === jobId && m.status === "queued",
        3000,
        dispatchMark,
      );
      assert.ok(queued, `expected queued fleet.job.status, got: ${JSON.stringify(ownerA.msgs.slice(dispatchMark))}`);

      // Compromised Agent B forges fleet.job.status claiming Device A's deviceId
      const ownerAMark = ownerA.msgs.length;
      agentB.client.send({
        v: 1,
        type: "fleet.job.status",
        fleetId: "fleet-a",
        jobId,
        deviceId: agentA.deviceId,
        status: "succeeded",
        progressPct: 100,
        message: "SPOOFED-BY-AGENT-B",
        timestamp: Date.now(),
      });

      // Compromised Agent B also attempts cross-room agent relay and room.ended targeting Room A
      agentB.client.send({ v: 1, type: "e2ee.rekey", roomId: roomA, epoch: 1, saltB64: "AAAAAAAAAAAAAAAAAAAAAA==" });
      agentB.client.send({ v: 1, type: "e2ee.rekey.ack", roomId: roomA, epoch: 1, ok: true });
      agentB.client.send({ v: 1, type: "fs.list.res", roomId: roomA, reqId: "r-1", path: "/", entries: [] });
      agentB.client.send({ v: 1, type: "chat.message", roomId: roomA, msgId: "ag-1", senderId: "agentB", senderName: "evil", senderRole: "agent", text: "EVIL-AGENT-V2", timestamp: Date.now() });
      agentB.client.send({ v: 1, type: "room.ended", roomId: roomA, reason: "forged by agentB" });

      await sleep(200);
      const forgedDelivered = ownerA.msgs.slice(ownerAMark).filter((m) =>
        m.type === "fleet.job.status" ||
        m.type === "e2ee.rekey" ||
        m.type === "e2ee.rekey.ack" ||
        m.type === "fs.list.res" ||
        m.type === "chat.message" ||
        m.type === "room.ended",
      );
      assert.equal(forgedDelivered.length, 0, `forged agent B frames leaked to Owner A: ${JSON.stringify(forgedDelivered)}`);

      // Room A must still be alive: Owner A's input reaches Agent A
      const aliveMark = agentA.client.msgs.length;
      ownerA.send({ v: 1, type: "input", roomId: roomA, seq: 777, event: { kind: "key.down", key: "Z" } });
      const aliveHit = await agentA.client.waitFor((m) => m.type === "input" && m.seq === 777, 3000, aliveMark);
      assert.ok(aliveHit, "Room A must remain active after Agent B's forged room.ended");

      // Legitimate Agent A fleet.job.status still succeeds
      const legitMark = ownerA.msgs.length;
      agentA.client.send({
        v: 1,
        type: "fleet.job.status",
        fleetId: "fleet-a",
        jobId,
        deviceId: agentA.deviceId,
        status: "running",
        progressPct: 50,
        timestamp: Date.now(),
      });
      const legitStatus = await ownerA.waitFor(
        (m) => m.type === "fleet.job.status" && m.jobId === jobId && m.status === "running" && m.deviceId === agentA.deviceId,
        3000,
        legitMark,
      );
      assert.ok(legitStatus, "legitimate Agent A fleet.job.status must be delivered to Owner A");
    } finally {
      for (const c of clients) c.close();
      await s.stop();
    }
  });

  test("Class 5: read-only viewer sending room.join for another device detaches cleanly without ending owner's room", async () => {
    const s = await startServer();
    const clients: WsClient[] = [];
    try {
      const tokenA = await registerAndLogin(s.base, "alice");
      const agentA = await connectFakeAgent(s.wsBase, "alice", "DeviceA");
      const agentB = await connectFakeAgent(s.wsBase, "alice", "DeviceB");
      clients.push(agentA.client, agentB.client);

      // Owner A opens Room A on Device A
      const ownerA = await connectController(s.wsBase, tokenA);
      clients.push(ownerA);
      const roomA = await joinDevice(ownerA, agentA.deviceId);

      // Secondary viewer attaches to Room A via joinExisting: true
      const viewer = await connectController(s.wsBase, tokenA);
      clients.push(viewer);
      const membersJoinMark = ownerA.msgs.length;
      const viewerRoomA = await joinDevice(viewer, agentA.deviceId, { joinExisting: true });
      assert.equal(viewerRoomA, roomA);
      const twoMembers = await ownerA.waitFor((m) => m.type === "room.members" && m.count === 2, 3000, membersJoinMark);
      assert.ok(twoMembers, "Room A should report 2 members after viewer joins");

      // Viewer switches to Device B via room.join
      const ownerDetachMark = ownerA.msgs.length;
      const roomB = await joinDevice(viewer, agentB.deviceId);
      assert.notEqual(roomB, roomA, "viewer should join a new room on Device B");

      // Owner A must receive updated room.members (count === 1) and NO room.ended
      const oneMember = await ownerA.waitFor((m) => m.type === "room.members" && m.count === 1, 3000, ownerDetachMark);
      assert.ok(oneMember, `Owner A should receive room.members count=1 after viewer detaches, got: ${JSON.stringify(ownerA.msgs.slice(ownerDetachMark))}`);
      assert.equal(
        ownerA.msgs.some((m) => m.type === "room.ended"),
        false,
        "Owner A must NOT receive room.ended when a viewer switches devices",
      );

      // Owner A's session on Device A remains fully functional
      const inputMark = agentA.client.msgs.length;
      ownerA.send({ v: 1, type: "input", roomId: roomA, seq: 909, event: { kind: "key.down", key: "K" } });
      const inputHit = await agentA.client.waitFor((m) => m.type === "input" && m.seq === 909, 3000, inputMark);
      assert.ok(inputHit, "Owner A's input must still reach Agent A after viewer switched to Device B");
    } finally {
      for (const c of clients) c.close();
      await s.stop();
    }
  });
});
