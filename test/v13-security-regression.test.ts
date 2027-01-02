/**
 * YoYoRemote v13 — REAL-server security regression tests (auth abuse /
 * authorization / WS abuse). Black-box: spawns packages/server/src/index.ts
 * on an ephemeral port with a temp YOYO_DATA_DIR, YOYO_STUN_PORT=0,
 * YOYO_TURN_PORT=0, and drives HTTP/WS only. No Chromium.
 *
 * Covers AUDIT-v13.md: V13-01 (audit export), V13-02 (assist/info leak),
 * V13-03 (admin-only global policy), V13-06 (login lockout), V13-07 (code
 * brute force), V13-08 (guest self-approve), V13-10 (unauth WS fallthrough),
 * V13-12 (token revocation), V13-13 (view-only relay), V13-15 (WS abuse),
 * V13-16 (WoL broadcast/port).
 *
 * Each abuse-prone group gets a FRESH server (per-IP limiters key on
 * 127.0.0.1 and would otherwise pollute sibling tests).
 *
 * Run: TMPDIR=/tmp node --test test/v13-security-regression.test.ts
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import dgram from "node:dgram";
import WebSocket from "ws";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "packages/server/src/index.ts");
const PW = "CorrectHorseBattery42";
const WRONG = "WrongPassword999";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ServerHandle {
  child: ChildProcess;
  base: string;
  dataDir: string;
  logs: () => string;
  stop: () => Promise<void>;
}
async function startServer(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v13-sec-"));
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: "/tmp",
    HOST: "127.0.0.1", PORT: String(port), YOYO_DATA_DIR: dataDir,
    YOYO_STUN_PORT: "0", YOYO_TURN_PORT: "0", YOYO_REGION: "local",
    YOYO_METRICS_TOKEN: "metrics-token-for-tests",
    ...extraEnv,
  };
  const child = spawn(process.execPath, [ENTRY], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let logBuf = "";
  child.stdout?.on("data", (d) => (logBuf += d.toString()));
  child.stderr?.on("data", (d) => (logBuf += d.toString()));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try { const r = await fetch(`${base}/api/health`); if (r.ok) {
      return { child, base, dataDir, logs: () => logBuf, stop: async () => {
        if (child.exitCode === null) child.kill("SIGTERM");
        await Promise.race([new Promise((r2) => child.once("exit", r2)), sleep(8_000)]);
        if (child.exitCode === null) try { child.kill("SIGKILL"); } catch {}
      } };
    } } catch {}
    await sleep(150);
  }
  try { child.kill("SIGKILL"); } catch {}
  throw new Error(`server not healthy\n${logBuf.slice(-2500)}`);
}

async function reqJson(base: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers; text: string }> {
  const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers, text };
}
const post = (obj: unknown, token?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(obj),
});
const put = (obj: unknown, token?: string): RequestInit => ({
  method: "PUT",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(obj),
});
const patch = (obj: unknown, token?: string): RequestInit => ({
  method: "PATCH",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(obj),
});
const get = (token?: string): RequestInit => ({ headers: token ? { authorization: `Bearer ${token}` } : {} });
async function register(base: string, username: string, password = PW): Promise<number> {
  return (await reqJson(base, "/api/register", post({ username, password }))).status;
}
async function login(base: string, username: string, password = PW): Promise<{ status: number; token: string; headers: Headers; body: any }> {
  const r = await reqJson(base, "/api/login", post({ username, password }));
  return { status: r.status, token: typeof r.body?.token === "string" ? r.body.token : "", headers: r.headers, body: r.body };
}
const isLocked = (r: { status: number; headers: Headers; body: any }) =>
  r.status === 429 || (typeof r.body?.error === "string" && /lock|too many|频繁|锁定/i.test(r.body.error));

// WS client
interface WsClient {
  ws: WebSocket; msgs: any[]; closeCode: () => number | null; closed: () => boolean;
  waitFor: (pred: (m: any) => boolean, ms?: number, fromIndex?: number) => Promise<any | null>;
  send: (obj: unknown) => void; sendRaw: (data: any) => void; close: () => void;
}
function connectWs(url: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs: any[] = [];
    let code: number | null = null;
    const client: WsClient = {
      ws, msgs, closeCode: () => code, closed: () => code !== null,
      waitFor: async (pred, ms = 4000, fromIndex = 0) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          for (let i = fromIndex; i < msgs.length; i++) if (pred(msgs[i])) return msgs[i];
          await sleep(20);
        }
        return null;
      },
      send: (obj) => { try { ws.send(JSON.stringify(obj)); } catch {} },
      sendRaw: (data) => { try { ws.send(data); } catch {} },
      close: () => { try { ws.close(); } catch {} },
    };
    ws.on("message", (d) => { try { msgs.push(JSON.parse(d.toString())); } catch { msgs.push({ __raw: d.toString() }); } });
    ws.on("close", (c) => { code = c; });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}
const wsBase = (base: string) => base.replace("http://", "ws://");
async function connectAgent(base: string, username: string, deviceName = "SecRig"): Promise<{ client: WsClient; hello: any }> {
  const client = await connectWs(`${wsBase(base)}/ws/agent`);
  // Fake-agent behaviour: answer room.request with room.ready (hub only emits
  // room.joined to controllers after the agent signals readiness).
  client.ws.on("message", (d) => {
    try {
      const m = JSON.parse(d.toString());
      if (m.type === "room.request" && typeof m.roomId === "string") {
        client.send({ v: 1, type: "room.ready", roomId: m.roomId, width: 1920, height: 1080, fps: 60 });
      }
    } catch {}
  });
  client.send({ v: 1, type: "hello", username, password: PW, deviceName, os: "linux" });
  const hello = await client.waitFor((m) => m.type === "auth.ok" || m.type === "auth.fail", 6000);
  assert.ok(hello?.type === "auth.ok", `agent hello failed: ${JSON.stringify(hello)}`);
  return { client, hello };
}
async function connectController(base: string, token: string): Promise<WsClient> {
  const c = await connectWs(`${wsBase(base)}/ws/controller`);
  c.send({ v: 1, type: "login", token });
  const ok = await c.waitFor((m) => m.type === "auth.ok" || m.type === "auth.fail", 5000);
  assert.ok(ok?.type === "auth.ok", `controller login failed: ${JSON.stringify(ok)}`);
  return c;
}
function deepHasKey(value: unknown, keys: string[]): boolean {
  if (Array.isArray(value)) return value.some((v) => deepHasKey(v, keys));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([k, v]) => keys.includes(k) || deepHasKey(v, keys));
  }
  return false;
}

// ===========================================================================
// C1. Per-user login lockout (V13-06)
// ===========================================================================
test("C: 6th wrong password locks the account — 429+Retry-After, correct password also refused during backoff", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "victim_user"), 200);
    const attempts: { status: number; headers: Headers; body: any }[] = [];
    for (let i = 0; i < 6; i++) attempts.push(await login(s.base, "victim_user", WRONG));
    const lockedAt = attempts.findIndex((r) => r.status === 429);
    assert.ok(lockedAt >= 0 && lockedAt <= 5,
      `no 429 within 6 wrong attempts: statuses=${attempts.map((a) => a.status).join(",")}\n${s.logs().slice(-1200)}`);
    const locked = attempts[lockedAt];
    const retryAfter = locked.headers.get("retry-after") ?? (locked.body?.retryAfterMs ? String(Math.ceil(locked.body.retryAfterMs / 1000)) : null);
    assert.ok(retryAfter && Number(retryAfter) >= 1, `429 without Retry-After: headers=${JSON.stringify(Object.fromEntries(locked.headers))} body=${JSON.stringify(locked.body)}`);
    // correct password immediately afterwards must still be refused (lockout, not credential check)
    const correct = await login(s.base, "victim_user", PW);
    assert.ok(correct.status === 429, `correct password during lockout -> ${correct.status} (expected 429); body=${JSON.stringify(correct.body)}`);
  } finally { await s.stop(); }
});

// ===========================================================================
// C2. Per-IP login lockout (V13-06)
// ===========================================================================
test("C: per-IP lockout — failures across many accounts lock the IP for a fresh account", async () => {
  const s = await startServer();
  try {
    const users = ["ip_u0", "ip_u1", "ip_u2", "ip_u3"];
    for (const u of users) assert.equal(await register(s.base, u), 200, `register ${u}`);
    assert.equal(await register(s.base, "ip_fresh"), 200);
    // 4 users x 5 wrong = 20 IP failures (per-user threshold is 5, IP default 20)
    for (const u of users) for (let i = 0; i < 5; i++) await login(s.base, u, WRONG);
    const fresh = await login(s.base, "ip_fresh", PW);
    assert.ok(fresh.status === 429 || isLocked(fresh),
      `fresh correct login from locked IP -> ${fresh.status} (expected 429 IP lockout); body=${JSON.stringify(fresh.body)}\n${s.logs().slice(-1200)}`);
  } finally { await s.stop(); }
});

// ===========================================================================
// C3. Token revocation: /api/logout + /api/logout-all (REST + WS) (V13-12)
// ===========================================================================
test("C: /api/logout revokes the token (REST 401 + WS login fails); /api/logout-all revokes all sessions", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "revoke_user"), 200);
    const a = await login(s.base, "revoke_user");
    const b = await login(s.base, "revoke_user");
    assert.ok(a.token && b.token && a.token !== b.token);

    // sanity: token works before logout
    assert.equal((await reqJson(s.base, "/api/devices", get(a.token))).status, 200);

    const out = await reqJson(s.base, "/api/logout", post({}, a.token));
    assert.equal(out.status, 200, `/api/logout -> ${out.status} ${out.text.slice(0, 200)}`);
    const afterA = await reqJson(s.base, "/api/devices", get(a.token));
    assert.equal(afterA.status, 401, `revoked token still works on REST (${afterA.status})`);

    // WS login with revoked token must fail
    const ws1 = await connectWs(`${wsBase(s.base)}/ws/controller`);
    ws1.send({ v: 1, type: "login", token: a.token });
    const wsRes = await ws1.waitFor((m) => m.type === "auth.ok" || m.type === "auth.fail", 4000);
    assert.ok(wsRes?.type === "auth.fail" || ws1.closed(), `revoked token accepted over WS: ${JSON.stringify(wsRes)}`);
    ws1.close();

    // other token still alive, then logout-all kills it (and a token presented in body too)
    assert.equal((await reqJson(s.base, "/api/devices", get(b.token))).status, 200, "second token died early");
    const outAll = await reqJson(s.base, "/api/logout-all", post({}, b.token));
    assert.equal(outAll.status, 200, `/api/logout-all -> ${outAll.status} ${outAll.text.slice(0, 200)}`);
    assert.equal((await reqJson(s.base, "/api/devices", get(b.token))).status, 401, "logout-all did not revoke other token");
  } finally { await s.stop(); }
});

// ===========================================================================
// C4. assist/info + quick-assist leak / auto-register (V13-02), brute force (V13-07)
// ===========================================================================
test("C: assist/info + quick-assist do not leak deviceCode/PIN to anonymous or non-owner callers", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "assist_owner"), 200);
    assert.equal(await register(s.base, "assist_other"), 200);
    const owner = await login(s.base, "assist_owner");
    const other = await login(s.base, "assist_other");
    const { client: agent, hello } = await connectAgent(s.base, "assist_owner");
    const deviceId = hello.deviceId as string;

    const LEAK_KEYS = ["deviceCode", "temporaryPin", "formattedCode", "pin", "customPin"];
    const anon = await reqJson(s.base, `/api/v1/assist/info/${deviceId}`);
    assert.ok([401, 403, 404].includes(anon.status) || !deepHasKey(anon.body, LEAK_KEYS),
      `anon assist/info leaked secrets: status=${anon.status} body=${anon.text.slice(0, 400)}`);
    if (anon.status === 200) {
      assert.ok(!deepHasKey(anon.body, LEAK_KEYS), `anon assist/info 200 with leak keys: ${anon.text.slice(0, 400)}`);
    }

    const nonOwner = await reqJson(s.base, `/api/v1/assist/info/${deviceId}`, get(other.token));
    assert.ok(nonOwner.status === 403 || nonOwner.status === 404 || !deepHasKey(nonOwner.body, LEAK_KEYS),
      `non-owner assist/info leaked: status=${nonOwner.status} body=${nonOwner.text.slice(0, 400)}`);

    // anonymous quick-assist create must not mint/rotate a code
    const anonCreate = await reqJson(s.base, "/api/v1/quick-assist/create", post({ deviceId }));
    assert.ok([401, 403].includes(anonCreate.status), `anon quick-assist/create -> ${anonCreate.status} (expected 401/403)`);
    assert.ok(!deepHasKey(anonCreate.body, LEAK_KEYS), "anon quick-assist/create leaked code");

    // nonexistent device: uniform 404, no auto-registration side effect observable as 200
    const ghost = await reqJson(s.base, "/api/v1/assist/info/00000000-0000-4000-8000-000000000000");
    assert.notEqual(ghost.status, 200, "assist/info for nonexistent device returned 200 (auto-register?)");
    agent.close();
    void owner;
  } finally { await s.stop(); }
});

test("C: quick-assist connect brute force hits the IP/global limiter (429)", async () => {
  const s = await startServer();
  try {
    let saw429 = false;
    let lastRetryAfter: string | null = null;
    for (let i = 0; i < 16 && !saw429; i++) {
      const code = String(100000000 + i * 111111).padStart(9, "0");
      const r = await reqJson(s.base, "/api/v1/quick-assist/connect", post({ code, guestName: "probe" }));
      if (r.status === 429) { saw429 = true; lastRetryAfter = r.headers.get("retry-after"); }
    }
    assert.ok(saw429, "16 wrong quick-assist codes produced no 429 — CodeAttemptLimiter not wired?\n" + s.logs().slice(-1200));
    assert.ok(lastRetryAfter, "429 on quick-assist connect without Retry-After header");
  } finally { await s.stop(); }
});

// ===========================================================================
// D1. Admin-only audit export + global policy (V13-01, V13-03)
// ===========================================================================
test("D: non-admin cannot read audit export or set global CIDR policy (403); first registered (admin) can", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "first_admin"), 200);
    assert.equal(await register(s.base, "plain_member"), 200);
    const admin = await login(s.base, "first_admin");
    const member = await login(s.base, "plain_member");

    const memberAudit = await reqJson(s.base, "/api/v1/security/audit/export", get(member.token));
    assert.equal(memberAudit.status, 403, `member audit export -> ${memberAudit.status} (expected 403)`);
    const adminAudit = await reqJson(s.base, "/api/v1/security/audit/export", get(admin.token));
    assert.equal(adminAudit.status, 200, `admin audit export -> ${adminAudit.status} ${adminAudit.text.slice(0, 200)}`);

    const memberCidr = await reqJson(s.base, "/api/v1/security/cidr", post({ allowlist: ["127.0.0.1/32"] }, member.token));
    assert.equal(memberCidr.status, 403, `member CIDR set -> ${memberCidr.status} (expected 403)`);
    const adminCidr = await reqJson(s.base, "/api/v1/security/cidr", post({ allowlist: ["127.0.0.1/32"], denylist: [], trustedProxies: [] }, admin.token));
    assert.equal(adminCidr.status, 200, `admin CIDR set -> ${adminCidr.status} ${adminCidr.text.slice(0, 200)}`);
  } finally { await s.stop(); }
});

// ===========================================================================
// D2. WoL broadcast/port restrictions (V13-16)
// ===========================================================================
test("D: WoL to a public broadcast IP and to non-{7,9} ports rejected for non-admins; admin control works", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "wol_admin"), 200);
    assert.equal(await register(s.base, "wol_member"), 200);
    const admin = await login(s.base, "wol_admin");
    const member = await login(s.base, "wol_member");
    const adminDev = (await connectAgent(s.base, "wol_admin", "AdminRig")).hello.deviceId as string;
    const memberAgent = await connectAgent(s.base, "wol_member", "MemberRig");
    const memberDev = memberAgent.hello.deviceId as string;
    const MAC = "AA:BB:CC:DD:EE:FF";

    for (const route of [`/api/v1/device/${memberDev}/wol`, `/api/v1/devices/${memberDev}/wol`]) {
      const pub = await reqJson(s.base, route, post({ mac: MAC, broadcast: "8.8.8.8", port: 9 }, member.token));
      assert.ok([400, 403, 422].includes(pub.status), `member WoL public broadcast via ${route} -> ${pub.status} (expected rejection)`);
      const badPort = await reqJson(s.base, route, post({ mac: MAC, broadcast: "255.255.255.255", port: 12345 }, member.token));
      assert.ok([400, 403, 422].includes(badPort.status), `member WoL bad port via ${route} -> ${badPort.status} (expected rejection)`);
    }
    // positive control: admin, standard WoL port/broadcast accepted
    const okWol = await reqJson(s.base, `/api/v1/device/${adminDev}/wol`, post({ mac: MAC, broadcast: "255.255.255.255", port: 9 }, admin.token));
    assert.ok(okWol.status === 200 || okWol.status === 202, `admin WoL control -> ${okWol.status} ${okWol.text.slice(0, 200)}`);
    memberAgent.client.close();
  } finally { await s.stop(); }
});

// ===========================================================================
// Room setup helper (agent + owner controller in a room, member as viewer)
// ===========================================================================
async function setupRoom(s: ServerHandle) {
  assert.equal(await register(s.base, "room_owner"), 200);
  assert.equal(await register(s.base, "room_member"), 200);
  const owner = await login(s.base, "room_owner");
  const member = await login(s.base, "room_member");
  const { client: agent, hello } = await connectAgent(s.base, "room_owner", "RoomRig");
  const deviceId = hello.deviceId as string;
  // share device to member as viewer (no input/power)
  const share = await reqJson(s.base, `/api/devices/${deviceId}/shares`,
    post({ targetUser: "room_member", role: "viewer", permissions: { canInput: false, canPowerControl: false, canAnnotate: false } }, owner.token));
  assert.equal(share.status, 200, `share grant failed: ${share.status} ${share.text.slice(0, 300)}`);
  const ownerCtrl = await connectController(s.base, owner.token);
  ownerCtrl.send({ v: 1, type: "room.join", deviceId, quality: "hd" });
  const joined = await ownerCtrl.waitFor((m) => m.type === "room.joined", 6000);
  assert.ok(joined, `owner room.join failed; msgs=${JSON.stringify(ownerCtrl.msgs).slice(0, 500)}`);
  const roomId = joined.room?.roomId ?? joined.roomId;
  assert.ok(roomId, `roomId missing in joined: ${JSON.stringify(joined)}`);
  return { owner, member, agent, deviceId, roomId, ownerCtrl };
}

// ===========================================================================
// D3. View-only session relay restrictions (V13-13) + QoS receive
// ===========================================================================
test("D: view-only member cannot relay host.power.action/input.*/clip.*/file.parallel.* (VIEW_ONLY) but receives QoS; owner control works", async () => {
  const s = await startServer();
  try {
    const { agent, ownerCtrl, deviceId, roomId } = await setupRoom(s);
    void deviceId;
    const memberTok = (await login(s.base, "room_member")).token;
    const viewer = await connectController(s.base, memberTok);
    viewer.send({ v: 1, type: "room.join", deviceId, joinExisting: true });
    const vJoined = await viewer.waitFor((m) => m.type === "room.joined", 6000);
    assert.ok(vJoined, `viewer joinExisting failed; msgs=${JSON.stringify(viewer.msgs).slice(0, 500)}`);

    // positive control FIRST: active controller's power action reaches agent
    const ctrlMark = agent.msgs.length;
    ownerCtrl.send({ v: 1, type: "host.power.action", roomId, action: "LOCK" });
    const ctrlGot = await agent.waitFor((m) => m.type === "host.power.action", 4000, ctrlMark);
    assert.ok(ctrlGot, "positive control failed: owner host.power.action did not reach agent");

    const stage = { avgMs: 1, p50Ms: 1, p90Ms: 1, p99Ms: 1 };
    const probes: { label: string; msg: Record<string, unknown> }[] = [
      { label: "host.power.action", msg: { v: 1, type: "host.power.action", roomId, action: "SHUTDOWN" } },
      { label: "input.pen", msg: { v: 1, type: "input.pen", roomId, pressure: 100, x: 10, y: 10 } },
      { label: "clip.text_change", msg: { v: 1, type: "clip.text_change", roomId, text: "viewer-pwn" } },
      { label: "file.parallel.init", msg: { v: 1, type: "file.parallel.init", roomId, transferId: "tv1", fileName: "x.txt", sizeBytes: 10, chunkSize: 1024 } },
    ];
    for (const probe of probes) {
      const agentMark = agent.msgs.length;
      const viewerMark = viewer.msgs.length;
      viewer.send(probe.msg);
      await sleep(600);
      const leaked = agent.msgs.slice(agentMark).filter((m) => m.type === probe.msg.type);
      assert.equal(leaked.length, 0, `viewer ${probe.label} was relayed to agent: ${JSON.stringify(leaked)}`);
      const errs = viewer.msgs.slice(viewerMark).filter((m) => m.type === "error");
      const viewOnly = viewer.msgs.slice(viewerMark).some((m) => /VIEW_ONLY|view.only|viewOnly|观看模式/i.test(JSON.stringify(m)));
      assert.ok(viewOnly || errs.length > 0, `viewer ${probe.label}: no error reply (msgs=${JSON.stringify(viewer.msgs.slice(viewerMark))})`);
      assert.ok(viewOnly, `viewer ${probe.label}: error is not VIEW_ONLY: ${JSON.stringify(viewer.msgs.slice(viewerMark))}`);
    }

    // viewer CAN receive QoS from agent
    const viewerMark = viewer.msgs.length;
    const stageSet = { capture: stage, encode: stage, pacer: stage, network: stage, decode: stage, render: stage };
    agent.send({ v: 1, type: "media.qos.stats", roomId, stages: stageSet, fps: { capture: 30, encode: 30, recv: 30, render: 30 }, fec: { recovered: 0, lost: 0 }, transport: "ws_relay" });
    const qos = await viewer.waitFor((m) => m.type === "media.qos.stats", 4000, viewerMark);
    assert.ok(qos, `viewer did not receive media.qos.stats from agent; msgs=${JSON.stringify(viewer.msgs.slice(viewerMark)).slice(0, 500)}`);
    viewer.close(); ownerCtrl.close(); agent.close();
  } finally { await s.stop(); }
});

