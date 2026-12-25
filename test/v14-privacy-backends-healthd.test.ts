/**
 * Tests for native OS privacy/display backends, argv-only PlatformOsController,
 * out-of-process `yoyo-healthd` supervisor (HMAC-SHA256 loopback RPC + SIGKILL
 * & heartbeat-timeout recovery), and async SIGINT/SIGTERM shutdown awaiting.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  DisplayTopologyManager,
  PrivacyCurtainController,
  LinuxXrandrBackend,
  Win32DisplayBackend,
  MacOsDisplayBackend,
  createPlatformDisplayBackend,
  createPlatformPrivacyBackend,
  type Win32NativeModuleLike,
  type MacOsNativeModuleLike,
  type TopologySnapshot,
} from "../packages/agent/src/v11-display-privacy-wol.ts";
import {
  PlatformOsController,
  createArgvCommandRunner,
  isOsExecEnabled,
  type CommandSpec,
} from "../packages/agent/src/platform-os.ts";
import {
  YoyoHealthdSupervisor,
  HealthdClient,
  buildHealthdAudioRecoverySnapshot,
  readHealthdStateFile,
  writeHealthdStateFile,
  createEmptyRecoveryState,
  createGracefulShutdownCoordinator,
} from "../packages/agent/src/healthd.ts";
import { AudioRoutingManager } from "../packages/agent/src/v11-audio-dsp-routing.ts";
import {
  LinuxPactlAudioRoutingBackend,
  Win32AudioRoutingBackend,
  MacOsAudioRoutingBackend,
} from "../packages/agent/src/v11-audio-routing-backends.ts";
import { HealthdRpcAuth } from "../packages/agent/src/v8-host-daemon.ts";

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "yoyo-healthd-test-"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// 1. Platform PrivacyBackend & DisplayTopologyManager adapters
// ---------------------------------------------------------------------------

describe("Platform PrivacyBackend & DisplayTopologyManager adapters", () => {
  it("Windows: invokes NativeWin32Privacy.setPrivacyCurtain(true/false), setHostMute, setDisplayMode, and restoreDisplayModes", async () => {
    const calls: Array<{ fn: string; args: unknown[] }> = [];
    const mockWin32: Win32NativeModuleLike = {
      NativeWin32Privacy: class {
        setPrivacyCurtain(enabled: boolean): boolean {
          calls.push({ fn: "setPrivacyCurtain", args: [enabled] });
          return true;
        }
        setHostMute(muted: boolean): boolean {
          calls.push({ fn: "setHostMute", args: [muted] });
          return true;
        }
      },
      setDisplayMode(deviceName: string, width: number, height: number, refreshHz?: number): boolean {
        calls.push({ fn: "setDisplayMode", args: [deviceName, width, height, refreshHz] });
        return true;
      },
      restoreDisplayModes(): boolean {
        calls.push({ fn: "restoreDisplayModes", args: [] });
        return true;
      },
    };

    const displayBackend = createPlatformDisplayBackend({
      platform: "windows",
      dryRun: false,
      win32Loader: () => mockWin32,
    });
    assert.ok(displayBackend instanceof Win32DisplayBackend);

    const privacyBackend = createPlatformPrivacyBackend({
      platform: "windows",
      dryRun: false,
      displayBackend,
      win32Loader: () => mockWin32,
    });

    const topology = new DisplayTopologyManager({
      screens: [
        { id: "\\\\.\\DISPLAY1", width: 1920, height: 1080, x: 0, y: 0, primary: true, type: "physical" },
        { id: "\\\\.\\DISPLAY2", width: 1920, height: 1080, x: 1920, y: 0, primary: false, type: "physical" },
      ],
      backend: displayBackend,
    });
    topology.savePreConnectSnapshot();

    const privacy = new PrivacyCurtainController({ topology, backend: privacyBackend });

    await privacy.enter("normal");
    await privacyBackend.setHostMute(true);
    await topology.applyMode("\\\\.\\DISPLAY1", { width: 1280, height: 720, refreshHz: 60 });
    await privacy.exit();
    await privacyBackend.setHostMute(false);
    await topology.restoreOnDisconnect();

    // Multi-monitor showOverlay calls NativeWin32Privacy.setPrivacyCurtain(true) once
    assert.deepEqual(
      calls.filter((c) => c.fn === "setPrivacyCurtain"),
      [
        { fn: "setPrivacyCurtain", args: [true] },
        { fn: "setPrivacyCurtain", args: [false] },
        { fn: "setPrivacyCurtain", args: [false] },
      ],
    );
    assert.ok(calls.some((c) => c.fn === "setHostMute" && c.args[0] === true));
    assert.ok(calls.some((c) => c.fn === "setHostMute" && c.args[0] === false));
    assert.ok(
      calls.some(
        (c) =>
          c.fn === "setDisplayMode" &&
          c.args[0] === "\\\\.\\DISPLAY1" &&
          c.args[1] === 1280 &&
          c.args[2] === 720 &&
          c.args[3] === 60,
      ),
    );
    assert.ok(calls.some((c) => c.fn === "restoreDisplayModes"));

    const cap = privacyBackend.getCapabilityStatus();
    assert.equal(cap.platform, "windows");
    assert.equal(cap.available, true);
    assert.equal(cap.degraded, false);
    assert.equal(cap.dryRun, false);
  });

  it("macOS: invokes NativeMacOsPrivacy.setPrivacyCurtain, setMacOsHostMute, setMacOsDisplayMode, and restoreMacOsDisplayModes", async () => {
    const calls: Array<{ fn: string; args: unknown[] }> = [];
    const mockMacOs: MacOsNativeModuleLike = {
      NativeMacOsPrivacy: class {
        setPrivacyCurtain(enabled: boolean): boolean {
          calls.push({ fn: "setPrivacyCurtain", args: [enabled] });
          return true;
        }
      },
      setMacOsHostMute(muted: boolean) {
        calls.push({ fn: "setMacOsHostMute", args: [muted] });
        return { ok: true, muted };
      },
      setMacOsDisplayMode(displayId: number, width: number, height: number, refreshHz?: number) {
        calls.push({ fn: "setMacOsDisplayMode", args: [displayId, width, height, refreshHz] });
        return { ok: true };
      },
      restoreMacOsDisplayModes() {
        calls.push({ fn: "restoreMacOsDisplayModes", args: [] });
        return { restored: 1 };
      },
    };

    const displayBackend = createPlatformDisplayBackend({
      platform: "macos",
      dryRun: false,
      macosLoader: () => mockMacOs,
    });
    assert.ok(displayBackend instanceof MacOsDisplayBackend);

    const privacyBackend = createPlatformPrivacyBackend({
      platform: "macos",
      dryRun: false,
      displayBackend,
      macosLoader: () => mockMacOs,
    });

    const topology = new DisplayTopologyManager({
      screens: [{ id: "display-1", width: 2560, height: 1440, x: 0, y: 0, primary: true, type: "physical" }],
      backend: displayBackend,
    });
    topology.savePreConnectSnapshot();

    const privacy = new PrivacyCurtainController({ topology, backend: privacyBackend });
    await privacy.enter("normal");
    assert.equal(await privacyBackend.setHostMute(true), true);
    await topology.applyMode("display-1", { width: 1920, height: 1080, refreshHz: 60 });
    await privacy.exit();
    assert.equal(await privacyBackend.setHostMute(false), true);
    await topology.restoreOnDisconnect();

    assert.ok(calls.some((c) => c.fn === "setPrivacyCurtain" && c.args[0] === true));
    assert.ok(calls.some((c) => c.fn === "setPrivacyCurtain" && c.args[0] === false));
    assert.ok(calls.some((c) => c.fn === "setMacOsHostMute" && c.args[0] === true));
    assert.ok(calls.some((c) => c.fn === "setMacOsHostMute" && c.args[0] === false));
    assert.ok(
      calls.some(
        (c) =>
          c.fn === "setMacOsDisplayMode" &&
          c.args[0] === 1 &&
          c.args[1] === 1920 &&
          c.args[2] === 1080,
      ),
    );
    assert.ok(calls.some((c) => c.fn === "restoreMacOsDisplayModes"));
  });

  it("Linux: runs live LinuxXrandrBackend + DPMS argv commands when dryRun=false and restores pre-connect snapshot", async () => {
    const executed: Array<{ command: string; args: string[] }> = [];
    const runner = async (command: string, args: string[]) => {
      executed.push({ command, args: [...args] });
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const displayBackend = createPlatformDisplayBackend({
      platform: "linux",
      dryRun: false,
      runner,
    });
    assert.ok(displayBackend instanceof LinuxXrandrBackend);

    const privacyBackend = createPlatformPrivacyBackend({
      platform: "linux",
      dryRun: false,
      displayBackend,
      runner,
    });

    const topology = new DisplayTopologyManager({
      screens: [{ id: "HDMI-1", width: 1920, height: 1080, x: 0, y: 0, primary: true, type: "physical" }],
      backend: displayBackend,
    });
    topology.savePreConnectSnapshot();

    const privacy = new PrivacyCurtainController({ topology, backend: privacyBackend });
    await privacy.enter("normal");
    await topology.applyMode("HDMI-1", { width: 1280, height: 720, refreshHz: 60 });
    await privacy.exit();
    const restoreRes = await topology.restoreOnDisconnect();

    assert.equal(restoreRes.ok, true);
    assert.ok(
      executed.some(
        (c) => c.command === "xrandr" && c.args.includes("--output") && c.args.includes("HDMI-1") && c.args.includes("0"),
      ),
    );
    assert.ok(
      executed.some(
        (c) => c.command === "xrandr" && c.args.includes("--output") && c.args.includes("HDMI-1") && c.args.includes("1"),
      ),
    );
    // Restore snapshot re-applies 1920x1080 CVT mode on HDMI-1
    assert.ok(
      executed.some(
        (c) =>
          c.command === "xrandr" &&
          c.args.includes("HDMI-1") &&
          c.args.some((a) => a.includes("1920x1080")),
      ),
    );
    // Also verify blankPhysical invokes xrandr --off and xset dpms force off
    await privacyBackend.blankPhysical(
      {
        id: "HDMI-1",
        displayName: "HDMI-1",
        isPrimary: true,
        type: "physical",
        rect: { x: 0, y: 0, w: 1920, h: 1080 },
        width: 1920,
        height: 1080,
        dpi: 96,
        dpiScale: 1,
        refreshHz: 60,
        orientation: "landscape",
      },
      true,
    );
    assert.ok(
      executed.some(
        (c) => c.command === "xset" && c.args.join(" ") === "dpms force off",
      ),
    );
  });

  it("degrades cleanly without throwing when native privacy addon fails to load and reports exact capability status", async () => {
    const privacyBackend = createPlatformPrivacyBackend({
      platform: "windows",
      dryRun: false,
      win32Loader: () => {
        throw new Error("yoyo_win32.node not built");
      },
    });
    const topology = new DisplayTopologyManager({
      screens: [{ id: "DISPLAY1", width: 1920, height: 1080, x: 0, y: 0, primary: true, type: "physical" }],
    });
    const privacy = new PrivacyCurtainController({ topology, backend: privacyBackend });

    // Must not throw or block the remote session
    const res = await privacy.enter("normal");
    assert.equal(res.ok, true);

    const cap = privacyBackend.getCapabilityStatus();
    assert.equal(cap.available, false);
    assert.equal(cap.degraded, true);
    assert.match(cap.reason ?? "", /yoyo_win32\.node not built/);
  });

  it("keeps dry-run safe by default when dryRun=true (never invokes native loaders)", async () => {
    let loaderCalled = false;
    const displayBackend = createPlatformDisplayBackend({
      platform: "windows",
      dryRun: true,
      win32Loader: () => {
        loaderCalled = true;
        throw new Error("should not be called in dry-run");
      },
    });
    const privacyBackend = createPlatformPrivacyBackend({
      platform: "windows",
      dryRun: true,
      displayBackend,
      win32Loader: () => {
        loaderCalled = true;
        throw new Error("should not be called in dry-run");
      },
    });
    const topology = new DisplayTopologyManager({
      screens: [{ id: "DISPLAY1", width: 1920, height: 1080, x: 0, y: 0, primary: true, type: "physical" }],
      backend: displayBackend,
    });
    topology.savePreConnectSnapshot();
    const privacy = new PrivacyCurtainController({ topology, backend: privacyBackend });

    await privacy.enter("normal");
    await topology.applyMode("DISPLAY1", { width: 1280, height: 720, refreshHz: 60 });
    await privacy.exit();
    await topology.restoreOnDisconnect();

    assert.equal(loaderCalled, false);
    assert.equal(privacyBackend.getCapabilityStatus().dryRun, true);
  });
});

// ---------------------------------------------------------------------------
// 2. PlatformOsController argv-only CommandRunner
// ---------------------------------------------------------------------------

describe("PlatformOsController argv-only CommandRunner", () => {
  it("isOsExecEnabled gates live execution strictly on YOYO_OS_EXEC=1", () => {
    assert.equal(isOsExecEnabled({}), false);
    assert.equal(isOsExecEnabled({ YOYO_OS_EXEC: "0" }), false);
    assert.equal(isOsExecEnabled({ YOYO_OS_EXEC: "" }), false);
    assert.equal(isOsExecEnabled({ YOYO_OS_EXEC: "1" }), true);
  });

  it("passes argv arrays with shell:false to execFileSync and returns real exit status", async () => {
    const calls: Array<{ cmd: string; args: string[]; shell: unknown }> = [];
    const fakeExecFileSync = ((cmd: string, args: readonly string[], opts?: { shell?: unknown }) => {
      calls.push({ cmd, args: [...args], shell: opts?.shell });
      if (cmd === "shutdown") {
        const err = Object.assign(new Error("permission denied"), {
          status: 1,
          stdout: "",
          stderr: "shutdown: permission denied",
        });
        throw err;
      }
      return `ran:${cmd}`;
    }) as unknown as typeof import("node:child_process").execFileSync;

    const runner = createArgvCommandRunner({ execFileSyncFn: fakeExecFileSync });
    const ctrl = new PlatformOsController({
      platform: "linux",
      dryRun: false,
      runner,
    });

    const lockRes = await ctrl.lockScreen();
    assert.equal(lockRes.ok, true);
    assert.equal(lockRes.exitCode, 0);
    assert.equal(lockRes.stdout, "ran:loginctl");

    const dpmsRes = await ctrl.setMonitorOff(true);
    assert.equal(dpmsRes.ok, true);

    const muteRes = await ctrl.setHostMuted(true);
    assert.equal(muteRes.ok, true);
    assert.equal(ctrl.hostMutedBySession, true);

    const powerRes = await ctrl.schedulePower("shutdown", 0);
    assert.equal(powerRes.ok, false);
    assert.equal(powerRes.exitCode, 1);
    assert.match(powerRes.stderr ?? "", /permission denied/);

    // Every single invocation used shell: false
    assert.equal(calls.length, 4);
    for (const c of calls) {
      assert.equal(c.shell, false);
    }
  });

  it("executes a real argv-only process via createArgvCommandRunner without shell interpolation", () => {
    const runner = createArgvCommandRunner();
    const okSpec: CommandSpec = {
      cmd: process.execPath,
      args: ["-e", "process.stdout.write('argv:' + process.argv[1])", "$(echo injected)"],
      description: "real argv test",
    };
    const res = runner(okSpec);
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    // Because shell:false is enforced, $(echo injected) is passed literally.
    assert.equal(res.stdout, "argv:$(echo injected)");

    const failSpec: CommandSpec = {
      cmd: process.execPath,
      args: ["-e", "process.stderr.write('boom'); process.exit(7)"],
      description: "real nonzero exit test",
    };
    const failRes = runner(failSpec);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 7);
    assert.equal(failRes.stderr, "boom");
  });

  it("stays in dry-run mode when YOYO_OS_EXEC is unset even with runner attached", async () => {
    let called = false;
    const runner = createArgvCommandRunner({
      execFileSyncFn: (() => {
        called = true;
        return "";
      }) as unknown as typeof import("node:child_process").execFileSync,
    });
    const ctrl = new PlatformOsController({
      platform: "linux",
      dryRun: !isOsExecEnabled({}),
      runner,
    });
    const res = await ctrl.lockScreen();
    assert.equal(res.ok, true);
    assert.match(res.stdout ?? "", /^dry-run:/);
    assert.equal(called, false);
  });
});

// ---------------------------------------------------------------------------
// 3. Out-of-process yoyo-healthd supervisor
// ---------------------------------------------------------------------------

describe("Out-of-process yoyo-healthd supervisor", () => {
  it("authenticates loopback /healthd/report and /healthd/config with HealthdRpcAuth and rejects tampering/replays", async () => {
    const dir = makeTmpDir();
    const stateFile = join(dir, "healthd-state.json");
    const healthd = new YoyoHealthdSupervisor({
      host: "127.0.0.1",
      port: 0,
      stateFile,
      dryRun: true,
    });

    try {
      const { baseUrl } = await healthd.start();
      const client = new HealthdClient({
        baseUrl,
        secret: healthd.secret,
        stateFile,
      });

      // Valid signed /healthd/report
      const repRes = await client.persistAndReport({
        agentPid: process.pid,
        roomId: "room-auth-1",
        source: "lifecycle",
        privacyActive: true,
        privacyMode: "normal",
        hostMuted: true,
      });
      assert.equal(repRes.ok, true);
      assert.equal(repRes.status, 200);

      // Valid signed /healthd/config
      const cfgRes = await client.sendConfig({ heartbeatTimeoutMs: 4000 });
      assert.equal(cfgRes.ok, true);
      assert.equal(cfgRes.status, 200);
      assert.equal(healthd.getStatus().heartbeatTimeoutMs, 4000);

      // Missing signature -> 401
      const unsigned = await fetch(`${baseUrl}/healthd/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentPid: process.pid }),
      });
      assert.equal(unsigned.status, 401);
      const unsignedJson = (await unsigned.json()) as { ok: boolean; reason: string };
      assert.equal(unsignedJson.ok, false);
      assert.equal(unsignedJson.reason, "missing_nonce");

      // Wrong secret -> 401 invalid_signature
      const badClient = new HealthdClient({ baseUrl, secret: "wrong-secret-0000" });
      const badRes = await badClient.persistAndReport({ agentPid: process.pid });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.status, 401);
      assert.equal(badRes.body?.reason, "invalid_signature");

      // Replayed nonce -> 401 replayed_nonce
      const auth = new HealthdRpcAuth({ secret: healthd.secret });
      const body = JSON.stringify({ agentPid: process.pid, source: "main_loop" });
      const signed = auth.sign({ method: "report", body });
      const headers = {
        "content-type": "application/json",
        "x-healthd-timestamp": String(signed.timestamp),
        "x-healthd-nonce": signed.nonce,
        "x-healthd-signature": signed.signature,
      };
      const first = await fetch(`${baseUrl}/healthd/report`, { method: "POST", headers, body });
      assert.equal(first.status, 200);
      const replay = await fetch(`${baseUrl}/healthd/report`, { method: "POST", headers, body });
      assert.equal(replay.status, 401);
      const replayJson = (await replay.json()) as { reason: string };
      assert.equal(replayJson.reason, "replayed_nonce");

      // Stale timestamp -> 401 stale_timestamp
      const staleSigned = auth.sign({
        method: "config",
        body: "{}",
        timestamp: Date.now() - 120_000,
      });
      const stale = await fetch(`${baseUrl}/healthd/config`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-healthd-timestamp": String(staleSigned.timestamp),
          "x-healthd-nonce": staleSigned.nonce,
          "x-healthd-signature": staleSigned.signature,
        },
        body: "{}",
      });
      assert.equal(stale.status, 401);
      const staleJson = (await stale.json()) as { reason: string };
      assert.equal(staleJson.reason, "stale_timestamp");
    } finally {
      await healthd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers curtains, display topology, and host audio automatically when agent process is killed with SIGKILL", async () => {
    const dir = makeTmpDir();
    const stateFile = join(dir, "sigkill-state.json");
    const recoveredActions: string[] = [];

    const mockPrivacyBackend = {
      hideOverlay: async (s: { id: string }) => {
        recoveredActions.push(`hideOverlay:${s.id}`);
      },
      blankPhysical: async (s: { id: string }, blanked: boolean) => {
        recoveredActions.push(`blankPhysical:${s.id}:${blanked}`);
      },
      showCursor: async () => {
        recoveredActions.push("showCursor");
      },
      showImeCandidates: async () => {
        recoveredActions.push("showImeCandidates");
      },
      setHostMute: async (muted: boolean) => {
        recoveredActions.push(`nativeMute:${muted}`);
        return true;
      },
    };

    const mockDisplayBackend = {
      restoreSnapshot: async (snap: TopologySnapshot) => {
        recoveredActions.push(`restoreSnapshot:${snap.screens.map((s) => s.id).join(",")}`);
      },
    };

    const mockOsController = new PlatformOsController({
      platform: "linux",
      dryRun: false,
      runner: (spec) => {
        recoveredActions.push(`os:${spec.cmd}:${spec.args.join(" ")}`);
        return { ok: true, stdout: "", exitCode: 0 };
      },
    });

    const healthd = new YoyoHealthdSupervisor({
      host: "127.0.0.1",
      port: 0,
      stateFile,
      pollIntervalMs: 100,
      heartbeatTimeoutMs: 5_000,
      dryRun: false,
      privacyBackend: mockPrivacyBackend,
      displayBackend: mockDisplayBackend,
      osController: mockOsController,
    });

    // Spawn a real dummy agent child process that stays alive until SIGKILL
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    assert.ok(child.pid && child.pid > 0);

    try {
      const { baseUrl } = await healthd.start();
      const client = new HealthdClient({ baseUrl, secret: healthd.secret, stateFile });

      const preConnectSnapshot: TopologySnapshot = {
        mode: "single",
        savedAt: Date.now(),
        screens: [
          {
            id: "HDMI-1",
            displayName: "HDMI-1",
            isPrimary: true,
            type: "physical",
            rect: { x: 0, y: 0, w: 1920, h: 1080 },
            width: 1920,
            height: 1080,
            dpi: 96,
            dpiScale: 1,
            refreshHz: 60,
            orientation: "landscape",
          },
        ],
        paths: [
          {
            screenId: "HDMI-1",
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            refreshHz: 60,
            dpiScale: 1,
            type: "physical",
          },
        ],
      };

      // Agent persists active privacy + mute + snapshot before entering privacy mode
      const rep = await client.persistAndReport({
        agentPid: child.pid,
        roomId: "room-sigkill",
        source: "lifecycle",
        privacyActive: true,
        privacyMode: "enhanced",
        hostMuted: true,
        preConnectSnapshot,
      });
      assert.equal(rep.ok, true);
      assert.equal(existsSync(stateFile), true);
      assert.equal(readHealthdStateFile(stateFile)?.privacyActive, true);

      // Hard-kill the agent with SIGKILL
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;

      // Wait for yoyo-healthd to detect the dead PID and run recovery (well under 10s)
      const deadline = Date.now() + 3_000;
      while (healthd.getStatus().recoveryCount === 0 && Date.now() < deadline) {
        await sleep(50);
      }

      const status = healthd.getStatus();
      assert.equal(status.recoveryCount, 1);
      assert.equal(status.lastRecovery?.curtainRemoved, true);
      assert.equal(status.lastRecovery?.displayRestored, true);
      assert.equal(status.lastRecovery?.audioUnmuted, true);
      assert.equal(status.state.privacyActive, false);
      assert.equal(status.state.hostMuted, false);
      assert.equal(status.state.preConnectSnapshot, null);

      assert.ok(recoveredActions.includes("hideOverlay:HDMI-1"));
      assert.ok(recoveredActions.includes("blankPhysical:HDMI-1:false"));
      assert.ok(recoveredActions.includes("restoreSnapshot:HDMI-1"));
      assert.ok(recoveredActions.includes("nativeMute:false"));

      // Idempotency: a second recovery trigger must be a safe no-op
      const second = await healthd.triggerRecovery("duplicate");
      assert.equal(second.recovered, false);
      assert.equal(healthd.getStatus().recoveryCount, 1);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already dead */
      }
      await healthd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers idempotently when agent misses heartbeats past heartbeatTimeoutMs", async () => {
    const dir = makeTmpDir();
    const stateFile = join(dir, "timeout-state.json");
    let nowMs = 1_000_000;
    const actions: string[] = [];

    const healthd = new YoyoHealthdSupervisor({
      host: "127.0.0.1",
      port: 0,
      stateFile,
      heartbeatTimeoutMs: 500,
      pollIntervalMs: 5000,
      dryRun: false,
      now: () => nowMs,
      isAlive: () => true, // process still exists (e.g. hung event loop)
      privacyBackend: {
        hideOverlay: async (s) => {
          actions.push(`hide:${s.id}`);
        },
      },
      displayBackend: {
        restoreSnapshot: async () => {
          actions.push("restoreDisplay");
        },
      },
      osController: new PlatformOsController({
        platform: "linux",
        dryRun: false,
        runner: () => {
          actions.push("unmute");
          return { ok: true, exitCode: 0 };
        },
      }),
    });

    try {
      const { baseUrl } = await healthd.start();
      const auth = new HealthdRpcAuth({ secret: healthd.secret, now: () => nowMs });
      const body = JSON.stringify({
        agentPid: 99999,
        privacyActive: true,
        privacyMode: "normal",
        hostMuted: true,
        preConnectSnapshot: {
          mode: "single",
          savedAt: nowMs,
          screens: [
            {
              id: "DP-1",
              displayName: "DP-1",
              isPrimary: true,
              type: "physical",
              rect: { x: 0, y: 0, w: 1920, h: 1080 },
              width: 1920,
              height: 1080,
              dpi: 96,
              dpiScale: 1,
              refreshHz: 60,
              orientation: "landscape",
            },
          ],
          paths: [],
        },
      });
      const signed = auth.sign({ method: "report", body, timestamp: nowMs });
      const res = await fetch(`${baseUrl}/healthd/report`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-healthd-timestamp": String(signed.timestamp),
          "x-healthd-nonce": signed.nonce,
          "x-healthd-signature": signed.signature,
        },
        body,
      });
      assert.equal(res.status, 200);

      // Before timeout: no recovery
      nowMs += 300;
      assert.equal(await healthd.pollOnce(), null);
      assert.equal(actions.length, 0);

      // Past timeout: recovery executes
      nowMs += 400;
      const rec = await healthd.pollOnce();
      assert.ok(rec);
      assert.equal(rec.reason, "heartbeat_timeout");
      assert.equal(rec.recovered, true);
      assert.deepEqual(actions, ["hide:DP-1", "restoreDisplay", "unmute"]);
    } finally {
      await healthd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads persisted state file fallback even if agent crashed before HTTP report", async () => {
    const dir = makeTmpDir();
    const stateFile = join(dir, "disk-fallback.json");
    const actions: string[] = [];

    writeHealthdStateFile(
      stateFile,
      createEmptyRecoveryState({
        agentPid: 424242,
        privacyActive: true,
        privacyMode: "normal",
        hostMuted: true,
      }),
    );

    const healthd = new YoyoHealthdSupervisor({
      stateFile,
      dryRun: false,
      isAlive: () => false,
      privacyBackend: {
        hideOverlay: async () => {
          actions.push("hideOverlay");
        },
      },
      osController: new PlatformOsController({
        platform: "linux",
        dryRun: false,
        runner: () => {
          actions.push("unmute");
          return { ok: true, exitCode: 0 };
        },
      }),
    });

    try {
      const rec = await healthd.pollOnce();
      assert.ok(rec);
      assert.equal(rec.recovered, true);
      assert.deepEqual(actions, ["hideOverlay", "unmute"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Async shutdown awaiting (SIGINT / SIGTERM)
// ---------------------------------------------------------------------------

describe("Async SIGINT/SIGTERM shutdown awaiting", () => {
  it("awaits async privacy.exit() and topology.restoreOnDisconnect() before exit(0) and is idempotent", async () => {
    const events: string[] = [];

    const topology = new DisplayTopologyManager({
      screens: [{ id: "HDMI-1", width: 1920, height: 1080, x: 0, y: 0, primary: true, type: "physical" }],
      backend: {
        restoreSnapshot: async () => {
          await sleep(40);
          events.push("topology.restored");
        },
      },
    });
    topology.savePreConnectSnapshot();

    const privacy = new PrivacyCurtainController({
      topology,
      backend: {
        showOverlay: async () => {
          events.push("privacy.entered");
        },
        hideOverlay: async () => {
          await sleep(40);
          events.push("privacy.exited");
        },
      },
    });

    await privacy.enter("normal");

    let exitCode: number | null = null;
    const coord = createGracefulShutdownCoordinator({
      teardown: async () => {
        await privacy.exit();
        await topology.restoreOnDisconnect();
      },
      exit: (code) => {
        exitCode = code;
        events.push(`exit:${code}`);
      },
    });

    // Fire concurrent SIGINT + SIGTERM to verify idempotency
    await Promise.all([coord.handleSignal("SIGINT"), coord.handleSignal("SIGTERM")]);

    assert.equal(exitCode, 0);
    assert.deepEqual(events, [
      "privacy.entered",
      "privacy.exited",
      "topology.restored",
      "exit:0",
    ]);
  });

  it("subprocess receiving SIGTERM awaits async privacy/display teardown before exiting 0", async () => {
    const script = `
      import { DisplayTopologyManager, PrivacyCurtainController } from "./packages/agent/src/v11-display-privacy-wol.ts";
      import { createGracefulShutdownCoordinator } from "./packages/agent/src/healthd.ts";

      const topology = new DisplayTopologyManager({
        screens: [{ id: "eDP-1", width: 1920, height: 1080, x: 0, y: 0, primary: true, type: "physical" }],
        backend: {
          restoreSnapshot: async () => {
            await new Promise((r) => setTimeout(r, 50));
            process.stdout.write("RESTORED\\n");
          },
        },
      });
      topology.savePreConnectSnapshot();
      const privacy = new PrivacyCurtainController({
        topology,
        backend: {
          hideOverlay: async () => {
            await new Promise((r) => setTimeout(r, 50));
            process.stdout.write("PRIVACY_OFF\\n");
          },
        },
      });
      await privacy.enter("normal");

      const coord = createGracefulShutdownCoordinator({
        teardown: async () => {
          await privacy.exit();
          await topology.restoreOnDisconnect();
        },
      });
      process.on("SIGTERM", () => { void coord.handleSignal("SIGTERM"); });
      process.stdout.write("READY\\n");
      setInterval(() => {}, 1000);
    `;

    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let out = "";
    const ready = new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("READY")) resolve();
      });
    });

    await ready;
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });
    child.kill("SIGTERM");
    const code = await exited;

    assert.equal(code, 0);
    assert.ok(out.includes("PRIVACY_OFF"), `expected PRIVACY_OFF in output, got: ${out}`);
    assert.ok(out.includes("RESTORED"), `expected RESTORED in output, got: ${out}`);
    assert.ok(out.indexOf("PRIVACY_OFF") < out.indexOf("RESTORED"));
  });
});

