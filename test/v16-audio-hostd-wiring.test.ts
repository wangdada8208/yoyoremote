/**
 * YoYoRemote v16 — Live NativeAudioBridge gating & Agent -> yoyo-hostd reporting tests.
 *
 * Covers:
 *  1. `NativeAudioBridge` respects `dryRun: !isOsExecEnabled()` and `teardown()`
 *     runs cleanly on shutdown without throwing or spawning OS commands when no
 *     virtual sink was created.
 *  2. `HealthdClient` resolves `YOYO_HEALTHD_URL || YOYO_HOSTD_URL`, prefers
 *     `YOYO_HEALTHD_URL` when both are set, and guards periodic heartbeat timers.
 *  3. In-process integration with `startHostd`: signed `/healthd/report`
 *     heartbeats and session/privacy state transitions update `/hostd/status`
 *     `lastReport`, and `stopHeartbeat()` cleans up timers.
 *  4. Real supervised agent process under `startHostd`: `yoyo-hostd` injects
 *     `YOYO_HOSTD_URL` + `YOYO_HEALTHD_SECRET`, the agent automatically posts
 *     signed `/healthd/report` heartbeats updating `/hostd/status` `lastReport`,
 *     and shuts down cleanly without throwing on `v9NativeAudio.teardown()`.
 *
 * Run via: node --test test/v16-audio-hostd-wiring.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { NativeAudioBridge } from "../packages/agent/src/v9-native-io-bridge.ts";
import { isOsExecEnabled, type CommandSpec } from "../packages/agent/src/platform-os.ts";
import {
  HealthdClient,
  buildHealthdAudioRecoverySnapshot,
  readHealthdStateFile,
  resolveHealthdBaseUrl,
} from "../packages/agent/src/healthd.ts";
import { AudioRoutingManager } from "../packages/agent/src/v11-audio-dsp-routing.ts";
import { LinuxPactlAudioRoutingBackend } from "../packages/agent/src/v11-audio-routing-backends.ts";
import { startHostd, type HostdStatus } from "../packages/agent/src/hostd.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_INDEX_PATH = join(ROOT, "packages/agent/src/index.ts");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5_000,
  pollMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await predicate();
    if (val) return val;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await sleep(pollMs);
  }
}

// ---------------------------------------------------------------------------
// 1. NativeAudioBridge gating on isOsExecEnabled() & clean teardown
// ---------------------------------------------------------------------------

describe("v16 NativeAudioBridge gating on isOsExecEnabled()", () => {
  it("sets dryRun: !isOsExecEnabled() — true by default, false when YOYO_OS_EXEC=1", () => {
    const dryEnv: NodeJS.ProcessEnv = {};
    const zeroEnv: NodeJS.ProcessEnv = { YOYO_OS_EXEC: "0" };
    const liveEnv: NodeJS.ProcessEnv = { YOYO_OS_EXEC: "1" };

    assert.equal(isOsExecEnabled(dryEnv), false);
    assert.equal(isOsExecEnabled(zeroEnv), false);
    assert.equal(isOsExecEnabled(liveEnv), true);

    const dryBridge = new NativeAudioBridge({ dryRun: !isOsExecEnabled(dryEnv) });
    assert.equal(dryBridge.dryRun, true);

    const zeroBridge = new NativeAudioBridge({ dryRun: !isOsExecEnabled(zeroEnv) });
    assert.equal(zeroBridge.dryRun, true);

    const liveBridge = new NativeAudioBridge({ dryRun: !isOsExecEnabled(liveEnv) });
    assert.equal(liveBridge.dryRun, false);
  });

  it("teardown() runs cleanly without throwing or invoking OS commands when no virtual sink was created", () => {
    const executed: CommandSpec[] = [];
    const liveBridge = new NativeAudioBridge({
      platform: "linux",
      dryRun: false,
      runner: (spec) => {
        executed.push(spec);
        return { ok: true, stdout: "" };
      },
    });

    assert.equal(liveBridge.dryRun, false);
    assert.equal(liveBridge.sinks().length, 0);

    const res = liveBridge.teardown();
    assert.equal(res.ok, true);
    assert.deepEqual(res.unloaded, []);
    assert.deepEqual(res.specs, []);
    assert.equal(executed.length, 0, "teardown must not invoke OS commands when no sink was created");

    // Idempotent second call also succeeds without throwing.
    const res2 = liveBridge.teardown();
    assert.equal(res2.ok, true);
    assert.deepEqual(res2.unloaded, []);
  });

  it("packages/agent/src/index.ts gates v9NativeAudio on isOsExecEnabled() and tears down on shutdown", () => {
    const src = readFileSync(AGENT_INDEX_PATH, "utf8");
    assert.ok(
      src.includes("new NativeAudioBridge({ dryRun: !isOsExecEnabled() })"),
      "v9NativeAudio must be initialized with { dryRun: !isOsExecEnabled() }",
    );
    assert.equal(
      src.includes("new NativeAudioBridge({ dryRun: true })"),
      false,
      "hardcoded NativeAudioBridge({ dryRun: true }) must be removed",
    );
    assert.ok(
      src.includes("v9NativeAudio.teardown()"),
      "shutdownAgent must call v9NativeAudio.teardown()",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. HealthdClient YOYO_HOSTD_URL fallback & heartbeat lifecycle
// ---------------------------------------------------------------------------

describe("v16 HealthdClient YOYO_HOSTD_URL resolution & timer cleanup", () => {
  it("resolves YOYO_HEALTHD_URL || YOYO_HOSTD_URL and strips trailing slashes", () => {
    assert.equal(resolveHealthdBaseUrl({}), undefined);
    assert.equal(
      resolveHealthdBaseUrl({ YOYO_HOSTD_URL: "http://127.0.0.1:19877/" }),
      "http://127.0.0.1:19877",
    );
    assert.equal(
      resolveHealthdBaseUrl({
        YOYO_HEALTHD_URL: "http://127.0.0.1:19876///",
        YOYO_HOSTD_URL: "http://127.0.0.1:19877",
      }),
      "http://127.0.0.1:19876",
    );

    const fromHostd = new HealthdClient({
      env: {
        YOYO_HOSTD_URL: "http://127.0.0.1:19877/",
        YOYO_HEALTHD_SECRET: "secret-abc",
      },
    });
    assert.equal(fromHostd.baseUrl, "http://127.0.0.1:19877");
    assert.equal(fromHostd.isConfigured(), true);

    const unconfigured = new HealthdClient({ env: {} });
    assert.equal(unconfigured.baseUrl, null);
    assert.equal(unconfigured.isConfigured(), false);
    assert.equal(unconfigured.startHeartbeat(), false);
    assert.equal(unconfigured.isHeartbeatRunning(), false);
  });

  it("packages/agent/src/index.ts falls back to YOYO_HOSTD_URL and stops heartbeat timer on shutdown", () => {
    const src = readFileSync(AGENT_INDEX_PATH, "utf8");
    assert.ok(
      src.includes("process.env.YOYO_HEALTHD_URL || process.env.YOYO_HOSTD_URL"),
      "healthdClient must fall back to process.env.YOYO_HOSTD_URL",
    );
    assert.ok(
      src.includes("healthdClient.startHeartbeat("),
      "agent must start periodic healthdClient heartbeat when configured",
    );
    assert.ok(
      src.includes("healthdClient.stopHeartbeat()"),
      "shutdownAgent must stop healthdClient heartbeat timer",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. In-process integration with startHostd
// ---------------------------------------------------------------------------

describe("v16 Agent -> yoyo-hostd signed /healthd/report integration", () => {
  it("HealthdClient resolves YOYO_HOSTD_URL, posts periodic signed heartbeats & privacy/session transitions updating /hostd/status lastReport", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "yoyo-v16-hostd-"));
    const stateFile = join(tmp, "healthd-state.json");
    const hostd = await startHostd({
      host: "127.0.0.1",
      port: 0,
      stateFile,
      autoStart: false,
    });

    const client = new HealthdClient({
      env: {
        YOYO_HOSTD_URL: hostd.baseUrl,
        YOYO_HEALTHD_SECRET: hostd.secret,
      },
      stateFile,
    });

    try {
      assert.equal(client.baseUrl, hostd.baseUrl);
      assert.equal(client.isConfigured(), true);

      // Initially lastReport is null.
      const initialRes = await fetch(`${hostd.baseUrl}/hostd/status`);
      assert.equal(initialRes.status, 200);
      const initialStatus = (await initialRes.json()) as HostdStatus;
      assert.equal(initialStatus.lastReport, null);

      // Start periodic heartbeats and verify /hostd/status lastReport updates with incrementing ticks.
      let privacyActive = false;
      let roomId: string | null = null;
      const started = client.startHeartbeat({
        intervalMs: 60,
        getPayload: () => ({
          roomId,
          privacyActive,
          privacyMode: privacyActive ? "normal" : "off",
        }),
      });
      assert.equal(started, true);
      assert.equal(client.isHeartbeatRunning(), true);

      const firstStatus = await waitFor(async () => {
        const st = hostd.getStatus();
        return st.lastReport && typeof st.lastReport.payload.tick === "number" && st.lastReport.payload.tick >= 2
          ? st
          : null;
      }, 3_000);

      assert.ok(firstStatus.lastReport);
      assert.equal(firstStatus.lastReport.payload.agentPid, process.pid);
      assert.equal(firstStatus.lastReport.payload.source, "main_loop");
      assert.equal(firstStatus.lastReport.payload.privacyActive, false);
      assert.ok((firstStatus.lastReport.payload.tick as number) >= 2);

      // Stop periodic heartbeat before asserting explicit state-transition payloads.
      client.stopHeartbeat();
      assert.equal(client.isHeartbeatRunning(), false);

      // Report session start + privacy curtain enabled.
      roomId = "room-v16-test";
      privacyActive = true;
      const enterRes = await client.persistAndReport({
        roomId,
        source: "lifecycle",
        privacyActive: true,
        privacyMode: "normal",
        hostMuted: true,
      });
      assert.equal(enterRes.ok, true);
      assert.equal(enterRes.status, 200);

      const statusRes = await fetch(`${hostd.baseUrl}/hostd/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as HostdStatus;
      assert.ok(statusJson.lastReport, "/hostd/status must expose lastReport");
      assert.equal(statusJson.lastReport.payload.roomId, "room-v16-test");
      assert.equal(statusJson.lastReport.payload.privacyActive, true);
      assert.equal(statusJson.lastReport.payload.privacyMode, "normal");
      assert.equal(statusJson.lastReport.payload.hostMuted, true);
      assert.equal(statusJson.lastReport.payload.source, "lifecycle");

      // Report session end / privacy exit.
      const exitRes = await client.persistAndReport({
        roomId: null,
        source: "lifecycle",
        privacyActive: false,
        privacyMode: "off",
        hostMuted: false,
      });
      assert.equal(exitRes.ok, true);

      const afterExit = hostd.getStatus();
      assert.ok(afterExit.lastReport);
      assert.equal(afterExit.lastReport.payload.roomId, null);
      assert.equal(afterExit.lastReport.payload.privacyActive, false);
      assert.equal(afterExit.lastReport.payload.privacyMode, "off");
      assert.equal(afterExit.lastReport.payload.hostMuted, false);

      // Confirm no more heartbeats arrive after stopHeartbeat().
      const settledAt = afterExit.lastReport.receivedAtMs;
      await sleep(150);
      assert.equal(hostd.getStatus().lastReport?.receivedAtMs, settledAt);
    } finally {
      client.stopHeartbeat();
      await hostd.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supervised agent process spawned by startHostd automatically reports signed /healthd/report heartbeats and shuts down cleanly", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "yoyo-v16-agent-hostd-"));
    const stateFile = join(tmp, "healthd-state.json");

    let healthdExitCb: ((code: number | null, signal: string | null) => void) | undefined;
    let agentProc: ChildProcess | null = null;
    let agentExitPromise: Promise<{ code: number | null; signal: string | null }> | null = null;
    let receivedHostdUrl: string | undefined;
    let receivedSecret: string | undefined;

    const hostd = await startHostd({
      host: "127.0.0.1",
      port: 0,
      stateFile,
      healthdFactory: () => ({
        pid: 999999,
        kill: () => {
          healthdExitCb?.(0, "SIGTERM");
        },
        onExit: (cb) => {
          healthdExitCb = cb;
        },
      }),
      agentCommand: {
        cmd: process.execPath,
        args: [
          AGENT_INDEX_PATH,
          "--server",
          "ws://127.0.0.1:1",
          "--device",
          "v16-hostd-test-agent",
          "--capture",
          "synthetic",
        ],
        env: {
          YOYO_HEALTHD_HEARTBEAT_MS: "100",
        },
      },
      spawnChild: (name, spec) => {
        assert.equal(name, "agent");
        receivedHostdUrl = spec.env?.YOYO_HOSTD_URL;
        receivedSecret = spec.env?.YOYO_HEALTHD_SECRET;
        const child = spawn(spec.cmd, spec.args ?? [], {
          env: { ...process.env, ...spec.env },
          stdio: "ignore",
        });
        agentProc = child;
        agentExitPromise = new Promise((resolve) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
        });
        return {
          pid: child.pid,
          kill: (signal?: string) => {
            try {
              const sig = signal === "TERM" ? "SIGTERM" : (signal as NodeJS.Signals | undefined);
              child.kill(sig ?? "SIGTERM");
            } catch {
              /* already exited */
            }
          },
          onExit: (cb) => {
            child.once("exit", (code, signal) => cb(code, signal));
          },
        };
      },
    });

    try {
      assert.equal(receivedHostdUrl, hostd.baseUrl);
      assert.equal(receivedSecret, hostd.secret);

      const status = await waitFor(async () => {
        const res = await fetch(`${hostd.baseUrl}/hostd/status`);
        if (!res.ok) return null;
        const body = (await res.json()) as HostdStatus;
        return body.lastReport ? body : null;
      }, 6_000, 60);

      assert.ok(status.lastReport, "agent must post signed /healthd/report to yoyo-hostd");
      assert.equal(status.lastReport.payload.source, "main_loop");
      assert.equal(status.lastReport.payload.agentPid, status.children.agent.pid);
      assert.equal(status.lastReport.payload.privacyActive, false);
      assert.equal(status.lastReport.payload.privacyMode, "off");
      assert.ok(typeof status.lastReport.payload.tick === "number" && status.lastReport.payload.tick >= 1);
    } finally {
      await hostd.stop();
      if (agentExitPromise) {
        const exitRes = await Promise.race([
          agentExitPromise,
          sleep(4_000).then(() => {
            try {
              agentProc?.kill("SIGKILL");
            } catch {
              /* ignore */
            }
            return { code: -1, signal: "SIGKILL" };
          }),
        ]);
        assert.equal(exitRes.code, 0, "supervised agent must exit cleanly with code 0 on SIGTERM");
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. AudioRoutingManager host mute + heartbeat + privacy curtain preservation
// ---------------------------------------------------------------------------

describe("v16 AudioRoutingManager + HealthdClient heartbeat & privacy curtain preservation", () => {
  it("preserves active v11 hostMuted and audioRecovery across periodic heartbeats and privacy curtain transitions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "yoyo-v16-audio-preserve-"));
    const stateFile = join(tmp, "healthd-state.json");
    const hostd = await startHostd({
      host: "127.0.0.1",
      port: 0,
      stateFile,
      autoStart: false,
    });

    const backend = new LinuxPactlAudioRoutingBackend({
      dryRun: false,
      runner: (spec) => {
        if (spec.args[0] === "get-default-sink") {
          return { ok: true, stdout: "alsa_output.usb-headset.analog-stereo\n", exitCode: 0 };
        }
        if (spec.args[0] === "get-default-source") {
          return { ok: true, stdout: "alsa_input.usb-headset.mono-fallback\n", exitCode: 0 };
        }
        if (spec.args[0] === "list" && spec.args[2] === "sinks") {
          return {
            ok: true,
            stdout: "3\talsa_output.usb-headset.analog-stereo\tPipeWire\ts16le 2ch 48000Hz\tRUNNING\n",
            exitCode: 0,
          };
        }
        if (spec.args[0] === "list" && spec.args[2] === "sources") {
          return {
            ok: true,
            stdout: "4\talsa_input.usb-headset.mono-fallback\tPipeWire\ts16le 1ch 48000Hz\tRUNNING\n",
            exitCode: 0,
          };
        }
        if (spec.args[0] === "load-module") {
          return { ok: true, stdout: "73\n", exitCode: 0 };
        }
        return { ok: true, stdout: "", exitCode: 0 };
      },
    });
    const audioRouting = new AudioRoutingManager({ backend });
    const client = new HealthdClient({
      env: {
        YOYO_HOSTD_URL: hostd.baseUrl,
        YOYO_HEALTHD_SECRET: hostd.secret,
      },
      stateFile,
    });

    let privacyActive = false;
    const deriveHostMuted = () =>
      audioRouting.isHostMuted() ||
      audioRouting.getHostMuteSnapshot() !== null ||
      audioRouting.getRecoverySnapshot() !== null;

    try {
      // Enable host mute via AudioRoutingManager (mirrors v11ApplyHostMuteWithHealthd)
      audioRouting.enableHostMute("privacy_mute.set");
      const enableRes = await client.persistAndReport({
        roomId: "room-v16-audio",
        platform: "linux",
        source: "lifecycle",
        privacyActive,
        privacyMode: "off",
        hostMuted: deriveHostMuted(),
        audioRecovery: buildHealthdAudioRecoverySnapshot(audioRouting),
      });
      assert.equal(enableRes.ok, true);

      // Start periodic heartbeats and verify hostMuted + audioRecovery stay intact
      client.startHeartbeat({
        intervalMs: 50,
        getPayload: () => ({
          roomId: "room-v16-audio",
          platform: "linux",
          privacyActive,
          privacyMode: privacyActive ? "normal" : "off",
          hostMuted: deriveHostMuted(),
          audioRecovery: buildHealthdAudioRecoverySnapshot(audioRouting),
        }),
      });

      const hbStatus = await waitFor(() => {
        const st = hostd.getStatus();
        return st.lastReport &&
          st.lastReport.payload.source === "main_loop" &&
          typeof st.lastReport.payload.tick === "number" &&
          st.lastReport.payload.tick >= 2
          ? st
          : null;
      }, 3_000);

      assert.equal(hbStatus.lastReport?.payload.hostMuted, true);
      assert.equal(
        (hbStatus.lastReport?.payload.audioRecovery as { nullSinkModuleIndex?: number } | null)
          ?.nullSinkModuleIndex,
        73,
      );

      client.stopHeartbeat();

      // Toggle privacy curtain on then off: must not clobber hostMuted or audioRecovery
      privacyActive = true;
      await client.persistAndReport({
        roomId: "room-v16-audio",
        platform: "linux",
        source: "lifecycle",
        privacyActive: true,
        privacyMode: "normal",
        hostMuted: deriveHostMuted(),
        audioRecovery: buildHealthdAudioRecoverySnapshot(audioRouting),
      });
      privacyActive = false;
      await client.persistAndReport({
        roomId: "room-v16-audio",
        platform: "linux",
        source: "lifecycle",
        privacyActive: false,
        privacyMode: "off",
        hostMuted: deriveHostMuted(),
        audioRecovery: buildHealthdAudioRecoverySnapshot(audioRouting),
      });

      const afterCurtainDisk = readHealthdStateFile(stateFile);
      assert.equal(afterCurtainDisk?.privacyActive, false);
      assert.equal(afterCurtainDisk?.hostMuted, true);
      assert.equal(afterCurtainDisk?.audioRecovery?.nullSinkModuleIndex, 73);
      assert.equal(
        afterCurtainDisk?.audioRecovery?.originalDefaultRenderSink,
        "alsa_output.usb-headset.analog-stereo",
      );

      // Disable host mute -> clears hostMuted and audioRecovery
      audioRouting.disableHostMute("privacy_mute.set");
      await client.persistAndReport({
        roomId: "room-v16-audio",
        platform: "linux",
        source: "lifecycle",
        privacyActive: false,
        privacyMode: "off",
        hostMuted: deriveHostMuted(),
        audioRecovery: buildHealthdAudioRecoverySnapshot(audioRouting),
      });

      const afterDisableDisk = readHealthdStateFile(stateFile);
      assert.equal(afterDisableDisk?.hostMuted, false);
      assert.equal(afterDisableDisk?.audioRecovery, null);
    } finally {
      client.stopHeartbeat();
      await hostd.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("packages/agent/src/index.ts wires audio mute/route handlers, curtain transitions, and heartbeats to healthd audioRecovery", () => {
    const src = readFileSync(AGENT_INDEX_PATH, "utf8");
    assert.ok(
      src.includes("buildHealthdAudioRecoverySnapshot"),
      "agent index.ts must import and use buildHealthdAudioRecoverySnapshot",
    );
    assert.ok(
      src.includes("v11ApplyHostMuteWithHealthd(eng, mute, \"privacy_mute.set\")"),
      "v11HandleAudioPrivacyMute must persist via v11ApplyHostMuteWithHealthd",
    );
    assert.ok(
      src.includes("v11ApplyHostMuteWithHealthd(eng, msg.muteHostSpeakers, \"audio.route.set\")"),
      "v11HandleAudioRouteSet must persist via v11ApplyHostMuteWithHealthd",
    );
    assert.ok(
      src.includes("audioRecovery: v11CurrentAudioRecovery(v11)"),
      "buildHealthdReportPayload must include audioRecovery",
    );
  });
});
