/**
 * Default-deny share RBAC unit + E2E tests (hub + rooms + real agent).
 *
 * Covers:
 * 1. RoomRegistry.removeMember does not auto-promote read-only viewers by default,
 *    and only promotes when a caller-supplied `canPromote` predicate approves.
 * 2. Viewer share sending `room.join` with `takeover: true` while owner is
 *    connected receives `PERMISSION_DENIED` and owner session stays active.
 * 3. Viewer share joining an idle device starts a viewer-only room
 *    (`controllerId === null`), sends `room.request` with `viewOnly: true`,
 *    and blocks `room.command` (lock/privacy_screen/mute/mic/view_only/power,
 *    including malformed payloads before validation), `tunnel.open`/`tunnel.close`,
 *    `clipboard.sync`/`clipboard.image`/`clipboard.history.pin`, `plugin.command`,
 *    and binary `FILE_CHUNK` / `TUNNEL_DATA` / `AUDIO_MIC_OPUS` / `E2EE_WRAPPED`.
 * 4. Viewer share cannot claim control via `room.control_mode` (when controller
 *    is null or held by owner), and owner disconnect does not auto-promote viewer.
 * 5. Controller share with `canInput: true` and `canTransferFiles: false` can
 *    control/tunnel/clipboard/plugin, but is blocked on `FILE_CHUNK` and `power`.
 * 6. Owner and full `controller` share retain normal takeover, commands,
 *    tunnels, clipboard, file chunks, and plugin commands.
 * 7. Guest-assist ticket with `canGuestInput: true` continues working for
 *    input, `AUDIO_MIC_OPUS`, and `E2EE_WRAPPED`.
 * 8. Real agent initializes `session.viewOnly = true` from `room.request.viewOnly`
 *    and rejects mutating `room.command.set` with `applied: false`.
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
import { encodeMediaFrame, ErrorCodes, FrameType, roomIdHash, type FrameTypeValue } from "@yoyoremote/protocol";
import { RoomRegistry } from "../packages/server/src/rooms.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(ROOT, "packages/server/src/index.ts");
const AGENT_ENTRY = join(ROOT, "packages/agent/src/index.ts");
const PW = "ShareRbacPass42!";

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
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-share-rbac-"));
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

async function reqJson(base: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

const post = (obj: unknown, token?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(obj),
});

async function registerAndLogin(base: string, username: string): Promise<string> {
  const reg = await reqJson(base, "/api/register", post({ username, password: PW }));
  assert.equal(reg.status, 200, `register ${username} failed: ${JSON.stringify(reg)}`);
  const log = await reqJson(base, "/api/login", post({ username, password: PW }));
  assert.equal(log.status, 200, `login ${username} failed: ${JSON.stringify(log)}`);
  assert.ok(typeof log.body?.token === "string" && log.body.token.length > 0);
  return log.body.token;
}

interface WsClient {
  ws: WebSocket;
  msgs: any[];
  binFrames: Buffer[];
  waitFor: (pred: (m: any) => boolean, ms?: number, fromIndex?: number) => Promise<any | null>;
  waitForBin: (pred: (b: Buffer) => boolean, ms?: number, fromIndex?: number) => Promise<Buffer | null>;
  send: (obj: unknown) => void;
  sendBin: (buf: Buffer) => void;
  close: () => void;
}

function connectWs(url: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs: any[] = [];
    const binFrames: Buffer[] = [];
    const client: WsClient = {
      ws,
      msgs,
      binFrames,
      waitFor: async (pred, ms = 4000, fromIndex = 0) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          for (let i = fromIndex; i < msgs.length; i++) if (pred(msgs[i])) return msgs[i];
          await sleep(15);
        }
        return null;
      },
      waitForBin: async (pred, ms = 2000, fromIndex = 0) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          for (let i = fromIndex; i < binFrames.length; i++) if (pred(binFrames[i])) return binFrames[i];
          await sleep(15);
        }
        return null;
      },
      send: (obj) => { try { ws.send(JSON.stringify(obj)); } catch {} },
      sendBin: (buf) => { try { ws.send(buf, { binary: true }); } catch {} },
      close: () => { try { ws.close(); } catch {} },
    };
    ws.on("message", (d, isBinary) => {
      if (isBinary) {
        binFrames.push(Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer));
        return;
      }
      try { msgs.push(JSON.parse(d.toString())); } catch { msgs.push({ __raw: d.toString() }); }
    });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}

async function connectFakeAgent(wsBase: string, username: string, deviceName = "RbacHost"): Promise<{ client: WsClient; deviceId: string }> {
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
  client.send({ v: 1, type: "hello", username, password: PW, deviceName, os: "linux" });
  const ok = await client.waitFor((m) => m.type === "auth.ok", 5000);
  assert.ok(ok?.deviceId, `agent hello failed: ${JSON.stringify(client.msgs)}`);
  return { client, deviceId: ok.deviceId };
}

async function connectController(wsBase: string, token: string): Promise<WsClient> {
  const c = await connectWs(`${wsBase}/ws/controller`);
  c.send({ v: 1, type: "login", token });
  const ok = await c.waitFor((m) => m.type === "auth.ok", 5000);
  assert.ok(ok, `controller login failed: ${JSON.stringify(c.msgs)}`);
  return c;
}

function makeRoomFrame(type: FrameTypeValue, roomId: string, payload = Buffer.from([1, 2, 3, 4])): Buffer {
  return encodeMediaFrame({
    type,
    roomId: roomIdHash(roomId),
    seq: 1,
    timestampMs: Date.now() >>> 0,
    flags: 0,
    payload,
  });
}

// ===========================================================================
// 1. Unit tests — RoomRegistry.removeMember default-deny promotion
// ===========================================================================
describe("RoomRegistry.removeMember default-deny promotion", () => {
  test("does not auto-promote remaining viewers when canPromote is omitted", () => {
    const reg = new RoomRegistry();
    const room = reg.create("dev-1", "Host", "owner", "hd");
    const wsOwner = { readyState: 1, OPEN: 1, send() {} } as unknown as WebSocket;
    const wsViewer = { readyState: 1, OPEN: 1, send() {} } as unknown as WebSocket;

    const ownerM = reg.addController(room, wsOwner, "owner");
    const viewerM = reg.addViewer(room, wsViewer, "viewer");
    assert.equal(room.controllerId, ownerM.id);
    assert.equal(viewerM.role, "viewer");

    reg.removeMember(room, wsOwner);
    assert.equal(room.controller, null);
    assert.equal(room.controllerId, null);
    assert.equal(reg.memberOf(room, wsViewer)?.role, "viewer");
  });

  test("promotes only the first member approved by canPromote predicate", () => {
    const reg = new RoomRegistry();
    const room = reg.create("dev-2", "Host", "owner", "hd");
    const wsOwner = { readyState: 1, OPEN: 1, send() {} } as unknown as WebSocket;
    const wsViewer = { readyState: 1, OPEN: 1, send() {} } as unknown as WebSocket;
    const wsCtrlShare = { readyState: 1, OPEN: 1, send() {} } as unknown as WebSocket;

    reg.addController(room, wsOwner, "owner");
    reg.addViewer(room, wsViewer, "viewer");
    const ctrlShareM = reg.addViewer(room, wsCtrlShare, "ctrl_share");

    reg.removeMember(room, wsOwner, (m) => m.ws === wsCtrlShare);
    assert.equal(room.controller, wsCtrlShare);
    assert.equal(room.controllerId, ctrlShareM.id);
    assert.equal(reg.memberOf(room, wsViewer)?.role, "viewer");
    assert.equal(reg.memberOf(room, wsCtrlShare)?.role, "controller");
  });

  test("default promotion skips addViewer members and promotes remaining addController members", () => {
    const reg = new RoomRegistry();
    const room = reg.create("dev-3", "Host", "owner", "hd");
    const wsCtrl1 = { readyState: 1, OPEN: 1, send() {} } as unknown as WebSocket;
    const wsViewer = { readyState: 1, OPEN: 1, send() {} } as unknown as WebSocket;
    const wsCtrl2 = { readyState: 1, OPEN: 1, send() {} } as unknown as WebSocket;

    reg.addController(room, wsCtrl1, "ctrl1");
    reg.addViewer(room, wsViewer, "viewer");
    const ctrl2M = reg.addController(room, wsCtrl2, "ctrl2");

    reg.removeMember(room, wsCtrl1);
    assert.equal(room.controller, wsCtrl2);
    assert.equal(room.controllerId, ctrl2M.id);
    assert.equal(reg.memberOf(room, wsViewer)?.role, "viewer");
    assert.equal(reg.memberOf(room, wsCtrl2)?.role, "controller");
  });
});

// ===========================================================================
// 2. Integration tests — Hub default-deny share RBAC
// ===========================================================================
describe("Hub default-deny share RBAC", () => {
  test("viewer takeover is rejected with PERMISSION_DENIED and keeps owner session active", async () => {
    const srv = await startServer();
    try {
      const ownerTok = await registerAndLogin(srv.base, "owner_to");
      const viewerTok = await registerAndLogin(srv.base, "viewer_to");
      const { client: agent, deviceId } = await connectFakeAgent(srv.wsBase, "owner_to");

      // Grant viewer share
      const grant = await reqJson(
        srv.base,
        `/api/devices/${deviceId}/shares`,
        post({ targetUser: "viewer_to", role: "viewer" }, ownerTok),
      );
      assert.equal(grant.status, 200);

      const ownerWs = await connectController(srv.wsBase, ownerTok);
      ownerWs.send({ v: 1, type: "room.join", deviceId, quality: "hd" });
      const ownerJoined = await ownerWs.waitFor((m) => m.type === "room.joined", 5000);
      assert.ok(ownerJoined, "owner should join");
      const ownerRoomId = ownerJoined.room.roomId;

      const viewerWs = await connectController(srv.wsBase, viewerTok);
      viewerWs.send({ v: 1, type: "room.join", deviceId, takeover: true });
      const err = await viewerWs.waitFor((m) => m.type === "error", 4000);
      assert.ok(err, "viewer takeover should receive error");
      assert.equal(err.code, ErrorCodes.PERMISSION_DENIED);

      // Owner must NOT receive room.ended and can still send room.command
      await sleep(150);
      assert.equal(ownerWs.msgs.some((m) => m.type === "room.ended"), false, "owner session must stay active");
      const agentMark = agent.msgs.length;
      ownerWs.send({ v: 1, type: "room.command", roomId: ownerRoomId, command: { kind: "mute", on: true } });
      const forwarded = await agent.waitFor((m) => m.type === "room.command.set", 3000, agentMark);
      assert.ok(forwarded, "owner room.command should still reach agent");

      viewerWs.close();
      ownerWs.close();
      agent.close();
    } finally {
      await srv.stop();
    }
  });

  test("viewer joining idle device starts viewer-only room (controller=null, viewOnly=true) and blocks all mutating planes", async () => {
    const srv = await startServer();
    try {
      const ownerTok = await registerAndLogin(srv.base, "owner_idle");
      const viewerTok = await registerAndLogin(srv.base, "viewer_idle");
      const { client: agent, deviceId } = await connectFakeAgent(srv.wsBase, "owner_idle");

      const grant = await reqJson(
        srv.base,
        `/api/devices/${deviceId}/shares`,
        post({ targetUser: "viewer_idle", role: "viewer" }, ownerTok),
      );
      assert.equal(grant.status, 200);

      const viewerWs = await connectController(srv.wsBase, viewerTok);
      const agentReqMark = agent.msgs.length;
      viewerWs.send({ v: 1, type: "room.join", deviceId, quality: "hd" });

      const roomReq = await agent.waitFor((m) => m.type === "room.request", 4000, agentReqMark);
      assert.ok(roomReq, "agent should receive room.request");
      assert.equal(roomReq.viewOnly, true, "room.request must set viewOnly: true for viewer-only room");

      const joined = await viewerWs.waitFor((m) => m.type === "room.joined", 4000);
      assert.ok(joined, "viewer should receive room.joined");
      const roomId = joined.room.roomId;

      const membersMsg = await viewerWs.waitFor((m) => m.type === "room.members", 4000);
      assert.ok(membersMsg, "viewer should receive room.members");
      assert.equal(membersMsg.controllerId, null, "room.controllerId must be null for viewer-only room");
      assert.equal(membersMsg.members.length, 1);
      assert.equal(membersMsg.members[0].role, "viewer");

      // Viewer cannot claim control via room.control_mode when controllerId is null
      const cmMark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "room.control_mode", roomId, mode: "control" });
      const cmErr = await viewerWs.waitFor((m) => m.type === "error", 3000, cmMark);
      assert.ok(cmErr, "viewer room.control_mode should be rejected");
      assert.equal(cmErr.code, ErrorCodes.PERMISSION_DENIED);

      // All mutating control messages must be blocked with VIEW_ONLY or PERMISSION_DENIED and never reach agent
      const blockedMessages: Array<{ label: string; msg: Record<string, unknown> }> = [
        { label: "room.command:lock", msg: { v: 1, type: "room.command", roomId, command: { kind: "lock" } } },
        { label: "room.command:privacy_screen", msg: { v: 1, type: "room.command", roomId, command: { kind: "privacy_screen", on: true } } },
        { label: "room.command:mute", msg: { v: 1, type: "room.command", roomId, command: { kind: "mute", on: true } } },
        { label: "room.command:mic", msg: { v: 1, type: "room.command", roomId, command: { kind: "mic", on: true } } },
        { label: "room.command:view_only", msg: { v: 1, type: "room.command", roomId, command: { kind: "view_only", on: false } } },
        { label: "room.command:power", msg: { v: 1, type: "room.command", roomId, command: { kind: "power", action: "reboot" } } },
        // Malformed payload must still get VIEW_ONLY before payload validation (Requirement 10)
        { label: "room.command:malformed", msg: { v: 1, type: "room.command", roomId, command: { kind: "bogus" } } },
        { label: "tunnel.open", msg: { v: 1, type: "tunnel.open", roomId, tunnelId: "t1", host: "127.0.0.1", port: 22 } },
        { label: "tunnel.close", msg: { v: 1, type: "tunnel.close", roomId, tunnelId: "t1" } },
        { label: "clipboard.sync", msg: { v: 1, type: "clipboard.sync", roomId, text: "stolen" } },
        { label: "clipboard.image", msg: { v: 1, type: "clipboard.image", roomId, mime: "image/png", dataBase64: "AA==" } },
        { label: "clipboard.history.pin", msg: { v: 1, type: "clipboard.history.pin", roomId, entryId: "e1", pinned: true } },
        { label: "plugin.command", msg: { v: 1, type: "plugin.command", roomId, name: "evil.cmd", params: {} } },
      ];

      for (const probe of blockedMessages) {
        const vMark = viewerWs.msgs.length;
        const aMark = agent.msgs.length;
        viewerWs.send(probe.msg);
        const err = await viewerWs.waitFor((m) => m.type === "error", 3000, vMark);
        assert.ok(err, `${probe.label}: expected error reply`);
        assert.ok(
          err.code === "VIEW_ONLY" || err.code === ErrorCodes.PERMISSION_DENIED,
          `${probe.label}: expected VIEW_ONLY or ${ErrorCodes.PERMISSION_DENIED}, got ${JSON.stringify(err)}`,
        );
        await sleep(30);
        const leaked = agent.msgs.slice(aMark);
        assert.equal(leaked.length, 0, `${probe.label}: leaked to agent: ${JSON.stringify(leaked)}`);
      }

      // Binary frames FILE_CHUNK, TUNNEL_DATA, AUDIO_MIC_OPUS, E2EE_WRAPPED must all be dropped
      const binMark = agent.binFrames.length;
      viewerWs.sendBin(makeRoomFrame(FrameType.FILE_CHUNK, roomId));
      viewerWs.sendBin(makeRoomFrame(FrameType.TUNNEL_DATA, roomId));
      viewerWs.sendBin(makeRoomFrame(FrameType.AUDIO_MIC_OPUS, roomId));
      viewerWs.sendBin(makeRoomFrame(FrameType.E2EE_WRAPPED, roomId));
      await sleep(200);
      assert.equal(agent.binFrames.length, binMark, "viewer binary frames must never reach agent");

      viewerWs.close();
      agent.close();
    } finally {
      await srv.stop();
    }
  });

  test("active controller disconnect does not auto-promote remaining viewer", async () => {
    const srv = await startServer();
    try {
      const ownerTok = await registerAndLogin(srv.base, "owner_dc");
      const viewerTok = await registerAndLogin(srv.base, "viewer_dc");
      const { client: agent, deviceId } = await connectFakeAgent(srv.wsBase, "owner_dc");

      await reqJson(
        srv.base,
        `/api/devices/${deviceId}/shares`,
        post({ targetUser: "viewer_dc", role: "viewer" }, ownerTok),
      );

      const ownerWs = await connectController(srv.wsBase, ownerTok);
      ownerWs.send({ v: 1, type: "room.join", deviceId, quality: "hd" });
      const ownerJoined = await ownerWs.waitFor((m) => m.type === "room.joined", 4000);
      assert.ok(ownerJoined);
      const roomId = ownerJoined.room.roomId;

      const viewerWs = await connectController(srv.wsBase, viewerTok);
      viewerWs.send({ v: 1, type: "room.join", deviceId, joinExisting: true });
      assert.ok(await viewerWs.waitFor((m) => m.type === "room.joined", 4000));

      // Owner disconnects
      const vMark = viewerWs.msgs.length;
      ownerWs.close();
      const updatedMembers = await viewerWs.waitFor(
        (m) => m.type === "room.members" && m.members.length === 1,
        4000,
        vMark,
      );
      assert.ok(updatedMembers, "viewer should receive updated room.members after owner disconnect");
      assert.equal(updatedMembers.controllerId, null, "viewer must NOT be auto-promoted on owner disconnect");
      assert.equal(updatedMembers.members[0].role, "viewer");

      // Viewer still blocked on room.command and room.control_mode
      const cmdMark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "room.command", roomId, command: { kind: "lock" } });
      const cmdErr = await viewerWs.waitFor((m) => m.type === "error", 3000, cmdMark);
      assert.equal(cmdErr?.code, "VIEW_ONLY");

      const cmMark = viewerWs.msgs.length;
      viewerWs.send({ v: 1, type: "room.control_mode", roomId, mode: "control" });
      const cmErr = await viewerWs.waitFor((m) => m.type === "error", 3000, cmMark);
      assert.equal(cmErr?.code, ErrorCodes.PERMISSION_DENIED);

      viewerWs.close();
      agent.close();
    } finally {
      await srv.stop();
    }
  });

  test("controller share retains full authorized control, takeover, tunnels, clipboard, files, and plugins; partial flags enforced", async () => {
    const srv = await startServer();
    try {
      const ownerTok = await registerAndLogin(srv.base, "owner_ctrl");
      const fullCtrlTok = await registerAndLogin(srv.base, "ctrl_full");
      const noFilesCtrlTok = await registerAndLogin(srv.base, "ctrl_nofiles");
      const { client: agent, deviceId } = await connectFakeAgent(srv.wsBase, "owner_ctrl");

      // Full controller share
      const g1 = await reqJson(
        srv.base,
        `/api/devices/${deviceId}/shares`,
        post(
          {
            targetUser: "ctrl_full",
            role: "controller",
            permissions: { canInput: true, canTransferFiles: true, canRunTerminal: true, canAnnotate: true, canPowerControl: true },
          },
          ownerTok,
        ),
      );
      assert.equal(g1.status, 200);

      // Controller share without file transfer or power control
      const g2 = await reqJson(
        srv.base,
        `/api/devices/${deviceId}/shares`,
        post(
          {
            targetUser: "ctrl_nofiles",
            role: "controller",
            permissions: { canInput: true, canTransferFiles: false, canRunTerminal: false, canAnnotate: true, canPowerControl: false },
          },
          ownerTok,
        ),
      );
      assert.equal(g2.status, 200);

      // Owner joins first
      const ownerWs = await connectController(srv.wsBase, ownerTok);
      ownerWs.send({ v: 1, type: "room.join", deviceId, quality: "hd" });
      assert.ok(await ownerWs.waitFor((m) => m.type === "room.joined", 4000));

      // Full controller share takes over
      const ctrlWs = await connectController(srv.wsBase, fullCtrlTok);
      const reqMark = agent.msgs.length;
      ctrlWs.send({ v: 1, type: "room.join", deviceId, takeover: true, quality: "hd" });
      const ctrlReq = await agent.waitFor((m) => m.type === "room.request", 4000, reqMark);
      assert.ok(ctrlReq);
      assert.equal(ctrlReq.viewOnly, undefined, "controller room.request should not set viewOnly");
      const ctrlJoined = await ctrlWs.waitFor((m) => m.type === "room.joined", 4000);
      assert.ok(ctrlJoined);
      const roomId = ctrlJoined.room.roomId;

      // Full controller share can send room.command, tunnel.open, clipboard.sync, plugin.command, FILE_CHUNK, TUNNEL_DATA
      const aMsgMark = agent.msgs.length;
      ctrlWs.send({ v: 1, type: "room.command", roomId, command: { kind: "mute", on: true } });
      ctrlWs.send({ v: 1, type: "tunnel.open", roomId, tunnelId: "t-ok", host: "127.0.0.1", port: 8080 });
      ctrlWs.send({ v: 1, type: "clipboard.sync", roomId, text: "hello" });
      ctrlWs.send({ v: 1, type: "plugin.command", roomId, name: "ok.cmd" });
      assert.ok(await agent.waitFor((m) => m.type === "room.command.set", 3000, aMsgMark));
      assert.ok(await agent.waitFor((m) => m.type === "tunnel.open", 3000, aMsgMark));
      assert.ok(await agent.waitFor((m) => m.type === "clipboard.sync", 3000, aMsgMark));
      assert.ok(await agent.waitFor((m) => m.type === "plugin.command", 3000, aMsgMark));

      const aBinMark = agent.binFrames.length;
      ctrlWs.sendBin(makeRoomFrame(FrameType.FILE_CHUNK, roomId));
      ctrlWs.sendBin(makeRoomFrame(FrameType.TUNNEL_DATA, roomId));
      ctrlWs.sendBin(makeRoomFrame(FrameType.AUDIO_MIC_OPUS, roomId));
      ctrlWs.sendBin(makeRoomFrame(FrameType.E2EE_WRAPPED, roomId));
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && agent.binFrames.length < aBinMark + 4) await sleep(20);
      assert.equal(agent.binFrames.length, aBinMark + 4, "all 4 binary frames from full controller should reach agent");

      // Now switch to ctrl_nofiles: canInput works, but FILE_CHUNK and power are blocked
      const noFilesWs = await connectController(srv.wsBase, noFilesCtrlTok);
      noFilesWs.send({ v: 1, type: "room.join", deviceId, takeover: true, quality: "hd" });
      const nfJoined = await noFilesWs.waitFor((m) => m.type === "room.joined", 4000);
      assert.ok(nfJoined);
      const nfRoomId = nfJoined.room.roomId;

      const nfErrMark = noFilesWs.msgs.length;
      noFilesWs.send({ v: 1, type: "room.command", roomId: nfRoomId, command: { kind: "power", action: "reboot" } });
      const powErr = await noFilesWs.waitFor((m) => m.type === "error", 3000, nfErrMark);
      assert.equal(powErr?.code, ErrorCodes.PERMISSION_DENIED);

      const nfBinMark = agent.binFrames.length;
      noFilesWs.sendBin(makeRoomFrame(FrameType.FILE_CHUNK, nfRoomId));
      await sleep(150);
      assert.equal(agent.binFrames.length, nfBinMark, "FILE_CHUNK must be dropped when canTransferFiles=false");

      noFilesWs.sendBin(makeRoomFrame(FrameType.TUNNEL_DATA, nfRoomId));
      assert.ok(await agent.waitForBin(() => true, 2000, nfBinMark), "TUNNEL_DATA should pass when canInput=true");

      noFilesWs.close();
      ctrlWs.close();
      ownerWs.close();
      agent.close();
    } finally {
      await srv.stop();
    }
  });

  test("guest-assist ticket with canGuestInput continues working for input, AUDIO_MIC_OPUS, and E2EE_WRAPPED", async () => {
    const srv = await startServer();
    try {
      const ownerTok = await registerAndLogin(srv.base, "owner_assist");
      const { client: agent, deviceId } = await connectFakeAgent(srv.wsBase, "owner_assist");

      // Mint a signed invite link with controlMode: "control" via owner REST API
      const invRes = await reqJson(
        srv.base,
        "/api/v1/assist/invite",
        post({ deviceId, controlMode: "control", guestName: "Helper" }, ownerTok),
      );
      assert.equal(invRes.status, 200, `assist invite failed: ${JSON.stringify(invRes)}`);
      const inviteToken = invRes.body.token;
      assert.ok(typeof inviteToken === "string" && inviteToken.length > 0);

      // Connect anonymous guest controller via assist.join using invite token
      const guestWs = await connectWs(`${srv.wsBase}/ws/controller`);
      guestWs.send({
        v: 1,
        type: "assist.join",
        token: inviteToken,
        guestName: "Helper",
        requestedMode: "control",
      });
      const pending = await guestWs.waitFor(
        (m) => m.type === "assist.join.pending" || m.type === "assist.join.ok" || m.type === "room.joined",
        5000,
      );
      assert.ok(pending, `assist.join failed: ${JSON.stringify(guestWs.msgs)}`);
      if (pending.type === "assist.join.pending") {
        // Default policy requires host confirmation; fake agent accepts using assist.confirm.request fields
        const reqMsg = await agent.waitFor((m) => m.type === "assist.confirm.request", 4000);
        assert.ok(reqMsg, "agent should receive assist.confirm.request");
        agent.send({
          v: 1,
          type: "assist.confirm",
          roomId: reqMsg.roomId,
          deviceId: reqMsg.deviceId,
          guestId: reqMsg.guestId,
          requestId: reqMsg.requestId,
          approved: true,
          mode: "control",
        });
      }
      const roomJoined = pending.type === "room.joined"
        ? pending
        : await guestWs.waitFor((m) => m.type === "room.joined", 5000);
      assert.ok(roomJoined, `guest did not receive room.joined: ${JSON.stringify(guestWs.msgs)}`);
      const roomId = roomJoined.room.roomId;

      // Guest with canGuestInput can relay AUDIO_MIC_OPUS and E2EE_WRAPPED
      const binMark = agent.binFrames.length;
      guestWs.sendBin(makeRoomFrame(FrameType.AUDIO_MIC_OPUS, roomId));
      guestWs.sendBin(makeRoomFrame(FrameType.E2EE_WRAPPED, roomId));
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && agent.binFrames.length < binMark + 2) await sleep(20);
      assert.equal(agent.binFrames.length, binMark + 2, "assist guest with canGuestInput should relay AUDIO_MIC_OPUS and E2EE_WRAPPED");

      guestWs.close();
      agent.close();
    } finally {
      await srv.stop();
    }
  });
});

// ===========================================================================
// 3. Real agent E2E — viewOnly propagated via room.request
// ===========================================================================
describe("Real agent initializes session.viewOnly from room.request", () => {
  test("viewer-only room starts real agent in viewOnly=true and rejects mutating commands", async () => {
    const srv = await startServer();
    let agentChild: ChildProcess | null = null;
    let agentLogs = "";
    try {
      const ownerTok = await registerAndLogin(srv.base, "owner_agent");
      const viewerTok = await registerAndLogin(srv.base, "viewer_agent");

      agentChild = spawn(
        process.execPath,
        [
          AGENT_ENTRY,
          "--server", srv.wsBase,
          "--user", "owner_agent",
          "--pass", PW,
          "--name", "RealViewOnlyHost",
          "--capture", "synthetic",
          "--no-webrtc",
        ],
        { cwd: ROOT, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
      );
      agentChild.stdout?.on("data", (d) => (agentLogs += d.toString()));
      agentChild.stderr?.on("data", (d) => (agentLogs += d.toString()));

      // Wait for real agent device to appear online
      let deviceId = "";
      const devDeadline = Date.now() + 15_000;
      while (Date.now() < devDeadline) {
        const res = await reqJson(srv.base, "/api/devices", {
          headers: { authorization: `Bearer ${ownerTok}` },
        });
        const online = res.body?.devices?.find((d: { online?: boolean }) => d.online);
        if (online?.id) {
          deviceId = online.id;
          break;
        }
        await sleep(150);
      }
      assert.ok(deviceId, `real agent did not come online:\n${agentLogs.slice(-2000)}`);

      // Grant viewer share
      const grant = await reqJson(
        srv.base,
        `/api/devices/${deviceId}/shares`,
        post({ targetUser: "viewer_agent", role: "viewer" }, ownerTok),
      );
      assert.equal(grant.status, 200);

      // Viewer joins idle device -> agent receives room.request { viewOnly: true }
      const viewerWs = await connectController(srv.wsBase, viewerTok);
      viewerWs.send({ v: 1, type: "room.join", deviceId, quality: "hd" });
      const joined = await viewerWs.waitFor((m) => m.type === "room.joined", 8000);
      assert.ok(joined, `viewer did not join real agent:\n${agentLogs.slice(-1500)}`);
      const roomId = joined.room.roomId;

      // Owner joins existing viewer-only room and claims control to send a mutating
      // room.command.set through hub to agent — agent must still reject it because
      // session.viewOnly was initialized to true on room.request!
      const ownerWs = await connectController(srv.wsBase, ownerTok);
      ownerWs.send({ v: 1, type: "room.join", deviceId, joinExisting: true });
      assert.ok(await ownerWs.waitFor((m) => m.type === "room.joined", 5000));

      ownerWs.send({ v: 1, type: "room.control_mode", roomId, mode: "control" });
      const cm = await ownerWs.waitFor((m) => m.type === "room.control_mode" && m.mode === "control", 4000);
      assert.ok(cm, "owner should be able to claim control on empty seat");

      ownerWs.send({ v: 1, type: "room.command", roomId, command: { kind: "mute", on: true } });
      const ack = await ownerWs.waitFor((m) => m.type === "room.command.ack", 5000);
      assert.ok(ack, `expected room.command.ack from real agent:\n${agentLogs.slice(-1500)}`);
      assert.equal(ack.applied, false, "real agent must reject mutating command when session.viewOnly was initialized to true");

      ownerWs.close();
      viewerWs.close();
    } finally {
      if (agentChild && agentChild.exitCode === null) {
        agentChild.kill("SIGTERM");
        await Promise.race([new Promise((r) => agentChild!.once("exit", r)), sleep(4000)]);
        if (agentChild.exitCode === null) try { agentChild.kill("SIGKILL"); } catch {}
      }
      await srv.stop();
    }
  });
});