// ===========================================================================
// D4. Guest cannot self-approve room.confirm.reply (V13-08)
// ===========================================================================
test("D: guest cannot self-approve room.confirm.reply; agent (host) approval still attaches the guest", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "guest_owner"), 200);
    const owner = await login(s.base, "guest_owner");
    const { client: agent, hello } = await connectAgent(s.base, "guest_owner", "GuestRig");
    const deviceId = hello.deviceId as string;

    async function pendingGuest() {
      const inv = await reqJson(s.base, "/api/v1/guest/create", post({ deviceId, confirmRequired: true }, owner.token));
      assert.equal(inv.status, 200, `guest/create -> ${inv.status} ${inv.text.slice(0, 300)}`);
      const guest = await connectWs(`${wsBase(s.base)}/ws/controller`);
      const agentMark = agent.msgs.length;
      guest.send({ v: 1, type: "guest.join", token: inv.body.token, name: "GuestProbe" });
      const reqMsg = await agent.waitFor((m) => m.type === "room.confirm.request", 5000, agentMark);
      assert.ok(reqMsg?.guestId, `no room.confirm.request to agent: ${JSON.stringify(reqMsg)}`);
      return { guest, guestId: reqMsg.guestId as string };
    }

    // (1) self-approval attempt from the guest socket itself
    const first = await pendingGuest();
    const agentMark = agent.msgs.length;
    first.guest.send({ v: 1, type: "room.confirm.reply", guestId: first.guestId, approved: true });
    await sleep(700);
    const approvals = agent.msgs.slice(agentMark).filter((m) => m.type === "room.confirm.reply" && m.approved === true);
    assert.equal(approvals.length, 0, `guest self-approval reached agent: ${JSON.stringify(approvals)}`);
    const selfJoined = first.guest.msgs.some((m) => m.type === "room.joined");
    assert.equal(selfJoined, false, "guest attached itself via self-approval (room.joined received)");
    first.guest.close();

    // (2) legitimate host (agent socket) approval attaches a fresh guest
    const second = await pendingGuest();
    agent.send({ v: 1, type: "room.confirm.reply", guestId: second.guestId, approved: true });
    const attached = await second.guest.waitFor((m) => m.type === "room.joined", 5000);
    assert.ok(attached, `agent-approved guest was not attached; msgs=${JSON.stringify(second.guest.msgs).slice(0, 500)}`);
    second.guest.close(); agent.close();
  } finally { await s.stop(); }
});

