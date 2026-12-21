/**
 * YoYoRemote — SecurityPanel Live Zero-Trust API Wiring, TOTP Lifecycle Hardening,
 * Recovery-Code Login, and Session Revocation / Ownership Enforcement Tests.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import WebSocket from "ws";
import { Window } from "happy-dom";
import { TotpEngine, RevocableSessionStore } from "../packages/server/src/v8-zero-trust.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "packages/server/src/index.ts");
const PW = "SecurityPanelPass123!";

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

async function startServer(dataDir: string, extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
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
              try { child.kill("SIGKILL"); } catch {}
            }
          },
        };
      }
    } catch {}
    await sleep(100);
  }
  try { child.kill("SIGKILL"); } catch {}
  throw new Error(`server not healthy\n${logBuf.slice(-2500)}`);
}

async function reqJson(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; ok: boolean; body: any; text: string }> {
  const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, ok: r.ok, body, text };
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

function makeLiveApiClient(base: string, token: string, onSessionsRevoked?: () => void) {
  const request = async (path: string, init: RequestInit = {}) => {
    const headers = Object.assign({}, (init.headers as Record<string, string>) || {}, {
      Authorization: `Bearer ${token}`,
    });
    const r = await fetch(`${base}${path}`, { ...init, headers, signal: AbortSignal.timeout(10_000) });
    const text = await r.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch { data = null; }
    return { ok: r.ok, status: r.status, data, text, headers: r.headers };
  };
  return {
    request,
    get: (p: string) => request(p, { method: "GET" }),
    post: (p: string, b?: unknown) => request(p, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b || {}),
    }),
    put: (p: string, b?: unknown) => request(p, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b || {}),
    }),
    isAuthenticated: () => Boolean(token),
    onSessionsRevoked,
  };
}

describe("TotpEngine pending enrollment & RevocableSessionStore unit checks", () => {
  test("enroll({ pending: true }) excludes user from isEnrolled() and exportRecords() until verifyPending() succeeds", () => {
    const engine = new TotpEngine();
    const pending = engine.enroll("alice", { account: "alice@example.com", pending: true });
    assert.equal(engine.isEnrolled("alice"), false);
    assert.equal(engine.hasPending("alice"), true);
    assert.equal(engine.exportRecords().length, 0);

    // Wrong code leaves enrollment pending and inactive.
    const t0 = 1_700_000_000_000;
    const valid = engine.totp(pending.secret, t0);
    const wrong = valid === "000000" ? "111111" : "000000";
    assert.equal(engine.verifyPending("alice", wrong, t0), false);
    assert.equal(engine.isEnrolled("alice"), false);
    assert.equal(engine.hasPending("alice"), true);

    // Valid code activates enrollment and clears pending state.
    assert.equal(engine.verifyPending("alice", valid, t0), true);
    assert.equal(engine.isEnrolled("alice"), true);
    assert.equal(engine.hasPending("alice"), false);
    assert.equal(engine.exportRecords().length, 1);

    // Backward-compatible importRecords loads already-persisted records as active.
    const exported = engine.exportRecords();
    const engine2 = new TotpEngine();
    engine2.importRecords(exported);
    assert.equal(engine2.isEnrolled("alice"), true);
    assert.equal(engine2.hasPending("alice"), false);
  });

  test("RevocableSessionStore.getSession returns owner metadata for ownership checks", () => {
    const store = new RevocableSessionStore();
    const s = store.createSession({ username: "bob" });
    const found = store.getSession(s.sessionId);
    assert.ok(found);
    assert.equal(found.username, "bob");
    assert.equal(found.userId, "bob");
    assert.equal(store.getSession("nonexistent"), null);
  });
});

describe("Server TOTP lifecycle hardening, recovery-code login, and session revocation", () => {
  test("pending-until-verified TOTP setup/verify/disable + recovery-code login + persistence", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v18-totp-"));
    let s1: ServerHandle | null = null;
    let s2: ServerHandle | null = null;
    try {
      s1 = await startServer(dataDir);
      const totp = new TotpEngine();

      // Register admin + alice
      assert.equal((await reqJson(s1.base, "/api/register", post({ username: "admin", password: PW }))).status, 200);
      assert.equal((await reqJson(s1.base, "/api/register", post({ username: "alice", password: PW }))).status, 200);

      const loginAdmin = await reqJson(s1.base, "/api/login", post({ username: "admin", password: PW }));
      assert.equal(loginAdmin.status, 200);
      const adminToken: string = loginAdmin.body.token;

      const loginAlice0 = await reqJson(s1.base, "/api/login", post({ username: "alice", password: PW }));
      assert.equal(loginAlice0.status, 200);
      const aliceToken: string = loginAlice0.body.token;

      // Initial status: disabled, not pending
      const status0 = await reqJson(s1.base, "/api/v1/security/totp/status", get(aliceToken));
      assert.equal(status0.status, 200);
      assert.equal(status0.body.enabled, false);
      assert.equal(status0.body.pending, false);

      // Step 1: POST /api/v1/security/totp/setup -> pending, NOT enrolled!
      const setup = await reqJson(s1.base, "/api/v1/security/totp/setup", post({ account: "alice@yoyo" }, aliceToken));
      assert.equal(setup.status, 200);
      assert.equal(setup.body.pending, true);
      assert.equal(setup.body.enabled, false);
      assert.ok(typeof setup.body.secret === "string" && setup.body.secret.length >= 16);
      assert.ok(Array.isArray(setup.body.recoveryCodes) && setup.body.recoveryCodes.length >= 4);

      const statusPending = await reqJson(s1.base, "/api/v1/security/totp/status", get(aliceToken));
      assert.equal(statusPending.status, 200);
      assert.equal(statusPending.body.enabled, false);
      assert.equal(statusPending.body.pending, true);

      // Unverified setup MUST NOT block /api/login!
      const loginWhilePending = await reqJson(s1.base, "/api/login", post({ username: "alice", password: PW }));
      assert.equal(loginWhilePending.status, 200);
      assert.equal(loginWhilePending.body.ok, true);

      // Step 2: Verify with valid RFC 6238 code -> activates & persists
      const prevCode = totp.totp(setup.body.secret, Date.now() - 30_000);
      const verify = await reqJson(s1.base, "/api/v1/security/totp/verify", post({ code: prevCode }, aliceToken));
      assert.equal(verify.status, 200);
      assert.equal(verify.body.verified, true);
      assert.equal(verify.body.enabled, true);
      assert.equal(verify.body.pending, false);

      // Login without TOTP now fails with 401 totpRequired
      const loginNoTotp = await reqJson(s1.base, "/api/login", post({ username: "alice", password: PW }));
      assert.equal(loginNoTotp.status, 401);
      assert.equal(loginNoTotp.body.totpRequired, true);

      // Step 3: Login with 19-char recovery code succeeds and consumes the code
      const recoveryCode: string = setup.body.recoveryCodes[0];
      assert.match(recoveryCode, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
      const loginRecovery = await reqJson(
        s1.base,
        "/api/login",
        post({ username: "alice", password: PW, totp: recoveryCode }),
      );
      assert.equal(loginRecovery.status, 200);
      assert.equal(loginRecovery.body.ok, true);

      // Reusing spent recovery code fails
      const loginRecoveryAgain = await reqJson(
        s1.base,
        "/api/login",
        post({ username: "alice", password: PW, totp: recoveryCode }),
      );
      assert.equal(loginRecoveryAgain.status, 401);
      assert.equal(loginRecoveryAgain.body.totpRequired, true);

      // Step 4: Disable TOTP requires valid password or TOTP code
      const disableMissing = await reqJson(s1.base, "/api/v1/security/totp/disable", post({}, aliceToken));
      assert.equal(disableMissing.status, 400);

      const disableWrong = await reqJson(
        s1.base,
        "/api/v1/security/totp/disable",
        post({ password: "WrongPassword!" }, aliceToken),
      );
      assert.equal(disableWrong.status, 401);

      const disableOk = await reqJson(
        s1.base,
        "/api/v1/security/totp/disable",
        post({ password: PW }, aliceToken),
      );
      assert.equal(disableOk.status, 200);
      assert.equal(disableOk.body.ok, true);
      assert.equal(disableOk.body.disabled, true);
      assert.equal(disableOk.body.enabled, false);

      // Audit event recorded
      const auditRes = await reqJson(s1.base, "/api/v1/security/audit/export?kind=security.totp.disable", get(adminToken));
      assert.equal(auditRes.status, 200);
      assert.ok(
        auditRes.body.audit.entries.some((e: any) => e.actor === "alice" && e.result === "disabled"),
        "expected security.totp.disable audit entry",
      );

      // Login without TOTP succeeds again
      const loginAfterDisable = await reqJson(s1.base, "/api/login", post({ username: "alice", password: PW }));
      assert.equal(loginAfterDisable.status, 200);

      // Restart server and confirm disable persisted
      await s1.stop();
      s1 = null;
      s2 = await startServer(dataDir);
      const loginAfterRestart = await reqJson(s2.base, "/api/login", post({ username: "alice", password: PW }));
      assert.equal(loginAfterRestart.status, 200);
      assert.equal(loginAfterRestart.body.ok, true);
    } finally {
      if (s1) await s1.stop();
      if (s2) await s2.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("POST /api/v1/sessions/revoke all:true revokes /api/login tokens & evicts WS; cross-user revocation returns 403", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v18-revoke-"));
    let s: ServerHandle | null = null;
    try {
      s = await startServer(dataDir);
      assert.equal((await reqJson(s.base, "/api/register", post({ username: "alice", password: PW }))).status, 200);
      assert.equal((await reqJson(s.base, "/api/register", post({ username: "bob", password: PW }))).status, 200);

      // Alice has two login tokens + tracked sessionIds + an active controller WebSocket
      const aLogin1 = await reqJson(s.base, "/api/login", post({ username: "alice", password: PW }));
      const aLogin2 = await reqJson(s.base, "/api/login", post({ username: "alice", password: PW }));
      const bLogin1 = await reqJson(s.base, "/api/login", post({ username: "bob", password: PW }));
      const a1 = aLogin1.body.token as string;
      const a2 = aLogin2.body.token as string;
      const aSession1 = aLogin1.body.sessionId as string;
      const b1 = bLogin1.body.token as string;
      assert.ok(typeof aSession1 === "string" && aSession1.length > 0, "expected sessionId from /api/login");

      const ws = new WebSocket(`${s.wsBase}/ws/controller?token=${encodeURIComponent(a2)}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const wsClosed = new Promise<number>((resolve) => {
        ws.once("close", (code) => resolve(code));
      });

      // Bob tries to revoke Alice's sessionId -> 403, Alice's session stays intact
      const crossSessionId = await reqJson(s.base, "/api/v1/sessions/revoke", post({ sessionId: aSession1 }, b1));
      assert.equal(crossSessionId.status, 403);
      assert.equal(crossSessionId.body.ok, false);

      // Alice can revoke her own sessionId -> 200 revoked: 1 (proves Bob did NOT revoke it)
      const ownSessionId = await reqJson(s.base, "/api/v1/sessions/revoke", post({ sessionId: aSession1 }, a1));
      assert.equal(ownSessionId.status, 200);
      assert.equal(ownSessionId.body.revoked, 1);

      // Bob tries to revoke Alice's bearer token -> 403, Alice's token stays valid
      const crossToken = await reqJson(s.base, "/api/v1/sessions/revoke", post({ token: a1 }, b1));
      assert.equal(crossToken.status, 403);
      assert.equal((await reqJson(s.base, "/api/devices", get(a1))).status, 200);

      // Alice revokes all her sessions -> both tokens invalidated + WS evicted, Bob unaffected
      const revAll = await reqJson(s.base, "/api/v1/sessions/revoke", post({ all: true }, a1));
      assert.equal(revAll.status, 200);
      assert.equal(revAll.body.ok, true);
      assert.ok(revAll.body.revoked >= 2, `expected >= 2 revoked tokens, got ${revAll.body.revoked}`);

      assert.equal((await reqJson(s.base, "/api/devices", get(a1))).status, 401);
      assert.equal((await reqJson(s.base, "/api/devices", get(a2))).status, 401);
      assert.equal((await reqJson(s.base, "/api/devices", get(b1))).status, 200);

      const closeCode = await Promise.race([wsClosed, sleep(3000).then(() => -1)]);
      assert.notEqual(closeCode, -1, "expected Alice controller WebSocket to be evicted on revoke-all");
    } finally {
      if (s) await s.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("SecurityPanel live API wiring against server", () => {
  test("TOTP setup/verify/status/disable, CIDR GET/PUT + 403 notice, audit export/verify + fallback, no localStorage secrets", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v18-panel-"));
    let s: ServerHandle | null = null;
    const win = new Window({ url: "http://127.0.0.1/" });
    try {
      s = await startServer(dataDir);
      const { SecurityPanel } = await import("../apps/controller/v8-pro-controls.js");
      const totp = new TotpEngine();

      // First user = admin; second user = non-admin member
      assert.equal((await reqJson(s.base, "/api/register", post({ username: "admin", password: PW }))).status, 200);
      assert.equal((await reqJson(s.base, "/api/register", post({ username: "member", password: PW }))).status, 200);
      const adminToken = (await reqJson(s.base, "/api/login", post({ username: "admin", password: PW }))).body.token as string;
      const memberToken = (await reqJson(s.base, "/api/login", post({ username: "member", password: PW }))).body.token as string;

      // 1) Admin SecurityPanel wired to live server
      const adminContainer = win.document.createElement("div");
      win.document.body.appendChild(adminContainer);
      let revokeCallbackFired = false;
      const adminPanel = new SecurityPanel({
        doc: win.document,
        containerEl: adminContainer,
        api: makeLiveApiClient(s.base, adminToken, () => { revokeCallbackFired = true; }),
      });

      await adminPanel.refreshFromServer();
      assert.equal(adminPanel.getTotpState().enabled, false);

      // TOTP setup -> Base32 secret + otpauthUri + recoveryCodes, NOT in localStorage
      const setupRes = await adminPanel.setupTotp();
      assert.equal(setupRes.ok, true);
      assert.equal(setupRes.pending, true);
      assert.ok(setupRes.secret.length >= 16);
      assert.ok(setupRes.otpauthUri.startsWith("otpauth://totp/"));
      assert.ok(Array.isArray(setupRes.recoveryCodes) && setupRes.recoveryCodes.length >= 4);

      const storageDump = JSON.stringify(Object.keys((win as any).localStorage || {}).map((k) => (win as any).localStorage.getItem(k)));
      assert.equal(storageDump.includes(setupRes.secret), false, "TOTP secret must never be stored in localStorage");
      assert.equal(storageDump.includes(setupRes.recoveryCodes[0]), false, "recovery codes must never be stored in localStorage");

      // TOTP verify -> activates on server
      const code = totp.totp(setupRes.secret, Date.now() - 30_000);
      const verifyRes = await adminPanel.verifyTotp(code);
      assert.equal(verifyRes.ok, true);
      assert.equal(verifyRes.enabled, true);

      // CIDR add & remove -> persists on server and survives fresh SecurityPanel reload
      const addRes = await adminPanel.addIpAllowlist("127.0.0.0/8");
      assert.equal(addRes.ok, true);
      assert.deepEqual(addRes.allowlist, ["127.0.0.0/8"]);

      const reloadedContainer = win.document.createElement("div");
      win.document.body.appendChild(reloadedContainer);
      const reloadedPanel = new SecurityPanel({
        doc: win.document,
        containerEl: reloadedContainer,
        api: makeLiveApiClient(s.base, adminToken),
      });
      await reloadedPanel.refreshFromServer();
      assert.deepEqual(reloadedPanel.getIpAllowlist(), ["127.0.0.0/8"]);
      assert.equal(reloadedPanel.getTotpState().enabled, true);

      const rmRes = await reloadedPanel.removeIpAllowlist("127.0.0.0/8");
      assert.equal(rmRes.ok, true);
      assert.deepEqual(rmRes.allowlist, []);

      // Audit export JSON, CSV, and verify chain against live server
      const jsonExport = await adminPanel.exportAuditJSON();
      const parsedAudit = JSON.parse(jsonExport);
      assert.ok(Array.isArray(parsedAudit.entries) && parsedAudit.entries.length > 0);

      const csvExport = await adminPanel.exportAuditCSV();
      assert.ok(csvExport.includes("security.totp.setup") || csvExport.includes("security.cidr.update"));

      const verifyChain = await adminPanel.verifyAuditChain();
      assert.equal(verifyChain.ok, true);
      assert.equal(verifyChain.valid, true);

      // Disable TOTP via SecurityPanel
      const disableRes = await adminPanel.disableTotp({ password: PW });
      assert.equal(disableRes.ok, true);
      assert.equal(disableRes.enabled, false);

      // 2) Non-admin member SecurityPanel -> 403 notice on CIDR, fallback to /api/v1/audit/logs
      const memberContainer = win.document.createElement("div");
      win.document.body.appendChild(memberContainer);
      const memberPanel = new SecurityPanel({
        doc: win.document,
        containerEl: memberContainer,
        api: makeLiveApiClient(s.base, memberToken),
      });
      const cidrDenied = await memberPanel.addIpAllowlist("10.0.0.0/8");
      assert.equal(cidrDenied.ok, false);
      assert.equal(cidrDenied.status, 403);
      assert.deepEqual(memberPanel.getIpAllowlist(), []);
      const noticeEl = memberContainer.querySelector("[data-ip-notice]") as unknown as HTMLElement;
      assert.ok(noticeEl && noticeEl.textContent && noticeEl.textContent.length > 0, "expected 403 CIDR permission notice");

      const memberAudit = await memberPanel.loadAuditLogs();
      assert.equal(memberAudit.ok, true);
      assert.equal(memberAudit.source, "personal");

      // 3) Revoke all sessions via SecurityPanel
      const revRes = await adminPanel.revokeAllSessions();
      assert.equal(revRes.ok, true);
      assert.equal(revokeCallbackFired, true);
      assert.equal((await reqJson(s.base, "/api/devices", get(adminToken))).status, 401);
    } finally {
      win.close();
      if (s) await s.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("index.html #login-totp accepts 19-char recovery codes (no numeric inputmode, maxlength=32)", () => {
    const html = readFileSync(join(ROOT, "apps/controller/index.html"), "utf8");
    const match = html.match(/<input[^>]*id="login-totp"[^>]*>/);
    assert.ok(match, "expected #login-totp input element");
    assert.equal(match[0].includes('inputmode="numeric"'), false);
    assert.equal(match[0].includes('maxlength="32"'), true);
    assert.ok(match[0].includes("XXXX-XXXX-XXXX-XXXX"), "expected recovery code format hint in placeholder");
  });
});
