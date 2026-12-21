/**
 * YoYoRemote v16 — Zero-Trust TOTP & CIDR Enforcement Integration Tests.
 *
 * Spawns packages/server/src/index.ts on ephemeral ports and verifies:
 *  (a) Non-enrolled user logs in with password only.
 *  (b) Enrolled user without TOTP gets 401 + totpRequired: true and no usable token.
 *  (c) Enrolled user with wrong TOTP gets 401 and increments login lockout (429).
 *  (d) Enrolled user with valid TOTP succeeds and audits account.login (totp=verified).
 *  (e) CIDR denylist and allowlist block disallowed IPs on /api/* (403) and WebSocket
 *      upgrade (403), while allowing /healthz, /readyz, and permitted IPs, and
 *      recording security.cidr.denied in the tamper-evident audit chain.
 *  (f) Controller login form includes hidden 6-digit TOTP input attributes.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import WebSocket from "ws";
import { TotpEngine } from "../packages/server/src/v8-zero-trust.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "packages/server/src/index.ts");
const PW = "ZeroTrustPass123!";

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
  wsBase: string;
  dataDir: string;
  logs: () => string;
  stop: () => Promise<void>;
}

async function startServer(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v16-zt-"));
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
    ...extraEnv,
  };
  const child = spawn(process.execPath, [ENTRY], {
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
      const r = await fetch(`${base}/healthz`);
      if (r.ok) {
        return {
          child,
          base,
          wsBase,
          dataDir,
          logs: () => logBuf,
          stop: async () => {
            if (child.exitCode === null) child.kill("SIGTERM");
            await Promise.race([new Promise((r2) => child.once("exit", r2)), sleep(8_000)]);
            if (child.exitCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {}
            }
          },
        };
      }
    } catch {}
    await sleep(120);
  }
  try {
    child.kill("SIGKILL");
  } catch {}
  throw new Error(`server not healthy\n${logBuf.slice(-2500)}`);
}

async function reqJson(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any; headers: Headers; text: string }> {
  const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, body, headers: r.headers, text };
}

const post = (obj: unknown, token?: string): RequestInit => ({
  method: "POST",
  headers: {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  },
  body: JSON.stringify(obj),
});

const get = (token?: string): RequestInit => ({
  headers: token ? { authorization: `Bearer ${token}` } : {},
});

/** Attempt a WebSocket connection; resolves with { ok: true, ws } or { ok: false, statusCode, error }. */
function probeWs(
  url: string,
): Promise<{ ok: true; ws: WebSocket } | { ok: false; statusCode?: number; error: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let settled = false;
    const done = (res: { ok: true; ws: WebSocket } | { ok: false; statusCode?: number; error: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    ws.once("open", () => done({ ok: true, ws }));
    ws.once("unexpected-response", (_req, res) => {
      done({ ok: false, statusCode: res.statusCode, error: `HTTP ${res.statusCode}` });
      try {
        ws.terminate();
      } catch {}
    });
    ws.once("error", (err) => {
      done({ ok: false, error: err.message });
    });
  });
}