// ===========================================================================
// D5. Unauthenticated WS cannot reach v2/v8/v11 fallthrough handlers (V13-10)
// ===========================================================================
test("D: unauthenticated WS cannot reach v2/v8/v11 fallthrough handlers (no relay to agent)", async () => {
  const s = await startServer();
  try {
    const { agent, deviceId, roomId } = await setupRoom(s);
    const anon = await connectWs(`${wsBase(s.base)}/ws/controller`);
    const probes: { label: string; msg: Record<string, unknown> }[] = [
      { label: "v2 chat.message", msg: { v: 1, type: "chat.message", roomId, text: "anon-probe" } },
      { label: "v2 flat relay (clipboard.sync)", msg: { v: 1, type: "clipboard.sync", roomId, text: "anon-clip" } },
      { label: "v11 host.power.action", msg: { v: 1, type: "host.power.action", roomId, action: "SHUTDOWN" } },
      { label: "v8 file.list", msg: { v: 1, type: "file.list", deviceId, roomId, path: "/" } },
    ];
    for (const probe of probes) {
      const agentMark = agent.msgs.length;
      anon.send(probe.msg);
      await sleep(550);
      const leaked = agent.msgs.slice(agentMark).filter((m) => m.type === probe.msg.type);
      assert.equal(leaked.length, 0, `unauthenticated ${probe.label} reached agent: ${JSON.stringify(leaked)}`);
    }
    // sender should have been refused (error replies) or disconnected — silent success is a fail
    const errCount = anon.msgs.filter((m) => m.type === "error").length;
    assert.ok(errCount >= 1 || anon.closed(), `unauthenticated probes produced neither errors nor close (errors=${errCount}, closed=${anon.closed()})`);
    anon.close(); agent.close();
  } finally { await s.stop(); }
});

