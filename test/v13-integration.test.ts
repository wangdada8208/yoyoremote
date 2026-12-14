/**
 * YoYoRemote v13 — REAL-server integration tests (ops / headers / persistence /
 * signed remote-update / graceful shutdown).
 *
 * Every test spawns the real server (`packages/server/src/index.ts`) on an
 * ephemeral port with a temp YOYO_DATA_DIR and YOYO_STUN_PORT=0
 * YOYO_TURN_PORT=0, then drives it over HTTP/WS only (black-box). No Chromium.
 *
 * Spec: docs/security/AUDIT-v13.md findings V13-01/04/05/15/16 + ops wiring
 * (createOps in v13-ops.ts, LoginLockout/store in v13-store.ts).
 *
 * Run: TMPDIR=/tmp node --test test/v13-integration.test.ts
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, existsSync, readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import { createHash, randomBytes, scryptSync, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import WebSocket from "ws";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "packages/server/src/index.ts");
const METRICS_TOKEN = "v13-metrics-token-test";
const ALLOWED_ORIGIN = "https://allowed.example";
const PW = "CorrectHorseBattery42";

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
  port: number;
  base: string;
  dataDir: string;
  logs: () => string;
  stop: (sig?: NodeJS.Signals) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

async function startServer(extraEnv: Record<string, string> = {}, dataDir?: string): Promise<ServerHandle> {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "yoyo-v13-it-"));
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: "/tmp",
    HOST: "127.0.0.1",
    PORT: String(port),
    YOYO_DATA_DIR: dir,
    YOYO_STUN_PORT: "0",
    YOYO_TURN_PORT: "0",
    YOYO_METRICS_TOKEN: METRICS_TOKEN,
    YOYO_CORS_ORIGINS: ALLOWED_ORIGIN,
    YOYO_REGION: "local",
    ...extraEnv,
  };
  const child = spawn(process.execPath, [ENTRY], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let logBuf = "";
  child.stdout?.on("data", (d) => (logBuf += d.toString()));
  child.stderr?.on("data", (d) => (logBuf += d.toString()));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let lastErr = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        return {
          child, port, base, dataDir: dir,
          logs: () => logBuf,
          stop: async (sig: NodeJS.Signals = "SIGTERM") => {
            const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) =>
              child.once("exit", (code, signal) => res({ code, signal: signal as NodeJS.Signals | null })),
            );
            if (child.exitCode === null) child.kill(sig);
            const winner = await Promise.race([exited, sleep(12_000).then(() => null)]);
            if (!winner) { try { child.kill("SIGKILL"); } catch {} return exited; }
            return winner;
          },
        };
      }
      lastErr = `health status ${r.status}`;
    } catch (e) { lastErr = String(e); }
    await sleep(150);
  }
  try { child.kill("SIGKILL"); } catch {}
  throw new Error(`server did not become healthy on port ${port} (${lastErr})\n--- server log tail ---\n${logBuf.slice(-3000)}`);
}

async function req(base: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
}
async function reqJson(base: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const r = await req(base, path, init);
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
}
function authPost(token: string, obj: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(obj) };
}
async function register(base: string, username: string, password = PW): Promise<number> {
  const r = await reqJson(base, "/api/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) });
  return r.status;
}
async function login(base: string, username: string, password = PW): Promise<{ status: number; token: string }> {
  const r = await reqJson(base, "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) });
  return { status: r.status, token: typeof r.body?.token === "string" ? r.body.token : "" };
}

// ---------------------------------------------------------------------------
// Minimal WS client collecting JSON messages + close info
// ---------------------------------------------------------------------------
interface WsClient {
  ws: WebSocket;
  msgs: any[];
  raw: string[];
  closeCode: () => number | null;
  waitFor: (pred: (m: any) => boolean, ms?: number, fromIndex?: number) => Promise<any | null>;
  send: (obj: unknown) => void;
  close: () => void;
}
function connectWs(url: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs: any[] = [];
    const raw: string[] = [];
    let code: number | null = null;
    const client: WsClient = {
      ws, msgs, raw,
      closeCode: () => code,
      waitFor: async (pred, ms = 4000, fromIndex = 0) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          for (let i = fromIndex; i < msgs.length; i++) if (pred(msgs[i])) return msgs[i];
          await sleep(25);
        }
        return null;
      },
      send: (obj) => { try { ws.send(JSON.stringify(obj)); } catch {} },
      close: () => { try { ws.close(); } catch {} },
    };
    ws.on("message", (data) => {
      const text = data.toString();
      raw.push(text);
      try { msgs.push(JSON.parse(text)); } catch { msgs.push({ __raw: text }); }
    });
    ws.on("close", (c) => { code = c; });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}
/** Register a fake agent over WS; returns client + hello response. */
async function connectAgent(base: string, username: string, password = PW, deviceName = "ProbeRig"): Promise<{ client: WsClient; hello: any }> {
  const wsUrl = base.replace("http://", "ws://") + "/ws/agent";
  const client = await connectWs(wsUrl);
  // Fake-agent behaviour: answer room.request with room.ready so the hub
  // emits room.joined to controllers.
  client.ws.on("message", (d) => {
    try {
      const m = JSON.parse(d.toString());
      if (m.type === "room.request" && typeof m.roomId === "string") {
        client.send({ v: 1, type: "room.ready", roomId: m.roomId, width: 1920, height: 1080, fps: 60 });
      }
    } catch {}
  });
  client.send({ v: 1, type: "hello", username, password, deviceName, os: "linux" });
  const hello = await client.waitFor((m) => m.type === "auth.ok" || m.type === "auth.fail", 6000);
  assert.ok(hello && hello.type === "auth.ok", `agent hello failed: ${JSON.stringify(hello)}`);
  return { client, hello };
}
function collectDeviceIdsFromHealth(): void { /* placeholder for readability */ }