describe("v16 Zero-Trust TOTP Enforcement on /api/login", () => {
  test("non-enrolled user logs in without TOTP; enrolled user requires valid TOTP and audits events", async () => {
    const s = await startServer();
    try {
      const totpEngine = new TotpEngine();

      // (a) Non-enrolled user (also first user = admin) logs in with password only.
      const regAdmin = await reqJson(s.base, "/api/register", post({ username: "admin", password: PW }));
      assert.equal(regAdmin.status, 200);

      const loginPlain = await reqJson(s.base, "/api/login", post({ username: "admin", password: PW }));
      assert.equal(loginPlain.status, 200);
      assert.equal(loginPlain.body.ok, true);
      assert.equal(typeof loginPlain.body.token, "string");
      assert.ok(loginPlain.body.token.length > 10);
      const adminToken: string = loginPlain.body.token;

      // Second user enrolls in TOTP.
      const regAlice = await reqJson(s.base, "/api/register", post({ username: "alice", password: PW }));
      assert.equal(regAlice.status, 200);
      const loginAlice0 = await reqJson(s.base, "/api/login", post({ username: "alice", password: PW }));
      assert.equal(loginAlice0.status, 200);
      const aliceInitialToken: string = loginAlice0.body.token;

      const setupRes = await reqJson(s.base, "/api/v1/security/totp/setup", post({}, aliceInitialToken));
      assert.equal(setupRes.status, 200);
      assert.equal(setupRes.body.ok, true);
      assert.equal(setupRes.body.pending, true);
      assert.equal(typeof setupRes.body.secret, "string");
      const aliceSecret: string = setupRes.body.secret;

      // Activate pending TOTP enrollment using the previous 30s step (within ±1 window)
      // so the current-step code remains fresh for the login verification below.
      const activateCode = totpEngine.totp(aliceSecret, Date.now() - 30_000);
      const activateRes = await reqJson(
        s.base,
        "/api/v1/security/totp/verify",
        post({ code: activateCode }, aliceInitialToken),
      );
      assert.equal(activateRes.status, 200);
      assert.equal(activateRes.body.verified, true);
      assert.equal(activateRes.body.enabled, true);

      // (b) Enrolled user without TOTP -> 401 + totpRequired: true, no token leaked.
      const missingTotp = await reqJson(s.base, "/api/login", post({ username: "alice", password: PW }));
      assert.equal(missingTotp.status, 401);
      assert.equal(missingTotp.body.ok, false);
      assert.equal(missingTotp.body.totpRequired, true);
      assert.equal(missingTotp.body.error, "需要动态验证码 (TOTP)");
      assert.equal(missingTotp.body.token, undefined);

      // Whitespace-only TOTP also treated as missing.
      const emptyTotp = await reqJson(s.base, "/api/login", post({ username: "alice", password: PW, totp: "   " }));
      assert.equal(emptyTotp.status, 401);
      assert.equal(emptyTotp.body.totpRequired, true);
      assert.equal(emptyTotp.body.token, undefined);

      // (c) Enrolled user with wrong TOTP -> 401 + totpRequired: true.
      const validCodeNow = totpEngine.totp(aliceSecret);
      const wrongCode = validCodeNow === "000000" ? "111111" : "000000";
      const badTotp = await reqJson(s.base, "/api/login", post({ username: "alice", password: PW, totp: wrongCode }));
      assert.equal(badTotp.status, 401);
      assert.equal(badTotp.body.ok, false);
      assert.equal(badTotp.body.totpRequired, true);
      assert.equal(badTotp.body.error, "动态验证码无效");
      assert.equal(badTotp.body.token, undefined);

      // (d) Enrolled user with valid TOTP succeeds and returns usable token.
      const goodTotp = await reqJson(s.base, "/api/login", post({ username: "alice", password: PW, totp: validCodeNow }));
      assert.equal(goodTotp.status, 200);
      assert.equal(goodTotp.body.ok, true);
      assert.equal(typeof goodTotp.body.token, "string");
      assert.ok(goodTotp.body.token.length > 10);

      // Verify the returned token works on an authenticated endpoint.
      const devicesRes = await reqJson(s.base, "/api/devices", get(goodTotp.body.token));
      assert.equal(devicesRes.status, 200);
      assert.equal(devicesRes.body.ok, true);

      // Verify audit chain records totp_required, totp_failed, and account.login with totp=verified.
      const auditExport = await reqJson(s.base, "/api/v1/security/audit/export", get(adminToken));
      assert.equal(auditExport.status, 200);
      const entries: Array<Record<string, unknown>> = auditExport.body.audit.entries;
      assert.ok(
        entries.some((e) => e.kind === "account.login.totp_required" && e.actor === "alice"),
        "expected account.login.totp_required audit entry",
      );
      assert.ok(
        entries.some((e) => e.kind === "account.login.totp_failed" && e.actor === "alice"),
        "expected account.login.totp_failed audit entry",
      );
      assert.ok(
        entries.some(
          (e) =>
            e.kind === "account.login" &&
            e.actor === "alice" &&
            typeof e.detail === "string" &&
            e.detail.includes("totp=verified"),
        ),
        "expected account.login audit entry with totp=verified",
      );

      const verifyRes = await reqJson(s.base, "/api/v1/security/audit/verify", get(adminToken));
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.body.valid, true);
    } finally {
      await s.stop();
    }
  });

  test("repeated wrong TOTP codes increment login lockout until 429", async () => {
    const s = await startServer();
    try {
      const totpEngine = new TotpEngine();
      await reqJson(s.base, "/api/register", post({ username: "bob", password: PW }));
      const login0 = await reqJson(s.base, "/api/login", post({ username: "bob", password: PW }));
      assert.equal(login0.status, 200);
      const setup = await reqJson(s.base, "/api/v1/security/totp/setup", post({}, login0.body.token));
      assert.equal(setup.status, 200);
      const validCode = totpEngine.totp(setup.body.secret);
      const verifySetup = await reqJson(
        s.base,
        "/api/v1/security/totp/verify",
        post({ code: validCode }, login0.body.token),
      );
      assert.equal(verifySetup.status, 200);
      const wrongCode = validCode === "999999" ? "888888" : "999999";

      let locked = false;
      for (let i = 0; i < 12; i++) {
        const res = await reqJson(s.base, "/api/login", post({ username: "bob", password: PW, code: wrongCode }));
        if (res.status === 429) {
          locked = true;
          break;
        }
        assert.equal(res.status, 401);
        assert.equal(res.body.totpRequired, true);
      }
      assert.equal(locked, true, "expected repeated invalid TOTP codes to trigger 429 login lockout");
    } finally {
      await s.stop();
    }
  });
});