// ===========================================================================
// E. WS abuse: oversize frame + message flood (V13-15)
// ===========================================================================
test("E: oversize frame (>8MiB) closes the socket; server stays alive", async () => {
  const s = await startServer();
  try {
    const c = await connectWs(`${wsBase(s.base)}/ws/controller`);
    let sendErr = "";
    try { c.sendRaw(Buffer.alloc(9 * 1024 * 1024, 0x61)); } catch (e) { sendErr = String(e); }
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !c.closed()) await sleep(50);
    assert.ok(c.closed(), `oversize binary frame did not close socket (sendErr=${sendErr})`);
    assert.ok([1009, 1008, 1013, 4008, 1006].includes(c.closeCode() as number),
      `oversize close code ${c.closeCode()} unexpected`);
    // server alive: health + fresh login flow
    const h = await reqJson(s.base, "/api/health");
    assert.equal(h.status, 200, "server died after oversize frame");
    assert.equal(await register(s.base, "post_oversize"), 200);
    const { token } = await login(s.base, "post_oversize");
    assert.ok(token, "login broken after oversize frame");
    c.close();
  } finally { await s.stop(); }
});

test("E: message flood trips WsRateGuard (close 1008/1013/4008) without crashing the server", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "flood_user"), 200);
    const { token } = await login(s.base, "flood_user");
    const c = await connectController(s.base, token);
    // 800 rapid small frames (guard default: 600 / 10s window)
    for (let i = 0; i < 800; i++) c.send({ v: 1, type: "devices.list" });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !c.closed()) await sleep(50);
    assert.ok(c.closed(), "flood of 800 frames did not trip WsRateGuard (socket still open)");
    assert.ok([1008, 1013, 4008].includes(c.closeCode() as number),
      `flood close code ${c.closeCode()} (expected 1008/1013 per spec, 4008 accepted as app rate-limit code)`);
    const h = await reqJson(s.base, "/api/health");
    assert.equal(h.status, 200, "server crashed after WS flood");
    c.close();
  } finally { await s.stop(); }
});