// ===========================================================================
// A. Ops endpoints
// ===========================================================================
describe("A. ops: healthz/readyz/metrics/request-id", () => {
  let s: ServerHandle;
  before(async () => { s = await startServer(); });
  after(async () => { await s.stop(); });

  test("/healthz and /readyz return 200", async () => {
    for (const p of ["/healthz", "/readyz"]) {
      const r = await req(s.base, p);
      assert.equal(r.status, 200, `${p} -> ${r.status}; body=${(await r.text()).slice(0, 300)}\n${s.logs().slice(-1500)}`);
    }
  });

  test("/metrics: anonymous 401/403, wrong token rejected, Bearer token 200 Prometheus text", async () => {
    const anon = await req(s.base, "/metrics");
    assert.ok(anon.status === 401 || anon.status === 403, `anon /metrics -> ${anon.status} (expected 401/403)`);
    await anon.text().catch(() => {});
    const wrong = await req(s.base, "/metrics", { headers: { authorization: "Bearer wrong-token" } });
    assert.ok(wrong.status === 401 || wrong.status === 403, `wrong-token /metrics -> ${wrong.status}`);
    await wrong.text().catch(() => {});
    const ok = await req(s.base, "/metrics", { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
    assert.equal(ok.status, 200, `token /metrics -> ${ok.status}`);
    const ct = ok.headers.get("content-type") ?? "";
    assert.match(ct, /text\/plain/, `metrics content-type ${ct}`);
    const text = await ok.text();
    assert.match(text, /^# (HELP|TYPE) /m, "Prometheus HELP/TYPE lines present");
    assert.match(text, /^yoyoremote_\w+ .*$/m, "yoyoremote_* metric samples present");
    // every non-empty sample line parses as `name{labels} value` or `name value`
    for (const line of text.split("\n").filter((l) => l && !l.startsWith("#"))) {
      assert.match(line, /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})?\s+-?[0-9.eE+-]+$/, `bad prometheus line: ${line}`);
    }
  });

  test("legacy /api/metrics is not anonymous (401/403 anon; 200 with metrics token)", async () => {
    const anon = await req(s.base, "/api/metrics");
    assert.ok(anon.status === 401 || anon.status === 403, `anon /api/metrics -> ${anon.status}`);
    await anon.text().catch(() => {});
    const tok = await req(s.base, "/api/metrics?format=prometheus", { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
    assert.equal(tok.status, 200, `token /api/metrics -> ${tok.status}`);
    await tok.text();
  });

  test("every response carries x-request-id; /api/health reports v10..v13 flags", async () => {
    const h = await reqJson(s.base, "/api/health");
    assert.equal(h.status, 200);
    const rid = h.headers.get("x-request-id");
    assert.ok(rid && rid.length > 0, "x-request-id missing on /api/health");
    const hz = await req(s.base, "/healthz");
    assert.ok(hz.headers.get("x-request-id"), "x-request-id missing on /healthz");
    await hz.text();
    for (const flag of ["v10", "v11", "v12", "v13"]) {
      assert.equal(h.body[flag], true, `/api/health missing ${flag}:true in ${JSON.stringify(h.body).slice(0, 400)}`);
    }
  });
});

// ===========================================================================
// B. Security headers + CORS
// ===========================================================================
describe("B. security headers + CORS allowlist", () => {
  let s: ServerHandle;
  before(async () => { s = await startServer(); });
  after(async () => { await s.stop(); });

  const REQUIRED = ["content-security-policy", "strict-transport-security", "x-content-type-options", "referrer-policy", "permissions-policy"];
  function assertSecurityHeaders(headers: Headers, where: string) {
    for (const name of REQUIRED) {
      const v = headers.get(name);
      assert.ok(v && v.length > 0, `${name} missing on ${where}`);
    }
    assert.match(headers.get("x-content-type-options") ?? "", /nosniff/i);
    assert.match(headers.get("content-security-policy") ?? "", /default-src/, "CSP has default-src");
    assert.match(headers.get("strict-transport-security") ?? "", /max-age=/, "HSTS has max-age");
  }

  test("security headers present on / and on API responses", async () => {
    const home = await req(s.base, "/");
    assert.equal(home.status, 200);
    assertSecurityHeaders(home.headers, "/");
    await home.text();
    const api = await req(s.base, "/api/health");
    assertSecurityHeaders(api.headers, "/api/health");
    await api.text();
    assert.notEqual((home.headers.get("access-control-allow-origin") ?? "").trim(), "*");
  });

  test("CORS: allowed origin echoed (never *), disallowed origin gets no ACAO/*", async () => {
    const allowed = await req(s.base, "/api/health", { headers: { origin: ALLOWED_ORIGIN } });
    assert.equal(allowed.headers.get("access-control-allow-origin"), ALLOWED_ORIGIN, "allowed origin must be echoed exactly");
    await allowed.text();
    const evil = await req(s.base, "/api/health", { headers: { origin: "https://evil.example" } });
    const acao = evil.headers.get("access-control-allow-origin");
    assert.ok(acao === null || (acao !== "*" && acao !== "https://evil.example"), `disallowed origin reflected/starred: ${acao}`);
    await evil.text();
  });

  test("CORS preflight: allowed origin OK+echoed; disallowed origin rejected", async () => {
    const pre = (origin: string) => req(s.base, "/api/login", {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type, authorization" },
    });
    const okPre = await pre(ALLOWED_ORIGIN);
    assert.ok(okPre.status >= 200 && okPre.status < 300, `allowed preflight -> ${okPre.status}`);
    assert.equal(okPre.headers.get("access-control-allow-origin"), ALLOWED_ORIGIN);
    await okPre.text().catch(() => {});
    const badPre = await pre("https://evil.example");
    const acao = badPre.headers.get("access-control-allow-origin");
    const rejected = badPre.status === 403 || acao === null || (acao !== "*" && acao !== "https://evil.example");
    assert.ok(rejected, `disallowed preflight not rejected: status=${badPre.status} acao=${acao}`);
    await badPre.text().catch(() => {});
  });
});

// ===========================================================================
// F. Persistence: sqlite restart survival + legacy store.json import
// ===========================================================================
describe("F. persistence: sqlite", () => {
  test("register + device survive restart on same YOYO_DATA_DIR (YOYO_STORE=sqlite); sqlite file exists", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v13-sqlite-"));
    const dbPath = join(dataDir, "yoyo.db");
    const env = { YOYO_STORE: "sqlite", YOYO_STORE_URL: `sqlite://${dbPath}` };
    let s1 = await startServer(env, dataDir);
    assert.equal(await register(s1.base, "persist_admin"), 200);
    const { token } = await login(s1.base, "persist_admin");
    assert.ok(token, "login token");
    const { client: agent, hello } = await connectAgent(s1.base, "persist_admin");
    const deviceId = hello.deviceId as string;
    assert.ok(deviceId, "deviceId from hello");
    // give store a beat to flush, then stop
    await sleep(300);
    agent.close();
    await s1.stop("SIGTERM");
    assert.ok(existsSync(dbPath) && statSync(dbPath).size > 0, `sqlite file missing/empty at ${dbPath}; dir=${readdirSync(dataDir)}`);

    const s2 = await startServer(env, dataDir);
    try {
      const relogin = await login(s2.base, "persist_admin");
      assert.equal(relogin.status, 200, "login after restart failed");
      const devs = await reqJson(s2.base, "/api/devices", { headers: { authorization: `Bearer ${relogin.token}` } });
      assert.equal(devs.status, 200);
      const ids = (devs.body.devices ?? []).map((d: any) => d.id);
      assert.ok(ids.includes(deviceId), `device ${deviceId} not persisted; got ${JSON.stringify(ids)}`);
    } finally { await s2.stop(); }
  });

  test("legacy store.json auto-imported once into sqlite with a backup file", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v13-legacy-"));
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync("LegacyPass12345", salt, 32).toString("hex");
    const legacy = {
      version: 1,
      accounts: [{ username: "legacy_user", salt, hash, createdAt: Date.now() }],
      devices: [{
        id: "11111111-2222-4333-8444-555555555555", ownerId: "legacy_user", name: "LegacyRig", os: "linux",
        notes: "", tags: [], mac: "", lastWol: 0, pairingCode: "123456", online: false, lastSeen: 0, token: "",
        preferences: {},
      }],
      guestInvites: [], audit: [], deviceGroups: [], keymaps: [],
    };
    writeFileSync(join(dataDir, "store.json"), JSON.stringify(legacy));
    const dbPath = join(dataDir, "yoyo.db");
    const env = { YOYO_STORE: "sqlite", YOYO_STORE_URL: `sqlite://${dbPath}` };

    const s1 = await startServer(env, dataDir);
    const { status, token } = await login(s1.base, "legacy_user", "LegacyPass12345");
    assert.equal(status, 200, `legacy login failed (${status}) — import did not happen?\n${s1.logs().slice(-2000)}`);
    const devs = await reqJson(s1.base, "/api/devices", { headers: { authorization: `Bearer ${token}` } });
    assert.ok((devs.body.devices ?? []).some((d: any) => d.id === legacy.devices[0].id), "legacy device not imported");
    await s1.stop("SIGTERM");

    const filesAfter1 = readdirSync(dataDir);
    const backups1 = filesAfter1.filter((f) => /store\.json.*\.bak|store\.json\.bak/.test(f) || /\.bak/.test(f));
    assert.ok(existsSync(dbPath), `sqlite db missing after import; dir=${filesAfter1}`);
    assert.ok(backups1.length >= 1, `no store.json backup after import; dir=${filesAfter1}`);

    // second boot: still importable-once (no duplicate accounts, no extra backup)
    const s2 = await startServer(env, dataDir);
    try {
      const relogin = await login(s2.base, "legacy_user", "LegacyPass12345");
      assert.equal(relogin.status, 200, "legacy login after 2nd restart failed");
      const dupStatus = await register(s2.base, "legacy_user", "LegacyPass12345");
      assert.notEqual(dupStatus, 200, "duplicate legacy account created on re-import");
    } finally { await s2.stop(); }
    const backups2 = readdirSync(dataDir).filter((f) => /\.bak/.test(f));
    assert.equal(backups2.length, backups1.length, `backup count changed on 2nd boot: ${backups1} -> ${backups2} (import must run once)`);
    // original store.json consumed or left harmlessly; db still present
    assert.ok(existsSync(dbPath));
    void readFileSync; void createHash;
  });
});

// ===========================================================================
// G. Signed remote update (V13-04)
// ===========================================================================
describe("G. remote-update: Ed25519-signed manifests only", () => {
  test("unsigned/bad-signature pushes rejected (403, nothing relayed); valid signature accepted+relayed, no install", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const s = await startServer({ YOYO_UPDATE_PUBKEY: pubPem });
    try {
      assert.equal(await register(s.base, "upd_admin"), 200);
      const { token } = await login(s.base, "upd_admin");
      const { client: agent, hello } = await connectAgent(s.base, "upd_admin");
      const deviceId = hello.deviceId as string;
      const artifactBytes = Buffer.from("fake-agent-binary-for-test");
      const sha256 = createHash("sha256").update(artifactBytes).digest("hex");
      const manifest = {
        version: "9.9.9",
        artifacts: [{ path: "agent.bin", sha256, sizeBytes: artifactBytes.length }],
      };
      // canonical v12 bytes: JSON.stringify(manifest with artifacts sorted by path)
      const canonical = Buffer.from(JSON.stringify({ ...manifest, artifacts: [...manifest.artifacts].sort((a, b) => a.path.localeCompare(b.path)) }), "utf8");
      const goodSig = cryptoSign(null, canonical, privateKey).toString("base64");
      const badSig = randomBytes(64).toString("base64");
      const flat = {
        targetVersion: "9.9.9",
        downloadUrl: "https://updates.example.invalid/agent.tar.gz",
        sha256, sizeBytes: artifactBytes.length, rollbackOnFailure: true,
      };
      const url = `/api/devices/${deviceId}/update`;
      const agentApplyCount = () => agent.msgs.filter((m) => m.type === "agent.update.apply").length;

      // 1) unsigned
      const before1 = agentApplyCount();
      const unsigned = await reqJson(s.base, url, authPost(token, { ...flat }));
      assert.ok([400, 401, 403, 422].includes(unsigned.status), `unsigned push -> ${unsigned.status} (expected rejection)`);
      await sleep(400);
      assert.equal(agentApplyCount(), before1, "unsigned push was relayed to agent");

      // 2) bad signature
      const bad = await reqJson(s.base, url, authPost(token, { ...flat, manifest, signature: badSig, signatureBase64: badSig }));
      assert.ok([400, 401, 403, 422].includes(bad.status), `bad-sig push -> ${bad.status} (expected rejection)`);
      await sleep(400);
      assert.equal(agentApplyCount(), before1, "bad-signature push was relayed to agent");

      // 3) correctly signed (canonical manifest bytes) — accepted, relayed, NOT installed (fake agent)
      const good = await reqJson(s.base, url, authPost(token, { ...flat, manifest, signature: goodSig, signatureBase64: goodSig }));
      assert.ok(good.status === 200 || good.status === 202, `signed push -> ${good.status}: ${JSON.stringify(good.body).slice(0, 300)}`);
      const relayed = await agent.waitFor((m) => m.type === "agent.update.apply", 4000, before1);
      assert.ok(relayed, "signed push was not relayed to agent as agent.update.apply");
      assert.ok(relayed.signature || relayed.signatureBase64, "relayed update missing signature field");
      agent.close();
    } finally {
      await s.stop();
    }
  });
});

