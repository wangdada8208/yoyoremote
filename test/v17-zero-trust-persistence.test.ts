/**
 * YoYoRemote v17 — Zero-Trust Persistence Unit & Server Restart Integration Tests.
 *
 * Verifies:
 *  1. TotpEngine.exportRecords() / importRecords() preserves userId, secret, account,
 *     issuer, digits, period, algorithm, recoveryHashes (including used state),
 *     lastUsedStep, and createdAt.
 *  2. CidrAllowlistEngine.exportPolicy() / importPolicy() preserves allowlist,
 *     denylist, trustedProxies, and defaultAllow.
 *  3. ZeroTrustEngine.exportState() / importState() round-trips both engines.
 *  4. SqliteStore, JsonFileStore (fallback), and legacy Store persist and reload
 *     Zero-Trust state, with backward compatibility for v2 SQLite DBs and legacy
 *     JSON files without a `zeroTrust` field.
 *  5. Full server restart integration tests on both SQLite and JSON backends:
 *     - TOTP enrollment survives restart (401 without code, 200 with valid code).
 *     - TOTP replay-step protection survives restart (code verified before restart
 *       is rejected after restart).
 *     - Single-use recovery code consumption survives restart.
 *     - CIDR allowlist/denylist/trustedProxies survive restart and enforce 403
 *       on HTTP /api/* and WebSocket upgrades.
 *     - Env YOYO_TRUSTED_PROXIES fallback is preserved when no persisted trusted
 *       proxies exist.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import WebSocket from "ws";
import {
  CidrAllowlistEngine,
  TotpEngine,
  ZeroTrustEngine,
} from "../packages/server/src/v8-zero-trust.ts";
import { runMigrations, getSchemaVersion, SCHEMA_VERSION } from "../packages/server/src/v13-migrations.ts";
import { openStore } from "../packages/server/src/v13-store.ts";
import { Store } from "../packages/server/src/store.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "packages/server/src/index.ts");
const PW = "ZeroTrustPersist123!";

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

async function startServer(
  dataDir: string,
  extraEnv: Record<string, string> = {},
): Promise<ServerHandle> {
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

const put = (obj: unknown, token?: string): RequestInit => ({
  method: "PUT",
  headers: {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  },
  body: JSON.stringify(obj),
});

const get = (token?: string): RequestInit => ({
  headers: token ? { authorization: `Bearer ${token}` } : {},
});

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

describe("v17 ZeroTrustEngine serialization/hydration unit tests", () => {
  test("TotpEngine exportRecords/importRecords preserves all fields, replay step, and recovery code state", () => {
    const t1 = new TotpEngine();
    const enrolled = t1.enroll("alice", {
      account: "alice@example.com",
      issuer: "YoYoCorp",
      algorithm: "sha256",
      digits: 8,
      period: 60,
      recoveryCount: 4,
    });
    const tMs = 1_700_000_000_000;
    const step = Math.floor(tMs / 1000 / 60);
    const code = t1.totp(enrolled.secret, tMs, { algorithm: "sha256", digits: 8, period: 60 });
    assert.equal(t1.verify("alice", code, tMs), true);
    assert.equal(t1.verifyRecoveryCode("alice", enrolled.recoveryCodes[0]), true);
    assert.equal(t1.remainingRecoveryCodes("alice"), 3);

    const exported = t1.exportRecords();
    assert.equal(exported.length, 1);
    assert.equal(exported[0].userId, "alice");
    assert.equal(exported[0].secret, enrolled.secret);
    assert.equal(exported[0].account, "alice@example.com");
    assert.equal(exported[0].issuer, "YoYoCorp");
    assert.equal(exported[0].digits, 8);
    assert.equal(exported[0].period, 60);
    assert.equal(exported[0].algorithm, "sha256");
    assert.equal(exported[0].lastUsedStep, step);
    assert.equal(exported[0].recoveryHashes.length, 4);
    assert.equal(exported[0].recoveryHashes.filter((r) => r.used).length, 1);
    assert.ok(exported[0].createdAt > 0);

    const t2 = new TotpEngine();
    t2.importRecords(exported);
    assert.equal(t2.isEnrolled("alice"), true);
    assert.equal(t2.getSecret("alice"), enrolled.secret);
    assert.equal(t2.remainingRecoveryCodes("alice"), 3);
    // Replay of already-used step must fail.
    assert.equal(t2.verify("alice", code, tMs), false);
    // Next step succeeds.
    const nextMs = tMs + 60_000;
    const nextCode = t2.totp(enrolled.secret, nextMs, { algorithm: "sha256", digits: 8, period: 60 });
    assert.equal(t2.verify("alice", nextCode, nextMs), true);
    // Spent recovery code stays spent; unused recovery code still works.
    assert.equal(t2.verifyRecoveryCode("alice", enrolled.recoveryCodes[0]), false);
    assert.equal(t2.verifyRecoveryCode("alice", enrolled.recoveryCodes[1]), true);
    assert.equal(t2.remainingRecoveryCodes("alice"), 2);
  });

  test("CidrAllowlistEngine exportPolicy/importPolicy preserves allowlist, denylist, trustedProxies, defaultAllow", () => {
    const c1 = new CidrAllowlistEngine({
      allowlist: ["10.0.0.0/8", "127.0.0.1/32"],
      denylist: ["10.9.9.0/24"],
      trustedProxies: ["192.168.1.1/32"],
      defaultAllow: false,
    });
    const exported = c1.exportPolicy();
    assert.deepEqual(exported, {
      allowlist: ["10.0.0.0/8", "127.0.0.1/32"],
      denylist: ["10.9.9.0/24"],
      trustedProxies: ["192.168.1.1/32"],
      defaultAllow: false,
    });

    const c2 = new CidrAllowlistEngine();
    c2.importPolicy(exported);
    assert.deepEqual(c2.exportPolicy(), exported);
    assert.equal(c2.isAllowed("10.1.2.3"), true);
    assert.equal(c2.isAllowed("10.9.9.5"), false);
    assert.equal(c2.isAllowed("172.16.0.1"), false);
    assert.equal(c2.isTrustedProxy("192.168.1.1"), true);

    // Verify defaultAllow: false is preserved even when allowlist is cleared.
    c2.setAllowlist([]);
    assert.equal(c2.evaluate("172.16.0.1").reason, "default-deny");
  });

  test("ZeroTrustEngine exportState/importState round-trips both TOTP and CIDR state", () => {
    const z1 = new ZeroTrustEngine({
      allowlist: ["127.0.0.0/8"],
      denylist: ["198.51.100.0/24"],
      trustedProxies: ["10.0.0.1/32"],
      defaultAllow: false,
    });
    const enrolled = z1.totp.enroll("bob", { account: "bob@yoyo" });
    const state = z1.exportState();

    const z2 = new ZeroTrustEngine();
    z2.importState(state);
    assert.equal(z2.totp.isEnrolled("bob"), true);
    assert.equal(z2.totp.getSecret("bob"), enrolled.secret);
    assert.deepEqual(z2.cidr.exportPolicy(), z1.cidr.exportPolicy());
  });
});

describe("v17 Store backend Zero-Trust persistence & backward compatibility", () => {
  test("SqliteStore, JsonFileStore, and legacy Store persist and reload Zero-Trust state", () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-v17-stores-"));
    try {
      const zt = new ZeroTrustEngine({
        allowlist: ["127.0.0.0/8"],
        denylist: ["203.0.113.0/24"],
        trustedProxies: ["10.10.0.1/32"],
        defaultAllow: false,
      });
      const enrolled = zt.totp.enroll("carol", { account: "carol@yoyo", issuer: "YoYoTest" });
      const nowMs = 1_700_000_060_000;
      const code = zt.totp.totp(enrolled.secret, nowMs);
      assert.equal(zt.totp.verify("carol", code, nowMs), true);
      assert.equal(zt.totp.verifyRecoveryCode("carol", enrolled.recoveryCodes[0]), true);
      const snapshot = zt.exportState();

      // 1) SQLite backend
      const dbUrl = `sqlite://${join(dir, "zt.db")}`;
      const sq1 = openStore({ url: dbUrl });
      assert.equal(sq1.backendKind, "sqlite");
      assert.equal(sq1.getSchemaVersion(), SCHEMA_VERSION);
      assert.equal(sq1.getZeroTrustState(), null);
      sq1.saveZeroTrustState(snapshot);
      sq1.close();

      const sq2 = openStore({ url: dbUrl });
      try {
        const loaded = sq2.getZeroTrustState();
        assert.ok(loaded);
        assert.deepEqual(loaded.cidr, snapshot.cidr);
        assert.equal(loaded.totp.length, 1);
        assert.equal(loaded.totp[0].userId, "carol");
        assert.equal(loaded.totp[0].secret, enrolled.secret);
        assert.equal(loaded.totp[0].lastUsedStep, snapshot.totp[0].lastUsedStep);
        assert.equal(loaded.totp[0].recoveryHashes.filter((r) => r.used).length, 1);
      } finally {
        sq2.close();
      }

      // 2) JsonFileStore (v13 json:// backend)
      const jsonUrl = `json://${join(dir, "v13-json")}`;
      const jf1 = openStore({ url: jsonUrl });
      assert.equal(jf1.backendKind, "json");
      assert.equal(jf1.getZeroTrustState(), null);
      jf1.saveZeroTrustState(snapshot);
      jf1.close();

      const jf2 = openStore({ url: jsonUrl });
      try {
        const loaded = jf2.getZeroTrustState();
        assert.ok(loaded);
        assert.deepEqual(loaded, snapshot);
      } finally {
        jf2.close();
      }

      // 3) Legacy Store (packages/server/src/store.ts)
      const legacyDir = join(dir, "legacy-json");
      const ls1 = new Store({ YOYO_DATA_DIR: legacyDir });
      assert.equal(ls1.getZeroTrustState(), null);
      ls1.saveZeroTrustState(snapshot);
      ls1.close();

      const ls2 = new Store({ YOYO_DATA_DIR: legacyDir });
      try {
        const loaded = ls2.getZeroTrustState();
        assert.ok(loaded);
        assert.deepEqual(loaded, snapshot);
      } finally {
        ls2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("backward compatibility: v2 SQLite DB upgrades cleanly to v3 and legacy JSON without zeroTrust loads cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-v17-compat-"));
    const require = createRequire(import.meta.url);
    try {
      // Existing v2 SQLite DB without v3 tables
      const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => any };
      const v2Path = join(dir, "v2.db");
      const v2Db = new DatabaseSync(v2Path);
      assert.equal(runMigrations(v2Db, 2), 2);
      assert.equal(getSchemaVersion(v2Db), 2);
      v2Db.close();

      const upgraded = openStore({ url: `sqlite://${v2Path}` });
      try {
        assert.equal(upgraded.getSchemaVersion(), SCHEMA_VERSION);
        assert.equal(upgraded.getZeroTrustState(), null);
      } finally {
        upgraded.close();
      }

      // Existing legacy store.json without zeroTrust field
      const legacyDir = join(dir, "old-json");
      const oldStore = new Store({ YOYO_DATA_DIR: legacyDir });
      oldStore.createAccount("dave", PW);
      oldStore.close();
      writeFileSync(
        join(legacyDir, "store.json"),
        JSON.stringify({ version: 1, accounts: [], devices: [], guestInvites: [], audit: [], deviceGroups: [], keymaps: [] }),
      );

      const reloadedLegacy = new Store({ YOYO_DATA_DIR: legacyDir });
      assert.equal(reloadedLegacy.getZeroTrustState(), null);
      reloadedLegacy.close();

      const reloadedV13Json = openStore({ url: `json://${legacyDir}` });
      assert.equal(reloadedV13Json.getZeroTrustState(), null);
      reloadedV13Json.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

for (const backend of [
  { name: "SQLite", env: { YOYO_STORE: "sqlite" } as Record<string, string> },
  { name: "JSON", env: {} as Record<string, string> },
]) {
  describe(`v17 Zero-Trust Server Restart Persistence (${backend.name} backend)`, () => {
    test("TOTP enrollment, replay-step guard, recovery code consumption, and CIDR policy survive full server restart", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), `yoyo-v17-restart-${backend.name.toLowerCase()}-`));
      const totpHelper = new TotpEngine();
      let s1: ServerHandle | null = null;
      let s2: ServerHandle | null = null;
      try {
        // --- Boot #1 ---
        s1 = await startServer(dataDir, backend.env);

        // Register admin + alice.
        const regAdmin = await reqJson(s1.base, "/api/register", post({ username: "admin", password: PW }));
        assert.equal(regAdmin.status, 200);
        const loginAdmin1 = await reqJson(s1.base, "/api/login", post({ username: "admin", password: PW }));
        assert.equal(loginAdmin1.status, 200);
        const adminToken1: string = loginAdmin1.body.token;

        const regAlice = await reqJson(s1.base, "/api/register", post({ username: "alice", password: PW }));
        assert.equal(regAlice.status, 200);
        const loginAlice1 = await reqJson(s1.base, "/api/login", post({ username: "alice", password: PW }));
        assert.equal(loginAlice1.status, 200);
        const aliceToken1: string = loginAlice1.body.token;

        // Enroll alice in TOTP.
        const setupRes = await reqJson(s1.base, "/api/v1/security/totp/setup", post({ account: "alice@yoyo" }, aliceToken1));
        assert.equal(setupRes.status, 200);
        assert.equal(setupRes.body.ok, true);
        const aliceSecret: string = setupRes.body.secret;
        const recoveryCodes: string[] = setupRes.body.recoveryCodes;
        assert.ok(recoveryCodes.length >= 2);

        // Verify current TOTP code via /api/v1/security/totp/verify (advances lastUsedStep).
        const usedCodeBeforeRestart = totpHelper.totp(aliceSecret);
        const verifyBefore = await reqJson(
          s1.base,
          "/api/v1/security/totp/verify",
          post({ code: usedCodeBeforeRestart }, aliceToken1),
        );
        assert.equal(verifyBefore.status, 200);
        assert.equal(verifyBefore.body.verified, true);

        // Consume recoveryCodes[0] via /api/login (mutates recovery code used state).
        const loginWithRecovery = await reqJson(
          s1.base,
          "/api/login",
          post({ username: "alice", password: PW, totp: recoveryCodes[0] }),
        );
        assert.equal(loginWithRecovery.status, 200);
        assert.equal(loginWithRecovery.body.ok, true);

        // Configure CIDR denylist blocking 127.0.0.1/32 via PUT /api/v1/security/cidr.
        const setCidr = await reqJson(
          s1.base,
          "/api/v1/security/cidr",
          put({ denylist: ["127.0.0.1/32"], allowlist: [], trustedProxies: ["10.20.30.40/32"] }, adminToken1),
        );
        assert.equal(setCidr.status, 200);
        assert.deepEqual(setCidr.body.denylist, ["127.0.0.1/32"]);
        assert.deepEqual(setCidr.body.trustedProxies, ["10.20.30.40/32"]);

        // Stop server #1 cleanly.
        await s1.stop();
        s1 = null;

        // --- Boot #2 (same dataDir) ---
        s2 = await startServer(dataDir, backend.env);

        // 1) CIDR denylist must STILL enforce 403 IP_DENIED after restart on /api/* and WS.
        const deniedLoginAfterRestart = await reqJson(
          s2.base,
          "/api/login",
          post({ username: "admin", password: PW }),
        );
        assert.equal(deniedLoginAfterRestart.status, 403);
        assert.equal(deniedLoginAfterRestart.body.error, "IP_DENIED");
        assert.equal(deniedLoginAfterRestart.body.reason, "denylist");

        const deniedWsAfterRestart = await probeWs(`${s2.wsBase}/ws/agent`);
        assert.equal(deniedWsAfterRestart.ok, false);
        if (!deniedWsAfterRestart.ok) assert.equal(deniedWsAfterRestart.statusCode, 403);

        // Stop server #2, clear CIDR denylist via direct store or boot with allowlist permitting 127.0.0.1.
        // First let's verify /healthz is still accessible while denied.
        const healthz = await reqJson(s2.base, "/healthz");
        assert.equal(healthz.status, 200);

        // Now clear the denylist by switching to an allowlist that permits 127.0.0.1/32
        // (using a fresh server #3? No: we need an admin token after restart, and tokens are in-memory,
        // so let's verify CIDR persistence with allowlist ["127.0.0.1/32"] on the next check!).
        await s2.stop();
        s2 = null;

        // Re-open store directly to update CIDR to allow 127.0.0.1/32 while keeping TOTP intact,
        // OR test TOTP + CIDR in sequence. Let's test both cleanly:
        // Verify persisted state in store has both TOTP and CIDR, then switch CIDR to allow 127.0.0.1/32
        // and restart to test TOTP enforcement + replay guard + recovery code after restart.
        if (backend.name === "SQLite") {
          const st = openStore({ url: `sqlite://${join(dataDir, "yoyoremote.db")}` });
          const state = st.getZeroTrustState();
          assert.ok(state);
          assert.deepEqual(state.cidr.denylist, ["127.0.0.1/32"]);
          assert.deepEqual(state.cidr.trustedProxies, ["10.20.30.40/32"]);
          st.saveZeroTrustState({
            ...state,
            cidr: { allowlist: ["127.0.0.1/32"], denylist: [], trustedProxies: ["10.20.30.40/32"], defaultAllow: true },
          });
          st.close();
        } else {
          const st = new Store({ YOYO_DATA_DIR: dataDir });
          const state = st.getZeroTrustState();
          assert.ok(state);
          assert.deepEqual(state.cidr.denylist, ["127.0.0.1/32"]);
          assert.deepEqual(state.cidr.trustedProxies, ["10.20.30.40/32"]);
          st.saveZeroTrustState({
            ...state,
            cidr: { allowlist: ["127.0.0.1/32"], denylist: [], trustedProxies: ["10.20.30.40/32"], defaultAllow: true },
          });
          st.close();
        }

        // --- Boot #3 (allowlist permits 127.0.0.1/32) ---
        s2 = await startServer(dataDir, backend.env);

        // Admin logs in and checks persisted CIDR via GET /api/v1/security/cidr.
        const loginAdmin3 = await reqJson(s2.base, "/api/login", post({ username: "admin", password: PW }));
        assert.equal(loginAdmin3.status, 200);
        const cidrAfterRestart = await reqJson(s2.base, "/api/v1/security/cidr", get(loginAdmin3.body.token));
        assert.equal(cidrAfterRestart.status, 200);
        assert.deepEqual(cidrAfterRestart.body.allowlist, ["127.0.0.1/32"]);
        assert.deepEqual(cidrAfterRestart.body.trustedProxies, ["10.20.30.40/32"]);

        // 2) TOTP enrollment survives restart: alice without TOTP gets 401 + totpRequired: true.
        const missingTotp = await reqJson(s2.base, "/api/login", post({ username: "alice", password: PW }));
        assert.equal(missingTotp.status, 401);
        assert.equal(missingTotp.body.totpRequired, true);
        assert.equal(missingTotp.body.token, undefined);

        // 3) Replay-step protection survives restart: the exact code verified before restart is rejected!
        const replayAfterRestart = await reqJson(
          s2.base,
          "/api/login",
          post({ username: "alice", password: PW, totp: usedCodeBeforeRestart }),
        );
        assert.equal(replayAfterRestart.status, 401);
        assert.equal(replayAfterRestart.body.totpRequired, true);
        assert.equal(replayAfterRestart.body.token, undefined);

        // 4) Spent recovery code stays rejected after restart.
        const spentRecovery = await reqJson(
          s2.base,
          "/api/login",
          post({ username: "alice", password: PW, totp: recoveryCodes[0] }),
        );
        assert.equal(spentRecovery.status, 401);
        assert.equal(spentRecovery.body.totpRequired, true);

        // 5) Unused recovery code works after restart.
        const freshRecovery = await reqJson(
          s2.base,
          "/api/login",
          post({ username: "alice", password: PW, totp: recoveryCodes[1] }),
        );
        assert.equal(freshRecovery.status, 200);
        assert.equal(freshRecovery.body.ok, true);
        assert.ok(typeof freshRecovery.body.token === "string" && freshRecovery.body.token.length > 10);
      } finally {
        if (s1) await s1.stop();
        if (s2) await s2.stop();
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    test("preserves env YOYO_TRUSTED_PROXIES fallback when persisted state has no trustedProxies", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), `yoyo-v17-proxies-${backend.name.toLowerCase()}-`));
      let s1: ServerHandle | null = null;
      let s2: ServerHandle | null = null;
      try {
        // Boot #1 without YOYO_TRUSTED_PROXIES; enroll TOTP so Zero-Trust state is persisted with trustedProxies: [].
        s1 = await startServer(dataDir, backend.env);
        await reqJson(s1.base, "/api/register", post({ username: "admin", password: PW }));
        const login1 = await reqJson(s1.base, "/api/login", post({ username: "admin", password: PW }));
        assert.equal(login1.status, 200);
        const setup = await reqJson(s1.base, "/api/v1/security/totp/setup", post({}, login1.body.token));
        assert.equal(setup.status, 200);
        const adminSecret: string = setup.body.secret;
        const totpHelper = new TotpEngine();
        const prevStepCode = totpHelper.totp(adminSecret, Date.now() - 30_000);
        const verifySetup = await reqJson(
          s1.base,
          "/api/v1/security/totp/verify",
          post({ code: prevStepCode }, login1.body.token),
        );
        assert.equal(verifySetup.status, 200);
        await s1.stop();
        s1 = null;

        // Boot #2 WITH YOYO_TRUSTED_PROXIES set in env.
        s2 = await startServer(dataDir, { ...backend.env, YOYO_TRUSTED_PROXIES: "10.0.0.1/32,192.168.10.0/24" });
        const code = totpHelper.totp(adminSecret);
        const login2 = await reqJson(s2.base, "/api/login", post({ username: "admin", password: PW, totp: code }));
        assert.equal(login2.status, 200);

        const cidrRes = await reqJson(s2.base, "/api/v1/security/cidr", get(login2.body.token));
        assert.equal(cidrRes.status, 200);
        assert.deepEqual(cidrRes.body.trustedProxies, ["10.0.0.1/32", "192.168.10.0/24"]);
      } finally {
        if (s1) await s1.stop();
        if (s2) await s2.stop();
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  });
}