// ===========================================================================
// F. Guest WS impersonation & assist control/cancel authorization regressions
// ===========================================================================
test("F: guest joining with victim username cannot impersonate account or receive owner broadcasts; logged-in controller keeps account state", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "victim_owner"), 200);
    const owner = await login(s.base, "victim_owner");
    const { client: agent1, hello: hello1 } = await connectAgent(s.base, "victim_owner", "VictimRig1");
    const { client: agent2, hello: hello2 } = await connectAgent(s.base, "victim_owner", "VictimRig2");
    const dev1 = hello1.deviceId as string;
    const dev2 = hello2.deviceId as string;

    // Mint an invite on dev1 and join as an unauthenticated guest using the victim's username.
    const inv1 = await reqJson(s.base, "/api/v1/guest/create", post({ deviceId: dev1, confirmRequired: false }, owner.token));
    assert.equal(inv1.status, 200, `guest/create failed: ${inv1.status} ${inv1.text}`);
    const guest = await connectWs(`${wsBase(s.base)}/ws/controller`);
    guest.send({ v: 1, type: "guest.join", token: inv1.body.token, name: "victim_owner" });
    const gJoined = await guest.waitFor((m) => m.type === "room.joined", 5000);
    assert.ok(gJoined, `guest join failed: ${JSON.stringify(guest.msgs)}`);

    // (1) devices.list must be rejected with unauthorized (no device list leaked)
    const listMark = guest.msgs.length;
    guest.send({ v: 1, type: "devices.list" });
    const listErr = await guest.waitFor((m) => m.type === "error" && m.code === "unauthorized", 4000, listMark);
    assert.ok(listErr, `guest devices.list not rejected: ${JSON.stringify(guest.msgs.slice(listMark))}`);
    assert.equal(guest.msgs.slice(listMark).some((m) => m.type === "devices"), false, "guest received victim devices list");

    // (2) room.join on victim's second device must be rejected with unauthorized
    const joinMark = guest.msgs.length;
    const agent2Mark = agent2.msgs.length;
    guest.send({ v: 1, type: "room.join", deviceId: dev2, quality: "hd", takeover: true });
    const joinErr = await guest.waitFor((m) => m.type === "error" && m.code === "unauthorized", 4000, joinMark);
    assert.ok(joinErr, `guest room.join not rejected: ${JSON.stringify(guest.msgs.slice(joinMark))}`);
    await sleep(300);
    assert.equal(agent2.msgs.slice(agent2Mark).some((m) => m.type === "room.request"), false, "guest triggered room.request on victim's second device");

    // (3) guest.create, agent.update.check, and v8 app.catalog.query must all be rejected with unauthorized
    for (const probe of [
      { label: "guest.create", msg: { v: 1, type: "guest.create", deviceId: dev2 } },
      { label: "agent.update.check", msg: { v: 1, type: "agent.update.check", deviceId: dev2 } },
      { label: "app.catalog.query", msg: { v: 1, type: "app.catalog.query", deviceId: dev2 } },
    ]) {
      const m0 = guest.msgs.length;
      guest.send(probe.msg);
      const err = await guest.waitFor((m) => m.type === "error" && m.code === "unauthorized", 4000, m0);
      assert.ok(err, `guest ${probe.label} not rejected with unauthorized: ${JSON.stringify(guest.msgs.slice(m0))}`);
    }

    // (4) Owner-only broadcasts for dev2 must NOT be delivered to the impersonating guest
    const bcastMark = guest.msgs.length;
    agent2.send({ v: 1, type: "agent.update.status", deviceId: dev2, status: "idle", currentVersion: "1.0.0" });
    await sleep(400);
    assert.equal(
      guest.msgs.slice(bcastMark).some((m) => m.type === "agent.update.status" && m.deviceId === dev2),
      false,
      "impersonating guest received owner-only agent.update.status broadcast",
    );

    // (5) Positive control: an already logged-in controller joining a guest invite keeps verified account state
    const inv2 = await reqJson(s.base, "/api/v1/guest/create", post({ deviceId: dev1, confirmRequired: false }, owner.token));
    assert.equal(inv2.status, 200);
    const loggedInCtrl = await connectController(s.base, owner.token);
    loggedInCtrl.send({ v: 1, type: "guest.join", token: inv2.body.token, name: "OwnerInGuestRoom" });
    const ownerGuestJoined = await loggedInCtrl.waitFor((m) => m.type === "room.joined", 5000);
    assert.ok(ownerGuestJoined, "logged-in controller failed to join guest invite");
    const ownerListMark = loggedInCtrl.msgs.length;
    loggedInCtrl.send({ v: 1, type: "devices.list" });
    const ownerDevices = await loggedInCtrl.waitFor((m) => m.type === "devices", 4000, ownerListMark);
    assert.ok(ownerDevices, `logged-in controller lost account state after guest.join: ${JSON.stringify(loggedInCtrl.msgs.slice(ownerListMark))}`);

    guest.close(); loggedInCtrl.close(); agent1.close(); agent2.close();
  } finally { await s.stop(); }
});

