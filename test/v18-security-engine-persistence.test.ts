/**
 * YoYoRemote v18 — Security Engine Snapshot Persistence & Restart Integration Tests.
 *
 * Verifies:
 *  1. SessionPolicyEngine exportSnapshot / importSnapshot & onChange hooks:
 *     - policies, scrypt PIN hashes & salts (never plaintext), active lockouts, scheduled power jobs.
 *     - fail-closed rejection on corrupt snapshots.
 *  2. onChange hooks on DeviceShareEngine, GuestAssistEngine, and RemoteAppRegistry
 *     (excluding ephemeral RemoteApp catalogs/launches and importSnapshot hydration).
 *  3. Schema migration v3 -> v4 preserves accounts, devices, share_grants, and Zero-Trust records
 *     while creating engine_snapshots.
 *  4. Full Hub process restart integration tests on BOTH SQLite and JSON backends:
 *     - SessionPolicyEngine flags (`allowRemoteControl: false`, `requireUnlockPin: true`,
 *       `allowTakeover: false`), scrypt unlock PIN verification via WS `host.unlock`,
 *       lockout counters, and scheduled power jobs survive restart with zero plaintext PINs on disk.
 *     - DeviceShareEngine RBAC grants and revocations survive restart via `share_grants`.
 *     - RemoteAppRegistry pinned apps and whitelist policies survive restart and continue
 *       to block disallowed launches while excluding ephemeral catalogs from disk.
 *     - GuestAssistEngine 9-digit device codes, custom PIN hashes, and failed-attempt lockouts
 *       survive restart without storing temporary plaintext PINs on disk.
 *  5. Fail-closed corruption tests on BOTH SQLite and JSON backends:
 *     - Malformed persisted `session_policy` state aborts server startup with non-zero exit code
 *       instead of silently falling back to permissive `defaultPolicy()`.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import WebSocket from "ws";

import { SessionPolicyEngine } from "../packages/server/src/session-policy.ts";
import { DeviceShareEngine } from "../packages/server/src/device-share.ts";
import { GuestAssistEngine } from "../packages/server/src/v8-guest-assist.ts";
import { RemoteAppRegistry, checkerFromShareEngine } from "../packages/server/src/v8-remoteapp-fleet.ts";
import { runMigrations, getSchemaVersion, SCHEMA_VERSION } from "../packages/server/src/v13-migrations.ts";
import { openStore } from "../packages/server/src/v13-store.ts";
import { Store } from "../packages/server/src/store.ts";
import { Auth } from "../packages/server/src/auth.ts";
import { RoomRegistry } from "../packages/server/src/rooms.ts";
import { RelayHub } from "../packages/server/src/hub.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "packages/server/src/index.ts");
const PW = "SecEnginePersist123!";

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
    await sleep(100);
  }
  try {
    child.kill("SIGKILL");
  } catch {}
  throw new Error(`server not healthy (exit=${child.exitCode})\n${logBuf.slice(-2500)}`);
}

async function spawnExpectStartupFailure(
  dataDir: string,
  extraEnv: Record<string, string> = {},
): Promise<{ exitCode: number | null; logs: string }> {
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
  let logs = "";
  child.stdout?.on("data", (d) => (logs += d.toString()));
  child.stderr?.on("data", (d) => (logs += d.toString()));
  const exitCode = await Promise.race([
    new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code))),
    sleep(10_000).then(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      return -999;
    }),
  ]);
  return { exitCode, logs };
}

async function reqJson(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any; text: string }> {
  const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, body, text };
}

const jsonReq = (method: string, obj?: unknown, token?: string): RequestInit => ({
  method,
  headers: {
    ...(obj !== undefined ? { "content-type": "application/json" } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  },
  ...(obj !== undefined ? { body: JSON.stringify(obj) } : {}),
});

function connectWs(url: string): Promise<{ ws: WebSocket; nextMsg: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: any[] = [];
    const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];
    ws.on("message", (raw) => {
      let parsed: any;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const idx = waiters.findIndex((w) => w.pred(parsed));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(parsed);
      } else {
        queue.push(parsed);
      }
    });
    ws.once("open", () => {
      const nextMsg = (pred: (m: any) => boolean, timeoutMs = 5000): Promise<any> => {
        const qIdx = queue.findIndex(pred);
        if (qIdx >= 0) return Promise.resolve(queue.splice(qIdx, 1)[0]);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const wIdx = waiters.findIndex((w) => w.resolve === res);
            if (wIdx >= 0) waiters.splice(wIdx, 1);
            rej(new Error(`WS message timeout after ${timeoutMs}ms; queued=${JSON.stringify(queue)}`));
          }, timeoutMs);
          waiters.push({ pred, resolve: res, reject: rej, timer });
        });
      };
      resolve({ ws, nextMsg });
    });
    ws.once("error", reject);
  });
}

describe("v18 Security engine unit tests (snapshots & onChange hooks)", () => {
  test("SessionPolicyEngine exportSnapshot/importSnapshot preserves policies, scrypt PIN, lockouts, powerJobs without plaintext", () => {
    let changes = 0;
    const e1 = new SessionPolicyEngine({ onChange: () => { changes++; } });
    e1.updatePolicy("dev-1", { allowRemoteControl: false, allowTakeover: false });
    e1.setUnlockCredential("dev-1", "UltraSecret99!");
    const powerJob = e1.schedulePower("dev-1", "shutdown", 30, "alice", 1_700_000_000_000);
    // 5 failed attempts trigger lockout
    for (let i = 0; i < 5; i++) {
      const v = e1.verifyUnlockCredential("dev-1", "wrong-pin");
      assert.equal(v.ok, false);
    }
    assert.ok(changes >= 8, `expected onChange calls, got ${changes}`);

    const snap = e1.exportSnapshot();
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes("UltraSecret99!"), false, "plaintext unlock PIN must never be serialized");
    assert.equal(snap.version, 1);
    assert.equal(snap.policies.length, 1);
    assert.equal(snap.policies[0].policy.allowRemoteControl, false);
    assert.equal(snap.policies[0].policy.requireUnlockPin, true);
    assert.equal(snap.policies[0].policy.allowTakeover, false);
    assert.ok(snap.policies[0].policy.unlockPinHash && snap.policies[0].policy.unlockPinSalt);
    assert.equal(snap.attempts.length, 1);
    assert.ok(snap.attempts[0].lockedUntilMs > Date.now());
    assert.deepEqual(snap.powerJobs, [powerJob]);

    let importChanges = 0;
    const e2 = new SessionPolicyEngine({ onChange: () => { importChanges++; } });
    e2.importSnapshot(snap);
    assert.equal(importChanges, 0, "importSnapshot must not fire onChange");
    assert.equal(e2.getPolicy("dev-1").allowRemoteControl, false);
    assert.equal(e2.getPolicy("dev-1").requireUnlockPin, true);
    assert.equal(e2.getPolicy("dev-1").allowTakeover, false);
    assert.deepEqual(e2.getScheduledPower("dev-1"), powerJob);
    // Still locked out even with correct PIN
    const lockedVerdict = e2.verifyUnlockCredential("dev-1", "UltraSecret99!");
    assert.equal(lockedVerdict.ok, false);
    assert.match(lockedVerdict.message, /验证失败次数过多/);

    // Clear lockout in snapshot copy and verify scrypt PIN works after import
    const unlockedSnap = { ...snap, attempts: [] };
    const e3 = new SessionPolicyEngine();
    e3.importSnapshot(unlockedSnap);
    assert.equal(e3.verifyUnlockCredential("dev-1", "wrong").ok, false);
    assert.equal(e3.verifyUnlockCredential("dev-1", "UltraSecret99!").ok, true);
  });

  test("SessionPolicyEngine.importSnapshot fails closed on corrupt snapshots", () => {
    const engine = new SessionPolicyEngine();
    assert.throws(() => engine.importSnapshot(null as any), /corrupt snapshot/);
    assert.throws(() => engine.importSnapshot({ version: 2, policies: [], attempts: [], powerJobs: [] } as any), /unsupported version/);
    assert.throws(() => engine.importSnapshot({ version: 1, policies: "bad", attempts: [], powerJobs: [] } as any), /policies must be an array/);
    assert.throws(
      () =>
        engine.importSnapshot({
          version: 1,
          policies: [{ deviceId: "d1", policy: { allowRemoteControl: "yes", requireUnlockPin: false, allowTakeover: true } }],
          attempts: [],
          powerJobs: [],
        } as any),
      /invalid policy flags/,
    );
  });

  test("DeviceShareEngine, GuestAssistEngine, and RemoteAppRegistry onChange hooks fire on mutations only", () => {
    // DeviceShareEngine
    const shareEvents: string[] = [];
    const shares = new DeviceShareEngine({
      onChange: (ev) => shareEvents.push(ev.type),
    });
    const g = shares.grantShare({ deviceId: "d1", ownerId: "alice", targetUser: "bob", role: "controller" });
    shares.revokeShare(g.shareId, "alice");
    shares.importSnapshot([g]); // hydration must not fire onChange
    assert.deepEqual(shareEvents, ["grant", "revoke"]);

    // GuestAssistEngine
    let assistChanges = 0;
    const assist = new GuestAssistEngine({
      codeGenerator: () => "123456789",
      pinGenerator: () => "TMP999",
      onChange: () => { assistChanges++; },
    });
    assist.registerIdentity({ deviceId: "d1" });
    assist.setCustomPin("d1", "CustomPin42");
    const snap = assist.exportSnapshot();
    assert.equal(JSON.stringify(snap).includes("TMP999"), false, "temporaryPin plaintext must be stripped");
    assert.equal(JSON.stringify(snap).includes("CustomPin42"), false, "customPin plaintext must never be stored");
    assert.ok(assistChanges >= 2);
    const beforeImport = assistChanges;
    assist.importSnapshot(snap);
    assert.equal(assistChanges, beforeImport, "importSnapshot must not fire onChange");

    // RemoteAppRegistry
    let appChanges = 0;
    const apps = new RemoteAppRegistry({
      access: checkerFromShareEngine(shares, () => "alice"),
      onChange: () => { appChanges++; },
    });
    // Ephemeral catalog report must NOT fire onChange
    apps.ingestCatalogReport({
      v: 1,
      type: "app.catalog.report",
      deviceId: "d1",
      apps: [{ appId: "calc", name: "Calculator", path: "/usr/bin/calc" }],
    });
    assert.equal(appChanges, 0, "ephemeral catalog report must not trigger persistence");
    apps.handlePin({ v: 1, type: "app.pin", deviceId: "d1", appId: "calc", pinned: true }, "alice");
    assert.equal(appChanges, 1);
    apps.setWhitelistPolicy({ enabled: true, allow: ["calc*"], deny: ["*shell*"] });
    assert.equal(appChanges, 2);
    const appSnap = apps.exportSnapshot();
    assert.equal((appSnap as any).catalog, undefined, "ephemeral catalog must be excluded from snapshot");
    apps.importSnapshot(appSnap);
    assert.equal(appChanges, 2, "importSnapshot must not fire onChange");
  });
});

describe("v18 Schema migration v3 -> v4", () => {
  test("v3 SQLite database upgrades cleanly to v4 preserving accounts, devices, share_grants, and Zero-Trust records", () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-v18-mig-"));
    const require = createRequire(import.meta.url);
    try {
      const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => any };
      const dbPath = join(dir, "v3.db");
      const db = new DatabaseSync(dbPath);
      assert.equal(runMigrations(db, 3), 3);
      assert.equal(getSchemaVersion(db), 3);

      // Seed v3 data: account, device, share_grant, zero_trust_totp, zero_trust_cidr
      db.prepare("INSERT INTO accounts (username, salt, hash, created_at) VALUES (?, ?, ?, ?)").run("alice", "s1", "h1", 1000);
      db.prepare("INSERT INTO devices (id, owner_id, name, os) VALUES (?, ?, ?, ?)").run("dev-v3", "alice", "V3Box", "Linux");
      db.prepare(
        "INSERT INTO share_grants (share_id, device_id, owner_id, target_user, role, permissions_json, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("sh-v3", "dev-v3", "alice", "bob", "controller", JSON.stringify({ canInput: true, canTransferFiles: true, canRunTerminal: false, canPowerControl: false, canAnnotate: true }), 1000, null);
      db.prepare(
        "INSERT INTO zero_trust_totp (user_id, secret, account, issuer, digits, period, algorithm, window, recovery_hashes, last_used_step, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("alice", "JBSWY3DPEHPK3PXP", "alice", "YoYoRemote", 6, 30, "sha1", 1, "[]", 42, 1000);
      db.prepare(
        "INSERT INTO zero_trust_cidr (id, allowlist_json, denylist_json, trusted_proxies_json, default_allow, updated_at) VALUES (1, ?, ?, ?, ?, ?)",
      ).run('["10.0.0.0/8"]', '[]', '[]', 0, 1000);
      db.close();

      // Open via openStore -> auto-upgrades v3 -> v4
      const upgraded = openStore({ url: `sqlite://${dbPath}` });
      try {
        assert.equal(upgraded.getSchemaVersion(), SCHEMA_VERSION);
        assert.equal(SCHEMA_VERSION, 4);
        assert.equal(upgraded.getDeviceById("dev-v3")?.name, "V3Box");
        assert.equal(upgraded.listShareGrants({ deviceId: "dev-v3" }).length, 1);
        assert.equal(upgraded.listShareGrants({ deviceId: "dev-v3" })[0].targetUser, "bob");
        const zt = upgraded.getZeroTrustState();
        assert.ok(zt);
        assert.equal(zt.totp.length, 1);
        assert.equal(zt.totp[0].userId, "alice");
        assert.equal(zt.cidr.defaultAllow, false);

        // engine_snapshots works after migration
        assert.equal(upgraded.getEngineSnapshot("session_policy"), null);
        upgraded.saveEngineSnapshot("session_policy", { version: 1, policies: [], attempts: [], powerJobs: [] });
        assert.deepEqual(upgraded.getEngineSnapshot("session_policy"), { version: 1, policies: [], attempts: [], powerJobs: [] });
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v18 RemoteAppRegistry whitelist & pins persistence across RelayHub restart", () => {
  for (const backend of ["sqlite", "json"] as const) {
    test(`[${backend}] RemoteAppRegistry pins and whitelist policy survive restart and block disallowed launches`, () => {
      const dir = mkdtempSync(join(tmpdir(), `yoyo-v18-apps-${backend}-`));
      const makeStore = () =>
        backend === "sqlite"
          ? openStore({ url: `sqlite://${join(dir, "yoyoremote.db")}` })
          : new Store({ YOYO_DATA_DIR: dir });

      try {
        // Boot 1
        const store1 = makeStore();
        store1.createAccount("alice", PW);
        const dev = store1.registerDevice("alice", "AppHost", "Linux");
        const srv1 = http.createServer();
        const hub1 = new RelayHub(srv1, store1 as any, new Auth(store1 as any), new RoomRegistry());
        hub1.remoteApps.setWhitelistPolicy({ enabled: true, allow: ["notepad*"], deny: ["*powershell*"] });
        hub1.remoteApps.ingestCatalogReport({
          v: 1,
          type: "app.catalog.report",
          deviceId: dev.id,
          apps: [
            { appId: "notepad", name: "Notepad", path: "/usr/bin/notepad" },
            { appId: "powershell", name: "PowerShell", path: "/usr/bin/pwsh" },
          ],
        });
        hub1.remoteApps.handlePin({ v: 1, type: "app.pin", deviceId: dev.id, appId: "notepad", pinned: true }, "alice");
        hub1.flushSecuritySnapshots();
        hub1.wss.close();
        store1.close();

        // Verify ephemeral catalog is NOT stored in snapshot
        const storeCheck = makeStore();
        const rawSnap = storeCheck.getEngineSnapshot("remote_apps") as any;
        assert.ok(rawSnap);
        assert.equal(rawSnap.catalog, undefined);
        storeCheck.close();

        // Boot 2 (restart)
        const store2 = makeStore();
        const srv2 = http.createServer();
        const hub2 = new RelayHub(srv2, store2 as any, new Auth(store2 as any), new RoomRegistry());
        try {
          // Pins survived
          const pins = hub2.remoteApps.listPins("alice", dev.id);
          assert.equal(pins.length, 1);
          assert.equal(pins[0].appId, "notepad");
          // Whitelist survived
          assert.deepEqual(hub2.remoteApps.getWhitelistPolicy(), {
            enabled: true,
            allow: ["notepad*"],
            deny: ["*powershell*"],
          });
          // Ephemeral catalog starts empty after restart
          assert.equal(hub2.remoteApps.getCatalog(dev.id).length, 0);
          // Re-report catalog: blocked app is filtered out and disallowed launch fails
          const report = hub2.remoteApps.ingestCatalogReport({
            v: 1,
            type: "app.catalog.report",
            deviceId: dev.id,
            apps: [
              { appId: "notepad", name: "Notepad", path: "/usr/bin/notepad" },
              { appId: "powershell", name: "PowerShell", path: "/usr/bin/pwsh" },
            ],
          });
          assert.equal(report.accepted, 1);
          assert.equal(report.blocked, 1);
          assert.throws(
            () =>
              hub2.remoteApps.dispatchLaunch(
                { v: 1, type: "app.launch", deviceId: dev.id, appId: "powershell", roomId: "r1" },
                "alice",
              ),
            /not in catalog|blocked/i,
          );
          const launched = hub2.remoteApps.dispatchLaunch(
            { v: 1, type: "app.launch", deviceId: dev.id, appId: "notepad", roomId: "r1" },
            "alice",
          );
          assert.equal(launched.appId, "notepad");
        } finally {
          hub2.wss.close();
          store2.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("v18 Full Hub process restart integration tests (SQLite & JSON)", () => {
  for (const backend of ["sqlite", "json"] as const) {
    test(`[${backend}] SessionPolicy, DeviceShare, GuestAssist, and RemoteApp pins survive full server restart`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `yoyo-v18-e2e-${backend}-`));
      const extraEnv: Record<string, string> = backend === "sqlite" ? { YOYO_STORE: "sqlite" } : {};
      const UNLOCK_PIN = "MyUnlockPin#2026";
      const ASSIST_PIN = "AssistPin77";

      try {
        // ---- Phase 1: First server boot, mutate all security engines ----
        const s1 = await startServer(dir, extraEnv);
        let aliceToken = "";
        let bobToken = "";
        let carolToken = "";
        let deviceId = "";
        let deviceToken = "";
        let bobShareId = "";
        let assistCode = "";
        let tempPinPlaintext = "";

        try {
          // Register accounts
          assert.equal((await reqJson(s1.base, "/api/register", jsonReq("POST", { username: "alice", password: PW }))).status, 200);
          assert.equal((await reqJson(s1.base, "/api/register", jsonReq("POST", { username: "bob", password: PW }))).status, 200);
          assert.equal((await reqJson(s1.base, "/api/register", jsonReq("POST", { username: "carol", password: PW }))).status, 200);

          aliceToken = (await reqJson(s1.base, "/api/login", jsonReq("POST", { username: "alice", password: PW }))).body.token;
          bobToken = (await reqJson(s1.base, "/api/login", jsonReq("POST", { username: "bob", password: PW }))).body.token;
          carolToken = (await reqJson(s1.base, "/api/login", jsonReq("POST", { username: "carol", password: PW }))).body.token;

          // Connect an agent over WS to register a device
          const agent1 = await connectWs(`${s1.wsBase}/ws/agent`);
          agent1.ws.send(JSON.stringify({ v: 1, type: "hello", username: "alice", password: PW, deviceName: "Workstation-1", os: "Linux" }));
          const welcome = await agent1.nextMsg((m) => m.type === "auth.ok");
          deviceId = welcome.deviceId ?? welcome.device?.id;
          deviceToken = welcome.token ?? welcome.device?.token;
          agent1.ws.close();

          // 1) SessionPolicyEngine: set flags, scrypt PIN, scheduled power job
          const patchPol = await reqJson(
            s1.base,
            `/api/devices/${deviceId}/policy`,
            jsonReq("PATCH", { allowRemoteControl: false, allowTakeover: false }, aliceToken),
          );
          assert.equal(patchPol.status, 200);
          const setPinRes = await reqJson(
            s1.base,
            `/api/devices/${deviceId}/unlock-pin`,
            jsonReq("POST", { pin: UNLOCK_PIN }, aliceToken),
          );
          assert.equal(setPinRes.status, 200);
          assert.equal(setPinRes.body.requireUnlockPin, true);

          const schedRes = await reqJson(
            s1.base,
            `/api/devices/${deviceId}/power/schedule`,
            jsonReq("POST", { action: "restart", afterMinutes: 45 }, aliceToken),
          );
          assert.equal(schedRes.status, 200);

          // 2) DeviceShareEngine: grant to bob & carol, then revoke carol
          const grantBob = await reqJson(
            s1.base,
            `/api/devices/${deviceId}/shares`,
            jsonReq("POST", { targetUser: "bob", role: "controller" }, aliceToken),
          );
          assert.equal(grantBob.status, 200);
          bobShareId = grantBob.body.share.shareId;

          const grantCarol = await reqJson(
            s1.base,
            `/api/devices/${deviceId}/shares`,
            jsonReq("POST", { targetUser: "carol", role: "viewer" }, aliceToken),
          );
          assert.equal(grantCarol.status, 200);
          const carolShareId = grantCarol.body.share.shareId;
          const revokeCarol = await reqJson(
            s1.base,
            `/api/devices/${deviceId}/shares/${carolShareId}`,
            jsonReq("DELETE", undefined, aliceToken),
          );
          assert.equal(revokeCarol.status, 200);

          // 3) GuestAssistEngine: set custom PIN (captures 9-digit code & temp PIN)
          const assistPinRes = await reqJson(
            s1.base,
            "/api/v1/assist/pin",
            jsonReq("POST", { deviceId, pin: ASSIST_PIN }, aliceToken),
          );
          assert.equal(assistPinRes.status, 200);
          assistCode = assistPinRes.body.deviceCode;
          tempPinPlaintext = assistPinRes.body.temporaryPin ?? "";
          assert.match(assistCode, /^\d{9}$/);

          // Also trigger 5 failed assist PIN attempts to lock out the device
          for (let i = 0; i < 5; i++) {
            const failJoin = await reqJson(
              s1.base,
              "/api/v1/assist/join",
              jsonReq("POST", { deviceCode: assistCode, pin: "WRONG000" }),
            );
            assert.equal(failJoin.status, 403);
          }

          // 4) RemoteAppRegistry: pin an app via WS
          const ctrl1 = await connectWs(`${s1.wsBase}/ws/controller`);
          ctrl1.ws.send(JSON.stringify({ v: 1, type: "login", token: aliceToken }));
          await ctrl1.nextMsg((m) => m.type === "auth.ok");
          ctrl1.ws.send(JSON.stringify({ v: 1, type: "app.pin", deviceId, appId: "vscode", pinned: true }));
          await ctrl1.nextMsg((m) => m.type === "app.pin");
          ctrl1.ws.close();
        } finally {
          await s1.stop();
        }

        // Verify security hygiene on disk: no plaintext unlock PIN or temporary assist PIN
        const diskFile = backend === "sqlite" ? join(dir, "yoyoremote.db") : join(dir, "store.json");
        const diskText = readFileSync(diskFile, "latin1");
        assert.equal(diskText.includes(UNLOCK_PIN), false, "unlock PIN plaintext must never be written to disk");
        assert.equal(diskText.includes(ASSIST_PIN), false, "assist custom PIN plaintext must never be written to disk");
        if (tempPinPlaintext) {
          assert.equal(diskText.includes(tempPinPlaintext), false, "temporary assist PIN plaintext must never be written to disk");
        }

        // ---- Phase 2: Restart server and verify all persisted security state ----
        const s2 = await startServer(dir, extraEnv);
        try {
          // Re-login after restart (tokens are in-memory)
          aliceToken = (await reqJson(s2.base, "/api/login", jsonReq("POST", { username: "alice", password: PW }))).body.token;
          bobToken = (await reqJson(s2.base, "/api/login", jsonReq("POST", { username: "bob", password: PW }))).body.token;
          carolToken = (await reqJson(s2.base, "/api/login", jsonReq("POST", { username: "carol", password: PW }))).body.token;

          // 1) SessionPolicyEngine flags & scheduled power job survived
          const getPol = await reqJson(s2.base, `/api/devices/${deviceId}/policy`, jsonReq("GET", undefined, aliceToken));
          assert.equal(getPol.status, 200);
          assert.equal(getPol.body.policy.allowRemoteControl, false);
          assert.equal(getPol.body.policy.requireUnlockPin, true);
          assert.equal(getPol.body.policy.allowTakeover, false);
          assert.equal(getPol.body.scheduledPower?.action, "restart");

          // Reconnect agent, verify join is blocked while allowRemoteControl=false
          const agent2 = await connectWs(`${s2.wsBase}/ws/agent`);
          agent2.ws.send(JSON.stringify({ v: 1, type: "hello", username: "alice", password: PW, deviceName: "Workstation-1", os: "Linux" }));
          await agent2.nextMsg((m) => m.type === "auth.ok");

          const ctrl2 = await connectWs(`${s2.wsBase}/ws/controller`);
          ctrl2.ws.send(JSON.stringify({ v: 1, type: "login", token: aliceToken }));
          await ctrl2.nextMsg((m) => m.type === "auth.ok");

          ctrl2.ws.send(JSON.stringify({ v: 1, type: "room.join", deviceId }));
          const deniedJoin = await ctrl2.nextMsg((m) => m.type === "error");
          assert.equal(deniedJoin.code, "REMOTE_DISABLED");

          // Re-enable allowRemoteControl (keeping requireUnlockPin=true) and verify host.unlock enforces scrypt PIN
          await reqJson(s2.base, `/api/devices/${deviceId}/policy`, jsonReq("PATCH", { allowRemoteControl: true }, aliceToken));
          const roomReqPromise = agent2.nextMsg((m) => m.type === "room.request");
          ctrl2.ws.send(JSON.stringify({ v: 1, type: "room.join", deviceId }));
          const roomReq = await roomReqPromise;
          agent2.ws.send(JSON.stringify({ v: 1, type: "room.ready", roomId: roomReq.roomId, width: 1280, height: 720 }));
          const joined = await ctrl2.nextMsg((m) => m.type === "room.joined");
          const roomId = joined.room.roomId;

          // Wrong PIN must be rejected (no fail-open!)
          ctrl2.ws.send(JSON.stringify({ v: 1, type: "host.unlock", roomId, credential: "wrong-pin" }));
          const badUnlock = await ctrl2.nextMsg((m) => m.type === "host.unlock.ack");
          assert.equal(badUnlock.ok, false);
          assert.equal(badUnlock.unlocked, false);

          // Correct PIN must succeed
          ctrl2.ws.send(JSON.stringify({ v: 1, type: "host.unlock", roomId, credential: UNLOCK_PIN }));
          const okUnlock = await ctrl2.nextMsg((m) => m.type === "host.unlock.ack");
          assert.equal(okUnlock.ok, true);
          assert.equal(okUnlock.unlocked, true);

          ctrl2.ws.close();
          agent2.ws.close();

          // 2) DeviceShareEngine grants & revocations survived
          const sharesList = await reqJson(s2.base, `/api/devices/${deviceId}/shares`, jsonReq("GET", undefined, aliceToken));
          assert.equal(sharesList.status, 200);
          assert.equal(sharesList.body.shares.length, 1);
          assert.equal(sharesList.body.shares[0].shareId, bobShareId);
          assert.equal(sharesList.body.shares[0].targetUser, "bob");

          const bobIncoming = await reqJson(s2.base, "/api/shares/incoming", jsonReq("GET", undefined, bobToken));
          assert.equal(bobIncoming.body.shares.length, 1);
          const carolIncoming = await reqJson(s2.base, "/api/shares/incoming", jsonReq("GET", undefined, carolToken));
          assert.equal(carolIncoming.body.shares.length, 0, "revoked share must stay revoked after restart");

          // 3) GuestAssistEngine 9-digit code, custom PIN hash, and lockout survived
          const assistInfo = await reqJson(s2.base, `/api/v1/assist/info/${deviceId}`, jsonReq("GET", undefined, aliceToken));
          assert.equal(assistInfo.status, 200);
          assert.equal(assistInfo.body.deviceCode, assistCode);
          assert.equal(assistInfo.body.customPinSet, true);
          // Lockout from before restart must still block even the right custom PIN
          const lockedJoin = await reqJson(
            s2.base,
            "/api/v1/assist/join",
            jsonReq("POST", { deviceCode: assistCode, pin: ASSIST_PIN }),
          );
          assert.equal(lockedJoin.status, 403);
          assert.equal(lockedJoin.body.code, "PIN_LOCKED");

          // 4) RemoteAppRegistry pins survived
          const appsRes = await reqJson(s2.base, `/api/v1/app/list/${deviceId}`, jsonReq("GET", undefined, aliceToken));
          assert.equal(appsRes.status, 200);
          assert.equal(appsRes.body.pins.length, 1);
          assert.equal(appsRes.body.pins[0].appId, "vscode");
        } finally {
          await s2.stop();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("v18 Corrupt persisted security snapshot fails closed on startup", () => {
  test("[sqlite] malformed JSON in engine_snapshots aborts server startup instead of falling back to defaultPolicy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-v18-corrupt-sqlite-"));
    const require = createRequire(import.meta.url);
    try {
      const dbPath = join(dir, "yoyoremote.db");
      const st = openStore({ url: `sqlite://${dbPath}` });
      st.close();

      // Corrupt the session_policy row with invalid JSON
      const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => any };
      const db = new DatabaseSync(dbPath);
      db.prepare("INSERT OR REPLACE INTO engine_snapshots (engine, payload_json, updated_at) VALUES (?, ?, ?)").run(
        "session_policy",
        "{not-valid-json",
        Date.now(),
      );
      db.close();

      const res = await spawnExpectStartupFailure(dir, { YOYO_STORE: "sqlite" });
      assert.notEqual(res.exitCode, 0, `expected non-zero exit code on corrupt SQLite snapshot, logs:\n${res.logs}`);
      assert.notEqual(res.exitCode, -999, `server should have exited immediately instead of hanging, logs:\n${res.logs}`);
      assert.match(res.logs, /corrupt engine_snapshots JSON for session_policy/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[json] malformed session_policy snapshot in store.json aborts server startup instead of falling back to defaultPolicy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-v18-corrupt-json-"));
    try {
      writeFileSync(
        join(dir, "store.json"),
        JSON.stringify({
          version: 1,
          accounts: [],
          devices: [],
          guestInvites: [],
          audit: [],
          deviceGroups: [],
          keymaps: [],
          shareGrants: [],
          engineSnapshots: {
            session_policy: { version: 99, policies: "corrupt" },
          },
        }),
      );

      const res = await spawnExpectStartupFailure(dir);
      assert.notEqual(res.exitCode, 0, `expected non-zero exit code on corrupt JSON snapshot, logs:\n${res.logs}`);
      assert.notEqual(res.exitCode, -999, `server should have exited immediately instead of hanging, logs:\n${res.logs}`);
      assert.match(res.logs, /\[session-policy\] corrupt snapshot/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