describe("v16 Zero-Trust CIDR Enforcement on HTTP /api/* & WebSocket", () => {
  test("denylist and allowlist block disallowed IPs on /api/* and WS upgrade while allowing /healthz and permitted IPs", async () => {
    const s = await startServer();
    try {
      // Register admin and obtain token under default-allow (empty lists).
      const reg = await reqJson(s.base, "/api/register", post({ username: "netadmin", password: PW }));
      assert.equal(reg.status, 200);
      const login = await reqJson(s.base, "/api/login", post({ username: "netadmin", password: PW }));
      assert.equal(login.status, 200);
      const adminToken: string = login.body.token;

      // Baseline: empty allowlist & denylist -> HTTP and WS both allowed.
      const baseDevices = await reqJson(s.base, "/api/devices", get(adminToken));
      assert.equal(baseDevices.status, 200);
      const baseWs = await probeWs(`${s.wsBase}/ws/controller?token=${encodeURIComponent(adminToken)}`);
      assert.equal(baseWs.ok, true, "expected WS upgrade to succeed under default-allow");
      if (baseWs.ok) baseWs.ws.close();

      // 1) Configure denylist blocking 127.0.0.1/32.
      const setDeny = await reqJson(
        s.base,
        "/api/v1/security/cidr",
        post({ denylist: ["127.0.0.1/32"], allowlist: [] }, adminToken),
      );
      assert.equal(setDeny.status, 200);

      // /api/* must return 403 IP_DENIED with reason "denylist".
      const deniedDevices = await reqJson(s.base, "/api/devices", get(adminToken));
      assert.equal(deniedDevices.status, 403);
      assert.equal(deniedDevices.body.ok, false);
      assert.equal(deniedDevices.body.error, "IP_DENIED");
      assert.equal(deniedDevices.body.reason, "denylist");

      const deniedLogin = await reqJson(s.base, "/api/login", post({ username: "netadmin", password: PW }));
      assert.equal(deniedLogin.status, 403);
      assert.equal(deniedLogin.body.error, "IP_DENIED");
      assert.equal(deniedLogin.body.reason, "denylist");

      // Unauthenticated request to /api/v1/security/cidr is still blocked.
      const deniedCidrUnauth = await reqJson(s.base, "/api/v1/security/cidr", get());
      assert.equal(deniedCidrUnauth.status, 403);
      assert.equal(deniedCidrUnauth.body.error, "IP_DENIED");

      // WebSocket upgrades (/ws/controller and /ws/agent) must be rejected with 403.
      const deniedWsCtrl = await probeWs(`${s.wsBase}/ws/controller?token=${encodeURIComponent(adminToken)}`);
      assert.equal(deniedWsCtrl.ok, false, "expected /ws/controller upgrade to be denied by denylist");
      if (!deniedWsCtrl.ok) assert.equal(deniedWsCtrl.statusCode, 403);

      const deniedWsAgent = await probeWs(`${s.wsBase}/ws/agent`);
      assert.equal(deniedWsAgent.ok, false, "expected /ws/agent upgrade to be denied by denylist");
      if (!deniedWsAgent.ok) assert.equal(deniedWsAgent.statusCode, 403);

      // /healthz and /readyz remain exempt.
      const healthz = await reqJson(s.base, "/healthz");
      assert.equal(healthz.status, 200);
      const readyz = await reqJson(s.base, "/readyz");
      assert.equal(readyz.status, 200);

      // 2) Switch to allowlist excluding 127.0.0.1 (using loopback admin recovery on /api/v1/security/cidr).
      const setAllowOther = await reqJson(
        s.base,
        "/api/v1/security/cidr",
        post({ denylist: [], allowlist: ["10.0.0.0/8"] }, adminToken),
      );
      assert.equal(setAllowOther.status, 200);

      const notInAllow = await reqJson(s.base, "/api/devices", get(adminToken));
      assert.equal(notInAllow.status, 403);
      assert.equal(notInAllow.body.ok, false);
      assert.equal(notInAllow.body.error, "IP_DENIED");
      assert.equal(notInAllow.body.reason, "not-in-allowlist");

      const notInAllowWs = await probeWs(`${s.wsBase}/ws/controller?token=${encodeURIComponent(adminToken)}`);
      assert.equal(notInAllowWs.ok, false, "expected WS upgrade to be denied when IP not in allowlist");
      if (!notInAllowWs.ok) assert.equal(notInAllowWs.statusCode, 403);

      const healthz2 = await reqJson(s.base, "/healthz");
      assert.equal(healthz2.status, 200);

      // 3) Update allowlist to permit 127.0.0.0/8 -> HTTP & WS succeed again.
      const setAllowLocal = await reqJson(
        s.base,
        "/api/v1/security/cidr",
        post({ denylist: [], allowlist: ["127.0.0.0/8"] }, adminToken),
      );
      assert.equal(setAllowLocal.status, 200);

      const allowedDevices = await reqJson(s.base, "/api/devices", get(adminToken));
      assert.equal(allowedDevices.status, 200);

      const allowedWs = await probeWs(`${s.wsBase}/ws/controller?token=${encodeURIComponent(adminToken)}`);
      assert.equal(allowedWs.ok, true, "expected WS upgrade to succeed when IP matches allowlist");
      if (allowedWs.ok) allowedWs.ws.close();

      // 4) Audit chain must contain security.cidr.denied entries and verify cleanly.
      const auditExport = await reqJson(
        s.base,
        "/api/v1/security/audit/export?kind=security.cidr.denied",
        get(adminToken),
      );
      assert.equal(auditExport.status, 200);
      const deniedEntries: Array<Record<string, unknown>> = auditExport.body.audit.entries;
      assert.ok(deniedEntries.length >= 4, `expected >= 4 security.cidr.denied entries, got ${deniedEntries.length}`);
      assert.ok(
        deniedEntries.some((e) => typeof e.detail === "string" && e.detail.includes("/api/devices")),
        "expected HTTP /api/devices denial in audit chain",
      );
      assert.ok(
        deniedEntries.some((e) => typeof e.detail === "string" && e.detail.includes("ws /ws/controller")),
        "expected WS /ws/controller denial in audit chain",
      );

      const verifyRes = await reqJson(s.base, "/api/v1/security/audit/verify", get(adminToken));
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.body.valid, true);
    } finally {
      await s.stop();
    }
  });
});

describe("v16 Controller Login TOTP Prompt Markup", () => {
  test("apps/controller/index.html contains initially hidden TOTP / recovery-code input", () => {
    const html = readFileSync(join(ROOT, "apps/controller/index.html"), "utf8");
    assert.match(html, /id="login-totp-wrap"[^>]*\bhidden\b/);
    assert.doesNotMatch(html, /id="login-totp"[^>]*inputmode="numeric"/);
    assert.match(html, /id="login-totp"[^>]*maxlength="32"/);
    assert.match(html, /id="login-totp"[^>]*autocomplete="one-time-code"/);
  });
});