test("F: view-only assist guest cannot self-promote or cancel; host can grant control and active guest can send input/commands", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "assist_host"), 200);
    assert.equal(await register(s.base, "assist_other"), 200);
    const host = await login(s.base, "assist_host");
    const other = await login(s.base, "assist_other");
    const { client: agent, hello } = await connectAgent(s.base, "assist_host", "AssistRig");
    const deviceId = hello.deviceId as string;

    // Mint a view-only assist invite link
    const inv = await reqJson(s.base, "/api/v1/assist/invite", post({ deviceId, controlMode: "view" }, host.token));
    assert.equal(inv.status, 200, `assist/invite failed: ${inv.status} ${inv.text}`);

    const guest = await connectWs(`${wsBase(s.base)}/ws/controller`);
    guest.send({ v: 1, type: "assist.join", invite: inv.body.token, guestId: "assist-g1", guestName: "assist_host", requestedMode: "view" });
    const pendingOrJoined = await guest.waitFor((m) => m.type === "room.joined" || m.type === "assist.join.pending", 5000);
    assert.ok(pendingOrJoined, `assist guest join failed: ${JSON.stringify(guest.msgs)}`);
    let joined = pendingOrJoined.type === "room.joined" ? pendingOrJoined : null;
    if (!joined && pendingOrJoined.type === "assist.join.pending") {
      agent.send({ v: 1, type: "assist.confirm", roomId: pendingOrJoined.roomId, requestId: pendingOrJoined.requestId, deviceId, guestId: "assist-g1", approved: true, mode: "view" });
      joined = await guest.waitFor((m) => m.type === "room.joined", 5000);
    }
    assert.ok(joined, `assist guest did not attach after confirm: ${JSON.stringify(guest.msgs)}`);
    const roomId = joined.room?.roomId ?? joined.roomId;
    assert.ok(roomId, `roomId missing: ${JSON.stringify(joined)}`);

    // (1) View-only assist guest cannot call devices.list (even with guestName === host username)
    const devListMark = guest.msgs.length;
    guest.send({ v: 1, type: "devices.list" });
    const devListErr = await guest.waitFor((m) => m.type === "error" && m.code === "unauthorized", 4000, devListMark);
    assert.ok(devListErr, `assist guest devices.list not rejected: ${JSON.stringify(guest.msgs.slice(devListMark))}`);

    // (2) View-only assist guest cannot self-promote via assist.control_mode
    const modeMark = guest.msgs.length;
    guest.send({ v: 1, type: "assist.control_mode", roomId, guestId: "assist-g1", mode: "control" });
    const modeErr = await guest.waitFor((m) => m.type === "error" && m.code === "permission_denied", 4000, modeMark);
    assert.ok(modeErr, `view-only assist guest assist.control_mode not denied: ${JSON.stringify(guest.msgs.slice(modeMark))}`);

    // Confirm guest is still view-only and cannot send input
    const inputDeniedMark = guest.msgs.length;
    const agentMark1 = agent.msgs.length;
    guest.send({ v: 1, type: "input", roomId, seq: 1, event: { kind: "mouse.move", x: 0.5, y: 0.5 } });
    const viewOnlyErr = await guest.waitFor((m) => m.type === "error" && m.code === "VIEW_ONLY", 4000, inputDeniedMark);
    assert.ok(viewOnlyErr, `guest input should still be VIEW_ONLY: ${JSON.stringify(guest.msgs.slice(inputDeniedMark))}`);
    await sleep(250);
    assert.equal(agent.msgs.slice(agentMark1).some((m) => m.type === "input"), false, "denied guest input reached agent");

    // (3) View-only assist guest cannot cancel via assist.cancel
    const cancelMark = guest.msgs.length;
    const agentCancelMark = agent.msgs.length;
    guest.send({ v: 1, type: "assist.cancel", roomId });
    const cancelErr = await guest.waitFor((m) => m.type === "error" && m.code === "permission_denied", 4000, cancelMark);
    assert.ok(cancelErr, `assist guest assist.cancel not denied: ${JSON.stringify(guest.msgs.slice(cancelMark))}`);
    await sleep(250);
    assert.equal(agent.msgs.slice(agentCancelMark).some((m) => m.type === "assist.cancel"), false, "guest assist.cancel reached agent");

    // (4) Unrelated logged-in user cannot switch mode or cancel via WS
    const otherCtrl = await connectController(s.base, other.token);
    const otherMark = otherCtrl.msgs.length;
    otherCtrl.send({ v: 1, type: "assist.control_mode", roomId, guestId: "assist-g1", mode: "control" });
    const otherModeErr = await otherCtrl.waitFor((m) => m.type === "error" && m.code === "permission_denied", 4000, otherMark);
    assert.ok(otherModeErr, `unrelated user assist.control_mode not denied: ${JSON.stringify(otherCtrl.msgs.slice(otherMark))}`);
    const otherCancelMark = otherCtrl.msgs.length;
    otherCtrl.send({ v: 1, type: "assist.cancel", roomId });
    const otherCancelErr = await otherCtrl.waitFor((m) => m.type === "error" && m.code === "permission_denied", 4000, otherCancelMark);
    assert.ok(otherCancelErr, `unrelated user assist.cancel not denied: ${JSON.stringify(otherCtrl.msgs.slice(otherCancelMark))}`);

    // (5) Positive control: owner grants control mode to the target guest socket -> guest can now send input & room.command
    const hostCtrl = await connectController(s.base, host.token);
    const grantMark = guest.msgs.length;
    hostCtrl.send({ v: 1, type: "assist.control_mode", roomId, guestId: "assist-g1", mode: "control" });
    const granted = await guest.waitFor((m) => m.type === "assist.control_mode" && m.mode === "control", 4000, grantMark);
    assert.ok(granted, `host assist.control_mode grant did not reach guest: ${JSON.stringify(guest.msgs.slice(grantMark))}`);

    const agentInputMark = agent.msgs.length;
    guest.send({ v: 1, type: "input", roomId, seq: 2, event: { kind: "mouse.move", x: 0.25, y: 0.75 } });
    const relayedInput = await agent.waitFor((m) => m.type === "input" && m.seq === 2, 4000, agentInputMark);
    assert.ok(relayedInput, `authorized control-mode assist guest input was not relayed to agent`);

    const agentCmdMark = agent.msgs.length;
    guest.send({ v: 1, type: "room.command", roomId, command: { kind: "channel", index: 0 } });
    const relayedCmd = await agent.waitFor((m) => m.type === "room.command.set", 4000, agentCmdMark);
    assert.ok(relayedCmd, `authorized control-mode assist guest room.command was not relayed to agent`);

    // (6) Positive control: owner cancels assist via WS
    const hostCancelMark = guest.msgs.length;
    hostCtrl.send({ v: 1, type: "assist.cancel", roomId });
    const cancelled = await guest.waitFor((m) => m.type === "assist.cancel", 4000, hostCancelMark);
    assert.ok(cancelled, `owner assist.cancel did not reach guest: ${JSON.stringify(guest.msgs.slice(hostCancelMark))}`);

    guest.close(); otherCtrl.close(); hostCtrl.close(); agent.close();
  } finally { await s.stop(); }
});

test("F: POST /api/v1/assist/cancel rejects unauthorized roomId-only, empty, and unknown-room requests; owner roomId-only succeeds", async () => {
  const s = await startServer();
  try {
    assert.equal(await register(s.base, "cancel_owner"), 200);
    assert.equal(await register(s.base, "cancel_attacker"), 200);
    const owner = await login(s.base, "cancel_owner");
    const attacker = await login(s.base, "cancel_attacker");
    const { client: agent, hello } = await connectAgent(s.base, "cancel_owner", "CancelRig");
    const deviceId = hello.deviceId as string;

    const inv = await reqJson(s.base, "/api/v1/assist/invite", post({ deviceId, controlMode: "view" }, owner.token));
    assert.equal(inv.status, 200);
    const guest = await connectWs(`${wsBase(s.base)}/ws/controller`);
    guest.send({ v: 1, type: "assist.join", invite: inv.body.token, guestId: "cancel-g1", guestName: "Helper" });
    const pendingOrJoined = await guest.waitFor((m) => m.type === "room.joined" || m.type === "assist.join.pending", 5000);
    assert.ok(pendingOrJoined, `assist join failed: ${JSON.stringify(guest.msgs)}`);
    let joined = pendingOrJoined.type === "room.joined" ? pendingOrJoined : null;
    if (!joined && pendingOrJoined.type === "assist.join.pending") {
      agent.send({ v: 1, type: "assist.confirm", roomId: pendingOrJoined.roomId, requestId: pendingOrJoined.requestId, deviceId, guestId: "cancel-g1", approved: true, mode: "view" });
      joined = await guest.waitFor((m) => m.type === "room.joined", 5000);
    }
    assert.ok(joined, `assist guest did not attach: ${JSON.stringify(guest.msgs)}`);
    const roomId = joined.room?.roomId ?? joined.roomId;
    assert.ok(roomId);

    // (1) Missing both deviceId and roomId -> 400
    const emptyRes = await reqJson(s.base, "/api/v1/assist/cancel", post({}, attacker.token));
    assert.equal(emptyRes.status, 400, `expected 400 for empty cancel, got ${emptyRes.status}: ${emptyRes.text}`);

    // (2) Unresolvable roomId -> 404
    const missingRes = await reqJson(s.base, "/api/v1/assist/cancel", post({ roomId: "no-such-room-id" }, owner.token));
    assert.equal(missingRes.status, 404, `expected 404 for unknown roomId, got ${missingRes.status}: ${missingRes.text}`);

    // (3) Unauthorized attacker passing only roomId -> 403
    const unauthRes = await reqJson(s.base, "/api/v1/assist/cancel", post({ roomId }, attacker.token));
    assert.equal(unauthRes.status, 403, `expected 403 for unauthorized roomId-only cancel, got ${unauthRes.status}: ${unauthRes.text}`);

    // (4) Owner passing only roomId -> 200 and revokes the live ticket
    const ownerRes = await reqJson(s.base, "/api/v1/assist/cancel", post({ roomId }, owner.token));
    assert.equal(ownerRes.status, 200, `expected 200 for owner roomId-only cancel, got ${ownerRes.status}: ${ownerRes.text}`);
    assert.ok(ownerRes.body?.revokedTickets >= 1, `expected revokedTickets >= 1, got ${JSON.stringify(ownerRes.body)}`);

    guest.close(); agent.close();
  } finally { await s.stop(); }
});

