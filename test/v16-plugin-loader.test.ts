/**
 * YoYoRemote v16 — Runtime Plugin Loader & Agent/Hub Wiring Tests.
 *
 * Covers:
 *  1. Loading valid temp-dir plugins (`.mjs`, `.js`, `.ts`), registering & enabling on PluginHost,
 *     and dispatching commands (`ctx.registerCommand` + `onCommand` hook).
 *  2. Fault isolation: invalid JSON, missing required manifest fields, unknown permissions,
 *     path traversal (`../`, absolute path, symlink escape), disallowed extension, SHA-256 mismatch,
 *     top-level throwing module, and throwing `activate()` are all isolated in `summary.failed`
 *     while valid sibling plugins still load and execute.
 *  3. Optional signature enforcement via `YOYO_PLUGIN_TRUST_KEY` / `options.trustKey`:
 *     - HMAC-SHA256: signed plugin loads; unsigned & tampered plugins fail closed before import.
 *     - Ed25519 (PEM): signed plugin loads; unsigned & tampered plugins fail closed before import.
 *     - Malformed trust key fails closed without throwing.
 *  4. Missing/empty `pluginsDir` returns an empty summary cleanly.
 *  5. End-to-end Server + Agent (`--plugins-dir` and `YOYO_PLUGINS_DIR`) + Controller WebSocket:
 *     - Agent starts even when a broken plugin is present alongside a valid plugin.
 *     - Controller sends `plugin.list` -> receives `plugin.list.res` with `{ id, name, version, state, permissions }`.
 *     - Controller sends `plugin.command` -> receives `plugin.command.res` with `ok: true` and command value.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import WebSocket from "ws";

import {
  PluginHost,
  sha256Hex,
  signManifestEd25519,
  signManifestHmac,
  type PluginManifest,
} from "../packages/agent/src/v8-plugin-sdk.ts";
import {
  buildPluginListRecords,
  loadPluginsFromDir,
  parsePluginTrustKey,
} from "../packages/agent/src/plugin-loader.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(ROOT, "packages/server/src/index.ts");
const AGENT_ENTRY = join(ROOT, "packages/agent/src/index.ts");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = netServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function writePlugin(
  rootDir: string,
  subDir: string,
  manifest: Record<string, unknown> | string,
  entryName?: string,
  entryCode?: string,
): string {
  const dir = join(rootDir, subDir);
  mkdirSync(dir, { recursive: true });
  if (typeof manifest === "string") {
    writeFileSync(join(dir, "plugin.json"), manifest, "utf8");
  } else {
    writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
  }
  if (entryName && entryCode !== undefined) {
    const entryPath = join(dir, entryName);
    mkdirSync(dirname(entryPath), { recursive: true });
    writeFileSync(entryPath, entryCode, "utf8");
  }
  return dir;
}

class WsCollector {
  readonly ws: WebSocket;
  readonly messages: Array<Record<string, unknown>> = [];
  private waiters: Array<{
    pred: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      try {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
        this.messages.push(parsed);
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          const w = this.waiters[i];
          if (w.pred(parsed)) {
            clearTimeout(w.timer);
            this.waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      } catch {
        /* ignore non-JSON */
      }
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve();
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }

  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  waitFor(
    pred: (m: Record<string, unknown>) => boolean,
    label: string,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    const existing = this.messages.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for ${label}. Saw: ${JSON.stringify(this.messages.slice(-6))}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Unit tests: loading valid plugins (.mjs / .js / .ts) & command dispatch
// ---------------------------------------------------------------------------

describe("Runtime Plugin Loader — valid plugins & command dispatch", () => {
  it("loads .mjs, .js, and .ts plugins from temp directory and dispatches plugin commands", async () => {
    const pluginsDir = mkdtempSync(join(tmpdir(), "yoyo-plug-valid-"));
    try {
      writePlugin(
        pluginsDir,
        "01-echo-mjs",
        {
          id: "com.yoyo.echo-mjs",
          name: "Echo MJS",
          version: "1.0.0",
          permissions: ["command:register", "session:read"],
        },
        "index.mjs",
        `export default {
          activate(ctx) {
            ctx.registerCommand("echo.ping", (params) => ({ pong: true, input: params }));
          },
        };`,
      );

      writePlugin(
        pluginsDir,
        "02-math-js",
        {
          id: "com.yoyo.math-js",
          name: "Math JS",
          version: "2.1.0",
          entry: "main.js",
          permissions: ["command:register"],
        },
        "main.js",
        `export default function createMathPlugin(ctx) {
          return {
            onCommand(_ctx, cmd) {
              if (cmd.name === "math.add") {
                const p = cmd.params || {};
                return { sum: Number(p.a || 0) + Number(p.b || 0) };
              }
            },
          };
        }`,
      );

      writePlugin(
        pluginsDir,
        "03-greet-ts",
        {
          id: "com.yoyo.greet-ts",
          name: "Greet TS",
          version: "0.5.0",
          permissions: ["command:register"],
        },
        "index.ts",
        `export function activate(ctx: { registerCommand: (n: string, fn: (p: { who?: string }) => unknown) => void }) {
          ctx.registerCommand("greet.hello", (params: { who?: string }) => ({
            greeting: \`hello \${params?.who ?? "world"}\`,
          }));
        }`,
      );

      // Non-plugin file & subdir without plugin.json should be silently skipped
      writeFileSync(join(pluginsDir, "README.txt"), "not a plugin", "utf8");
      mkdirSync(join(pluginsDir, "empty-folder"), { recursive: true });

      const host = new PluginHost();
      const summary = await loadPluginsFromDir(host, { pluginsDir });

      assert.equal(summary.failed.length, 0, `unexpected failures: ${JSON.stringify(summary.failed)}`);
      assert.equal(summary.loaded.length, 3);
      assert.deepEqual(
        summary.loaded.map((p) => p.id),
        ["com.yoyo.echo-mjs", "com.yoyo.math-js", "com.yoyo.greet-ts"],
      );

      // Dispatch commands to each loaded plugin
      const r1 = await host.dispatchCommand({ name: "echo.ping", params: { seq: 42 } });
      assert.equal(r1.ok, true);
      assert.equal(r1.pluginId, "com.yoyo.echo-mjs");
      assert.deepEqual(r1.value, { pong: true, input: { seq: 42 } });

      const r2 = await host.dispatchCommand({ name: "math.add", params: { a: 7, b: 8 } });
      assert.equal(r2.ok, true);
      assert.equal(r2.pluginId, "com.yoyo.math-js");
      assert.deepEqual(r2.value, { sum: 15 });

      const r3 = await host.dispatchCommand({ name: "greet.hello", params: { who: "yoyo" } });
      assert.equal(r3.ok, true);
      assert.equal(r3.pluginId, "com.yoyo.greet-ts");
      assert.deepEqual(r3.value, { greeting: "hello yoyo" });

      // Verify plugin.list serialization shape
      const list = buildPluginListRecords(host);
      assert.equal(list.length, 3);
      assert.deepEqual(list[0], {
        id: "com.yoyo.echo-mjs",
        name: "Echo MJS",
        version: "1.0.0",
        state: "enabled",
        permissions: ["command:register", "session:read"],
      });
    } finally {
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  it("returns empty summary cleanly when pluginsDir does not exist or is empty", async () => {
    const host = new PluginHost();
    const missing = await loadPluginsFromDir(host, {
      pluginsDir: join(tmpdir(), `yoyo-nonexistent-plugins-${Date.now()}`),
    });
    assert.deepEqual(missing.loaded, []);
    assert.deepEqual(missing.failed, []);

    const empty = await loadPluginsFromDir(host, { pluginsDir: "" });
    assert.deepEqual(empty.loaded, []);
    assert.deepEqual(empty.failed, []);
  });
});

// ---------------------------------------------------------------------------
// 2. Unit tests: isolation of invalid manifests, path traversal, throwing modules
// ---------------------------------------------------------------------------

describe("Runtime Plugin Loader — fault isolation & path traversal protection", () => {
  it("isolates malformed manifests, path traversal, bad digests, and throwing plugins without blocking valid siblings", async () => {
    const outerDir = mkdtempSync(join(tmpdir(), "yoyo-plug-iso-"));
    const pluginsDir = join(outerDir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    const outsideMarker = join(outerDir, "escaped-was-imported.txt");
    const outsidePluginFile = join(outerDir, "escape.mjs");
    writeFileSync(
      outsidePluginFile,
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(outsideMarker)}, "pwned");
       export default {};`,
      "utf8",
    );

    try {
      // 1. Invalid JSON
      writePlugin(pluginsDir, "01-bad-json", "{ not valid json");

      // 2. Missing required `name`
      writePlugin(
        pluginsDir,
        "02-missing-name",
        { id: "com.yoyo.no-name", version: "1.0.0", permissions: [] },
        "index.mjs",
        "export default {};",
      );

      // 3. Unknown permission
      writePlugin(
        pluginsDir,
        "03-bad-perm",
        { id: "com.yoyo.bad-perm", name: "Bad Perm", version: "1.0.0", permissions: ["root:exec"] },
        "index.mjs",
        "export default {};",
      );

      // 4. Relative path traversal in entry (`../escape.mjs`)
      writePlugin(pluginsDir, "04-traversal-rel", {
        id: "com.yoyo.trav-rel",
        name: "Traversal Rel",
        version: "1.0.0",
        permissions: [],
        entry: "../../escape.mjs",
      });

      // 5. Absolute path in entry
      writePlugin(pluginsDir, "05-traversal-abs", {
        id: "com.yoyo.trav-abs",
        name: "Traversal Abs",
        version: "1.0.0",
        permissions: [],
        entry: outsidePluginFile,
      });

      // 6. Symlink escaping plugin directory
      const symDir = writePlugin(pluginsDir, "06-traversal-symlink", {
        id: "com.yoyo.trav-sym",
        name: "Traversal Symlink",
        version: "1.0.0",
        permissions: [],
        entry: "index.mjs",
      });
      symlinkSync(outsidePluginFile, join(symDir, "index.mjs"));

      // 7. Disallowed entry extension
      writePlugin(
        pluginsDir,
        "07-bad-ext",
        { id: "com.yoyo.bad-ext", name: "Bad Ext", version: "1.0.0", permissions: [], entry: "evil.txt" },
        "evil.txt",
        "not code",
      );

      // 8. SHA-256 digest mismatch
      writePlugin(
        pluginsDir,
        "08-bad-digest",
        {
          id: "com.yoyo.bad-digest",
          name: "Bad Digest",
          version: "1.0.0",
          permissions: [],
          sha256: "0".repeat(64),
        },
        "index.mjs",
        "export default {};",
      );

      // 9. Throws at top-level import
      writePlugin(
        pluginsDir,
        "09-throw-import",
        { id: "com.yoyo.throw-import", name: "Throw Import", version: "1.0.0", permissions: [] },
        "index.mjs",
        `throw new Error("boom at import time");`,
      );

      // 10. Throws inside activate()
      writePlugin(
        pluginsDir,
        "10-throw-activate",
        { id: "com.yoyo.throw-activate", name: "Throw Activate", version: "1.0.0", permissions: [] },
        "index.mjs",
        `export default { activate() { throw new Error("boom in activate"); } };`,
      );

      // 11. Valid sibling plugin
      writePlugin(
        pluginsDir,
        "11-good-sibling",
        {
          id: "com.yoyo.good-sibling",
          name: "Good Sibling",
          version: "1.0.0",
          permissions: ["command:register"],
        },
        "index.mjs",
        `export default {
          activate(ctx) {
            ctx.registerCommand("sibling.ok", () => "still-alive");
          },
        };`,
      );

      const host = new PluginHost();
      const summary = await loadPluginsFromDir(host, { pluginsDir });

      // Outside module must NEVER have been imported
      assert.equal(existsSync(outsideMarker), false, "path traversal module must never be imported");

      assert.equal(summary.loaded.length, 1);
      assert.equal(summary.loaded[0].id, "com.yoyo.good-sibling");
      assert.equal(summary.failed.length, 10);

      // Valid sibling works normally
      const cmd = await host.dispatchCommand("sibling.ok");
      assert.equal(cmd.ok, true);
      assert.equal(cmd.value, "still-alive");

      // Throwing activate() plugin is recorded in PluginHost as `failed` (disabled), not enabled
      const failedActRec = host.getPlugin("com.yoyo.throw-activate");
      assert.ok(failedActRec);
      assert.equal(failedActRec.state, "failed");
      assert.equal(failedActRec.enabled, false);
    } finally {
      rmSync(outerDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Unit tests: optional signature enforcement via YOYO_PLUGIN_TRUST_KEY
// ---------------------------------------------------------------------------

describe("Runtime Plugin Loader — HMAC & Ed25519 signature enforcement", () => {
  it("enforces HMAC-SHA256 signatures when trustKey is configured and blocks untrusted imports", async () => {
    const pluginsDir = mkdtempSync(join(tmpdir(), "yoyo-plug-hmac-"));
    const sideEffectMarker = join(pluginsDir, "unsigned-imported.txt");
    const secret = "yoyo-super-secret-hmac-key";

    try {
      // 1. Valid HMAC-signed plugin
      const goodCode = `export default {
        activate(ctx) { ctx.registerCommand("signed.hmac", () => "verified-hmac"); }
      };`;
      const goodManifest: PluginManifest = {
        id: "com.yoyo.signed-hmac",
        name: "Signed HMAC",
        version: "1.0.0",
        permissions: ["command:register"],
        sha256: sha256Hex(goodCode),
      };
      goodManifest.signatureAlgorithm = "hmac-sha256";
      goodManifest.signature = signManifestHmac(goodManifest, secret);
      writePlugin(pluginsDir, "01-signed-hmac", goodManifest, "index.mjs", goodCode);

      // 2. Unsigned plugin (must be rejected BEFORE import)
      writePlugin(
        pluginsDir,
        "02-unsigned",
        {
          id: "com.yoyo.unsigned",
          name: "Unsigned",
          version: "1.0.0",
          permissions: [],
          sha256: sha256Hex("x"),
        },
        "index.mjs",
        `import { writeFileSync } from "node:fs";
         writeFileSync(${JSON.stringify(sideEffectMarker)}, "ran");
         export default {};`,
      );

      // 3. Tampered signature plugin
      const tamperedCode = `export default {};`;
      const tamperedManifest: PluginManifest = {
        id: "com.yoyo.tampered-hmac",
        name: "Tampered HMAC",
        version: "1.0.0",
        permissions: [],
        sha256: sha256Hex(tamperedCode),
      };
      tamperedManifest.signatureAlgorithm = "hmac-sha256";
      tamperedManifest.signature = signManifestHmac(tamperedManifest, "wrong-secret");
      writePlugin(pluginsDir, "03-tampered", tamperedManifest, "index.mjs", tamperedCode);

      const host = new PluginHost(parsePluginTrustKey(secret));
      const summary = await loadPluginsFromDir(host, { pluginsDir, trustKey: secret });

      assert.equal(existsSync(sideEffectMarker), false, "unsigned plugin must not be imported");
      assert.equal(summary.loaded.length, 1);
      assert.equal(summary.loaded[0].id, "com.yoyo.signed-hmac");
      assert.equal(summary.failed.length, 2);

      const res = await host.dispatchCommand("signed.hmac");
      assert.equal(res.ok, true);
      assert.equal(res.value, "verified-hmac");
    } finally {
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  it("enforces Ed25519 signatures when PEM public key trustKey is configured", async () => {
    const pluginsDir = mkdtempSync(join(tmpdir(), "yoyo-plug-ed25519-"));
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    try {
      const goodCode = `export default {
        activate(ctx) { ctx.registerCommand("signed.ed25519", () => "verified-ed25519"); }
      };`;
      const goodManifest: PluginManifest = {
        id: "com.yoyo.signed-ed25519",
        name: "Signed Ed25519",
        version: "1.0.0",
        permissions: ["command:register"],
        sha256: sha256Hex(goodCode),
      };
      goodManifest.signatureAlgorithm = "ed25519";
      goodManifest.signature = signManifestEd25519(goodManifest, privateKey);
      writePlugin(pluginsDir, "01-signed-ed25519", goodManifest, "index.mjs", goodCode);

      // Tampered content after signing
      const badManifest: PluginManifest = {
        id: "com.yoyo.tampered-ed25519",
        name: "Tampered Ed25519",
        version: "1.0.0",
        permissions: [],
        sha256: sha256Hex("original-code"),
      };
      badManifest.signatureAlgorithm = "ed25519";
      badManifest.signature = signManifestEd25519(badManifest, privateKey);
      writePlugin(pluginsDir, "02-tampered-code", badManifest, "index.mjs", "export default { tampered: true };");

      const host = new PluginHost(parsePluginTrustKey(pubPem));
      const summary = await loadPluginsFromDir(host, { pluginsDir, trustKey: pubPem });

      assert.equal(summary.loaded.length, 1);
      assert.equal(summary.loaded[0].id, "com.yoyo.signed-ed25519");
      assert.equal(summary.failed.length, 1);
      assert.match(summary.failed[0].error, /ERR_MANIFEST_DIGEST_MISMATCH/);

      const res = await host.dispatchCommand("signed.ed25519");
      assert.equal(res.ok, true);
      assert.equal(res.value, "verified-ed25519");
    } finally {
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  it("fails closed without throwing when trustKey is malformed", async () => {
    const pluginsDir = mkdtempSync(join(tmpdir(), "yoyo-plug-badkey-"));
    try {
      writePlugin(
        pluginsDir,
        "01-any",
        { id: "com.yoyo.any", name: "Any", version: "1.0.0", permissions: [] },
        "index.mjs",
        "export default {};",
      );
      const host = new PluginHost();
      const summary = await loadPluginsFromDir(host, {
        pluginsDir,
        trustKey: "ed25519:not-a-valid-key",
      });
      assert.equal(summary.loaded.length, 0);
      assert.equal(summary.failed.length, 1);
      assert.match(summary.failed[0].error, /ERR_TRUST_KEY_INVALID/);
    } finally {
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. End-to-end: Server + Agent (--plugins-dir / YOYO_PLUGINS_DIR) + Controller
// ---------------------------------------------------------------------------

describe("Agent + Hub E2E — --plugins-dir startup, plugin.list, and plugin.command", () => {
  it("loads plugins via --plugins-dir, isolates broken plugins, answers plugin.list -> plugin.list.res, and dispatches plugin.command", async () => {
    const port = await getFreePort();
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-srv-plug-"));
    const pluginsDir = mkdtempSync(join(tmpdir(), "yoyo-e2e-plug-"));
    const httpBase = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    let serverChild: ChildProcess | null = null;
    let agentChild: ChildProcess | null = null;
    let ctrl: WsCollector | null = null;
    let serverLogs = "";
    let agentLogs = "";

    try {
      // Populate temp plugins dir with one valid plugin and one broken plugin
      writePlugin(
        pluginsDir,
        "01-status-plugin",
        {
          id: "com.yoyo.e2e-status",
          name: "E2E Status Plugin",
          version: "1.2.3",
          permissions: ["command:register", "session:read"],
        },
        "index.mjs",
        `export default {
          activate(ctx) {
            ctx.registerCommand("e2e.hello", (params) => ({
              ok: true,
              from: ctx.pluginId,
              echo: params?.msg ?? null,
            }));
          },
        };`,
      );

      writePlugin(
        pluginsDir,
        "02-broken-plugin",
        {
          id: "com.yoyo.e2e-broken",
          name: "Broken Plugin",
          version: "0.0.1",
          permissions: [],
        },
        "index.mjs",
        `throw new Error("intentional startup crash");`,
      );

      // Start server
      serverChild = spawn(process.execPath, [SERVER_ENTRY], {
        cwd: ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          HOST: "127.0.0.1",
          YOYO_DATA_DIR: dataDir,
          YOYO_NO_STUN: "1",
          YOYO_NO_TURN: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      serverChild.stdout?.on("data", (d) => (serverLogs += d.toString()));
      serverChild.stderr?.on("data", (d) => (serverLogs += d.toString()));

      // Wait for server /api/health
      const healthDeadline = Date.now() + 15_000;
      let healthy = false;
      while (Date.now() < healthDeadline) {
        try {
          const r = await fetch(`${httpBase}/api/health`);
          if (r.ok) {
            healthy = true;
            break;
          }
        } catch {
          /* retry */
        }
        await sleep(100);
      }
      assert.ok(healthy, `server did not become healthy:\n${serverLogs}`);

      // Register user & login
      const regRes = await fetch(`${httpBase}/api/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "PluginPass123!" }),
      });
      assert.equal(regRes.status, 200, `register failed: ${await regRes.clone().text()}`);
      const loginRes = await fetch(`${httpBase}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "PluginPass123!" }),
      });
      assert.equal(loginRes.status, 200, `login failed: ${await loginRes.clone().text()}`);
      const loginBody = (await loginRes.json()) as { token?: string };
      const token = String(loginBody.token ?? "");
      assert.ok(token);

      // Start agent with --plugins-dir
      agentChild = spawn(
        process.execPath,
        [
          AGENT_ENTRY,
          "--server",
          wsBase,
          "--user",
          "alice",
          "--pass",
          "PluginPass123!",
          "--name",
          "v16-plugin-host",
          "--capture",
          "synthetic",
          "--no-webrtc",
          "--plugins-dir",
          pluginsDir,
        ],
        {
          cwd: ROOT,
          env: { ...process.env },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      agentChild.stdout?.on("data", (d) => (agentLogs += d.toString()));
      agentChild.stderr?.on("data", (d) => (agentLogs += d.toString()));

      // Wait for device online
      let deviceId = "";
      const devDeadline = Date.now() + 15_000;
      while (Date.now() < devDeadline) {
        const res = await fetch(`${httpBase}/api/devices`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const body = (await res.json()) as { devices?: Array<{ id: string; online: boolean }> };
          const online = body.devices?.find((d) => d.online);
          if (online) {
            deviceId = online.id;
            break;
          }
        }
        await sleep(150);
      }
      assert.ok(deviceId, `agent did not register online:\n${agentLogs}`);
      assert.match(agentLogs, /\[plugin-loader\].*loaded=1.*failed=1/);

      // Connect controller, auth, join room
      ctrl = new WsCollector(`${wsBase}/ws/controller`);
      await ctrl.open();

      const authOkP = ctrl.waitFor((m) => m.type === "auth.ok", "auth.ok");
      ctrl.send({ v: 1, type: "login", token });
      await authOkP;

      const joinedP = ctrl.waitFor((m) => m.type === "room.joined", "room.joined");
      ctrl.send({ v: 1, type: "room.join", deviceId });
      const joined = await joinedP;
      const roomId = String((joined.room as { roomId?: string } | undefined)?.roomId ?? "");
      assert.ok(roomId);

      // 1. Send plugin.list -> expect plugin.list.res
      const listResP = ctrl.waitFor((m) => m.type === "plugin.list.res", "plugin.list.res");
      ctrl.send({ v: 1, type: "plugin.list", roomId });
      const listRes = await listResP;
      assert.equal(listRes.roomId, roomId);
      assert.ok(Array.isArray(listRes.plugins));
      const plugins = listRes.plugins as Array<Record<string, unknown>>;
      assert.equal(plugins.length, 1);
      assert.deepEqual(plugins[0], {
        id: "com.yoyo.e2e-status",
        name: "E2E Status Plugin",
        version: "1.2.3",
        state: "enabled",
        permissions: ["command:register", "session:read"],
      });

      // 2. Send plugin.command -> expect plugin.command.res
      const cmdResP = ctrl.waitFor(
        (m) => m.type === "plugin.command.res" && m.name === "e2e.hello",
        "plugin.command.res",
      );
      ctrl.send({
        v: 1,
        type: "plugin.command",
        roomId,
        name: "e2e.hello",
        params: { msg: "hi-from-controller" },
      });
      const cmdRes = await cmdResP;
      assert.equal(cmdRes.ok, true);
      assert.equal(cmdRes.pluginId, "com.yoyo.e2e-status");
      assert.deepEqual(cmdRes.value, {
        ok: true,
        from: "com.yoyo.e2e-status",
        echo: "hi-from-controller",
      });
    } finally {
      ctrl?.close();
      agentChild?.kill("SIGTERM");
      serverChild?.kill("SIGTERM");
      await sleep(200);
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  it("loads signed plugins via YOYO_PLUGINS_DIR + YOYO_PLUGIN_TRUST_KEY and rejects unsigned ones", async () => {
    const port = await getFreePort();
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-srv-plug-env-"));
    const pluginsDir = mkdtempSync(join(tmpdir(), "yoyo-e2e-plug-env-"));
    const httpBase = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;
    const trustSecret = "e2e-trust-secret-key";

    let serverChild: ChildProcess | null = null;
    let agentChild: ChildProcess | null = null;
    let ctrl: WsCollector | null = null;
    let serverLogs = "";
    let agentLogs = "";

    try {
      const signedCode = `export default {
        activate(ctx) {
          ctx.registerCommand("trusted.ping", () => "trusted-pong");
        },
      };`;
      const signedManifest: PluginManifest = {
        id: "com.yoyo.e2e-trusted",
        name: "E2E Trusted",
        version: "2.0.0",
        permissions: ["command:register"],
        sha256: sha256Hex(signedCode),
      };
      signedManifest.signatureAlgorithm = "hmac-sha256";
      signedManifest.signature = signManifestHmac(signedManifest, trustSecret);
      writePlugin(pluginsDir, "01-trusted", signedManifest, "index.mjs", signedCode);

      writePlugin(
        pluginsDir,
        "02-untrusted",
        {
          id: "com.yoyo.e2e-untrusted",
          name: "E2E Untrusted",
          version: "1.0.0",
          permissions: ["command:register"],
        },
        "index.mjs",
        `export default {};`,
      );

      serverChild = spawn(process.execPath, [SERVER_ENTRY], {
        cwd: ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          HOST: "127.0.0.1",
          YOYO_DATA_DIR: dataDir,
          YOYO_NO_STUN: "1",
          YOYO_NO_TURN: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      serverChild.stdout?.on("data", (d) => (serverLogs += d.toString()));
      serverChild.stderr?.on("data", (d) => (serverLogs += d.toString()));

      const healthDeadline = Date.now() + 15_000;
      let healthy = false;
      while (Date.now() < healthDeadline) {
        try {
          const r = await fetch(`${httpBase}/api/health`);
          if (r.ok) {
            healthy = true;
            break;
          }
        } catch {
          /* retry */
        }
        await sleep(100);
      }
      assert.ok(healthy, `server did not become healthy:\n${serverLogs}`);

      const regRes = await fetch(`${httpBase}/api/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "bob", password: "PluginPass123!" }),
      });
      assert.equal(regRes.status, 200);
      const loginRes = await fetch(`${httpBase}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "bob", password: "PluginPass123!" }),
      });
      assert.equal(loginRes.status, 200);
      const { token } = (await loginRes.json()) as { token: string };
      assert.ok(token);

      agentChild = spawn(
        process.execPath,
        [
          AGENT_ENTRY,
          "--server",
          wsBase,
          "--user",
          "bob",
          "--pass",
          "PluginPass123!",
          "--name",
          "v16-plugin-env-host",
          "--capture",
          "synthetic",
          "--no-webrtc",
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            YOYO_PLUGINS_DIR: pluginsDir,
            YOYO_PLUGIN_TRUST_KEY: trustSecret,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      agentChild.stdout?.on("data", (d) => (agentLogs += d.toString()));
      agentChild.stderr?.on("data", (d) => (agentLogs += d.toString()));

      let deviceId = "";
      const devDeadline = Date.now() + 15_000;
      while (Date.now() < devDeadline) {
        const res = await fetch(`${httpBase}/api/devices`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const body = (await res.json()) as { devices?: Array<{ id: string; online: boolean }> };
          const online = body.devices?.find((d) => d.online);
          if (online) {
            deviceId = online.id;
            break;
          }
        }
        await sleep(150);
      }
      assert.ok(deviceId, `agent did not register online:\n${agentLogs}`);

      ctrl = new WsCollector(`${wsBase}/ws/controller`);
      await ctrl.open();
      const authOkP = ctrl.waitFor((m) => m.type === "auth.ok", "auth.ok");
      ctrl.send({ v: 1, type: "login", token });
      await authOkP;

      const joinedP = ctrl.waitFor((m) => m.type === "room.joined", "room.joined");
      ctrl.send({ v: 1, type: "room.join", deviceId });
      const joined = await joinedP;
      const roomId = String((joined.room as { roomId?: string } | undefined)?.roomId ?? "");

      const listResP = ctrl.waitFor((m) => m.type === "plugin.list.res", "plugin.list.res");
      ctrl.send({ v: 1, type: "plugin.list", roomId });
      const listRes = await listResP;
      const plugins = listRes.plugins as Array<Record<string, unknown>>;
      assert.equal(plugins.length, 1);
      assert.equal(plugins[0].id, "com.yoyo.e2e-trusted");
      assert.equal(plugins[0].state, "enabled");

      const cmdResP = ctrl.waitFor(
        (m) => m.type === "plugin.command.res" && m.name === "trusted.ping",
        "plugin.command.res",
      );
      ctrl.send({ v: 1, type: "plugin.command", roomId, name: "trusted.ping" });
      const cmdRes = await cmdResP;
      assert.equal(cmdRes.ok, true);
      assert.equal(cmdRes.value, "trusted-pong");
    } finally {
      ctrl?.close();
      agentChild?.kill("SIGTERM");
      serverChild?.kill("SIGTERM");
      await sleep(200);
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });
});
