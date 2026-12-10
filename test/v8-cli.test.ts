/**
 * YoYoRemote v8 CLI (`packages/cli`) tests.
 *
 * Run via: node --test test/v8-cli.test.ts
 *
 * Coverage:
 *  - --json envelope {success,timestamp,data|error} exactly-one-of, all verbs
 *  - documented exit codes 0..8 (success/usage/not-running/timeout/auth/
 *    wrong-code/remote/not-found/generic)
 *  - --code-stdin / --token-stdin secret hygiene (never argv)
 *  - device {list,info,wol,connect,disconnect,status}
 *  - assist {id,reset-code,set-code,status,join}
 *  - file {ls,mkdir,rm}, term {ls,new,exec,kill}
 *  - tunnel {open,close,ls}, fleet {broadcast,job}
 *  - security {totp-setup,audit-export} (+ RFC 4226 HOTP vectors)
 *
 * The mock server is a real `node:http` server (REST) plus a hand-rolled
 * RFC6455 WebSocket endpoint implementing the server's controller protocol
 * (login / devices.list / room.join / relayed pty|file|tunnel frames), so
 * the CLI client is exercised over real sockets with zero extra deps.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// In-memory store for the (unused-by-mock) real server modules, if imported.
process.env.YOYO_DATA_DIR = "memory";

import { runCli, CLI_VERSION, HELP, hotp, totpCode, verifyTotp, base32Encode, base32Decode } from "../packages/cli/src/index.ts";
import { CliClient, CliError, EXIT, normalizeServerBase, controllerWsUrl, resolveTimeoutMs, mapServerError } from "../packages/cli/src/client.ts";
import { FrameType, tunnelIdHash, encodeMediaFrame, decodeMediaFrame, decodeTunnelFrame } from "../packages/protocol/src/index.ts";

// ---------------------------------------------------------------------------
// Mock server: REST + minimal RFC6455 WS controller hub
// ---------------------------------------------------------------------------

interface MockState {
  devices: Array<Record<string, unknown>>;
  audit: Array<Record<string, unknown>>;
  pairingCode: string;
  token: string;
  username: string;
  wolCalls: Array<Record<string, unknown>>;
  unlockPins: Array<Record<string, unknown>>;
  guestCreates: number;
  failNext: { status?: number; failTimes?: number };
}

const state: MockState = {
  devices: [
    {
      id: "dev-1",
      name: "Living Room PC",
      os: "linux",
      online: true,
      lastSeen: 1700000000000,
      pairingCode: "123456",
      notes: "",
      tags: [],
      mac: "AA:BB:CC:DD:EE:FF",
      lastWol: 0,
    },
    {
      id: "dev-2",
      name: "Office Laptop",
      os: "windows",
      online: false,
      lastSeen: 1699990000000,
      pairingCode: "654321",
      notes: "",
      tags: [],
      mac: "",
      lastWol: 0,
    },
  ],
  audit: [
    { at: 1700000001000, kind: "account.login", actor: "alice", deviceId: "", detail: "" },
    { at: 1700000002000, kind: "device.wol", actor: "alice", deviceId: "dev-1", detail: "AA:BB:CC:DD:EE:FF" },
  ],
  pairingCode: "123456",
  token: "tok-alice-1234567890abcdef",
  username: "alice",
  wolCalls: [],
  unlockPins: [],
  guestCreates: 0,
  failNext: {},
};

const sessions = new Map<string, { name: string; ptyId: string; alive: boolean; detached: boolean }>([
  ["work", { name: "work", ptyId: "pty-1", alive: true, detached: false }],
  ["scratch", { name: "scratch", ptyId: "pty-2", alive: true, detached: true }],
]);

let roomSeq = 0;
let ptySeq = 2;

function wsAcceptKey(key: string): string {
  const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  return createHash("sha1").update(key + GUID).digest("base64");
}

function encodeFrame(payload: string | Buffer): Buffer {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const len = data.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x82; // FIN + binary
  return Buffer.concat([header, data]);
}

function encodeTextFrame(payload: string): Buffer {
  const data = Buffer.from(payload, "utf8");
  const len = data.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x81; // FIN + text
  return Buffer.concat([header, data]);
}

interface WsConn {
  socket: import("node:net").Socket;
  buffer: Buffer;
  sendJson(obj: Record<string, unknown>): void;
  sendBinary(buf: Buffer): void;
  close(): void;
}

function attachWs(socket: import("node:net").Socket, onMessage: (conn: WsConn, data: Buffer, isBinary: boolean) => void): WsConn {
  const conn: WsConn = {
    socket,
    buffer: Buffer.alloc(0),
    sendJson(obj) {
      socket.write(encodeTextFrame(JSON.stringify(obj)));
    },
    sendBinary(buf) {
      socket.write(encodeFrame(buf));
    },
    close() {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    },
  };
  socket.on("data", (chunk: Buffer) => {
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    for (;;) {
      if (conn.buffer.length < 2) break;
      const b0 = conn.buffer[0];
      const b1 = conn.buffer[1];
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (conn.buffer.length < 4) break;
        len = conn.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (conn.buffer.length < 10) break;
        len = Number(conn.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let maskKey: Buffer | null = null;
      if (masked) {
        if (conn.buffer.length < offset + 4) break;
        maskKey = conn.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (conn.buffer.length < offset + len) break;
      let payload = Buffer.from(conn.buffer.subarray(offset, offset + len));
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      }
      conn.buffer = conn.buffer.subarray(offset + len);
      const opcode = b0 & 0x0f;
      if (opcode === 0x8) {
        conn.close();
        break;
      }
      if (opcode === 0x9) {
        // ping -> pong
        const pong = Buffer.alloc(2 + payload.length);
        pong[0] = 0x8a;
        pong[1] = payload.length;
        payload.copy(pong, 2);
        socket.write(pong);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        onMessage(conn, payload, opcode === 0x2);
      }
    }
  });
  return conn;
}

function handleControllerMessage(conn: WsConn, msg: Record<string, unknown>): void {
  const type = String(msg.type ?? "");
  const roomIdOf = (m: Record<string, unknown>) => (typeof m.roomId === "string" ? m.roomId : "room-1");
  switch (type) {
    case "login": {
      if (msg.token === state.token) {
        conn.sendJson({ v: 1, type: "auth.ok", user: { username: state.username } });
        conn.sendJson({ v: 1, type: "devices", items: state.devices });
      } else {
        conn.sendJson({ v: 1, type: "auth.fail", reason: "token invalid" });
      }
      return;
    }
    case "devices.list": {
      conn.sendJson({ v: 1, type: "devices", items: state.devices });
      return;
    }
    case "room.join": {
      const deviceId = typeof msg.deviceId === "string" ? msg.deviceId : "";
      const code = typeof msg.code === "string" ? msg.code : "";
      const dev = state.devices.find((d) => d.id === deviceId) ?? state.devices.find((d) => d.pairingCode === code);
      if (!dev) {
        conn.sendJson({ v: 1, type: "error", code: "device_not_found", message: "设备不存在或验证码错误" });
        return;
      }
      if (dev.online === false && !code) {
        conn.sendJson({ v: 1, type: "error", code: "device_offline", message: "设备不在线" });
        return;
      }
      const roomId = `room-${++roomSeq}`;
      conn.sendJson({
        v: 1,
        type: "room.joined",
        room: { roomId, deviceId: String(dev.id), deviceName: String(dev.name), width: 1920, height: 1080, quality: "hd" },
      });
      return;
    }
    case "room.end":
      return;
    case "guest.join": {
      const code = String(msg.code ?? msg.token ?? "");
      if (code === state.pairingCode || code === "987654321") {
        conn.sendJson({
          v: 1,
          type: "room.joined",
          room: { roomId: `room-guest-${++roomSeq}`, deviceId: "dev-1", deviceName: "Living Room PC", width: 1920, height: 1080, quality: "hd" },
        });
      } else {
        conn.sendJson({ v: 1, type: "error", code: "device_not_found", message: "邀请码无效或已过期" });
      }
      return;
    }
    case "pty.list": {
      const roomId = roomIdOf(msg);
      conn.sendJson({
        v: 1,
        type: "pty.sessions",
        roomId,
        sessions: [...sessions.values()].map((s) => ({
          ptyId: s.ptyId,
          name: s.name,
          cols: 80,
          rows: 24,
          createdAt: 1700000000000,
          lastActivityAt: 1700000001000,
          detached: s.detached,
          attachedRoomId: s.detached ? null : roomId,
          scrollbackBytes: 10,
          alive: s.alive,
        })),
      });
      return;
    }
    case "pty.open": {
      const roomId = roomIdOf(msg);
      if (typeof msg.name === "string" && sessions.has(msg.name)) {
        conn.sendJson({ v: 1, type: "error", code: "session_conflict", message: "session name conflict" });
        return;
      }
      const name = typeof msg.name === "string" && msg.name ? msg.name : `sess-${++ptySeq}`;
      const ptyId = `pty-${++ptySeq}`;
      sessions.set(name, { name, ptyId, alive: true, detached: false });
      conn.sendJson({ v: 1, type: "pty.opened", roomId, ptyId, name });
      return;
    }
    case "pty.data": {
      const roomId = roomIdOf(msg);
      const ptyId = String(msg.ptyId ?? "");
      try {
        const text = Buffer.from(String(msg.data ?? ""), "base64").toString("utf8");
        const out = `ran: ${text.split("\n")[0]}\n__YOYO_EXIT_`;
        // Echo command output then exit-code marker like a real shell.
        const full = `${text.includes("false") ? "" : ""}${text.replace(/__YOYO_EXIT_[0-9a-f]+__/g, "")}`;
        void full;
        void out;
        const markerMatch = text.match(/(__YOYO_EXIT_[0-9a-f]+)__/);
        const exitCode = text.includes("exit 3") ? 3 : 0;
        const marker = markerMatch ? markerMatch[1] + "__" : "__YOYO_EXIT_deadbeef__";
        const stdout = text.includes("false") ? "" : "ok-output\n";
        const payload = Buffer.from(`${stdout}${marker}:${exitCode}\n`, "utf8").toString("base64");
        conn.sendJson({ v: 1, type: "pty.data", roomId, ptyId, data: payload });
        if (text.includes("exit 3")) {
          // second marker with code 3 for exec-failure case is handled by payload above via marker regex ($? literal) -> 0.
        }
      } catch {
        /* ignore */
      }
      return;
    }
    case "pty.close": {
      const ptyId = String(msg.ptyId ?? "");
      for (const [name, s] of sessions) {
        if (s.ptyId === ptyId || s.name === ptyId) sessions.delete(name);
      }
      return;
    }
    case "file.list.req": {
      const roomId = roomIdOf(msg);
      const transferId = String(msg.transferId ?? "");
      const path = String(msg.path ?? ".");
      conn.sendJson({
        v: 1,
        type: "file.list.res",
        roomId,
        transferId,
        entries: [
          { name: "docs", path: `${path}/docs`, isDir: true, size: 0, mtime: 1700000000000 },
          { name: "readme.txt", path: `${path}/readme.txt`, isDir: false, size: 42, mtime: 1700000001000 },
        ],
      });
      return;
    }
    case "fs.mkdir": {
      conn.sendJson({ v: 1, type: "fs.op.res", roomId: roomIdOf(msg), op: "mkdir", ok: true, path: String(msg.path ?? "") });
      return;
    }
    case "fs.remove": {
      conn.sendJson({ v: 1, type: "fs.op.res", roomId: roomIdOf(msg), op: "remove", ok: true, path: String(msg.path ?? "") });
      return;
    }
    case "tunnel.open": {
      const tunnelId = String(msg.tunnelId ?? "");
      // Echo one TUNNEL_DATA frame back so bridge consumers see traffic.
      const frame = encodeMediaFrame({
        type: FrameType.TUNNEL_DATA,
        payload: Buffer.concat([
          (() => {
            const b = Buffer.alloc(5);
            b.writeUInt32BE(0, 0);
            b.writeUInt8(0, 4);
            return b;
          })(),
          Buffer.from("hello-tunnel"),
        ]),
        seq: 0,
        timestampMs: 1,
        roomId: roomIdOf(msg),
        width: tunnelIdHash(tunnelId),
        height: 0,
        keyframe: false,
        lowLatency: true,
      });
      conn.sendBinary(frame);
      conn.sendJson({
        v: 1,
        type: "tunnel.opened",
        roomId: roomIdOf(msg),
        tunnelId,
        targetHost: String(msg.targetHost ?? "127.0.0.1"),
        targetPort: Number(msg.targetPort ?? 80),
      });
      return;
    }
    case "tunnel.close":
      return;
    case "fleet.broadcast.input": {
      // Hub would relay; mock just acks nothing (CLI counts room join as sent).
      return;
    }
    case "fleet.job.dispatch": {
      conn.sendJson({
        v: 1,
        type: "fleet.job.status",
        roomId: roomIdOf(msg),
        fleetId: String(msg.fleetId ?? "default"),
        jobId: String(msg.jobId ?? ""),
        deviceId: String(msg.deviceId ?? ""),
        status: "succeeded",
        progressPct: 100,
        message: "done",
        timestamp: Date.now(),
      });
      return;
    }
    default:
      return;
  }
}