// ===========================================================================
// G. Admin RBAC unification (YOYO_ADMIN_USERS + YOYO_DISABLE_FIRST_USER_ADMIN)
//    and strict WoL ownership, MAC binding, zero-UDP rejection, and audit logs
// ===========================================================================
async function bindUdpSink(): Promise<{ port: number; packets: Buffer[]; close: () => Promise<void> }> {
  const sock = dgram.createSocket("udp4");
  const packets: Buffer[] = [];
  sock.on("message", (msg) => packets.push(Buffer.from(msg)));
  await new Promise<void>((resolve, reject) => {
    sock.once("error", reject);
    sock.bind(0, "127.0.0.1", () => resolve());
  });
  const port = sock.address().port;
  return {
    port,
    packets,
    close: () => new Promise<void>((resolve) => sock.close(() => resolve())),
  };
}

test("G: YOYO_ADMIN_USERS overrides first-registered-user fallback across all admin endpoints and WoL options", async () => {
  const udp = await bindUdpSink();
  const s = await startServer({ YOYO_ADMIN_USERS: "ops_admin" });
  try {
    assert.equal(await register(s.base, "first_user"), 200);
    assert.equal(await register(s.base, "ops_admin"), 200);
    const first = await login(s.base, "first_user");
    const admin = await login(s.base, "ops_admin");

    const firstAgent = await connectAgent(s.base, "first_user", "FirstUserRig");
    const adminAgent = await connectAgent(s.base, "ops_admin", "OpsAdminRig");
    const firstDev = firstAgent.hello.deviceId as string;
    const adminDev = adminAgent.hello.deviceId as string;

    // Create a live room on adminDev so POST /api/v1/security/watermark can succeed for ops_admin.
    const adminCtrl = await connectController(s.base, admin.token);
    adminCtrl.send({ v: 1, type: "room.join", deviceId: adminDev, quality: "hd" });
    const joined = await adminCtrl.waitFor((m) => m.type === "room.joined", 6000);
    assert.ok(joined, "ops_admin room.join failed");
    const roomId = joined.room?.roomId ?? joined.roomId;
    assert.ok(roomId);

    // first_user must be denied (403) on all admin endpoints despite registering first.
    assert.equal((await reqJson(s.base, "/api/v1/security/audit/export", get(first.token))).status, 403);
    assert.equal((await reqJson(s.base, "/api/v1/security/cidr", get(first.token))).status, 403);
    assert.equal((await reqJson(s.base, "/api/v1/security/cidr", post({ allowlist: ["127.0.0.1/32"] }, first.token))).status, 403);
    assert.equal((await reqJson(s.base, "/api/v1/security/cidr", put({ allowlist: ["127.0.0.1/32"] }, first.token))).status, 403);
    assert.equal((await reqJson(s.base, "/api/v1/security/watermark", post({ roomId, enabled: true }, first.token))).status, 403);

    // first_user must also be treated as non-admin for WoL port/broadcast restrictions.
    const MAC = "AA:BB:CC:DD:EE:FF";
    for (const route of [`/api/v1/device/${firstDev}/wol`, `/api/v1/devices/${firstDev}/wol`]) {
      const badPort = await reqJson(s.base, route, post({ mac: MAC, broadcast: "127.0.0.1", port: udp.port }, first.token));
      assert.equal(badPort.status, 403, `first_user non-standard WoL port on ${route} -> ${badPort.status}`);
      const badHost = await reqJson(s.base, route, post({ mac: MAC, broadcast: "8.8.8.8", port: 9 }, first.token));
      assert.equal(badHost.status, 403, `first_user public broadcast on ${route} -> ${badHost.status}`);
    }
    await sleep(150);
    assert.equal(udp.packets.length, 0, "rejected first_user WoL emitted UDP packet");

    // ops_admin (listed in YOYO_ADMIN_USERS) succeeds on all admin endpoints and non-standard WoL port.
    assert.equal((await reqJson(s.base, "/api/v1/security/audit/export", get(admin.token))).status, 200);
    assert.equal((await reqJson(s.base, "/api/v1/security/cidr", get(admin.token))).status, 200);
    assert.equal((await reqJson(s.base, "/api/v1/security/cidr", post({ allowlist: ["127.0.0.1/32"], denylist: [], trustedProxies: [] }, admin.token))).status, 200);
    assert.equal((await reqJson(s.base, "/api/v1/security/cidr", put({ allowlist: [], denylist: [], trustedProxies: [] }, admin.token))).status, 200);
    assert.equal((await reqJson(s.base, "/api/v1/security/watermark", post({ roomId, enabled: true, opacity: 0.2 }, admin.token))).status, 200);

    const adminWol = await reqJson(s.base, `/api/v1/device/${adminDev}/wol`, post({ mac: MAC, broadcast: "127.0.0.1", port: udp.port }, admin.token));
    assert.equal(adminWol.status, 200, `ops_admin WoL -> ${adminWol.status} ${adminWol.text}`);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && udp.packets.length === 0) await sleep(20);
    assert.equal(udp.packets.length, 1, "ops_admin WoL did not deliver magic packet");
    assert.equal(udp.packets[0].length, 102, "expected 102-byte WoL magic packet");

    adminCtrl.close(); firstAgent.client.close(); adminAgent.client.close();
  } finally {
    await s.stop();
    await udp.close();
  }
});

test("G: YOYO_DISABLE_FIRST_USER_ADMIN=1 disables first-user admin bootstrap when YOYO_ADMIN_USERS is empty", async () => {
  const s = await startServer({ YOYO_ADMIN_USERS: "", YOYO_DISABLE_FIRST_USER_ADMIN: "1" });
  try {
    assert.equal(await register(s.base, "solo_first"), 200);
    const solo = await login(s.base, "solo_first");

    assert.equal((await reqJson(s.base, "/api/v1/security/audit/export", get(solo.token))).status, 403);
    assert.equal((await reqJson(s.base, "/api/v1/security/cidr", get(solo.token))).status, 403);
    assert.equal((await reqJson(s.base, "/api/v1/security/cidr", post({ allowlist: ["127.0.0.1/32"] }, solo.token))).status, 403);
    assert.equal((await reqJson(s.base, "/api/v1/security/watermark", post({ roomId: "r1", enabled: true }, solo.token))).status, 403);
  } finally { await s.stop(); }
});

