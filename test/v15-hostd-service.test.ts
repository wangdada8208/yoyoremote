/**
 * YoYoRemote v15 — `yoyo-hostd` supervisor daemon & cross-platform OS service installer tests.
 *
 * Run via: node --test test/v15-hostd-service.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startHostd, type HostdInstance } from "../packages/agent/src/hostd.ts";
import {
  generateServiceManifest,
  installService,
  normalizeServicePlatform,
  queryServiceStatus,
  uninstallService,
} from "../packages/agent/src/service-installer.ts";
import { HealthdClient } from "../packages/agent/src/healthd.ts";
import { HealthdRpcAuth, type SupervisorCommandSpec } from "../packages/agent/src/v8-host-daemon.ts";
import { runCli, EXIT } from "../packages/cli/src/index.ts";

// ---------------------------------------------------------------------------
// Deterministic test doubles (clock + fake supervised child handles)
// ---------------------------------------------------------------------------

interface ScheduledTask {
  fn: () => void;
  at: number;
  cancelled: boolean;
}

class FakeClock {
  t: number;
  tasks: ScheduledTask[] = [];
  constructor(start = 1_700_000_000_000) {
    this.t = start;
  }
  now = (): number => this.t;
  schedule = (fn: () => void, ms: number): ScheduledTask => {
    const task: ScheduledTask = { fn, at: this.t + ms, cancelled: false };
    this.tasks.push(task);
    return task;
  };
  cancel = (handle: unknown): void => {
    const task = handle as ScheduledTask;
    if (task) task.cancelled = true;
  };
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const due = this.tasks
        .filter((task) => !task.cancelled && task.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.t = due.at;
      due.cancelled = true;
      due.fn();
    }
    this.t = target;
  }
}

interface FakeChild {
  pid: number;
  killed: string[];
  handle: {
    pid: number;
    kill: (signal?: string) => void;
    onExit: (cb: (code: number | null, signal: string | null) => void) => void;
  };
  exit: (code: number | null, signal?: string | null) => void;
}

function makeFakeChild(pid: number): FakeChild {
  let exitCb: ((code: number | null, signal: string | null) => void) | undefined;
  const killed: string[] = [];
  return {
    pid,
    killed,
    handle: {
      pid,
      kill: (signal?: string) => {
        killed.push(signal ?? "TERM");
      },
      onExit: (cb: (code: number | null, signal: string | null) => void) => {
        exitCb = cb;
      },
    },
    exit(code: number | null, signal: string | null = null) {
      exitCb?.(code, signal);
    },
  };
}

async function runCliCapture(
  argv: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    env: { ...process.env, ...env },
  });
  return { code, stdout, stderr };
}

// ---------------------------------------------------------------------------
// 1. startHostd lifecycle, secret sharing & clean shutdown
// ---------------------------------------------------------------------------

describe("yoyo-hostd: lifecycle, secret sharing & status endpoint", () => {
  it("supervises both agent and healthd, serves /hostd/status without leaking secret, and stops cleanly", async () => {
    const spawned: Array<{ name: string; spec: SupervisorCommandSpec; child: FakeChild }> = [];
    let nextPid = 4100;

    const hostd: HostdInstance = await startHostd({
      host: "127.0.0.1",
      port: 0,
      spawnChild: (name, spec) => {
        const child = makeFakeChild(nextPid++);
        spawned.push({ name, spec, child });
        return child.handle;
      },
    });

    try {
      assert.equal(hostd.host, "127.0.0.1");
      assert.ok(hostd.port > 0);
      assert.equal(spawned.length, 2);
      assert.deepEqual(
        spawned.map((s) => s.name),
        ["healthd", "agent"],
      );

      // Both children receive the shared loopback secret and hostd URL in env.
      for (const entry of spawned) {
        assert.equal(entry.spec.env?.YOYO_HEALTHD_SECRET, hostd.secret);
        assert.equal(entry.spec.env?.YOYO_HOSTD_URL, hostd.baseUrl);
      }

      const res = await fetch(`${hostd.baseUrl}/hostd/status`);
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.equal(raw.includes(hostd.secret), false, "HMAC secret must never be exposed in /hostd/status");
      const body = JSON.parse(raw) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.port, hostd.port);
      const children = body.children as Record<string, { state: string; pid: number }>;
      assert.equal(children.healthd.state, "running");
      assert.equal(children.agent.state, "running");
      assert.equal(children.healthd.pid, 4100);
      assert.equal(children.agent.pid, 4101);
    } finally {
      await hostd.stop();
      // Idempotent second stop.
      await hostd.stop();
    }

    assert.equal(hostd.supervisor.getState("agent"), "stopped");
    assert.equal(hostd.supervisor.getState("healthd"), "stopped");
    assert.ok(spawned[0]!.child.killed.includes("TERM"));
    assert.ok(spawned[1]!.child.killed.includes("TERM"));
  });

  it("persists and reloads shared HMAC secret via secretFile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-hostd-secret-"));
    const secretFile = join(dir, "hostd.secret");
    try {
      const h1 = await startHostd({
        port: 0,
        secretFile,
        autoStart: false,
      });
      const firstSecret = h1.secret;
      await h1.stop();

      assert.equal(existsSync(secretFile), true);
      assert.equal(readFileSync(secretFile, "utf8").trim(), firstSecret);

      const h2 = await startHostd({
        port: 0,
        secretFile,
        autoStart: false,
      });
      assert.equal(h2.secret, firstSecret);
      await h2.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Crash restart backoff + sliding-window circuit breaker
// ---------------------------------------------------------------------------

describe("yoyo-hostd: crash restart backoff & circuit breaker", () => {
  it("applies exponential backoff and trips circuit breaker into cooldown after crashThreshold crashes", async () => {
    const clock = new FakeClock();
    const agentChildren: FakeChild[] = [];
    const healthdChildren: FakeChild[] = [];

    const hostd = await startHostd({
      port: 0,
      agentFactory: () => {
        const c = makeFakeChild(5000 + agentChildren.length);
        agentChildren.push(c);
        return c.handle;
      },
      healthdFactory: () => {
        const c = makeFakeChild(6000 + healthdChildren.length);
        healthdChildren.push(c);
        return c.handle;
      },
      supervisor: {
        baseBackoffMs: 1_000,
        maxBackoffMs: 8_000,
        crashThreshold: 3,
        crashWindowMs: 60_000,
        cooldownMs: 30_000,
        healthyRunMs: 20_000,
        earlyExitMs: 5_000,
        now: clock.now,
        schedule: clock.schedule,
        cancel: clock.cancel,
      },
    });

    try {
      assert.equal(hostd.supervisor.getState("agent"), "running");
      assert.equal(hostd.supervisor.getState("healthd"), "running");

      // Crash #1 -> degraded, 1000ms backoff.
      clock.advance(200);
      agentChildren[0]!.exit(1);
      let snap = hostd.supervisor.getSnapshot("agent");
      assert.equal(snap.state, "degraded");
      assert.equal(snap.nextRetryAt, clock.t + 1_000);
      assert.equal(snap.restartCount, 1);

      clock.advance(1_000);
      assert.equal(hostd.supervisor.getState("agent"), "running");
      assert.equal(agentChildren.length, 2);

      // Crash #2 -> degraded, 2000ms backoff.
      clock.advance(200);
      agentChildren[1]!.exit(1);
      snap = hostd.supervisor.getSnapshot("agent");
      assert.equal(snap.state, "degraded");
      assert.equal(snap.nextRetryAt, clock.t + 2_000);

      clock.advance(2_000);
      assert.equal(hostd.supervisor.getState("agent"), "running");
      assert.equal(agentChildren.length, 3);

      // Crash #3 within window -> circuit breaker opens (cooldown).
      clock.advance(200);
      agentChildren[2]!.exit(1);
      snap = hostd.supervisor.getSnapshot("agent");
      assert.equal(snap.state, "cooldown");
      assert.equal(snap.crashesInWindow, 3);
      assert.equal(snap.cooldownUntil, clock.t + 30_000);

      // Healthd remains unaffected and running.
      assert.equal(hostd.supervisor.getState("healthd"), "running");

      // After cooldown expires, agent automatically restarts with reset counters.
      clock.advance(30_000);
      snap = hostd.supervisor.getSnapshot("agent");
      assert.equal(snap.state, "running");
      assert.equal(snap.crashesInWindow, 0);
      assert.equal(agentChildren.length, 4);
    } finally {
      await hostd.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Authenticated RPC endpoints (/healthd/report, /healthd/config)
// ---------------------------------------------------------------------------

describe("yoyo-hostd: authenticated /healthd/report & /healthd/config RPC", () => {
  it("enforces HealthdRpcAuth HMAC signatures, replay protection, and timestamp window", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const agentChildren: FakeChild[] = [];
    const healthdChildren: FakeChild[] = [];

    const hostd = await startHostd({
      port: 0,
      now: clock.now,
      agentFactory: () => {
        const c = makeFakeChild(7000 + agentChildren.length);
        agentChildren.push(c);
        return c.handle;
      },
      healthdFactory: () => {
        const c = makeFakeChild(8000 + healthdChildren.length);
        healthdChildren.push(c);
        return c.handle;
      },
      supervisor: {
        now: clock.now,
        schedule: clock.schedule,
        cancel: clock.cancel,
      },
    });

    try {
      // 1. Unsigned request is rejected with 401.
      const unsignedRes = await fetch(`${hostd.baseUrl}/healthd/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentPid: 7000 }),
      });
      assert.equal(unsignedRes.status, 401);
      const unsignedBody = (await unsignedRes.json()) as { ok: boolean; reason: string };
      assert.equal(unsignedBody.ok, false);

      // 2. Stale timestamp is rejected with 401 stale_timestamp.
      const signer = new HealthdRpcAuth({ secret: hostd.secret, now: clock.now });
      const staleBody = JSON.stringify({ agentPid: 7000 });
      const staleSig = signer.sign({
        method: "report",
        body: staleBody,
        timestamp: clock.t - 60_000,
        nonce: "nonce-stale-1",
      });
      const staleRes = await fetch(`${hostd.baseUrl}/healthd/report`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-healthd-timestamp": String(staleSig.timestamp),
          "x-healthd-nonce": staleSig.nonce,
          "x-healthd-signature": staleSig.signature,
        },
        body: staleBody,
      });
      assert.equal(staleRes.status, 401);
      assert.equal(((await staleRes.json()) as { reason: string }).reason, "stale_timestamp");

      // 3. Valid signed /healthd/report succeeds and updates status + degraded state.
      const reportBody = JSON.stringify({ agentPid: 7000, degraded: true, reason: "frame_stall" });
      const validSig = signer.sign({ method: "report", body: reportBody, nonce: "nonce-ok-1" });
      const okRes = await fetch(`${hostd.baseUrl}/healthd/report`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-healthd-timestamp": String(validSig.timestamp),
          "x-healthd-nonce": validSig.nonce,
          "x-healthd-signature": validSig.signature,
        },
        body: reportBody,
      });
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as { ok: boolean; children: { agent: string } };
      assert.equal(okJson.ok, true);
      assert.equal(okJson.children.agent, "degraded");

      // 4. Replaying the exact same nonce is rejected with 401 replayed_nonce.
      const replayRes = await fetch(`${hostd.baseUrl}/healthd/report`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-healthd-timestamp": String(validSig.timestamp),
          "x-healthd-nonce": validSig.nonce,
          "x-healthd-signature": validSig.signature,
        },
        body: reportBody,
      });
      assert.equal(replayRes.status, 401);
      assert.equal(((await replayRes.json()) as { reason: string }).reason, "replayed_nonce");

      // 5. Valid signed /healthd/config updates runtime config and triggers forceRestart.
      const cfgBody = JSON.stringify({
        heartbeatTimeoutMs: 9_000,
        recoveryEnabled: false,
        forceRestart: "agent",
      });
      const cfgSig = signer.sign({ method: "config", body: cfgBody, nonce: "nonce-cfg-1" });
      const cfgRes = await fetch(`${hostd.baseUrl}/healthd/config`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-healthd-timestamp": String(cfgSig.timestamp),
          "x-healthd-nonce": cfgSig.nonce,
          "x-healthd-signature": cfgSig.signature,
        },
        body: cfgBody,
      });
      assert.equal(cfgRes.status, 200);
      const cfgJson = (await cfgRes.json()) as {
        ok: boolean;
        restarted: string;
        config: { heartbeatTimeoutMs: number; recoveryEnabled: boolean };
      };
      assert.equal(cfgJson.ok, true);
      assert.equal(cfgJson.restarted, "agent");
      assert.equal(cfgJson.config.heartbeatTimeoutMs, 9_000);
      assert.equal(cfgJson.config.recoveryEnabled, false);
      assert.equal(agentChildren.length, 2);

      // 6. Status endpoint reflects updated config and lastReport.
      const statusRes = await fetch(`${hostd.baseUrl}/hostd/status`);
      const statusJson = (await statusRes.json()) as {
        config: { heartbeatTimeoutMs: number; recoveryEnabled: boolean };
        lastReport: { payload: { reason: string } };
      };
      assert.equal(statusJson.config.heartbeatTimeoutMs, 9_000);
      assert.equal(statusJson.config.recoveryEnabled, false);
      assert.equal(statusJson.lastReport.payload.reason, "frame_stall");
    } finally {
      await hostd.stop();
    }
  });

  it("interoperates with HealthdClient.persistAndReport and sendConfig", async () => {
    const hostd = await startHostd({
      port: 0,
      agentFactory: () => makeFakeChild(9001).handle,
      healthdFactory: () => makeFakeChild(9002).handle,
    });
    try {
      const client = new HealthdClient({
        baseUrl: hostd.baseUrl,
        secret: hostd.secret,
      });
      const rep = await client.persistAndReport({ agentPid: 9001, source: "main_loop", tick: 1 });
      assert.equal(rep.ok, true);
      assert.equal(rep.status, 200);

      const cfg = await client.sendConfig({ heartbeatTimeoutMs: 7500, recoveryEnabled: true });
      assert.equal(cfg.ok, true);
      assert.equal(cfg.status, 200);
    } finally {
      await hostd.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Cross-platform service manifest generation (systemd, launchd, Windows)
// ---------------------------------------------------------------------------

describe("service-installer: systemd, launchd & Windows service manifests", () => {
  it("normalizes platform aliases and rejects unknown platforms", () => {
    assert.equal(normalizeServicePlatform("linux"), "linux");
    assert.equal(normalizeServicePlatform("darwin"), "macos");
    assert.equal(normalizeServicePlatform("macos"), "macos");
    assert.equal(normalizeServicePlatform("win32"), "windows");
    assert.equal(normalizeServicePlatform("windows"), "windows");
    assert.throws(() => normalizeServicePlatform("solaris"), /unsupported platform/);
  });

  it("generates a valid Linux systemd unit (yoyoremote-hostd.service)", () => {
    const m = generateServiceManifest({ platform: "linux", hostdPort: 19877 });
    assert.equal(m.platform, "linux");
    assert.equal(m.serviceName, "yoyoremote-hostd.service");
    assert.equal(m.fileName, "yoyoremote-hostd.service");
    assert.match(m.content, /\[Unit\]/);
    assert.match(m.content, /After=network-online\.target/);
    assert.match(m.content, /\[Service\]/);
    assert.match(m.content, /Restart=always/);
    assert.match(m.content, /ExecStart=.*hostd\.ts/);
    assert.match(m.content, /\[Install\]/);
    assert.match(m.content, /WantedBy=multi-user\.target/);
  });

  it("generates a valid macOS launchd plist (com.yoyoremote.hostd.plist)", () => {
    const m = generateServiceManifest({ platform: "macos", hostdPort: 19877 });
    assert.equal(m.platform, "macos");
    assert.equal(m.serviceName, "com.yoyoremote.hostd");
    assert.equal(m.fileName, "com.yoyoremote.hostd.plist");
    assert.match(m.content, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(m.content, /<key>Label<\/key>\s*<string>com\.yoyoremote\.hostd<\/string>/);
    assert.match(m.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(m.content, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(m.content, /<key>ProgramArguments<\/key>/);
    assert.match(m.content, /hostd\.ts/);
  });

  it("generates a valid Windows sc.exe / PowerShell script (YoYoRemoteHostd) with automatic recovery", () => {
    const m = generateServiceManifest({ platform: "windows", hostdPort: 19877 });
    assert.equal(m.platform, "windows");
    assert.equal(m.serviceName, "YoYoRemoteHostd");
    assert.match(m.content, /YoYoRemoteHostd/);
    assert.match(m.content, /sc\.exe create \$ServiceName/);
    assert.match(m.content, /sc\.exe failure \$ServiceName reset= 86400 actions= restart\/5000\/restart\/10000\/restart\/30000/);
    assert.match(m.content, /sc\.exe failureflag \$ServiceName 1/);
    assert.match(m.content, /sc\.exe start \$ServiceName/);
    assert.ok(m.uninstallCommands.some((c) => c.display.includes("sc.exe stop YoYoRemoteHostd")));
    assert.ok(m.uninstallCommands.some((c) => c.display.includes("sc.exe delete YoYoRemoteHostd")));
  });

  it("supports dryRun and custom output file install/uninstall without touching OS service managers", () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-svc-test-"));
    const outFile = join(dir, "yoyoremote-hostd.service");
    try {
      const dryInstall = installService({ platform: "linux", dryRun: true, output: outFile });
      assert.equal(dryInstall.dryRun, true);
      assert.equal(dryInstall.wroteFile, false);
      assert.equal(existsSync(outFile), false);
      assert.ok(dryInstall.plannedCommands.length > 0);

      const realWrite = installService({ platform: "linux", output: outFile });
      assert.equal(realWrite.wroteFile, true);
      assert.equal(realWrite.executedCommands.length, 0);
      assert.equal(existsSync(outFile), true);
      assert.match(readFileSync(outFile, "utf8"), /Restart=always/);

      const dryUninstall = uninstallService({ platform: "linux", dryRun: true, output: outFile });
      assert.equal(dryUninstall.dryRun, true);
      assert.equal(dryUninstall.removedFile, false);
      assert.equal(existsSync(outFile), true);

      const realRemove = uninstallService({ platform: "linux", output: outFile });
      assert.equal(realRemove.removedFile, true);
      assert.equal(existsSync(outFile), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. CLI integration: `yoyo service print|install|uninstall|status`
// ---------------------------------------------------------------------------

describe("CLI: yoyo service print|install|uninstall|status", () => {
  it("supports `service print` for linux, macos, and windows in human and --json modes", async () => {
    for (const [platform, expectedToken] of [
      ["linux", "Restart=always"],
      ["macos", "<key>KeepAlive</key>"],
      ["windows", "sc.exe failure"],
    ] as const) {
      const res = await runCliCapture(["service", "print", "--platform", platform]);
      assert.equal(res.code, EXIT.OK);
      assert.ok(res.stdout.includes(expectedToken), `expected ${expectedToken} for ${platform}`);

      const jsonRes = await runCliCapture(["service", "print", "--platform", platform, "--json"]);
      assert.equal(jsonRes.code, EXIT.OK);
      const env = JSON.parse(jsonRes.stdout) as {
        success: boolean;
        data: { platform: string; content: string; serviceName: string };
      };
      assert.equal(env.success, true);
      assert.equal(env.data.platform, platform);
      assert.ok(env.data.content.includes(expectedToken));
    }
  });

  it("supports `service install --dry-run` and `service uninstall --dry-run` plus --output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yoyo-cli-svc-"));
    const outPath = join(dir, "com.yoyoremote.hostd.plist");
    try {
      const dryInst = await runCliCapture([
        "service",
        "install",
        "--platform",
        "macos",
        "--dry-run",
        "--output",
        outPath,
        "--json",
      ]);
      assert.equal(dryInst.code, EXIT.OK);
      const dryInstEnv = JSON.parse(dryInst.stdout) as {
        success: boolean;
        data: { dryRun: boolean; wroteFile: boolean; serviceName: string; plannedCommands: string[] };
      };
      assert.equal(dryInstEnv.success, true);
      assert.equal(dryInstEnv.data.dryRun, true);
      assert.equal(dryInstEnv.data.wroteFile, false);
      assert.equal(dryInstEnv.data.serviceName, "com.yoyoremote.hostd");
      assert.equal(existsSync(outPath), false);

      const writeInst = await runCliCapture([
        "service",
        "install",
        "--platform",
        "macos",
        "--output",
        outPath,
        "--json",
      ]);
      assert.equal(writeInst.code, EXIT.OK);
      assert.equal(existsSync(outPath), true);
      assert.match(readFileSync(outPath, "utf8"), /<key>RunAtLoad<\/key>/);

      const dryUninst = await runCliCapture([
        "service",
        "uninstall",
        "--platform",
        "macos",
        "--dry-run",
        "--output",
        outPath,
        "--json",
      ]);
      assert.equal(dryUninst.code, EXIT.OK);
      const dryUninstEnv = JSON.parse(dryUninst.stdout) as {
        success: boolean;
        data: { dryRun: boolean; removedFile: boolean };
      };
      assert.equal(dryUninstEnv.data.dryRun, true);
      assert.equal(dryUninstEnv.data.removedFile, false);
      assert.equal(existsSync(outPath), true);

      const realUninst = await runCliCapture([
        "service",
        "uninstall",
        "--platform",
        "macos",
        "--output",
        outPath,
        "--json",
      ]);
      assert.equal(realUninst.code, EXIT.OK);
      assert.equal(existsSync(outPath), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports `service status` against a live hostd instance and when unreachable", async () => {
    const hostd = await startHostd({
      port: 0,
      agentFactory: () => makeFakeChild(9501).handle,
      healthdFactory: () => makeFakeChild(9502).handle,
    });

    try {
      const live = await runCliCapture([
        "service",
        "status",
        "--platform",
        "linux",
        "--hostd-url",
        hostd.baseUrl,
        "--json",
      ]);
      assert.equal(live.code, EXIT.OK);
      const liveEnv = JSON.parse(live.stdout) as {
        success: boolean;
        data: {
          running: boolean;
          reachable: boolean;
          serviceName: string;
          hostd: { ok: boolean; children: { agent: { state: string }; healthd: { state: string } } };
        };
      };
      assert.equal(liveEnv.success, true);
      assert.equal(liveEnv.data.running, true);
      assert.equal(liveEnv.data.reachable, true);
      assert.equal(liveEnv.data.serviceName, "yoyoremote-hostd.service");
      assert.equal(liveEnv.data.hostd.children.agent.state, "running");
      assert.equal(liveEnv.data.hostd.children.healthd.state, "running");
    } finally {
      await hostd.stop();
    }

    // After stop(), status reports running=false cleanly.
    const stoppedStatus = await queryServiceStatus({
      platform: "linux",
      hostdUrl: hostd.baseUrl,
      timeoutMs: 500,
    });
    assert.equal(stoppedStatus.running, false);
    assert.equal(stoppedStatus.reachable, false);
  });

  it("returns exit code 2 for unknown service subcommands, bare service, or invalid --platform", async () => {
    const bare = await runCliCapture(["service"]);
    assert.equal(bare.code, EXIT.USAGE);

    const unknown = await runCliCapture(["service", "bogus"]);
    assert.equal(unknown.code, EXIT.USAGE);

    const badPlatform = await runCliCapture(["service", "print", "--platform", "plan9"]);
    assert.equal(badPlatform.code, EXIT.USAGE);
  });
});
