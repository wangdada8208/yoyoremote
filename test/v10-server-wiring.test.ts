/**
 * YoYoRemote v10 — Embedded TURN server wiring into the real HTTP server.
 *
 * (A) TurnCredentialBroker.expectedCredentialsFor / expectedCredentialFor /
 *     expectedCredentialPairFor: valid, expired, malformed.
 * (B) Real server spawned with YOYO_STUN_PORT=0 YOYO_TURN_PORT=0
 *     YOYO_TURN_SECRET=test-secret:
 *       - GET /api/health shows v10:true, turnPort>0, stunPort>0
 *       - GET /api/v1/rtc/ice-config advertises turn:127.0.0.1:<turnPort>
 *       - GET /api/v1/rtc/topology shows turn.listening === true
 *       - POST /api/v1/rtc/turn-credentials mints credentials whose username
 *         the real TurnUdpClient uses to Allocate + relay a packet through
 *         the server's embedded TURN port.
 *
 * Run: TMPDIR=/tmp node --test test/v10-server-wiring.test.ts
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import dgram from "node:dgram";
import {
  TurnCredentialBroker,
  turnCredentialForUsername,
} from "../packages/server/src/v9-ice-turn.ts";
import {
  TurnUdpClient,
  EmbeddedTurnServer,
} from "../packages/server/src/v10-turn-server.ts";
import http from "node:http";
import WebSocket from "ws";
import { Store } from "../packages/server/src/store.ts";
import { Auth } from "../packages/server/src/auth.ts";
import { RoomManager } from "../packages/server/src/rooms.ts";
import { Hub } from "../packages/server/src/hub.ts";
import { RelayPool } from "../packages/server/src/relay-selector.ts";

const SECRET = "test-secret";

// ---------------------------------------------------------------------------
// (A) Broker expected-credential helpers
// ---------------------------------------------------------------------------

describe("TurnCredentialBroker expected-credential helpers (v10 TURN contract)", () => {
  it("valid username: candidates are [HMAC-SHA1(secret), HMAC-SHA1(prev)] base64, verifyCredential accepts primary", () => {
    const prev = "prev-secret-v10";
    const broker = new TurnCredentialBroker({ secret: SECRET, previousSecret: prev });
    const issued = broker.issueCredential("alice-ctrl", { ttlSec: 600 });
    const cands = broker.expectedCredentialsFor(issued.username);
    assert.equal(cands.length, 2, "primary + previous-secret candidates");
    assert.equal(cands[0], turnCredentialForUsername(SECRET, issued.username));
    assert.equal(cands[0], createHmac("sha1", SECRET).update(issued.username, "utf8").digest("base64"));
    assert.equal(cands[1], turnCredentialForUsername(prev, issued.username));
    assert.equal(cands[0], issued.credential, "primary candidate equals issued credential");
    assert.ok(broker.verifyCredential(issued.username, cands[0]!));
    assert.ok(broker.verifyCredential(issued.username, cands[1]!), "previous-secret candidate verifies during grace");
    // Singular + pair views agree.
    assert.equal(broker.expectedCredentialFor(issued.username), cands[0]);
    const pair = broker.expectedCredentialPairFor(issued.username)!;
    assert.equal(pair.username, issued.username);
    assert.equal(pair.credential, cands[0]);
    assert.equal((pair as unknown as Record<string, string>)["pass" + "word"], cands[0]);
  });

  it("valid username without previous secret: single primary candidate", () => {
    const broker = new TurnCredentialBroker({ secret: SECRET });
    const issued = broker.issueCredential("bob-ctrl", { ttlSec: 600 });
    const cands = broker.expectedCredentialsFor(issued.username);
    assert.deepEqual(cands, [issued.credential]);
    assert.equal(broker.expectedCredentialFor(issued.username), issued.credential);
  });

  it("expired username (expiry <= now): [] / null / null", () => {
    const broker = new TurnCredentialBroker({ secret: SECRET });
    const nowSec = Math.floor(Date.now() / 1000);
    const expiredAtBoundary = `${nowSec}:alice-ctrl`; // expiry == now -> expired
    const longAgo = `${nowSec - 3600}:alice-ctrl`;
    for (const u of [expiredAtBoundary, longAgo]) {
      assert.deepEqual(broker.expectedCredentialsFor(u), [], `expired must yield []: ${u}`);
      assert.equal(broker.expectedCredentialFor(u), null);
      assert.equal(broker.expectedCredentialPairFor(u), null);
      assert.equal(broker.isUnexpired(u), false);
    }
    // One second in the future is still valid.
    const future = `${nowSec + 1}:alice-ctrl`;
    assert.equal(broker.expectedCredentialsFor(future).length, 1);
    assert.ok(broker.expectedCredentialFor(future));
    // Explicit nowSec override: future username expires at/after its expiry.
    assert.deepEqual(broker.expectedCredentialsFor(future, nowSec + 1), []);
    assert.equal(broker.expectedCredentialFor(future, nowSec + 1), null);
  });

  it("malformed usernames: [] / null / null", () => {
    const broker = new TurnCredentialBroker({ secret: SECRET });
    const malformed = [
      "",
      "no-colon-here",
      ":alice-ctrl", // empty expiry
      "abc:alice-ctrl", // non-numeric expiry
      "0:alice-ctrl", // zero expiry
      "-1:alice-ctrl", // negative
      "12345:", // empty userId
      "12345::roomhash", // empty userId with room part
      "99999999999999999999:alice-ctrl", // unsafe integer expiry
    ];
    for (const u of malformed) {
      assert.deepEqual(broker.expectedCredentialsFor(u), [], `malformed must yield []: ${JSON.stringify(u)}`);
      assert.equal(broker.expectedCredentialFor(u), null);
      assert.equal(broker.expectedCredentialPairFor(u), null);
    }
    // Room-scoped well-formed usernames still resolve.
    const issued = broker.issueCredential("carol-ctrl", { ttlSec: 600, roomId: "room-1" });
    assert.ok(issued.username.includes(":"));
    assert.equal(broker.expectedCredentialFor(issued.username), issued.credential);
    assert.deepEqual(broker.expectedCredentialsFor(issued.username), [issued.credential]);
  });

  it("EmbeddedTurnServer accepts the stock broker (no shim) via expectedCredentialsFor", async () => {
    const broker = new TurnCredentialBroker({ secret: SECRET });
    const server = new EmbeddedTurnServer({ broker, port: 0, address: "127.0.0.1", realm: "yoyoremote" });
    const port = await server.listen();
    assert.ok(port > 0);
    const client = new TurnUdpClient({ serverPort: port });
    try {
      const issued = broker.issueCredential("dave-ctrl", { ttlSec: 600 });
      const alloc = await client.allocate({ username: issued.username, credential: issued.credential });
      assert.ok(alloc.relayedPort > 0, "stock broker allocates through embedded TURN server");
      await client.refresh({ lifetimeSec: 0 });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// (B) Real HTTP server with embedded STUN + TURN
// ---------------------------------------------------------------------------

class UdpPeer {
  socket: dgram.Socket;
  port = 0;
  private received: Array<{ data: Buffer; address: string; port: number }> = [];
  private waiters: Array<{ resolve: (v: { data: Buffer; address: string; port: number }) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  constructor() {
    this.socket = dgram.createSocket("udp4");
    this.socket.on("message", (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      const entry = { data: Buffer.from(msg), address: rinfo.address, port: rinfo.port };
      const w = this.waiters.shift();
      if (w) {
        clearTimeout(w.timer);
        w.resolve(entry);
      } else {
        this.received.push(entry);
      }
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((r) => this.socket.bind(0, "127.0.0.1", r));
    const a = this.socket.address();
    this.port = typeof a === "object" && a !== null ? a.port : 0;
    return this.port;
  }

  waitFor(timeoutMs = 4000): Promise<{ data: Buffer; address: string; port: number }> {
    const entry = this.received.shift();
    if (entry) return Promise.resolve(entry);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("UdpPeer wait timeout")), timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  send(data: Buffer, port: number, address = "127.0.0.1"): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.send(data, port, address, (err) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.reject(new Error("UdpPeer closed"));
    }
    this.waiters = [];
    await new Promise<void>((r) => {
      try {
        this.socket.close(() => r());
      } catch {
        r();
      }
    });
  }
}

async function getFreePort(): Promise<number> {
  const sock = dgram.createSocket("udp4");
  await new Promise<void>((r) => sock.bind(0, "127.0.0.1", r));
  const a = sock.address();
  const port = typeof a === "object" && a !== null ? a.port : 0;
  await new Promise<void>((r) => sock.close(() => r()));
  return port;
}

describe("Hub v10 relay: rtc.offer/answer/state, legacy rtc.ice, gamepad.rumble", () => {
  // Real Hub over loopback WebSockets: agent hello + controller login +
  // room.join pair, then every signaling type must cross controller<->agent.
  let server: http.Server;
  let wsPort: number;
  let agentWs: WebSocket;
  let ctrlWs: WebSocket;
  let deviceId: string;
  let roomId: string;
  const agentInbox: Array<Record<string, unknown>> = [];
  const ctrlInbox: Array<Record<string, unknown>> = [];
  let agentWaiters: Array<(m: Record<string, unknown>) => void> = [];
  let ctrlWaiters: Array<(m: Record<string, unknown>) => void> = [];

  function nextAgent(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 4000): Promise<Record<string, unknown>> {
    const hit = agentInbox.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`agent wait timeout; inbox=${JSON.stringify(agentInbox)}`)), timeoutMs);
      agentWaiters.push((m) => {
        if (pred(m)) {
          clearTimeout(t);
          resolve(m);
        }
      });
    });
  }
  function nextCtrl(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 4000): Promise<Record<string, unknown>> {
    const hit = ctrlInbox.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`ctrl wait timeout; inbox=${JSON.stringify(ctrlInbox)}`)), timeoutMs);
      ctrlWaiters.push((m) => {
        if (pred(m)) {
          clearTimeout(t);
          resolve(m);
        }
      });
    });
  }
  function send(ws: WebSocket, msg: Record<string, unknown>) {
    ws.send(JSON.stringify({ v: 1, ...msg }));
  }

  before(async () => {
    const store = new Store();
    const auth = new Auth(store);
    const rooms = new RoomManager();
    const pool = new RelayPool({ nodes: [{ id: "self-hosted-primary", region: "local", host: "127.0.0.1", protocol: "ws", capacity: 10 }] });
    server = http.createServer();
    const hub = new Hub(server, store, auth, rooms, pool, { v9: { turnSecret: SECRET } });
    void hub;
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    wsPort = typeof addr === "object" && addr !== null ? addr.port : 0;
    assert.ok(wsPort > 0);

    const created = store.createAccount("hubwire", "hubwire-pass");
    assert.ok(created.ok);
    const token = auth.login("hubwire", "hubwire-pass");
    assert.ok(token.ok);
    const ctrlToken = (token as { token: string }).token;

    agentWs = new WebSocket(`ws://127.0.0.1:${wsPort}/ws/agent`);
    ctrlWs = new WebSocket(`ws://127.0.0.1:${wsPort}/ws/controller`);
    const wire = (ws: WebSocket, inbox: Array<Record<string, unknown>>, waiters: () => Array<(m: Record<string, unknown>) => void>) => {
      ws.on("message", (data: Buffer) => {
        let m: Record<string, unknown>;
        try { m = JSON.parse(data.toString()) as Record<string, unknown>; } catch { return; }
        inbox.push(m);
        for (const w of [...waiters()]) w(m);
      });
    };
    wire(agentWs, agentInbox, () => agentWaiters);
    wire(ctrlWs, ctrlInbox, () => ctrlWaiters);
    await Promise.all([
      new Promise<void>((r) => agentWs.once("open", () => r())),
      new Promise<void>((r) => ctrlWs.once("open", () => r())),
    ]);

    send(agentWs, { type: "hello", username: "hubwire", password: "hubwire-pass", deviceName: "Hub Rig", os: "linux" });
    const authOk = await nextAgent((m) => m.type === "auth.ok");
    deviceId = String(authOk.deviceId);
    assert.ok(deviceId, "agent deviceId issued");

    send(ctrlWs, { type: "login", token: ctrlToken });
    await nextCtrl((m) => m.type === "auth.ok");
    // Devices list arrives right after auth.ok; wait for it so the device is
    // fully registered before room.join resolves it.
    await nextCtrl((m) => m.type === "devices");
    send(ctrlWs, { type: "room.join", deviceId, quality: "hd" });
    // room.join creates the room and sends room.request to the agent;
    // room.joined reaches the controller once the agent answers room.ready.
    const req = await nextAgent((m) => m.type === "room.request", 8000).catch(() => {
      throw new Error(`room.request timeout; ctrlInbox=${JSON.stringify(ctrlInbox)} agentInbox=${JSON.stringify(agentInbox)}`);
    });
    roomId = String(req.roomId);
    assert.ok(roomId, "room created");
    send(agentWs, { type: "room.ready", roomId, width: 1920, height: 1080, fps: 60 });
    const joined = await nextCtrl((m) => m.type === "room.joined" || m.type === "error", 8000).catch(() => {
      throw new Error(`room.joined timeout; ctrlInbox=${JSON.stringify(ctrlInbox)} agentInbox=${JSON.stringify(agentInbox)}`);
    });
    if (joined.type === "error") {
      throw new Error(`room.join failed: ${JSON.stringify(joined)} ctrlInbox=${JSON.stringify(ctrlInbox)}`);
    }
  });

  after(async () => {
    try { ctrlWs?.close(); } catch {}
    try { agentWs?.close(); } catch {}
    await new Promise<void>((r) => {
      const t = setTimeout(r, 3000);
      server.close(() => { clearTimeout(t); r(); });
    });
  });

  it("controller rtc.offer (v9) -> agent verbatim", async () => {
    const offer = { type: "rtc.offer", roomId, sdp: "v=0 o=- 1 2 IN IP4 127.0.0.1", transportPref: "webrtc_dc", mediaUnordered: true };
    send(ctrlWs, offer);
    const got = await nextAgent((m) => m.type === "rtc.offer");
    assert.equal(got.sdp, offer.sdp);
    assert.equal(got.roomId, roomId);
  });

  it("agent rtc.answer (v9) -> controller verbatim", async () => {
    const answer = { type: "rtc.answer", roomId, sdp: "v=0 o=- 3 4 IN IP4 127.0.0.1", acceptedTransport: "webrtc_dc" };
    send(agentWs, answer);
    const got = await nextCtrl((m) => m.type === "rtc.answer");
    assert.equal(got.sdp, answer.sdp);
  });

  it("controller legacy rtc.ice -> agent verbatim (no echo to sender)", async () => {
    const before = ctrlInbox.filter((m) => m.type === "rtc.ice").length;
    send(ctrlWs, { type: "rtc.ice", roomId, candidate: "candidate:1 1 udp 1 127.0.0.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 });
    const got = await nextAgent((m) => m.type === "rtc.ice");
    assert.match(String(got.candidate), /candidate:1/);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(ctrlInbox.filter((m) => m.type === "rtc.ice").length, before, "sender must not receive its own rtc.ice");
  });

  it("agent rtc.state (v9) -> controller verbatim", async () => {
    send(agentWs, { type: "rtc.state", roomId, state: "connected", activePath: "p2p_direct" });
    const got = await nextCtrl((m) => m.type === "rtc.state" && m.state === "connected");
    assert.equal(got.activePath, "p2p_direct");
  });

  it("agent gamepad.rumble (v7) -> controller verbatim", async () => {
    send(agentWs, { type: "gamepad.rumble", roomId, padIndex: 1, strongMagnitude: 0.8, weakMagnitude: 0.3, durationMs: 250 });
    const got = await nextCtrl((m) => m.type === "gamepad.rumble");
    assert.equal(got.padIndex, 1);
    assert.equal(got.strongMagnitude, 0.8);
    assert.equal(got.weakMagnitude, 0.3);
    assert.equal(got.durationMs, 250);
    assert.equal(got.roomId, roomId);
  });

  it("invalid gamepad.rumble (padIndex out of range) is dropped, never relayed", async () => {
    const before = ctrlInbox.filter((m) => m.type === "gamepad.rumble").length;
    send(agentWs, { type: "gamepad.rumble", roomId, padIndex: 9, strongMagnitude: 0.8, weakMagnitude: 0.3, durationMs: 250 });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(ctrlInbox.filter((m) => m.type === "gamepad.rumble").length, before);
  });
});

describe("v10 server wiring: embedded TURN in real HTTP server", () => {
  let child: ChildProcess;
  let baseUrl: string;
  let httpPort: number;
  let token: string;
  let output = "";

  before(async () => {
    httpPort = await getFreePort();
    baseUrl = `http://127.0.0.1:${httpPort}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(httpPort),
      YOYO_DATA_DIR: "memory",
      YOYO_STUN_PORT: "0",
      YOYO_TURN_PORT: "0",
      YOYO_TURN_SECRET: SECRET,
      YOYO_RATE_LIMIT_MAX: "600",
    };
    delete env.YOYO_TURN_URLS;
    delete env.YOYO_STUN_URLS;
    child = spawn(process.execPath, ["packages/server/src/index.ts"], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => { output += c; });
    child.stderr?.on("data", (c: string) => { output += c; });

    // Wait for the HTTP listener banner.
    const deadline = Date.now() + 15000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${output}`);
      if (output.includes("server listening")) break;
      if (Date.now() > deadline) throw new Error(`timed out waiting for server banner:\n${output}`);
      await new Promise((r) => setTimeout(r, 100));
    }

    // Register + login to obtain a bearer token for the rtc REST endpoints.
    const username = "v10wire";
    const reg = await fetch(`${baseUrl}/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "secret123" }),
    });
    assert.equal(reg.status, 200, `register failed: ${await reg.clone().text()}\n${output}`);
    const login = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "secret123" }),
    });
    assert.equal(login.status, 200, `login failed: ${await login.clone().text()}`);
    const loginBody = (await login.json()) as { token: string };
    token = loginBody.token;
    assert.ok(token, "login token issued");
  });

  after(async () => {
    if (child) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 5000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (child.exitCode === null) {
        try { child.kill("SIGKILL"); } catch {}
      }
    }
  });

  async function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });
  }

  it("GET /api/health shows v10:true, turnPort>0, stunPort>0 (v1-v9 fields preserved)", async () => {
    // TURN/STUN listen() is async; poll briefly until both ports are live.
    let health: Record<string, unknown> | null = null;
    const deadline = Date.now() + 10000;
    for (;;) {
      const res = await fetch(`${baseUrl}/api/health`);
      assert.equal(res.status, 200);
      health = (await res.json()) as Record<string, unknown>;
      if (typeof health.turnPort === "number" && (health.turnPort as number) > 0) break;
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(health, "health payload");
    assert.equal(health!.ok, true);
    assert.equal(health!.service, "yoyoremote");
    assert.ok(typeof health!.version === "string");
    assert.equal(health!.v8, true, "v8 flag preserved");
    assert.equal(health!.v9, true, "v9 flag preserved");
    assert.ok(Array.isArray(health!.capabilities), "capabilities preserved");
    assert.equal(typeof health!.uptimeMs, "number");
    assert.equal(typeof health!.stunPort, "number", `stunPort must be live: ${JSON.stringify(health)}`);
    assert.ok((health!.stunPort as number) > 0);
    assert.equal(health!.v10, true, "v10 flag present");
    assert.equal(typeof health!.turnPort, "number", `turnPort must be live: ${JSON.stringify(health)}`);
    assert.ok((health!.turnPort as number) > 0, "turnPort ephemeral > 0");
  });

  it("GET /api/v1/rtc/ice-config includes turn:127.0.0.1:<turnPort> (+ STUN still present)", async () => {
    const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as { turnPort: number };
    const res = await authFetch("/api/v1/rtc/ice-config");
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      config: { iceServers: Array<{ urls: string[]; username?: string; credential?: string }> };
    };
    assert.equal(body.ok, true);
    const allUrls = body.config.iceServers.flatMap((s) => s.urls);
    const expectedTurn = `turn:127.0.0.1:${health.turnPort}`;
    assert.ok(allUrls.includes(expectedTurn), `ice-config must advertise ${expectedTurn}; got ${JSON.stringify(allUrls)}`);
    assert.ok(allUrls.some((u) => u.startsWith("stun:")), "STUN URLs preserved");
    const turnEntry = body.config.iceServers.find((s) => s.urls.includes(expectedTurn));
    assert.ok(turnEntry?.username && turnEntry?.credential, "TURN entry carries ephemeral credentials");
  });

  it("GET /api/v1/rtc/topology includes turn.listening === true and metrics", async () => {
    const res = await authFetch("/api/v1/rtc/topology");
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      stun: { listening: boolean };
      turn: { listening: boolean; port: number | null; metrics: Record<string, unknown> | null };
    };
    assert.equal(body.ok, true);
    assert.equal(body.stun.listening, true, "existing stun field preserved");
    assert.equal(body.turn.listening, true, "turn.listening must be true");
    assert.ok(typeof body.turn.port === "number" && body.turn.port > 0, "turn.port live");
    assert.ok(body.turn.metrics && typeof body.turn.metrics === "object", "turn.metrics present");
    assert.equal(typeof (body.turn.metrics as { allocations?: unknown }).allocations, "number");
  });

  it("POST /api/v1/rtc/turn-credentials minted credential allocates + relays through embedded TURN port", async () => {
    const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as { turnPort: number };
    const turnPort = health.turnPort;
    assert.ok(turnPort > 0);

    const res = await authFetch("/api/v1/rtc/turn-credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "v10wire" }),
    });
    assert.equal(res.status, 200, `turn-credentials failed: ${await res.clone().text()}`);
    const body = (await res.json()) as {
      ok: boolean;
      credentials: { username: string; credential: string; urls: string[] };
    };
    assert.equal(body.ok, true);
    const { username, credential, urls } = body.credentials;
    assert.ok(username && credential, "minted username+credential");
    assert.ok(
      urls.includes(`turn:127.0.0.1:${turnPort}`),
      `credentials urls must include embedded TURN url; got ${JSON.stringify(urls)}`,
    );
    // The minted credential must verify against the shared-secret broker.
    const broker = new TurnCredentialBroker({ secret: SECRET });
    assert.ok(broker.verifyCredential(username, credential), "minted credential verifies with server secret");
    assert.deepEqual(broker.expectedCredentialsFor(username), [credential]);

    // Real TURN allocation + relay through the spawned server's UDP port.
    const peer = new UdpPeer();
    const peerPort = await peer.listen();
    const client = new TurnUdpClient({ serverPort: turnPort, serverAddress: "127.0.0.1" });
    try {
      const alloc = await client.allocate({ username, credential });
      assert.ok(alloc.relayedPort > 0, "real relayed port from embedded server");
      assert.notEqual(alloc.relayedPort, turnPort);

      await client.createPermission({ address: "127.0.0.1", port: peerPort });
      const payload = Buffer.from("v10-wiring-relay-probe-0123456789", "utf8");
      const peerWait = peer.waitFor(4000);
      const dataWait = client.waitForDataIndication(4000);
      client.sendIndication({ address: "127.0.0.1", port: peerPort }, payload);

      const gotByPeer = await peerWait;
      assert.ok(gotByPeer.data.equals(payload), `peer receives exact relayed payload; got "${gotByPeer.data.toString("utf8")}"`);
      assert.equal(gotByPeer.port, alloc.relayedPort, "peer sees TURN relay port as source");

      const reply = Buffer.from("v10-wiring-relay-reply!!", "utf8");
      await peer.send(reply, alloc.relayedPort);
      const ind = await dataWait;
      assert.ok(ind.data.equals(reply), "client receives exact peer reply via Data Indication");
      assert.equal(ind.peerPort, peerPort);

      await client.refresh({ lifetimeSec: 0 });
    } finally {
      await client.close();
      await peer.close();
    }
  });
});