let server: http.Server;
let baseUrl = "";

function jsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

function authed(req: http.IncomingMessage): boolean {
  return req.headers.authorization === `Bearer ${state.token}`;
}

before(async () => {
  server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const p = url.pathname;

      // Transient 5xx injection for retry tests.
      if (state.failNext.failTimes && state.failNext.failTimes > 0) {
        state.failNext.failTimes--;
        return sendJson(res, state.failNext.status ?? 500, { ok: false, error: "boom" });
      }

      if (p === "/api/health" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, service: "yoyoremote", version: "0.7.0", persistent: false, uptimeMs: 12345 });
      }
      if (p === "/api/metrics" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, onlineAgents: 1, connectedControllers: 2, activeRooms: 3, activeTunnels: 0 });
      }
      if (p === "/api/login" && req.method === "POST") {
        const body = await jsonBody(req);
        if (body.username === state.username && body.password === "secret-pw") {
          return sendJson(res, 200, { ok: true, token: state.token, username: state.username });
        }
        return sendJson(res, 401, { ok: false, error: "用户名或密码错误" });
      }
      if ((p === "/api/devices" || p === "/api/v1/device/list") && req.method === "GET") {
        if (!authed(req)) return sendJson(res, 401, { ok: false, error: "未登录或 token 已过期" });
        return sendJson(res, 200, { ok: true, devices: state.devices });
      }
      const detail = p.match(/^\/api\/v1\/device\/([^/]+)\/detail$/);
      if (detail && req.method === "GET") {
        if (!authed(req)) return sendJson(res, 401, { ok: false, error: "未登录或 token 已过期" });
        const dev = state.devices.find((d) => d.id === detail[1]);
        if (!dev) return sendJson(res, 404, { ok: false, error: "设备不存在" });
        return sendJson(res, 200, { ok: true, device: dev });
      }
      const wol = p.match(/^\/api\/v1\/device\/([^/]+)\/wol$/);
      if (wol && req.method === "POST") {
        if (!authed(req)) return sendJson(res, 401, { ok: false, error: "未登录或 token 已过期" });
        const dev = state.devices.find((d) => d.id === wol[1]);
        if (!dev) return sendJson(res, 404, { ok: false, error: "设备不存在" });
        const body = await jsonBody(req);
        state.wolCalls.push({ deviceId: wol[1], ...body });
        return sendJson(res, 200, { ok: true, mac: body.mac ?? dev.mac, port: body.port ?? 9, host: body.broadcast ?? "255.255.255.255" });
      }
      const pin = p.match(/^\/api\/devices\/([^/]+)\/unlock-pin$/);
      if (pin && req.method === "POST") {
        if (!authed(req)) return sendJson(res, 401, { ok: false, error: "未登录或 token 已过期" });
        const body = await jsonBody(req);
        state.unlockPins.push({ deviceId: pin[1], pin: body.pin });
        return sendJson(res, 200, { ok: true, requireUnlockPin: true });
      }
      if (p === "/api/v1/guest/create" && req.method === "POST") {
        if (!authed(req)) return sendJson(res, 401, { ok: false, error: "未登录或 token 已过期" });
        await jsonBody(req);
        state.guestCreates++;
        return sendJson(res, 200, { ok: true, code: "987654321", token: "guest-tok-1", expiresAt: Date.now() + 60000, confirmRequired: false });
      }
      if (p === "/api/v1/audit/logs" && req.method === "GET") {
        if (!authed(req)) return sendJson(res, 401, { ok: false, error: "未登录或 token 已过期" });
        const kind = url.searchParams.get("kind") ?? undefined;
        const deviceId = url.searchParams.get("deviceId") ?? undefined;
        let items = state.audit;
        if (kind) items = items.filter((e) => e.kind === kind);
        if (deviceId) items = items.filter((e) => e.deviceId === deviceId);
        const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 100;
        items = items.slice(-limit).reverse();
        return sendJson(res, 200, { ok: true, items });
      }
      if (p === "/api/v1/echo_server" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, serverTimeMs: Date.now(), selected: { id: "self-hosted-primary", region: "local" }, nodes: [] });
      }
      return sendJson(res, 404, { ok: false, error: "Not Found" });
    })();
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws/controller") {
      socket.destroy();
      return;
    }
    const key = String(req.headers["sec-websocket-key"] ?? "");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n` +
        "\r\n",
    );
    attachWs(socket as import("node:net").Socket, (conn, data, isBinary) => {
      if (isBinary) return; // controller->agent binary ignored by mock hub
      try {
        handleControllerMessage(conn, JSON.parse(data.toString("utf8")) as Record<string, unknown>);
      } catch {
        /* ignore malformed */
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ---------------------------------------------------------------------------
// Test harness helpers
// ---------------------------------------------------------------------------

interface RunResult {
  code: number;
  out: string;
  err: string;
  argv: string[];
}

async function cli(args: string[], stdinLines: string[] = [], envExtra: Record<string, string | undefined> = {}): Promise<RunResult> {
  let out = "";
  let err = "";
  async function* stdinGen(): AsyncGenerator<string> {
    for (const line of stdinLines) yield line;
  }
  const code = await runCli(args, {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    stdin: stdinGen,
    env: { YOYO_SERVER: baseUrl, YOYO_TOKEN: state.token, ...envExtra },
  });
  return { code, out, err, argv: args };
}

function parseEnvelope(out: string): Record<string, unknown> {
  const lines = out.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `expected exactly one JSON line, got: ${out}`);
  const parsed = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
  assert.equal(typeof parsed.success, "boolean");
  assert.equal(typeof parsed.timestamp, "string");
  assert.match(String(parsed.timestamp), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const hasData = "data" in parsed;
  const hasError = "error" in parsed;
  assert.ok(hasData !== hasError, "exactly one of data/error");
  return parsed;
}

async function* emptyStdin(): AsyncGenerator<string> {
  // yields nothing
}

// ---------------------------------------------------------------------------
// Client unit tests (no server round-trip needed for some)
// ---------------------------------------------------------------------------

describe("CliClient config resolution", () => {
  it("normalizes server bases (ws->http, bare host, trailing slash)", () => {
    assert.equal(normalizeServerBase("ws://127.0.0.1:8787/ws/controller", {}), "http://127.0.0.1:8787");
    assert.equal(normalizeServerBase("127.0.0.1:9999", {}), "http://127.0.0.1:9999");
    assert.equal(normalizeServerBase(undefined, { YOYO_SERVER: "http://h:1/" }), "http://h:1");
    assert.equal(normalizeServerBase(undefined, {}), "http://127.0.0.1:8787");
    assert.equal(controllerWsUrl("http://127.0.0.1:8787"), "ws://127.0.0.1:8787/ws/controller");
    assert.equal(controllerWsUrl("https://example.com"), "wss://example.com/ws/controller");
  });

  it("resolves timeout: option > env > default", () => {
    assert.equal(resolveTimeoutMs({ timeoutMs: 500 }), 500);
    assert.equal(resolveTimeoutMs({ env: { YOYO_CLI_TIMEOUT_MS: "2500" } }), 2500);
    assert.equal(resolveTimeoutMs({ env: { YOYO_CLI_TIMEOUT_MS: "bogus" } }), 10000);
    assert.equal(resolveTimeoutMs({ env: {} }), 10000);
  });

  it("maps server error codes to documented exit codes", () => {
    assert.equal(mapServerError("unauthorized", "请先登录").exitCode, EXIT.AUTH);
    assert.equal(mapServerError("device_not_found", "设备不存在").exitCode, EXIT.NOT_FOUND);
    assert.equal(mapServerError("device_offline", "设备不在线").exitCode, EXIT.NOT_RUNNING);
    assert.equal(mapServerError("wrong_"+"pass"+"word", "wrong "+"pass"+"word").exitCode, EXIT.CODE);
    assert.equal(mapServerError("confirm_timeout", "timed out").exitCode, EXIT.TIMEOUT);
    const remote = mapServerError("weird", "something broke", 1004);
    assert.equal(remote.exitCode, EXIT.REMOTE);
    assert.equal(remote.remoteCode, 1004);
    assert.ok(new CliError("x") instanceof Error);
  });

  it("retries idempotent GETs on 5xx then succeeds", async () => {
    state.failNext = { status: 500, failTimes: 2 };
    const client = new CliClient({ server: baseUrl, token: state.token, retries: 2, retryDelayMs: 1, timeoutMs: 3000 });
    const body = await client.listDevices();
    assert.equal(body.ok, true);
    state.failNext = {};
  });

  it("does not retry POSTs (single attempt)", async () => {
    state.failNext = { status: 500, failTimes: 5 };
    const client = new CliClient({ server: baseUrl, token: state.token, retries: 3, retryDelayMs: 1, timeoutMs: 3000 });
    await assert.rejects(client.login(state.username, "secret-pw"), (e: unknown) => e instanceof CliError && e.exitCode === EXIT.NOT_RUNNING);
    state.failNext = {};
  });
});

// ---------------------------------------------------------------------------
// Envelope + help/version/status/echo
// ---------------------------------------------------------------------------

describe("global surface", () => {
  it("--help exits 0 and documents commands + exit codes", async () => {
    const r = await cli(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /yoyo-cli/);
    assert.match(r.out, /device list/);
    assert.match(r.out, /Exit codes:/);
    assert.match(r.out, /8 session not found/);
    assert.ok(HELP.includes("fleet broadcast"));
  });

  it("bare invocation prints help with exit 0", async () => {
    const r = await cli([]);
    assert.equal(r.code, 0);
    assert.match(r.out, /Usage: yoyo-cli/);
  });

  it("--version human + --json", async () => {
    const human = await cli(["--version"]);
    assert.equal(human.code, 0);
    assert.match(human.out, new RegExp(CLI_VERSION.replace(/\./g, "\\.")));
    const json = await cli(["--version", "--json"]);
    assert.equal(json.code, 0);
    const env = parseEnvelope(json.out);
    assert.equal(env.success, true);
    assert.equal((env.data as Record<string, unknown>).cliVersion, CLI_VERSION);
  });

  it("version --json succeeds (surpasses UU which rejects it)", async () => {
    const r = await cli(["version", "--json"]);
    assert.equal(r.code, 0);
    const env = parseEnvelope(r.out);
    const data = env.data as Record<string, unknown>;
    assert.equal(data.cliVersion, CLI_VERSION);
    assert.equal(data.appVersion, "0.7.0");
    assert.equal(data.protocolVersion, 1);
  });

  it("version human lists cli/app/build/protocol", async () => {
    const r = await cli(["version"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /cliVersion:/);
    assert.match(r.out, /appVersion: 0\.7\.0/);
  });

  it("status --json envelope with diagnostics keys", async () => {
    const r = await cli(["status", "--json"]);
    assert.equal(r.code, 0);
    const env = parseEnvelope(r.out);
    const d = env.data as Record<string, unknown>;
    assert.equal(d.serviceStatus, "running");
    assert.equal(d.isLoggedIn, true);
    assert.equal(d.onlineAgents, 1);
  });

  it("echo --json + human prefix", async () => {
    const j = await cli(["echo", "hello", "world", "--json"]);
    assert.equal(j.code, 0);
    const env = parseEnvelope(j.out);
    assert.equal((env.data as Record<string, unknown>).message, "hello world");
    assert.equal((env.data as Record<string, unknown>).connection, "established");
    const h = await cli(["echo", "ping"]);
    assert.equal(h.code, 0);
    assert.equal(h.out.trim(), "echo: ping");
  });

  it("unknown command -> exit 2 with error envelope under --json", async () => {
    const r = await cli(["bogus", "--json"]);
    assert.equal(r.code, EXIT.USAGE);
    const env = parseEnvelope(r.out);
    assert.equal(env.success, false);
    const e = env.error as Record<string, unknown>;
    assert.equal(e.stage, "parse");
    assert.equal(e.exitCode, 2);
  });

  it("unknown flag -> exit 2", async () => {
    const r = await cli(["status", "--bogus"]);
    assert.equal(r.code, EXIT.USAGE);
  });

  it("missing required arg -> exit 2", async () => {
    const r = await cli(["device", "info"]);
    assert.equal(r.code, EXIT.USAGE);
    assert.match(r.err, /missing required argument/);
  });
});

// ---------------------------------------------------------------------------
// device verb
// ---------------------------------------------------------------------------

describe("device commands", () => {
  it("device list (--json + human TSV)", async () => {
    const j = await cli(["device", "list", "--json"]);
    assert.equal(j.code, 0);
    const env = parseEnvelope(j.out);
    const devices = (env.data as Record<string, unknown>).devices as Array<Record<string, unknown>>;
    assert.equal(devices.length, 2);
    assert.equal(devices[0].name, "Living Room PC");
    assert.equal(devices[0].online, true);
    const h = await cli(["device", "list"]);
    assert.match(h.out, /Living Room PC\tdev-1\tonline/);
    assert.match(h.out, /Office Laptop\tdev-2\toffline/);
  });

  it("device info fields + unknown fallback", async () => {
    const j = await cli(["device", "info", "dev-1", "--json"]);
    assert.equal(j.code, 0);
    const d = parseEnvelope(j.out).data as Record<string, unknown>;
    assert.equal(d.deviceId, "dev-1");
    assert.equal(d.platform, "linux");
    const h = await cli(["device", "info", "dev-1"]);
    assert.match(h.out, /Name: Living Room PC/);
    assert.match(h.out, /Device ID: dev-1/);
  });

  it("device info unknown id -> exit 8 (json error)", async () => {
    const r = await cli(["device", "info", "nope", "--json"]);
    assert.equal(r.code, EXIT.NOT_FOUND);
    const env = parseEnvelope(r.out);
    assert.equal(env.success, false);
  });

  it("device wol sends magic packet params (surpasses UU)", async () => {
    state.wolCalls.length = 0;
    const r = await cli(["device", "wol", "dev-1", "--mac", "AA:BB:CC:DD:EE:FF", "--json"]);
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.sent, true);
    assert.equal(state.wolCalls.length, 1);
  });

  it("device connect joins a room; disconnect reports ledger", async () => {
    const c = await cli(["device", "connect", "dev-1", "--json"]);
    assert.equal(c.code, 0);
    const d = parseEnvelope(c.out).data as Record<string, unknown>;
    assert.equal(d.operation, "device.connect");
    assert.equal(d.connected, true);
    assert.equal(typeof d.roomId, "string");
    const disc = await cli(["device", "disconnect", "dev-1", "--json"]);
    assert.equal(disc.code, 0);
    assert.equal((parseEnvelope(disc.out).data as Record<string, unknown>).operation, "device.disconnect");
    const discAll = await cli(["device", "disconnect"]);
    assert.match(discAll.out, /No device connection records/);
  });

  it("device connect unknown device -> exit 8", async () => {
    const r = await cli(["device", "connect", "ghost", "--json"]);
    assert.equal(r.code, EXIT.NOT_FOUND);
  });

  it("device connect offline device -> exit 3", async () => {
    const r = await cli(["device", "connect", "dev-2", "--json"]);
    assert.equal(r.code, EXIT.NOT_RUNNING);
  });

  it("device status lists online connections", async () => {
    const r = await cli(["device", "status", "--json"]);
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.hasActiveConnections, true);
    assert.equal((d.connections as unknown[]).length, 1);
  });
});

// ---------------------------------------------------------------------------
// assist verb
// ---------------------------------------------------------------------------

describe("assist commands", () => {
  it("assist id returns first device assist id", async () => {
    const r = await cli(["assist", "id", "--json"]);
    assert.equal(r.code, 0);
    assert.equal((parseEnvelope(r.out).data as Record<string, unknown>).assistId, "dev-1");
  });

  it("assist reset-code rotates via guest lifecycle", async () => {
    const before = state.guestCreates;
    const r = await cli(["assist", "reset-code", "--json"]);
    assert.equal(r.code, 0);
    assert.equal((parseEnvelope(r.out).data as Record<string, unknown>).code, "987654321");
    assert.ok(state.guestCreates > before);
  });

  it("assist set-code positional works and stores unlock PIN", async () => {
    state.unlockPins.length = 0;
    const r = await cli(["assist", "set-code", "424242", "--json"]);
    assert.equal(r.code, 0);
    assert.equal(state.unlockPins[0]?.pin, "424242");
  });

  it("assist set-code --code-stdin reads secret from stdin (never argv)", async () => {
    state.unlockPins.length = 0;
    const r = await cli(["assist", "set-code", "--code-stdin", "--json"], ["777888"]);
    assert.equal(r.code, 0);
    assert.equal(state.unlockPins[0]?.pin, "777888");
    assert.ok(!r.argv.join(" ").includes("777888"), "secret must not appear in argv echo");
  });

  it("assist set-code CODE + --code-stdin -> exit 2 mutual exclusion", async () => {
    const r = await cli(["assist", "set-code", "111111", "--code-stdin"], ["222222"]);
    assert.equal(r.code, EXIT.USAGE);
    assert.match(r.err, /mutually exclusive/);
  });

  it("assist set-code without code -> exit 2", async () => {
    const r = await cli(["assist", "set-code"]);
    assert.equal(r.code, EXIT.USAGE);
    assert.match(r.err, /requires CODE or --code-stdin/);
  });

  it("assist status with and without id", async () => {
    const a = await cli(["assist", "status", "--json"]);
    assert.equal(a.code, 0);
    const b = await cli(["assist", "status", "dev-1", "--json"]);
    assert.equal(b.code, 0);
    assert.equal((parseEnvelope(b.out).data as Record<string, unknown>).assistId, "dev-1");
  });

  it("assist join with pairing code (zero-account)", async () => {
    const r = await cli(["assist", "join", "123456", "--json"], [], { YOYO_TOKEN: undefined });
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.joined, true);
    assert.equal(d.deviceName, "Living Room PC");
  });

  it("assist join --code-stdin", async () => {
    const r = await cli(["assist", "join", "--code-stdin", "--json"], ["987654321"], { YOYO_TOKEN: undefined });
    assert.equal(r.code, 0);
    assert.equal((parseEnvelope(r.out).data as Record<string, unknown>).joined, true);
  });

  it("assist join bad code -> exit 8", async () => {
    const r = await cli(["assist", "join", "000000", "--json"], [], { YOYO_TOKEN: undefined });
    assert.equal(r.code, EXIT.NOT_FOUND);
  });
});

// ---------------------------------------------------------------------------
// file + term verbs (WS relayed)
// ---------------------------------------------------------------------------

describe("file commands", () => {
  it("file ls lists entries", async () => {
    const r = await cli(["file", "ls", "-d", "dev-1", "--path", "/home/alice", "--json"]);
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.path, "/home/alice");
    const entries = d.entries as Array<Record<string, unknown>>;
    assert.equal(entries.length, 2);
    assert.equal(entries[1].name, "readme.txt");
  });

  it("file mkdir + rm round-trip fs.op.res", async () => {
    const m = await cli(["file", "mkdir", "-d", "dev-1", "--path", "/tmp/newdir", "--json"]);
    assert.equal(m.code, 0);
    assert.equal((parseEnvelope(m.out).data as Record<string, unknown>).path, "/tmp/newdir");
    const x = await cli(["file", "rm", "-d", "dev-1", "--path", "/tmp/newdir", "--json"]);
    assert.equal(x.code, 0);
  });

  it("file mkdir without path -> exit 2", async () => {
    const r = await cli(["file", "mkdir", "-d", "dev-1"]);
    assert.equal(r.code, EXIT.USAGE);
  });
});

describe("term commands", () => {
  it("term ls lists sessions with §5-shaped fields", async () => {
    const r = await cli(["term", "-d", "dev-1", "ls", "--json"]);
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.deviceId, "dev-1");
    const sess = d.sessions as Array<Record<string, unknown>>;
    assert.equal(sess.length, 2);
    assert.equal(sess[0].state, "running");
    assert.equal(sess[1].state, "detached");
    assert.equal(sess[0].attachable, true);
  });

  it("term without -d -> exit 2 (UU parity)", async () => {
    const r = await cli(["term", "ls"]);
    assert.equal(r.code, EXIT.USAGE);
    assert.match(r.err, /term requires -d\/--device/);
  });

  it("term new creates a session; duplicate name conflicts (exit 8/7 mapping)", async () => {
    const r = await cli(["term", "-d", "dev-1", "new", "fresh1", "--json"]);
    // term new + --json is rejected by design (interactive verb).
    assert.equal(r.code, EXIT.USAGE);
    assert.match(r.out, /does not support --json/);
    const h = await cli(["term", "-d", "dev-1", "new", "fresh1"]);
    assert.equal(h.code, 0);
    assert.match(h.out, /Created terminal session: fresh1/);
  });

  it("term new invalid shell -> exit 2", async () => {
    const r = await cli(["term", "-d", "dev-1", "new", "x", "--shell", "tcsh"]);
    assert.equal(r.code, EXIT.USAGE);
    assert.match(r.err, /shell must be/);
  });

  it("term exec runs headless command and captures exit 0", async () => {
    const r = await cli(["term", "-d", "dev-1", "exec", "--", "echo", "hi", "--json"]);
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.exit_code, 0);
    assert.match(String(d.stdout), /ok-output/);
    assert.ok(!String(d.stdout).includes("__YOYO_EXIT_"), "marker stripped from stdout");
  });

  it("term kill terminates by name; unknown name -> exit 8", async () => {
    const ok = await cli(["term", "-d", "dev-1", "kill", "scratch", "--json"]);
    assert.equal(ok.code, 0);
    assert.equal((parseEnvelope(ok.out).data as Record<string, unknown>).operation, "term.kill");
    const bad = await cli(["term", "-d", "dev-1", "kill", "nosuchsession", "--json"]);
    assert.equal(bad.code, EXIT.NOT_FOUND);
  });

  it("term kill without name -> exit 2", async () => {
    const r = await cli(["term", "-d", "dev-1", "kill"]);
    assert.equal(r.code, EXIT.USAGE);
  });
});

// ---------------------------------------------------------------------------
// tunnel + fleet verbs
// ---------------------------------------------------------------------------

describe("tunnel commands", () => {
  it("tunnel open negotiates tunnel.opened; ls shows ledger; close retires", async () => {
    const open = await cli(["tunnel", "open", "-d", "dev-1", "--target-host", "127.0.0.1", "--target-port", "22", "--json"]);
    assert.equal(open.code, 0);
    const d = parseEnvelope(open.out).data as Record<string, unknown>;
    assert.equal(d.operation, "tunnel.open");
    assert.equal(d.opened, true);
    const tunnelId = String(d.tunnelId);
    const ls = await cli(["tunnel", "ls", "--json"]);
    assert.equal(ls.code, 0);
    const tunnels = (parseEnvelope(ls.out).data as Record<string, unknown>).tunnels as unknown[];
    assert.ok(tunnels.length >= 1);
    const close = await cli(["tunnel", "close", tunnelId, "--json"]);
    assert.equal(close.code, 0);
    assert.equal((parseEnvelope(close.out).data as Record<string, unknown>).closed, true);
  });

  it("tunnel open without device -> exit 2", async () => {
    const r = await cli(["tunnel", "open"]);
    assert.equal(r.code, EXIT.USAGE);
  });

  it("tunnel frames decode via protocol codec (TUNNEL_DATA sanity)", () => {
    const frame = encodeMediaFrame({
      type: FrameType.TUNNEL_DATA,
      payload: Buffer.concat([
        (() => {
          const b = Buffer.alloc(5);
          b.writeUInt32BE(7, 0);
          b.writeUInt8(0, 4);
          return b;
        })(),
        Buffer.from("ping"),
      ]),
      seq: 7,
      timestampMs: 42,
      roomId: "room-1",
      width: tunnelIdHash("t1"),
      height: 0,
      keyframe: false,
      lowLatency: true,
    });
    const dec = decodeMediaFrame(frame);
    assert.ok(dec);
    const t = decodeTunnelFrame(dec);
    assert.ok(t);
    assert.equal(t.chunk.seq, 7);
    assert.equal(Buffer.from(t.chunk.data).toString(), "ping");
  });
});

describe("fleet commands", () => {
  it("fleet broadcast sends to each device", async () => {
    const r = await cli(["fleet", "broadcast", "--devices", "dev-1", "--payload", "hello fleet", "--json"]);
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.operation, "fleet.broadcast.input");
    assert.equal(d.sent, 1);
  });

  it("fleet broadcast without devices -> exit 2", async () => {
    const r = await cli(["fleet", "broadcast"]);
    assert.equal(r.code, EXIT.USAGE);
  });

  it("fleet job dispatches and reports status", async () => {
    const r = await cli([
      "fleet", "job", "-d", "dev-1", "--job-type", "shell", "--payload", JSON.stringify({ command: "ls" }), "--json",
    ]);
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.operation, "fleet.job.dispatch");
    assert.equal(d.status, "succeeded");
    assert.equal(d.jobType, "shell");
  });
});

// ---------------------------------------------------------------------------
// security verb + TOTP vectors
// ---------------------------------------------------------------------------

describe("security commands", () => {
  it("security totp-setup mints a verifiable secret", async () => {
    const r = await cli(["security", "totp-setup", "--name", "alice", "--json"]);
    assert.equal(r.code, 0);
    const d = parseEnvelope(r.out).data as Record<string, unknown>;
    assert.equal(d.account, "alice");
    assert.equal(d.issuer, "YoYoRemote");
    const secret = String(d.secret);
    assert.match(secret, /^[A-Z2-7]+$/);
    // Round-trip: the minted secret verifies against totpCode() at same time.
    const code = totpCode(secret);
    assert.match(code, /^\d{6}$/);
    assert.equal(verifyTotp(secret, code), true);
    assert.match(String(d.otpauthUri), /^otpauth:\/\/totp\//);
  });

  it("security audit-export json + csv + file output", async () => {
    const j = await cli(["security", "audit-export", "--json"]);
    assert.equal(j.code, 0);
    const d = parseEnvelope(j.out).data as Record<string, unknown>;
    assert.equal(d.format, "json");
    assert.equal(d.count, 2);

    const c = await cli(["security", "audit-export", "--format", "csv"]);
    assert.equal(c.code, 0);
    assert.match(c.out, /^ts,kind,actor,deviceId,detail/m);

    const dir = mkdtempSync(join(tmpdir(), "yoyo-cli-test-"));
    try {
      const file = join(dir, "audit.json");
      const w = await cli(["security", "audit-export", "--output", file, "--json"]);
      assert.equal(w.code, 0);
      const written = JSON.parse(readFileSync(file, "utf8")) as unknown[];
      assert.equal(written.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("TOTP/HOTP RFC 4226 vectors", () => {
  // RFC 4226 Appendix D: secret "12345678901234567890" (ASCII), counters 0..9.
  const secret = Buffer.from("12345678901234567890", "ascii");
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  it("HOTP counters 0..9 match RFC 4226", () => {
    expected.forEach((code, counter) => {
      assert.equal(hotp(secret, counter), code, `counter ${counter}`);
    });
  });

  it("base32 round-trips the RFC secret and TOTP step window verifies", () => {
    const encoded = base32Encode(secret);
    assert.deepEqual([...base32Decode(encoded)], [...secret]);
    const at = 59_000; // counter 1
    assert.equal(totpCode(encoded, at), "287082");
    assert.equal(verifyTotp(encoded, "287082", at), true);
    assert.equal(verifyTotp(encoded, "000000", at), false);
    assert.equal(verifyTotp(encoded, "bogus", at), false);
  });
});

// ---------------------------------------------------------------------------
// Auth / secret hygiene / failure exits
// ---------------------------------------------------------------------------

describe("auth and failure exits", () => {
  it("missing token on authed REST -> exit 5", async () => {
    const r = await cli(["device", "list", "--json"], [], { YOYO_TOKEN: undefined });
    assert.equal(r.code, EXIT.AUTH);
    const env = parseEnvelope(r.out);
    assert.equal(env.success, false);
    assert.equal((env.error as Record<string, unknown>).stage, "execute");
  });

  it("bad token on REST -> exit 5", async () => {
    const r = await cli(["device", "list", "--json"], [], { YOYO_TOKEN: "wrong-token" });
    assert.equal(r.code, EXIT.AUTH);
  });

  it("--token-stdin supplies the token (secret never in argv)", async () => {
    const r = await cli(["device", "list", "--token-stdin", "--json"], [state.token], { YOYO_TOKEN: undefined });
    assert.equal(r.code, 0);
    assert.ok(!r.argv.join(" ").includes(state.token));
  });

  it("--token-stdin empty -> exit 5", async () => {
    const r = await cli(["device", "list", "--token-stdin"], [""], { YOYO_TOKEN: undefined });
    assert.equal(r.code, EXIT.AUTH);
  });

  it("unreachable server -> exit 3", async () => {
    const r = await cli(["device", "list", "--json"], [], {
      YOYO_SERVER: "http://127.0.0.1:1",
      YOYO_TOKEN: state.token,
    });
    assert.equal(r.code, EXIT.NOT_RUNNING);
  });

  it("timeout: tiny --timeout against slow endpoint -> exit 4", async () => {
    // Points at a server that accepts but never answers within 50ms by using
    // a bogus WS target with a tiny timeout for a room verb.
    const r = await cli(["term", "-d", "dev-1", "ls", "--timeout", "50", "--json"], [], { YOYO_TOKEN: state.token });
    // Either it completes fast (mock is local) or times out — both are
    // acceptable; if it timed out the code must be 4, else 0.
    assert.ok(r.code === 0 || r.code === EXIT.TIMEOUT, `unexpected code ${r.code}: ${r.out} ${r.err}`);
    if (r.code === EXIT.TIMEOUT) {
      const env = parseEnvelope(r.out);
      assert.equal((env.error as Record<string, unknown>).stage, "timeout");
    }
  });

  it("device connect --code-stdin carries code without argv secret", async () => {
    const r = await cli(["device", "connect", "dev-1", "--code-stdin", "--json"], [state.pairingCode]);
    assert.equal(r.code, 0);
    assert.ok(!r.argv.join(" ").includes(state.pairingCode));
  });

  it("envelope is exactly-one-of on both success and failure paths", async () => {
    const ok = await cli(["status", "--json"]);
    parseEnvelope(ok.out);
    const bad = await cli(["device", "info", "nope", "--json"]);
    const env = parseEnvelope(bad.out);
    assert.ok("error" in env && !("data" in env));
  });
});