// ===========================================================================
// H. Graceful shutdown
// ===========================================================================
describe("H. graceful shutdown on SIGTERM", () => {
  test("SIGTERM: WS closed with 1012, exit 0 within timeout, store flushed, no orphan", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v13-shutdown-"));
    const s = await startServer({ YOYO_SHUTDOWN_TIMEOUT_MS: "8000", YOYO_SHUTDOWN_DRAIN_MS: "2000" }, dataDir);
    await register(s.base, "shut_admin");
    const { token } = await login(s.base, "shut_admin");
    const { client: agent } = await connectAgent(s.base, "shut_admin");
    const ctrl = await connectWs(s.base.replace("http://", "ws://") + "/ws/controller");
    ctrl.send({ v: 1, type: "login", token });
    const ok = await ctrl.waitFor((m) => m.type === "auth.ok", 5000);
    assert.ok(ok, "controller login failed in shutdown setup");
    await sleep(200);

    const t0 = Date.now();
    const exitP = new Promise<{ code: number | null; signal: any }>((res) =>
      s.child.once("exit", (code, signal) => res({ code, signal })),
    );
    s.child.kill("SIGTERM");
    // WS clients should observe close code 1012 (going away)
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (ctrl.closeCode() === null || agent.closeCode() === null)) await sleep(50);
    const exit = await Promise.race([exitP, sleep(15_000).then(() => null)]);
    const elapsed = Date.now() - t0;
    assert.ok(exit, `server did not exit within 15s of SIGTERM\n${s.logs().slice(-2000)}`);
    assert.equal(exit.code, 0, `exit code ${exit.code} (expected 0); elapsed=${elapsed}ms\n${s.logs().slice(-2000)}`);
    assert.ok(ctrl.closeCode() === 1012 || agent.closeCode() === 1012,
      `expected WS close 1012 on shutdown, got controller=${ctrl.closeCode()} agent=${agent.closeCode()}`);
    // store flushed to disk (json mode default here)
    const storeFile = join(dataDir, "store.json");
    const flushed = existsSync(storeFile) && readFileSync(storeFile, "utf8").includes("shut_admin");
    const anyDb = readdirSync(dataDir).some((f) => /\.(db|sqlite|sqlite3)$/.test(f));
    assert.ok(flushed || anyDb, `store not flushed on shutdown; dir=${readdirSync(dataDir)}`);
    // no orphan: pid gone, port refuses connections
    const pid = s.child.pid as number;
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.equal(alive, false, `child pid ${pid} still alive after exit (orphan)`);
    let refused = false;
    try { await req(s.base, "/api/health"); } catch { refused = true; }
    assert.ok(refused, "server still accepting connections after SIGTERM exit");
    ctrl.close(); agent.close();
  });
});
