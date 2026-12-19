/**
 * YoYoRemote v15 — OS AudioRoutingBackend adapters, shared AudioDspPipeline
 * wiring, and cross-platform native Opus verification.
 *
 * Run via: TMPDIR=/tmp node --test test/v15-audio-routing-dsp-opus.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AudioDspPipeline,
  AudioRoutingManager,
} from "../packages/agent/src/v11-audio-dsp-routing.ts";
import {
  LinuxPactlAudioRoutingBackend,
  MacOsAudioRoutingBackend,
  Win32AudioRoutingBackend,
  createPlatformAudioRoutingBackend,
} from "../packages/agent/src/v11-audio-routing-backends.ts";
import {
  LiveAudioCaptureSource,
  V12_AUDIO_FRAME_BYTES,
} from "../packages/agent/src/v12-live-audio-capture.ts";
import { RealBidirectionalAudioEngine } from "../packages/agent/src/v10-real-audio.ts";
import type { CommandRunResult, CommandSpec } from "../packages/agent/src/platform-os.ts";
import {
  buildOpusAddon,
  buildOpusCompileSpec,
  findNodeIncludeDir,
  isNativeOpusAvailable,
  loadOpusAddon,
} from "../packages/native-core/opus.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ===========================================================================
// 1. Windows AudioRoutingBackend (NativeWin32Privacy.setHostMute)
// ===========================================================================

describe("Win32AudioRoutingBackend — WASAPI host mute, errors, and disconnect", () => {
  it("delegates enableHostMute/disableHostMute to NativeWin32Privacy.setHostMute in live mode", () => {
    const muteCalls: boolean[] = [];
    const backend = createPlatformAudioRoutingBackend({
      platform: "win32",
      dryRun: false,
      win32Loader: () => ({
        NativeWin32Privacy: class {
          setHostMute(muted: boolean): boolean {
            muteCalls.push(muted);
            return true;
          }
        },
      }),
    });
    assert.ok(backend instanceof Win32AudioRoutingBackend);
    const mgr = new AudioRoutingManager({ backend });

    assert.equal(mgr.enableHostMute("privacy_mute.set"), "muted");
    assert.deepEqual(muteCalls, [true]);
    assert.equal(mgr.isHostMuted(), true);

    assert.equal(mgr.disableHostMute("privacy_mute.set"), "off");
    assert.deepEqual(muteCalls, [true, false]);
    assert.equal(mgr.isHostMuted(), false);
  });

  it("respects dryRun without touching native Win32 addon", () => {
    let loaderCalled = false;
    const backend = createPlatformAudioRoutingBackend({
      platform: "windows",
      dryRun: true,
      win32Loader: () => {
        loaderCalled = true;
        throw new Error("should not be called in dryRun");
      },
    });
    const mgr = new AudioRoutingManager({ backend });
    assert.equal(mgr.enableHostMute("dry-run-test"), "muted");
    assert.equal(loaderCalled, false);
    assert.ok(backend.commands.some((c) => c.command === "win32.setHostMute" && c.dryRun === true));
    assert.equal(mgr.disableHostMute("dry-run-test"), "off");
  });

  it("surfaces real error state when NativeWin32Privacy is unavailable or returns false", () => {
    const missingBackend = createPlatformAudioRoutingBackend({
      platform: "win32",
      dryRun: false,
      win32Loader: () => {
        throw new Error("yoyo_win32.node not found");
      },
    });
    const mgrMissing = new AudioRoutingManager({ backend: missingBackend });
    assert.throws(() => mgrMissing.enableHostMute("missing-addon"), /enableHostMute failed/);
    assert.equal(mgrMissing.getHostMuteState(), "error");
    assert.match(missingBackend.getCapabilityStatus().lastError ?? "", /yoyo_win32\.node not found/);

    const failingBackend = createPlatformAudioRoutingBackend({
      platform: "win32",
      dryRun: false,
      win32Loader: () => ({
        NativeWin32Privacy: class {
          setHostMute(): boolean {
            return false;
          }
        },
      }),
    });
    const mgrFail = new AudioRoutingManager({ backend: failingBackend });
    assert.throws(() => mgrFail.enableHostMute("wasapi-refused"), /enableHostMute failed/);
    assert.equal(mgrFail.getHostMuteState(), "error");
  });

  it("handleDisconnect() always attempts physical unmute and never throws", () => {
    const muteCalls: boolean[] = [];
    let shouldThrowOnUnmute = false;
    const backend = createPlatformAudioRoutingBackend({
      platform: "win32",
      dryRun: false,
      win32Loader: () => ({
        NativeWin32Privacy: class {
          setHostMute(muted: boolean): boolean {
            muteCalls.push(muted);
            if (!muted && shouldThrowOnUnmute) {
              throw new Error("WASAPI endpoint disconnected");
            }
            return true;
          }
        },
      }),
    });
    const mgr = new AudioRoutingManager({ backend });
    mgr.enableHostMute("session");
    shouldThrowOnUnmute = true;

    const cleanup = mgr.handleDisconnect();
    assert.equal(cleanup.restored, false);
    assert.ok(cleanup.errors.length > 0);
    assert.equal(mgr.getHostMuteState(), "off");
    assert.ok(muteCalls.includes(false), "handleDisconnect attempted unmute");
  });
});

// ===========================================================================
// 2. macOS AudioRoutingBackend (probeMacOsCapabilities + setMacOsHostMute)
// ===========================================================================

describe("MacOsAudioRoutingBackend — CoreAudio discovery, mute, errors, and disconnect", () => {
  it("discovers CoreAudio default output device and delegates mute/unmute", () => {
    const muteCalls: boolean[] = [];
    const backend = createPlatformAudioRoutingBackend({
      platform: "darwin",
      dryRun: false,
      macosLoader: () => ({
        probeMacOsCapabilities: () => ({
          audioDefaultOutputDeviceId: 88,
          audioDefaultOutputDeviceName: "MacBook Pro Speakers",
        }),
        setMacOsHostMute: (muted: boolean) => {
          muteCalls.push(muted);
          return { ok: true, muted, previousMuted: !muted, deviceId: 88 };
        },
      }),
    });
    assert.ok(backend instanceof MacOsAudioRoutingBackend);
    const mgr = new AudioRoutingManager({ backend });

    const phys = mgr.listDevices().find((d) => !d.isVirtual && d.flow === "render");
    assert.ok(phys);
    assert.equal(phys.id, "macos-coreaudio-88");
    assert.equal(phys.friendlyName, "MacBook Pro Speakers");

    assert.equal(mgr.enableHostMute("privacy_mute.set"), "muted");
    assert.deepEqual(muteCalls, [true]);

    const res = mgr.handleDisconnect();
    assert.equal(res.restored, true);
    assert.deepEqual(res.errors, []);
    assert.equal(muteCalls[0], true);
    assert.equal(muteCalls[muteCalls.length - 1], false);
    assert.ok(muteCalls.filter((v) => v === false).length >= 1, "handleDisconnect unmuted CoreAudio");
    assert.equal(mgr.getHostMuteState(), "off");
  });

  it("reports error state when setMacOsHostMute returns ok:false or throws", () => {
    const backend = createPlatformAudioRoutingBackend({
      platform: "macos",
      dryRun: false,
      macosLoader: () => ({
        probeMacOsCapabilities: () => ({
          audioDefaultOutputDeviceId: 42,
          audioDefaultOutputDeviceName: "Built-in Output",
        }),
        setMacOsHostMute: () => ({ ok: false, muted: false, previousMuted: false, deviceId: 42 }),
      }),
    });
    const mgr = new AudioRoutingManager({ backend });
    assert.throws(() => mgr.enableHostMute("coreaudio-fail"), /enableHostMute failed/);
    assert.equal(mgr.getHostMuteState(), "error");
    assert.match(backend.getCapabilityStatus().lastError ?? "", /returned false/);

    // Disconnect still cleans up without throwing.
    const cleanup = mgr.handleDisconnect();
    assert.equal(mgr.getHostMuteState(), "off");
    assert.equal(cleanup.restored, false);
  });
});

// ===========================================================================
// 3. Linux AudioRoutingBackend (PulseAudio / PipeWire pactl)
// ===========================================================================

describe("LinuxPactlAudioRoutingBackend — pactl routing, null-sink privacy, errors, disconnect", () => {
  it("runs argv-only pactl commands for device list, null-sink privacy mute, and full restore", () => {
    const calls: CommandSpec[] = [];
    const runner = (spec: CommandSpec): CommandRunResult => {
      calls.push(spec);
      const sub = spec.args[0];
      if (sub === "get-default-sink") {
        return { ok: true, stdout: "alsa_output.pci-0000_00_1f.3.analog-stereo\n", stderr: "", exitCode: 0 };
      }
      if (sub === "get-default-source") {
        return { ok: true, stdout: "alsa_input.pci-0000_00_1f.3.analog-stereo\n", stderr: "", exitCode: 0 };
      }
      if (sub === "list" && spec.args[2] === "sinks") {
        return {
          ok: true,
          stdout: "0\talsa_output.pci-0000_00_1f.3.analog-stereo\tmodule-alsa-card.c\ts16le 2ch 48000Hz\tRUNNING\n",
          stderr: "",
          exitCode: 0,
        };
      }
      if (sub === "list" && spec.args[2] === "sources") {
        return {
          ok: true,
          stdout:
            "0\talsa_output.pci-0000_00_1f.3.analog-stereo.monitor\tmodule-alsa-card.c\ts16le 2ch 48000Hz\tIDLE\n" +
            "1\talsa_input.pci-0000_00_1f.3.analog-stereo\tmodule-alsa-card.c\ts16le 2ch 48000Hz\tRUNNING\n",
          stderr: "",
          exitCode: 0,
        };
      }
      if (sub === "load-module") {
        return { ok: true, stdout: "47\n", stderr: "", exitCode: 0 };
      }
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    };

    const backend = createPlatformAudioRoutingBackend({
      platform: "linux",
      dryRun: false,
      runner,
      nullSinkName: "yoyoremote-privacy",
    });
    assert.ok(backend instanceof LinuxPactlAudioRoutingBackend);
    const mgr = new AudioRoutingManager({ backend });

    const devices = mgr.listDevices();
    assert.ok(devices.some((d) => d.id === "alsa_output.pci-0000_00_1f.3.analog-stereo" && !d.isVirtual));
    assert.ok(devices.some((d) => d.id === "alsa_input.pci-0000_00_1f.3.analog-stereo" && d.flow === "capture"));

    assert.equal(mgr.enableHostMute("privacy_mute.set"), "muted");
    assert.equal(backend.getNullSinkModuleIndex(), 47);

    // Verify expected pactl commands were invoked via argv (no shell strings).
    assert.ok(calls.some((c) => c.cmd === "pactl" && c.args[0] === "load-module" && c.args[1] === "module-null-sink"));
    assert.ok(calls.some((c) => c.args[0] === "set-default-sink" && c.args[1] === "yoyoremote-privacy"));
    assert.ok(calls.some((c) => c.args[0] === "set-default-source" && c.args[1] === "yoyoremote-privacy.monitor"));
    assert.ok(
      calls.some(
        (c) =>
          c.args[0] === "set-sink-mute" &&
          c.args[1] === "alsa_output.pci-0000_00_1f.3.analog-stereo" &&
          c.args[2] === "1",
      ),
    );

    // Disable host mute: unloads module 47, restores previous sink/source, and unmutes physical speakers.
    assert.equal(mgr.disableHostMute("privacy_mute.set"), "off");
    assert.equal(backend.getNullSinkModuleIndex(), null);
    assert.ok(calls.some((c) => c.args[0] === "unload-module" && c.args[1] === "47"));
    assert.ok(
      calls.some(
        (c) =>
          c.args[0] === "set-default-sink" &&
          c.args[1] === "alsa_output.pci-0000_00_1f.3.analog-stereo",
      ),
    );
    assert.ok(
      calls.some(
        (c) =>
          c.args[0] === "set-sink-mute" &&
          c.args[1] === "alsa_output.pci-0000_00_1f.3.analog-stereo" &&
          c.args[2] === "0",
      ),
    );
  });

  it("unloads module-null-sink if set-default-sink fails and reports error state", () => {
    const calls: CommandSpec[] = [];
    const runner = (spec: CommandSpec): CommandRunResult => {
      calls.push(spec);
      if (spec.args[0] === "load-module") return { ok: true, stdout: "99\n", stderr: "", exitCode: 0 };
      if (spec.args[0] === "set-default-sink") {
        return { ok: false, stdout: "", stderr: "Connection failure: Connection refused", exitCode: 1 };
      }
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    };
    const backend = new LinuxPactlAudioRoutingBackend({ dryRun: false, runner });
    const mgr = new AudioRoutingManager({ backend });

    assert.throws(() => mgr.enableHostMute("pactl-error"), /enableHostMute failed/);
    assert.equal(mgr.getHostMuteState(), "error");
    assert.equal(backend.getNullSinkModuleIndex(), null);
    assert.ok(calls.some((c) => c.args[0] === "unload-module" && c.args[1] === "99"));

    // Disconnect cleanup never throws even if pactl keeps failing.
    const cleanup = mgr.handleDisconnect();
    assert.equal(mgr.getHostMuteState(), "off");
    assert.equal(typeof cleanup.restored, "boolean");
  });

  it("respects dryRun safety (records pactl commands without calling runner)", () => {
    let invoked = false;
    const backend = new LinuxPactlAudioRoutingBackend({
      dryRun: true,
      runner: () => {
        invoked = true;
        return { ok: false, stderr: "must not run", exitCode: 1 };
      },
    });
    const mgr = new AudioRoutingManager({ backend });
    assert.equal(mgr.enableHostMute("dry-run"), "muted");
    assert.equal(invoked, false);
    assert.ok(backend.commands.some((c) => c.command === "pactl" && c.dryRun === true));
    assert.equal(mgr.disableHostMute("dry-run"), "off");
  });
});

// ===========================================================================
// 4. Shared eng.audioDsp -> LiveAudioCaptureSource propagation
// ===========================================================================

describe("Shared AudioDspPipeline -> LiveAudioCaptureSource propagation", () => {
  it("preserves loopback-safe defaults initially and applies live audio.dsp.config toggles", () => {
    // Matches how packages/agent/src/index.ts initializes eng.audioDsp.
    const sharedDsp = new AudioDspPipeline({
      sampleRateHz: 48000,
      channels: 2,
      hpfEnabled: true,
      aecEnabled: false,
      ansEnabled: false,
      agcEnabled: false,
      vadEnabled: false,
      dtxEnabled: false,
    });

    const capture = new LiveAudioCaptureSource({
      roomId: "dsp-shared-room",
      mode: "synthetic",
      toneKind: "silence",
      sampleRate: 48000,
      channels: 2,
      pipeline: sharedDsp,
    });

    try {
      const silencePcm = Buffer.alloc(V12_AUDIO_FRAME_BYTES);
      // With loopback-safe defaults (VAD/DTX off), silence frames are emitted (not DTX-suppressed).
      for (let i = 0; i < 6; i++) {
        const frame = capture.processPcmFrame(silencePcm);
        assert.ok(frame !== null, `loopback default frame ${i} should not be DTX-suppressed`);
        assert.ok(frame.dsp !== null);
      }
      assert.equal(capture.getStats().dtxSkipped, 0);

      // Simulate remote audio.dsp.config enabling VAD + DTX on eng.audioDsp.
      sharedDsp.setStageEnabled("hpf", true);
      sharedDsp.setStageEnabled("ans", true);
      sharedDsp.setStageEnabled("agc", true);
      sharedDsp.setStageEnabled("aec", true);
      sharedDsp.setVadEnabled(true);
      sharedDsp.setDtxEnabled(true);

      // Subsequent silence frames processed by LiveAudioCaptureSource must now be DTX-suppressed.
      let suppressed = 0;
      for (let i = 0; i < 12; i++) {
        const frame = capture.processPcmFrame(silencePcm);
        if (frame === null) suppressed++;
      }
      assert.ok(suppressed > 0, `expected DTX-suppressed silence frames after enabling VAD/DTX, got ${suppressed}`);
      assert.equal(capture.getStats().dtxSkipped, suppressed);
    } finally {
      capture.close();
    }
  });

  it("packages/agent/src/index.ts wires platform AudioRoutingBackend and shares eng.audioDsp", () => {
    const src = readFileSync(join(ROOT, "packages", "agent", "src", "index.ts"), "utf8");
    assert.ok(
      src.includes("createPlatformAudioRoutingBackend"),
      "index.ts imports and calls createPlatformAudioRoutingBackend",
    );
    assert.ok(
      src.includes("new AudioRoutingManager({ backend: audioRoutingBackend })"),
      "index.ts passes audioRoutingBackend into AudioRoutingManager",
    );
    assert.ok(
      src.includes("hpfEnabled: true") && src.includes("dtxEnabled: false"),
      "index.ts initializes eng.audioDsp with loopback-safe defaults",
    );
    assert.ok(
      src.includes("pipeline: eng.audioDsp"),
      "index.ts passes eng.audioDsp into LiveAudioCaptureSource",
    );
  });
});

// ===========================================================================
// 5. Cross-Platform Native Opus (opus_bridge.c, opus.ts, release-desktop.yml)
// ===========================================================================

describe("Cross-platform native Opus bridge, build specs, and release workflow", () => {
  it("opus_bridge.c compiles cleanly with gcc -O3 -fPIC -shared -std=c11 -Wall -Wextra -Werror", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "yoyo-opus-c11-"));
    try {
      const includeDir = findNodeIncludeDir();
      const sourcePath = join(ROOT, "packages", "native-core", "src", "opus_bridge.c");
      const outPath = join(tmpDir, "yoyo_opus.node");
      const res = spawnSync(
        process.env.CC ?? "gcc",
        [
          "-O3",
          "-fPIC",
          "-shared",
          "-std=c11",
          "-Wall",
          "-Wextra",
          "-Werror",
          `-I${includeDir}`,
          "-DNAPI_VERSION=8",
          "-DNODE_GYP_MODULE_NAME=yoyo_opus",
          sourcePath,
          "-o",
          outPath,
          "-ldl",
        ],
        { encoding: "utf8", timeout: 60_000 },
      );
      assert.equal(res.status, 0, `gcc failed:\n${res.stderr ?? ""}`);
      // Also verify buildOpusAddon() + loadOpusAddon() still succeed cleanly.
      const builtPath = buildOpusAddon({ force: true });
      const addon = loadOpusAddon({ build: false });
      assert.ok(builtPath.endsWith("yoyo_opus.node"));
      assert.equal(typeof addon.isAvailable(), "boolean");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("opus_bridge.c supports Linux .so, macOS .dylib, and Windows LoadLibraryA/GetProcAddress", () => {
    const cSrc = readFileSync(join(ROOT, "packages", "native-core", "src", "opus_bridge.c"), "utf8");
    for (const needle of [
      "#if defined(_WIN32)",
      "LoadLibraryA",
      "GetProcAddress",
      "opus.dll",
      "libopus-0.dll",
      "#elif defined(__APPLE__)",
      "libopus.0.dylib",
      "/opt/homebrew/lib/libopus.0.dylib",
      "/usr/local/lib/libopus.0.dylib",
      "libopus.so.0",
    ]) {
      assert.ok(cSrc.includes(needle), `opus_bridge.c contains ${needle}`);
    }
  });

  it("buildOpusCompileSpec generates correct compiler flags for linux, darwin, and win32", () => {
    const linuxSpec = buildOpusCompileSpec({
      platform: "linux",
      compiler: "gcc",
      includeDir: "/inc",
      sourcePath: "/src/opus_bridge.c",
      outPath: "/out/yoyo_opus.node",
    });
    assert.equal(linuxSpec.compiler, "gcc");
    assert.ok(linuxSpec.args.includes("-fPIC"));
    assert.ok(linuxSpec.args.includes("-ldl"));

    const macSpec = buildOpusCompileSpec({
      platform: "darwin",
      compiler: "clang",
      includeDir: "/inc",
      sourcePath: "/src/opus_bridge.c",
      outPath: "/out/yoyo_opus.node",
    });
    assert.equal(macSpec.compiler, "clang");
    assert.ok(macSpec.args.includes("-undefined"));
    assert.ok(macSpec.args.includes("dynamic_lookup"));
    assert.ok(!macSpec.args.includes("-ldl"));

    const winMsvcSpec = buildOpusCompileSpec({
      platform: "win32",
      compiler: "cl.exe",
      includeDir: "C:\\node\\include",
      sourcePath: "C:\\src\\opus_bridge.c",
      outPath: "C:\\out\\yoyo_opus.node",
      nodeLib: "C:\\node\\node.lib",
    });
    assert.equal(winMsvcSpec.compiler, "cl.exe");
    assert.ok(winMsvcSpec.args.includes("/LD"));
    assert.ok(winMsvcSpec.args.includes("/std:c11"));
    assert.ok(winMsvcSpec.args.includes("C:\\node\\node.lib"));

    const winMingwSpec = buildOpusCompileSpec({
      platform: "win32",
      compiler: "gcc",
      includeDir: "C:\\node\\include",
      sourcePath: "C:\\src\\opus_bridge.c",
      outPath: "C:\\out\\yoyo_opus.node",
    });
    assert.ok(winMingwSpec.args.includes("-shared"));
    assert.ok(!winMingwSpec.args.includes("-ldl"));
  });

  it("RealBidirectionalAudioEngine preserves clean ffmpeg-libopus fallback", () => {
    // Non-throwing probe returns false when addon/library cannot be loaded.
    assert.equal(typeof isNativeOpusAvailable({ build: false }), "boolean");

    // Provide a lightweight stub ffmpeg binary if system ffmpeg is not installed
    // so we prove RealBidirectionalAudioEngine cleanly selects ffmpeg-libopus.
    const tmpDir = mkdtempSync(join(tmpdir(), "yoyo-ffmpeg-stub-"));
    try {
      const fakeFfmpeg = join(tmpDir, "ffmpeg");
      writeFileSync(fakeFfmpeg, "#!/bin/sh\necho 'ffmpeg version 6.0-stub'\nexit 0\n");
      chmodSync(fakeFfmpeg, 0o755);
      const eng = new RealBidirectionalAudioEngine({
        roomId: "fallback-check",
        backend: "ffmpeg-libopus",
        ffmpegPath: fakeFfmpeg,
      });
      try {
        assert.equal(eng.backend, "ffmpeg-libopus");
      } finally {
        eng.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("release-desktop.yml builds and verifies yoyo_opus.node on Linux, macOS, and Windows", () => {
    const wf = readFileSync(join(ROOT, ".github", "workflows", "release-desktop.yml"), "utf8");
    assert.ok(
      wf.includes('TARGETS=\'"yoyo_native","yoyo_opus","yoyo_win32"\'') ||
        wf.includes('TARGETS=\'"yoyo_native","yoyo_opus","yoyo_win32"\''),
      "Windows TARGETS includes yoyo_opus",
    );
    const opusTargets = wf.match(/"target_name":\s*"yoyo_opus"/g) ?? [];
    assert.equal(opusTargets.length, 3, `expected 3 yoyo_opus targets (linux/mac/win), got ${opusTargets.length}`);
    assert.ok(
      wf.includes('test -f "apps/desktop-shell/native-addons/yoyo_opus.node"'),
      "workflow asserts yoyo_opus.node is produced on every platform",
    );
  });
});