// ---------------------------------------------------------------------------
// 5. AudioRoutingManager -> HealthdClient -> YoyoHealthdSupervisor recovery
// ---------------------------------------------------------------------------

describe("AudioRoutingManager -> HealthdClient -> YoyoHealthdSupervisor crash recovery", () => {
  it("stays backward-compatible with v1 healthd state files that omit audioRecovery", () => {
    const dir = makeTmpDir();
    const stateFile = join(dir, "legacy-v1-state.json");
    try {
      writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          updatedAtMs: 1234567,
          agentPid: 54321,
          roomId: "room-legacy",
          platform: "linux",
          privacyActive: false,
          privacyMode: "off",
          hostMuted: true,
          preConnectSnapshot: null,
        }),
        "utf8",
      );
      const parsed = readHealthdStateFile(stateFile);
      assert.ok(parsed);
      assert.equal(parsed.hostMuted, true);
      assert.equal(parsed.audioRecovery, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Linux: persists nullSinkModuleIndex + original sinks and runs pactl teardown in order on crash, then stays idempotent", async () => {
    const dir = makeTmpDir();
    const stateFile = join(dir, "linux-audio-recovery.json");

    const backend = new LinuxPactlAudioRoutingBackend({
      dryRun: false,
      runner: (spec) => {
        if (spec.args[0] === "get-default-sink") {
          return { ok: true, stdout: "alsa_output.pci-0000_00_1f.3.analog-stereo\n", exitCode: 0 };
        }
        if (spec.args[0] === "get-default-source") {
          return { ok: true, stdout: "alsa_input.pci-0000_00_1f.3.analog-stereo\n", exitCode: 0 };
        }
        if (spec.args[0] === "list" && spec.args[2] === "sinks") {
          return {
            ok: true,
            stdout: "1\talsa_output.pci-0000_00_1f.3.analog-stereo\tPipeWire\ts16le 2ch 48000Hz\tRUNNING\n",
            exitCode: 0,
          };
        }
        if (spec.args[0] === "list" && spec.args[2] === "sources") {
          return {
            ok: true,
            stdout: "2\talsa_input.pci-0000_00_1f.3.analog-stereo\tPipeWire\ts16le 2ch 48000Hz\tRUNNING\n",
            exitCode: 0,
          };
        }
        if (spec.args[0] === "load-module") {
          return { ok: true, stdout: "42\n", exitCode: 0 };
        }
        return { ok: true, stdout: "", exitCode: 0 };
      },
    });

    const audioRouting = new AudioRoutingManager({ backend });
    audioRouting.enableHostMute("privacy_mute.set");

    const rawSnap = audioRouting.getRecoverySnapshot();
    assert.ok(rawSnap);
    assert.equal(rawSnap.nullSinkName, "yoyoremote-privacy");
    assert.equal(rawSnap.nullSinkModuleIndex, 42);
    assert.equal(rawSnap.hostMuteSnapshot?.physicalRenderId, "alsa_output.pci-0000_00_1f.3.analog-stereo");

    const recoveryCommands: CommandSpec[] = [];
    let agentAlive = true;

    const healthd = new YoyoHealthdSupervisor({
      host: "127.0.0.1",
      port: 0,
      stateFile,
      pollIntervalMs: 5000,
      dryRun: false,
      isAlive: () => agentAlive,
      commandRunner: (spec) => {
        recoveryCommands.push(spec);
        return { ok: true, stdout: "", exitCode: 0 };
      },
      osController: new PlatformOsController({
        platform: "linux",
        dryRun: false,
        runner: (spec) => {
          recoveryCommands.push(spec);
          return { ok: true, stdout: "", exitCode: 0 };
        },
      }),
    });

    try {
      const { baseUrl } = await healthd.start();
      const client = new HealthdClient({ baseUrl, secret: healthd.secret, stateFile });

      const rep = await client.persistAndReport({
        agentPid: 77777,
        roomId: "room-linux-audio",
        platform: "linux",
        source: "lifecycle",
        hostMuted: audioRouting.isHostMuted(),
        audioRecovery: buildHealthdAudioRecoverySnapshot(audioRouting),
      });
      assert.equal(rep.ok, true);

      const persisted = readHealthdStateFile(stateFile);
      assert.ok(persisted);
      assert.equal(persisted.hostMuted, true);
      assert.equal(persisted.audioRecovery?.originalDefaultRenderSink, "alsa_output.pci-0000_00_1f.3.analog-stereo");
      assert.equal(persisted.audioRecovery?.originalDefaultCaptureSource, "alsa_input.pci-0000_00_1f.3.analog-stereo");
      assert.equal(persisted.audioRecovery?.physicalRenderId, "alsa_output.pci-0000_00_1f.3.analog-stereo");
      assert.equal(persisted.audioRecovery?.nullSinkName, "yoyoremote-privacy");
      assert.equal(persisted.audioRecovery?.nullSinkModuleIndex, 42);

      // Simulate agent crash (SIGKILL)
      agentAlive = false;
      const rec = await healthd.pollOnce();
      assert.ok(rec);
      assert.equal(rec.recovered, true);
      assert.equal(rec.audioUnmuted, true);

      assert.deepEqual(
        recoveryCommands.map((c) => `${c.cmd} ${c.args.join(" ")}`),
        [
          "pactl set-default-sink alsa_output.pci-0000_00_1f.3.analog-stereo",
          "pactl set-default-source alsa_input.pci-0000_00_1f.3.analog-stereo",
          "pactl set-sink-mute alsa_output.pci-0000_00_1f.3.analog-stereo 0",
          "pactl unload-module 42",
        ],
      );

      // State cleared on disk and in supervisor
      const afterDisk = readHealthdStateFile(stateFile);
      assert.equal(afterDisk?.hostMuted, false);
      assert.equal(afterDisk?.audioRecovery, null);
      assert.equal(healthd.getStatus().state.hostMuted, false);
      assert.equal(healthd.getStatus().state.audioRecovery, null);

      // Idempotent re-run executes zero duplicate commands
      const second = await healthd.triggerRecovery("duplicate");
      assert.equal(second.recovered, false);
      assert.equal(recoveryCommands.length, 4);
    } finally {
      await healthd.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Linux: handles best-effort independent recovery steps and @DEFAULT_SINK@ fallback", async () => {
    const dir = makeTmpDir();
    const stateFile = join(dir, "linux-best-effort.json");
    const executed: string[] = [];

    writeHealthdStateFile(
      stateFile,
      createEmptyRecoveryState({
        agentPid: 88888,
        platform: "linux",
        hostMuted: false, // Even if hostMuted flag were false, non-null audioRecovery triggers recovery
        audioRecovery: {
          originalDefaultRenderSink: "alsa_output.hdmi-stereo",
          originalDefaultCaptureSource: null,
          physicalRenderId: null, // Forces fallback to @DEFAULT_SINK@
          speakerVolume: 0.75,
          nullSinkName: "yoyoremote-privacy",
          nullSinkModuleIndex: 99,
        },
      }),
    );

    const healthd = new YoyoHealthdSupervisor({
      stateFile,
      dryRun: false,
      isAlive: () => false,
      commandRunner: (spec) => {
        const line = `${spec.cmd} ${spec.args.join(" ")}`;
        executed.push(line);
        // Simulate module already gone when unloading
        if (spec.args[0] === "unload-module") {
          return { ok: false, stderr: "Failure: No such entity", exitCode: 1 };
        }
        return { ok: true, stdout: "", exitCode: 0 };
      },
      osController: new PlatformOsController({ platform: "linux", dryRun: false }),
    });

    try {
      const rec = await healthd.pollOnce();
      assert.ok(rec);
      assert.equal(rec.recovered, true);
      assert.equal(rec.audioUnmuted, true);
      assert.deepEqual(executed, [
        "pactl set-default-sink alsa_output.hdmi-stereo",
        "pactl set-sink-mute @DEFAULT_SINK@ 0",
        "pactl unload-module 99",
      ]);
      assert.equal(readHealthdStateFile(stateFile)?.audioRecovery, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Windows and macOS: recovers v11 AudioRoutingManager host mute via HealthdClient heartbeats without manual hostMuted injection", async () => {
    for (const platform of ["windows", "macos"] as const) {
      const dir = makeTmpDir();
      const stateFile = join(dir, `${platform}-audio-recovery.json`);
      const actions: string[] = [];

      const audioBackend =
        platform === "windows"
          ? new Win32AudioRoutingBackend({
              dryRun: false,
              win32Loader: () => ({
                NativeWin32Privacy: class {
                  setHostMute(muted: boolean): boolean {
                    actions.push(`audioBackend:win32:${muted}`);
                    return true;
                  }
                },
              }),
            })
          : new MacOsAudioRoutingBackend({
              dryRun: false,
              macosLoader: () => ({
                probeMacOsCapabilities: () => ({
                  audioDefaultOutputDeviceId: 7,
                  audioDefaultOutputDeviceName: "MacBook Speakers",
                }),
                setMacOsHostMute: (muted: boolean) => {
                  actions.push(`audioBackend:macos:${muted}`);
                  return { ok: true, deviceId: 7, muted, previousMuted: !muted };
                },
              }),
            });

      const audioRouting = new AudioRoutingManager({ backend: audioBackend });
      audioRouting.enableHostMute("privacy_mute.set");

      let agentAlive = true;
      const healthd = new YoyoHealthdSupervisor({
        host: "127.0.0.1",
        port: 0,
        stateFile,
        pollIntervalMs: 5000,
        dryRun: false,
        isAlive: () => agentAlive,
        privacyBackend: {
          setHostMute: async (muted: boolean) => {
            actions.push(`privacyBackend:${platform}:${muted}`);
            return true;
          },
        },
        osController: new PlatformOsController({
          platform,
          dryRun: false,
          runner: (spec) => {
            actions.push(`osController:${platform}:${spec.cmd}`);
            return { ok: true, stdout: "", exitCode: 0 };
          },
        }),
      });

      let wiredClient: HealthdClient | null = null;
      try {
        const { baseUrl } = await healthd.start();
        wiredClient = new HealthdClient({
          baseUrl,
          secret: healthd.secret,
          stateFile,
        });

        let heartbeatDelivered = false;
        wiredClient.startHeartbeat({
          intervalMs: 60,
          getPayload: () => ({
            agentPid: 66666,
            roomId: `room-${platform}`,
            platform,
            hostMuted:
              audioRouting.isHostMuted() ||
              audioRouting.getHostMuteSnapshot() !== null ||
              audioRouting.getRecoverySnapshot() !== null,
            audioRecovery: buildHealthdAudioRecoverySnapshot(audioRouting),
          }),
          onResponse: (res) => {
            if (res.ok) heartbeatDelivered = true;
          },
        });

        const deadline = Date.now() + 3_000;
        while (!heartbeatDelivered && Date.now() < deadline) {
          await sleep(25);
        }
        wiredClient.stopHeartbeat();
        assert.equal(heartbeatDelivered, true, `${platform} heartbeat must reach healthd`);
        assert.equal(healthd.getStatus().state.hostMuted, true);
        assert.ok(healthd.getStatus().state.audioRecovery);

        // Simulate agent crash and poll
        agentAlive = false;
        const rec = await healthd.pollOnce();
        assert.ok(rec, `${platform} crash must trigger recovery`);
        assert.equal(rec.recovered, true);
        assert.equal(rec.audioUnmuted, true);
        assert.ok(actions.includes(`privacyBackend:${platform}:false`));
        assert.ok(actions.some((a) => a.startsWith(`osController:${platform}:`)));
        assert.equal(healthd.getStatus().state.hostMuted, false);
        assert.equal(healthd.getStatus().state.audioRecovery, null);
      } finally {
        wiredClient?.stopHeartbeat();
        await healthd.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