test("G: both WoL routes enforce device ownership (404 + zero UDP), MAC binding (403 + zero UDP), and unconditional audit + lastWol", async () => {
  const udp = await bindUdpSink();
  const s = await startServer();
  try {
    // wol_admin is first registered user (admin); wol_member is non-admin.
    assert.equal(await register(s.base, "wol_admin"), 200);
    assert.equal(await register(s.base, "wol_member"), 200);
    const admin = await login(s.base, "wol_admin");
    const member = await login(s.base, "wol_member");

    const adminAgent = await connectAgent(s.base, "wol_admin", "AdminWolRig");
    const memberAgent1 = await connectAgent(s.base, "wol_member", "MemberBoundRig");
    const memberAgent2 = await connectAgent(s.base, "wol_member", "MemberUnboundRig");
    const adminDev = adminAgent.hello.deviceId as string;
    const memberBoundDev = memberAgent1.hello.deviceId as string;
    const memberUnboundDev = memberAgent2.hello.deviceId as string;

    const STORED_MAC = "AA:BB:CC:DD:EE:FF";
    const OTHER_MAC = "11:22:33:44:55:66";

    // Bind a stored MAC on memberBoundDev.
    const patchRes = await reqJson(s.base, `/api/v1/device/${memberBoundDev}/detail`, patch({ mac: STORED_MAC }, member.token));
    assert.equal(patchRes.status, 200, `PATCH device detail failed: ${patchRes.status} ${patchRes.text}`);
    assert.equal((patchRes.body?.device as Record<string, unknown> | undefined)?.token, undefined, "PATCH device detail must not leak device token");

    // (1) Unknown device ID -> HTTP 404 + zero UDP packets on BOTH routes (even for admin targeting loopback udp.port).
    for (const route of ["/api/v1/device/nonexistent-device-id/wol", "/api/v1/devices/nonexistent-device-id/wol"]) {
      const rAdmin = await reqJson(s.base, route, post({ mac: STORED_MAC, broadcast: "127.0.0.1", port: udp.port }, admin.token));
      assert.equal(rAdmin.status, 404, `admin unknown device on ${route} -> ${rAdmin.status}`);
      const rMember = await reqJson(s.base, route, post({ mac: STORED_MAC, broadcast: "127.0.0.1", port: 9 }, member.token));
      assert.equal(rMember.status, 404, `member unknown device on ${route} -> ${rMember.status}`);
    }

    // (2) Cross-user device ID -> HTTP 404 + zero UDP packets on BOTH routes.
    for (const route of [`/api/v1/device/${memberBoundDev}/wol`, `/api/v1/devices/${memberBoundDev}/wol`]) {
      const rCrossAdmin = await reqJson(s.base, route, post({ mac: STORED_MAC, broadcast: "127.0.0.1", port: udp.port }, admin.token));
      assert.equal(rCrossAdmin.status, 404, `cross-user admin on ${route} -> ${rCrossAdmin.status}`);
    }
    for (const route of [`/api/v1/device/${adminDev}/wol`, `/api/v1/devices/${adminDev}/wol`]) {
      const rCrossMember = await reqJson(s.base, route, post({ mac: STORED_MAC, broadcast: "127.0.0.1", port: 9 }, member.token));
      assert.equal(rCrossMember.status, 404, `cross-user member on ${route} -> ${rCrossMember.status}`);
    }

    // (3) Non-admin MAC override mismatch when device.mac is set -> HTTP 403 + zero UDP packets + no lastWol/audit.
    for (const route of [`/api/v1/device/${memberBoundDev}/wol`, `/api/v1/devices/${memberBoundDev}/wol`]) {
      const rMismatch = await reqJson(s.base, route, post({ mac: OTHER_MAC, broadcast: "127.0.0.1", port: 9 }, member.token));
      assert.equal(rMismatch.status, 403, `non-admin MAC mismatch on ${route} -> ${rMismatch.status} ${rMismatch.text}`);
    }
    await sleep(150);
    assert.equal(udp.packets.length, 0, "rejected WoL requests emitted unexpected UDP packets");

    const detailBefore = await reqJson(s.base, `/api/v1/device/${memberBoundDev}/detail`, get(member.token));
    assert.equal(detailBefore.status, 200);
    assert.ok(!detailBefore.body?.device?.lastWol, `expected no lastWol before accepted WoL, got ${detailBefore.body?.device?.lastWol}`);

    // (4) Non-admin matching MAC (normalized) succeeds on /api/v1/device/:id/wol and updates lastWol + audit.
    const okV1 = await reqJson(s.base, `/api/v1/device/${memberBoundDev}/wol`, post({ mac: "aa-bb-cc-dd-ee-ff", broadcast: "127.0.0.1", port: 9 }, member.token));
    assert.equal(okV1.status, 200, `v1 device WoL -> ${okV1.status} ${okV1.text}`);
    assert.equal(okV1.body.ok, true);
    assert.equal(okV1.body.port, 9);
    assert.equal(okV1.body.host, "127.0.0.1");

    const detailAfterV1 = await reqJson(s.base, `/api/v1/device/${memberBoundDev}/detail`, get(member.token));
    const lastWol1 = detailAfterV1.body?.device?.lastWol as number;
    assert.ok(typeof lastWol1 === "number" && lastWol1 > 0, `lastWol not recorded after /api/v1/device/:id/wol: ${JSON.stringify(detailAfterV1.body)}`);

    // (5) Non-admin omitted MAC (uses stored device.mac) succeeds on /api/v1/devices/:id/wol with preserved response shape + audit + lastWol.
    await sleep(20);
    const okV11 = await reqJson(s.base, `/api/v1/devices/${memberBoundDev}/wol`, post({ broadcast: "127.0.0.1", port: 9 }, member.token));
    assert.equal(okV11.status, 200, `v11 devices WoL -> ${okV11.status} ${okV11.text}`);
    assert.equal(okV11.body.ok, true);
    assert.equal(okV11.body.queued, true);
    assert.equal(okV11.body.mac, STORED_MAC);

    const detailAfterV11 = await reqJson(s.base, `/api/v1/device/${memberBoundDev}/detail`, get(member.token));
    const lastWol2 = detailAfterV11.body?.device?.lastWol as number;
    assert.ok(typeof lastWol2 === "number" && lastWol2 >= lastWol1, `lastWol not updated after /api/v1/devices/:id/wol: ${lastWol2} vs ${lastWol1}`);

    // (6) Non-admin with empty device.mac is allowed to provide body.mac.
    const okUnbound = await reqJson(s.base, `/api/v1/devices/${memberUnboundDev}/wol`, post({ mac: OTHER_MAC, broadcast: "127.0.0.1", port: 9 }, member.token));
    assert.equal(okUnbound.status, 200, `unbound device WoL -> ${okUnbound.status} ${okUnbound.text}`);

    // (7) Positive control: admin WoL on owned device delivers real UDP packet and writes audit logs.
    const adminWol = await reqJson(s.base, `/api/v1/devices/${adminDev}/wol`, post({ mac: STORED_MAC, broadcast: "127.0.0.1", port: udp.port }, admin.token));
    assert.equal(adminWol.status, 200, `admin /api/v1/devices/:id/wol -> ${adminWol.status} ${adminWol.text}`);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && udp.packets.length === 0) await sleep(20);
    assert.equal(udp.packets.length, 1, "accepted admin WoL did not emit UDP magic packet");

    // (8) Verify store audit logs and Zero-Trust audit export recorded device.wol for both routes.
    const memberAudit = await reqJson(s.base, `/api/v1/audit/logs?kind=device.wol&deviceId=${encodeURIComponent(memberBoundDev)}`, get(member.token));
    assert.equal(memberAudit.status, 200, `audit/logs -> ${memberAudit.status} ${memberAudit.text}`);
    const storeWolEvents = Array.isArray(memberAudit.body?.items) ? memberAudit.body.items : [];
    assert.ok(storeWolEvents.length >= 2, `expected >= 2 store device.wol audit entries for memberBoundDev, got ${JSON.stringify(memberAudit.body)}`);

    const ztExport = await reqJson(s.base, `/api/v1/security/audit/export?kind=device.wol&deviceId=${encodeURIComponent(memberBoundDev)}`, get(admin.token));
    assert.equal(ztExport.status, 200, `security/audit/export -> ${ztExport.status} ${ztExport.text}`);
    const ztEvents = Array.isArray(ztExport.body?.audit?.entries) ? ztExport.body.audit.entries : [];
    assert.ok(ztEvents.length >= 2, `expected >= 2 zero-trust device.wol audit entries for memberBoundDev, got ${JSON.stringify(ztExport.body)}`);

    adminAgent.client.close(); memberAgent1.client.close(); memberAgent2.client.close();
  } finally {
    await s.stop();
    await udp.close();
  }
});
