/**
 * YoYoRemote v17 — End-to-End CLI Tests: Zero-Trust, Runtime Plugins & Enriched Doctor.
 *
 * Exercises `yoyo-cli` (`packages/cli/src/index.ts` + `client.ts`) against a
 * live local server, a live local agent with a runtime plugin, and a live
 * local `yoyo-hostd` supervisor:
 *  1. `security cidr get` and `security cidr set` (`GET`/`PUT /api/v1/security/cidr`)
 *  2. `security totp-setup` (offline backward compatibility + `--enroll`) and
 *     `security totp-verify --code <6-digit>` / `--code-stdin`
 *  3. `plugin list --device <id>` and `plugin exec --device <id> --plugin <id> --command <cmd> [--payload <json>]`
 *  4. `doctor --json` and `doctor --bundle [out.json]` with live/unreachable `hostd`
 *     loopback health check, OS permission preflight summary, and secret scrubbing.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT, runCli, totpCode, verifyTotp } from "../packages/cli/src/index.ts";
import { startHostd, type HostdInstance } from "../packages/agent/src/hostd.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(ROOT, "packages/server/src/index.ts");
const AGENT_ENTRY = join(ROOT, "packages/agent/src/index.ts");

const ADMIN_USER = "cliadmin";
const ADMIN_PASS = "CliZeroTrust123!";
const PLUGIN_ID = "com.yoyo.cli-test-plugin";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = netServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function execCli(
  argv: string[],
  opts: {
    env?: Record<string, string | undefined>;
    stdinLines?: string[];
  } = {},
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}> {
  let stdout = "";
  let stderr = "";
  const stdin = opts.stdinLines
    ? (async function* () {
        for (const line of opts.stdinLines!) yield line;
      })()
    : undefined;
  const code = await runCli(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    env: opts.env,
    stdin,
  });
  let json: Record<string, unknown> | null = null;
  if (stdout.trim().startsWith("{")) {
    try {
      json = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { code, stdout, stderr, json };
}

describe("v17 yoyo-cli — Zero-Trust, Runtime Plugins & Enriched Doctor (live E2E)", () => {
  let dataDir = "";
  let pluginsDir = "";
  let tmpOutDir = "";
  let httpBase = "";
  let wsBase = "";
  let token = "";
  let deviceId = "";
  let serverChild: ChildProcess | null = null;
  let agentChild: ChildProcess | null = null;
  let hostd: HostdInstance | null = null;
  let serverLogs = "";
  let agentLogs = "";

  before(async () => {
    const port = await getFreePort();
    httpBase = `http://127.0.0.1:${port}`;
    wsBase = `ws://127.0.0.1:${port}`;
    dataDir = mkdtempSync(join(tmpdir(), "yoyo-v17-cli-data-"));
    pluginsDir = mkdtempSync(join(tmpdir(), "yoyo-v17-cli-plugins-"));
    tmpOutDir = mkdtempSync(join(tmpdir(), "yoyo-v17-cli-out-"));

    // Write a runtime plugin for the live agent
    const pluginSubdir = join(pluginsDir, "01-cli-test");
    mkdirSync(pluginSubdir, { recursive: true });
    writeFileSync(
      join(pluginSubdir, "plugin.json"),
      JSON.stringify(
        {
          id: PLUGIN_ID,
          name: "CLI Test Plugin",
          version: "1.2.3",
          permissions: ["command:register", "session:read"],
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(pluginSubdir, "index.mjs"),
      `export default {
        activate(ctx) {
          ctx.registerCommand("cli.echo", (params) => ({
            echoed: params,
            from: "${PLUGIN_ID}",
          }));
        },
      };`,
      "utf8",
    );

    // 1. Start live server
    serverChild = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        YOYO_DATA_DIR: dataDir,
        YOYO_STUN_PORT: "0",
        YOYO_TURN_PORT: "0",
        YOYO_NO_STUN: "1",
        YOYO_NO_TURN: "1",
        YOYO_REGION: "local",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverChild.stdout?.on("data", (d) => (serverLogs += d.toString()));
    serverChild.stderr?.on("data", (d) => (serverLogs += d.toString()));

    const healthDeadline = Date.now() + 15_000;
    let healthy = false;
    while (Date.now() < healthDeadline) {
      if (serverChild.exitCode !== null) break;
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
    assert.ok(healthy, `server failed to start:\n${serverLogs}`);

    // Register & login as admin (first registered user)
    const regRes = await fetch(`${httpBase}/api/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
    });
    assert.equal(regRes.status, 200, `register failed:\n${serverLogs}`);
    const loginRes = await fetch(`${httpBase}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
    });
    assert.equal(loginRes.status, 200, `login failed:\n${serverLogs}`);
    const loginBody = (await loginRes.json()) as { token: string };
    token = loginBody.token;
    assert.ok(token, "expected bearer token from login");

    // 2. Start live agent with runtime plugin directory
    agentChild = spawn(
      process.execPath,
      [
        AGENT_ENTRY,
        "--server",
        wsBase,
        "--user",
        ADMIN_USER,
        "--pass",
        ADMIN_PASS,
        "--name",
        "v17-cli-agent",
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

    const devDeadline = Date.now() + 15_000;
    while (Date.now() < devDeadline) {
      if (agentChild.exitCode !== null) break;
      try {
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
      } catch {
        /* retry */
      }
      await sleep(150);
    }
    assert.ok(deviceId, `agent did not register online:\n${agentLogs}`);

    // 3. Start live loopback hostd for doctor diagnostics
    hostd = await startHostd({
      host: "127.0.0.1",
      port: 0,
      autoStart: false,
    });
  });

  after(async () => {
    await hostd?.stop();
    if (agentChild && agentChild.exitCode === null) agentChild.kill("SIGTERM");
    if (serverChild && serverChild.exitCode === null) serverChild.kill("SIGTERM");
    await sleep(200);
    if (agentChild && agentChild.exitCode === null) {
      try {
        agentChild.kill("SIGKILL");
      } catch {}
    }
    if (serverChild && serverChild.exitCode === null) {
      try {
        serverChild.kill("SIGKILL");
      } catch {}
    }
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(pluginsDir, { recursive: true, force: true });
    rmSync(tmpOutDir, { recursive: true, force: true });
  });

  function authedEnv(): Record<string, string | undefined> {
    return {
      ...process.env,
      YOYO_SERVER: httpBase,
      YOYO_TOKEN: token,
      YOYO_USER: ADMIN_USER,
    };
  }

  // -------------------------------------------------------------------------
  // 1. Zero-Trust CIDR CLI verbs
  // -------------------------------------------------------------------------

  describe("security cidr get / set", () => {
    it("reads, updates, and clears CIDR allowlist, denylist, and trusted proxies", async () => {
      const initial = await execCli(["security", "cidr", "get", "--json"], { env: authedEnv() });
      assert.equal(initial.code, EXIT.OK, initial.stdout + initial.stderr);
      assert.equal(initial.json?.success, true);
      const initData = initial.json?.data as Record<string, unknown>;
      assert.deepEqual(initData.allowlist, []);
      assert.deepEqual(initData.denylist, []);
      assert.deepEqual(initData.trustedProxies, []);

      const updated = await execCli(
        [
          "security",
          "cidr",
          "set",
          "--allow",
          "127.0.0.1/32,10.0.0.0/8",
          "--deny",
          "192.0.2.0/24",
          "--trusted-proxies",
          "127.0.0.1",
          "--json",
        ],
        { env: authedEnv() },
      );
      assert.equal(updated.code, EXIT.OK, updated.stdout + updated.stderr);
      assert.equal(updated.json?.success, true);
      const updData = updated.json?.data as Record<string, unknown>;
      assert.deepEqual(updData.allowlist, ["127.0.0.1/32", "10.0.0.0/8"]);
      assert.deepEqual(updData.denylist, ["192.0.2.0/24"]);
      assert.deepEqual(updData.trustedProxies, ["127.0.0.1"]);

      const fetched = await execCli(["security", "cidr", "get", "--json"], { env: authedEnv() });
      assert.equal(fetched.code, EXIT.OK);
      const fetchedData = fetched.json?.data as Record<string, unknown>;
      assert.deepEqual(fetchedData.allowlist, ["127.0.0.1/32", "10.0.0.0/8"]);
      assert.deepEqual(fetchedData.denylist, ["192.0.2.0/24"]);
      assert.deepEqual(fetchedData.trustedProxies, ["127.0.0.1"]);

      // Clear lists back to empty so subsequent tests are unaffected
      const cleared = await execCli(
        ["security", "cidr", "set", "--allow", "", "--deny", "", "--trusted-proxies", "", "--json"],
        { env: authedEnv() },
      );
      assert.equal(cleared.code, EXIT.OK, cleared.stdout + cleared.stderr);
      const clrData = cleared.json?.data as Record<string, unknown>;
      assert.deepEqual(clrData.allowlist, []);
      assert.deepEqual(clrData.denylist, []);
      assert.deepEqual(clrData.trustedProxies, []);
    });

    it("rejects missing options on security cidr set and invalid subcommands with exit 2", async () => {
      const noFlags = await execCli(["security", "cidr", "set", "--json"], { env: authedEnv() });
      assert.equal(noFlags.code, EXIT.USAGE);
      assert.equal(noFlags.json?.success, false);

      const missingSub = await execCli(["security", "cidr", "--json"], { env: authedEnv() });
      assert.equal(missingSub.code, EXIT.USAGE);

      const badSub = await execCli(["security", "cidr", "bogus", "--json"], { env: authedEnv() });
      assert.equal(badSub.code, EXIT.USAGE);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Zero-Trust TOTP CLI verbs
  // -------------------------------------------------------------------------

  describe("security totp-setup (--enroll) & security totp-verify", () => {
    it("preserves offline local generation when --enroll is omitted", async () => {
      const offline = await execCli(["security", "totp-setup", "--name", "offline-user", "--json"], {
        env: { PATH: process.env.PATH },
      });
      assert.equal(offline.code, EXIT.OK, offline.stdout + offline.stderr);
      assert.equal(offline.json?.success, true);
      const data = offline.json?.data as Record<string, unknown>;
      assert.equal(data.account, "offline-user");
      assert.equal(data.enrolled, undefined);
      assert.equal(typeof data.secret, "string");
      assert.ok(String(data.otpauthUri).startsWith("otpauth://totp/"));
      assert.equal(verifyTotp(String(data.secret), totpCode(String(data.secret))), true);
    });

    it("enrolls TOTP on server with --enroll and verifies via totp-verify", async () => {
      const enrolled = await execCli(
        ["security", "totp-setup", "--enroll", "--name", ADMIN_USER, "--json"],
        { env: authedEnv() },
      );
      assert.equal(enrolled.code, EXIT.OK, enrolled.stdout + enrolled.stderr);
      assert.equal(enrolled.json?.success, true);
      const data = enrolled.json?.data as Record<string, unknown>;
      assert.equal(data.enrolled, true);
      assert.equal(typeof data.secret, "string");
      assert.ok(String(data.secret).length >= 16);
      assert.ok(String(data.otpauthUri).startsWith("otpauth://totp/"));
      assert.ok(Array.isArray(data.recoveryCodes) && data.recoveryCodes.length > 0);

      // Invalid 6-digit code -> exit 6 (CODE)
      const validCode = totpCode(String(data.secret));
      const badCode = validCode === "000000" ? "111111" : "000000";
      const badRes = await execCli(["security", "totp-verify", "--code", badCode, "--json"], {
        env: authedEnv(),
      });
      assert.equal(badRes.code, EXIT.CODE, badRes.stdout + badRes.stderr);
      assert.equal(badRes.json?.success, false);

      // Valid 6-digit TOTP code -> exit 0, verified: true
      const okRes = await execCli(["security", "totp-verify", "--code", validCode, "--json"], {
        env: authedEnv(),
      });
      assert.equal(okRes.code, EXIT.OK, okRes.stdout + okRes.stderr);
      assert.equal(okRes.json?.success, true);
      assert.equal((okRes.json?.data as Record<string, unknown>).verified, true);

      // Recovery code via --code-stdin -> exit 0, verified: true
      const recoveryCode = String((data.recoveryCodes as string[])[0]);
      const recRes = await execCli(["security", "totp-verify", "--code-stdin", "--json"], {
        env: authedEnv(),
        stdinLines: [recoveryCode],
      });
      assert.equal(recRes.code, EXIT.OK, recRes.stdout + recRes.stderr);
      assert.equal(recRes.json?.success, true);
      assert.equal((recRes.json?.data as Record<string, unknown>).verified, true);

      // Missing --code -> exit 2
      const missingCode = await execCli(["security", "totp-verify", "--json"], {
        env: authedEnv(),
      });
      assert.equal(missingCode.code, EXIT.USAGE);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Runtime Plugin CLI verbs
  // -------------------------------------------------------------------------

  describe("plugin list & plugin exec", () => {
    it("lists loaded runtime plugins and executes a plugin command over controller WS", async () => {
      const listRes = await execCli(["plugin", "list", "--device", deviceId, "--json"], {
        env: authedEnv(),
      });
      assert.equal(listRes.code, EXIT.OK, listRes.stdout + listRes.stderr);
      assert.equal(listRes.json?.success, true);
      const listData = listRes.json?.data as Record<string, unknown>;
      assert.equal(listData.deviceId, deviceId);
      const plugins = listData.plugins as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(plugins));
      const found = plugins.find((p) => p.id === PLUGIN_ID);
      assert.ok(found, `expected plugin ${PLUGIN_ID} in ${JSON.stringify(plugins)}`);
      assert.equal(found.name, "CLI Test Plugin");
      assert.equal(found.version, "1.2.3");
      assert.equal(found.state, "enabled");
      assert.deepEqual(found.permissions, ["command:register", "session:read"]);

      const execRes = await execCli(
        [
          "plugin",
          "exec",
          "--device",
          deviceId,
          "--plugin",
          PLUGIN_ID,
          "--command",
          "cli.echo",
          "--payload",
          JSON.stringify({ msg: "hello-cli", count: 7 }),
          "--json",
        ],
        { env: authedEnv() },
      );
      assert.equal(execRes.code, EXIT.OK, execRes.stdout + execRes.stderr);
      assert.equal(execRes.json?.success, true);
      const execData = execRes.json?.data as Record<string, unknown>;
      assert.equal(execData.ok, true);
      assert.equal(execData.pluginId, PLUGIN_ID);
      assert.equal(execData.command, "cli.echo");
      assert.deepEqual(execData.value, {
        echoed: { msg: "hello-cli", count: 7 },
        from: PLUGIN_ID,
      });
    });

    it("handles plugin usage errors (exit 2) and unknown plugin commands (exit 7)", async () => {
      const noDev = await execCli(["plugin", "list", "--json"], { env: authedEnv() });
      assert.equal(noDev.code, EXIT.USAGE);

      const badPayload = await execCli(
        [
          "plugin",
          "exec",
          "--device",
          deviceId,
          "--plugin",
          PLUGIN_ID,
          "--command",
          "cli.echo",
          "--payload",
          "{not-valid-json",
          "--json",
        ],
        { env: authedEnv() },
      );
      assert.equal(badPayload.code, EXIT.USAGE);

      const unknownCmd = await execCli(
        [
          "plugin",
          "exec",
          "--device",
          deviceId,
          "--plugin",
          PLUGIN_ID,
          "--command",
          "cli.does_not_exist",
          "--json",
        ],
        { env: authedEnv() },
      );
      assert.equal(unknownCmd.code, EXIT.REMOTE);
      assert.equal(unknownCmd.json?.success, false);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Enriched `doctor` diagnostics
  // -------------------------------------------------------------------------

  describe("doctor --json & doctor --bundle", () => {
    it("includes live hostd health and OS permissions preflight in doctor --json", async () => {
      assert.ok(hostd, "hostd fixture must be running");
      const res = await execCli(
        ["doctor", "--hostd-url", hostd.baseUrl, "--json"],
        { env: authedEnv() },
      );
      assert.equal(res.code, EXIT.OK, res.stdout + res.stderr);
      assert.equal(res.json?.success, true);
      const data = res.json?.data as Record<string, unknown>;

      // Backward-compatible DoctorBundle fields
      assert.equal(data.schemaVersion, 1);
      assert.ok(data.system && typeof data.system === "object");
      assert.ok(data.native && typeof data.native === "object");
      assert.deepEqual((data.redaction as Record<string, unknown>).applied, true);

      // Enriched hostd section
      const hostdSection = data.hostd as Record<string, unknown>;
      assert.ok(hostdSection, "expected hostd section in doctor --json");
      assert.equal(hostdSection.url, hostd.baseUrl);
      assert.equal(hostdSection.reachable, true);
      assert.equal(hostdSection.running, true);
      assert.equal(hostdSection.error, null);
      const hostdStatus = hostdSection.status as Record<string, unknown>;
      assert.equal(hostdStatus.ok, true);
      assert.equal(hostdStatus.port, hostd.port);

      // Enriched OS permissions preflight section
      const perms = data.permissions as Record<string, unknown>;
      assert.ok(perms, "expected permissions section in doctor --json");
      assert.ok(["linux", "macos", "windows"].includes(String(perms.platform)));
      assert.equal(typeof perms.captureReady, "boolean");
      assert.equal(typeof perms.inputReady, "boolean");
      assert.equal(typeof perms.audioReady, "boolean");
      assert.ok(Array.isArray(perms.checks) && perms.checks.length > 0);
      const report = perms.report as Record<string, unknown>;
      assert.equal(report.type, "host.permissions.report");
    });

    it("degrades gracefully when hostd is unreachable and scrubs secrets in --bundle output", async () => {
      const unusedPort = await getFreePort();
      const unreach = await execCli(
        ["doctor", "--hostd-url", `http://127.0.0.1:${unusedPort}`, "--timeout", "500", "--json"],
        { env: authedEnv() },
      );
      assert.equal(unreach.code, EXIT.OK, unreach.stdout + unreach.stderr);
      assert.equal(unreach.json?.success, true);
      const unreachHostd = (unreach.json?.data as Record<string, unknown>).hostd as Record<string, unknown>;
      assert.equal(unreachHostd.reachable, false);
      assert.equal(unreachHostd.running, false);

      // --bundle <file> remains backward-compatible and scrubs embedded URL credentials
      assert.ok(hostd);
      const outFile = join(tmpOutDir, "doctor-bundle.json");
      const credUrl = `http://admin:SuperSecretBundlePass999@127.0.0.1:${hostd.port}`;
      const bundleRes = await execCli(
        ["doctor", "--bundle", outFile, "--hostd-url", credUrl],
        { env: authedEnv() },
      );
      assert.equal(bundleRes.code, EXIT.OK, bundleRes.stdout + bundleRes.stderr);
      const rawFile = readFileSync(outFile, "utf8");
      assert.ok(!rawFile.includes("SuperSecretBundlePass999"), "bundle output must scrub URL credentials");
      const parsed = JSON.parse(rawFile) as Record<string, unknown>;
      assert.equal(parsed.schemaVersion, 1);
      assert.ok(parsed.hostd && typeof parsed.hostd === "object");
      assert.ok(parsed.permissions && typeof parsed.permissions === "object");
      assert.equal((parsed.hostd as Record<string, unknown>).url, `http://127.0.0.1:${hostd.port}`);
    });
  });
});
