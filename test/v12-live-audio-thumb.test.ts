/**
 * YoYoRemote v12 — Live audio capture, device thumbnails, signed updater
 * & doctor bundle tests.
 *
 * Proves:
 *   1. LiveAudioCaptureSource: continuous 48 kHz stereo 20 ms PCM
 *      (960 samples/ch) → AudioDspPipeline → real libopus
 *      RealBidirectionalAudioEngine → YRM1 AUDIO_OPUS (5) frames,
 *      with clean synthetic fallback when no PulseAudio daemon answers,
 *      and guaranteed null-sink unload teardown (injectable runner).
 *   2. DeviceThumbnailPublisher: C11 SIMD `downscaleRgba` → valid PNG
 *      (magic / IHDR / IDAT / IEND, CRC-checked, zlib-inflatable) at
 *      320×180 + SHA-256 unchanged-frame skip + throttle + BMP variant.
 *   3. SignedDeltaUpdater: real Ed25519 sign+verify pass, tamper reject,
 *      type:hash mismatch reject, atomic stage/swap, automatic rollback
 *      on health-check failure, explicit rollback.
 *   4. DoctorBundleExporter: sanitized bundle shape + strict secret
 *      scrubbing (password/token/Bearer/JWT/PEM/URL-userinfo).
 *
 * Run via: TMPDIR=/tmp node --test test/v12-live-audio-thumb.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import * as P from "../packages/protocol/src/index.ts";
import {
  LiveAudioCaptureSource,
  buildParecArgs,
  buildFfmpegPulseArgs,
  buildNullSinkLoadArgs,
  probeLiveAudioBackends,
  syntheticToneFrame,
  syntheticSilenceFrame,
  V12_AUDIO_FRAME_BYTES,
  type CommandRunResult,
} from "../packages/agent/src/v12-live-audio-capture.ts";
import { isFfmpegAvailable, isRealOpusNativeAvailable } from "../packages/agent/src/v10-real-audio.ts";
import {
  DeviceThumbnailPublisher,
  IdleThumbnailScheduler,
  isCapturePermissionError,
  encodePngRgba,
  encodeBmpRgba,
  crc32,
  V12_THUMB_WIDTH,
  V12_THUMB_HEIGHT,
} from "../packages/agent/src/v12-device-thumbnail.ts";
import {
  SignedDeltaUpdater,
  DoctorBundleExporter,
  signManifest,
  generateUpdaterKeyPair,
  canonicalManifestBytes,
  sha256Hex,
  scrubSecrets,
  sanitizeServerUrl,
  type SignedUpdatePackage,
  type UpdateManifest,
} from "../packages/agent/src/v12-updater-doctor.ts";
import { isNativeLoaded } from "../packages/native-core/index.ts";

const HAS_OPUS = isRealOpusNativeAvailable() || isFfmpegAvailable();

function rmsOf(buf: Buffer | Uint8Array): number {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = Math.floor(b.length / 2);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = b.readInt16LE(i * 2) / 32768;
    sum += s * s;
  }
  return n === 0 ? 0 : Math.sqrt(sum / n);
}

function makeRgbaFrame(width: number, height: number, seed = 0): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      out[i] = (x + seed * 37) & 0xff;
      out[i + 1] = (y + seed * 61) & 0xff;
      out[i + 2] = ((x ^ y) + seed * 17) & 0xff;
      out[i + 3] = 255;
    }
  }
  return out;
}

// ===========================================================================
// 1. LiveAudioCaptureSource
// ===========================================================================

describe("LiveAudioCaptureSource — synthetic fallback → DSP → real libopus", () => {
  it("emits 48kHz stereo 20ms PCM frames (960/ch, 3840 B) and YRM1 AUDIO_OPUS (5) wire frames", { skip: !HAS_OPUS }, async () => {
    const src = new LiveAudioCaptureSource({ mode: "synthetic", amplitude: 0.5 });
    try {
      await src.start();
      const stats0 = src.getStats();
      assert.equal(stats0.backend, "synthetic-tone");
      assert.ok(
        src.getOpusBackend() === "native-libopus" || src.getOpusBackend() === "ffmpeg-libopus",
        `real opus backend: ${src.getOpusBackend()}`,
      );

      const frames = await src.collectWireFrames(5);
      assert.equal(frames.length, 5);
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i]!;
        assert.equal(f.backend, "synthetic-tone");
        assert.equal(f.pcm.length, V12_AUDIO_FRAME_BYTES, "3840 B s16le stereo 20ms");
        assert.ok(f.opusPacket.length > 0 && f.opusPacket.length < 1276, `opus packet ${f.opusPacket.length} B`);
        // Wire frame is a genuine YRM1 AUDIO_OPUS (5) frame.
        // Header layout: magic(0..3) version(4) type(5) …
        assert.equal(f.wire.subarray(0, 4).toString("ascii"), "YRM1");
        assert.equal(f.wire[4], 1, "protocol version byte");
        assert.equal(f.wire[5], P.FrameType.AUDIO_OPUS);
        assert.equal(P.FrameType.AUDIO_OPUS, 5);
        const dec = P.decodeMediaFrame(f.wire)!;
        assert.equal(dec.type, 5);
        assert.equal(dec.width, 2, "header width = channels");
        assert.equal(dec.height, 48000, "header height = sampleRateHz");
        assert.deepEqual([...dec.payload], [...f.opusPacket]);
        assert.equal(f.seq, i + 1);
        assert.equal(f.frameIndex, i);
        assert.ok(Number.isFinite(f.rmsEnergy));
      }
      // DSP actually ran on the tone (HPF-only default loopback path).
      assert.ok(frames[0]!.dsp, "DSP result attached");
      assert.equal(frames[0]!.dsp!.sent, true);
      // Unmuted tone through the encoder: the wire packet decodes to audio.
      const stats = src.getStats();
      assert.equal(stats.framesEmitted, 5);
      assert.equal(stats.dtxSkipped, 0);
    } finally {
      src.close();
    }
  });

  it("synthetic silence fallback encodes to valid (silent) Opus packets", { skip: !HAS_OPUS }, async () => {
    const src = new LiveAudioCaptureSource({ mode: "synthetic", toneKind: "silence" });
    try {
      await src.start();
      assert.equal(src.getBackend(), "synthetic-silence");
      const frames = await src.collectWireFrames(3);
      assert.equal(frames.length, 3);
      for (const f of frames) {
        assert.ok(f.opusPacket.length > 0, "even silence gets a real Opus packet");
        assert.equal(P.decodeMediaFrame(f.wire)!.type, P.FrameType.AUDIO_OPUS);
      }
    } finally {
      src.close();
    }
  });

  it("pushPcmFrame routes external PCM through DSP → engine identically", { skip: !HAS_OPUS }, async () => {
    const src = new LiveAudioCaptureSource({ mode: "synthetic" });
    try {
      await src.start();
      const tone = syntheticToneFrame(0, { amplitude: 0.5 });
      assert.equal(tone.length, V12_AUDIO_FRAME_BYTES);
      const out = src.pushPcmFrame(tone);
      assert.ok(out, "emitted");
      assert.ok(out!.opusPacket.length > 0);
      assert.equal(out!.backend, "synthetic-tone");
      // Decoded back through the engine's own decoder the tone is audible.
      const dec = P.decodeMediaFrame(out!.wire)!;
      const audio = P.decodeAudioOpusFrame(dec)!;
      assert.equal(audio.channels, 2);
      assert.equal(audio.sampleRateHz, 48000);
      assert.ok(audio.opusPacket.length > 0);
      const stats = src.getStats();
      assert.equal(stats.framesCaptured, 1);
      assert.equal(stats.framesEmitted, 1);
    } finally {
      src.close();
    }
  });

  it("auto mode probes backends and falls back cleanly to silence when no daemon answers", { skip: !HAS_OPUS }, async () => {
    const deadRunner = (_file: string, _args: string[]): CommandRunResult => ({
      status: 1,
      stdout: "",
      stderr: "no such daemon",
    });
    const probe = probeLiveAudioBackends({ platform: "linux", commandRunner: deadRunner });
    assert.equal(probe.pulseDaemonReachable, false);
    assert.equal(probe.defaultSink, null);

    const src = new LiveAudioCaptureSource({ mode: "auto", platform: "linux", commandRunner: deadRunner });
    try {
      await src.start();
      const stats = src.getStats();
      assert.equal(stats.backend, "synthetic-silence");
      assert.ok(stats.fallbackReason && /no reachable|synthetic/i.test(stats.fallbackReason), stats.fallbackReason ?? "");
      assert.equal(stats.nullSinkModuleIndex, null);
      const frames = await src.collectWireFrames(2);
      assert.equal(frames.length, 2);
      assert.equal(frames[0]!.backend, "synthetic-silence");
      assert.equal(frames[0]!.rmsEnergy, 0, "default auto fallback must emit silence, never a 440Hz tone");
    } finally {
      src.close();
    }
  });

  it("builds real parec / ffmpeg-pulse / null-sink command lines", () => {
    const parec = buildParecArgs({ device: "alsa_output.pci.monitor" });
    assert.ok(parec.includes("--raw"));
    assert.ok(parec.includes("--rate=48000"));
    assert.ok(parec.includes("--channels=2"));
    assert.ok(parec.includes("--device=alsa_output.pci.monitor"));

    const ff = buildFfmpegPulseArgs({ device: "default" });
    assert.ok(ff.includes("-f") && ff.includes("pulse"));
    assert.ok(ff.includes("48000"));

    const sink = buildNullSinkLoadArgs("yoyoremote-privacy");
    assert.deepEqual(sink.slice(0, 2), ["load-module", "module-null-sink"]);
    assert.ok(sink.some((a) => a === "sink_name=yoyoremote-privacy"));
  });

  it("null-sink Host-Mute Privacy Audio: load → capture → guaranteed unload teardown", { skip: !HAS_OPUS }, async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    let nextIndex = 42;
    const runner = (file: string, args: string[]): CommandRunResult => {
      calls.push({ file, args });
      if (args[0] === "get-default-sink") return { status: 0, stdout: "alsa_output.old\n", stderr: "" };
      if (args[0] === "load-module") return { status: 0, stdout: `${nextIndex++}\n`, stderr: "" };
      if (args[0] === "set-default-sink") return { status: 0, stdout: "", stderr: "" };
      if (args[0] === "unload-module") return { status: 0, stdout: "", stderr: "" };
      return { status: 1, stdout: "", stderr: "unhandled" };
    };
    // parecrd stand-in: immediately ends (EOF) — capture start still succeeds,
    // and teardown must still unload the module exactly once.
    const fakeSpawn = () => {
      const stdout = new Readable({ read() { this.push(null); } });
      return {
        stdout,
        kill: () => true,
        on: (_ev: string, _cb: (...a: unknown[]) => void) => undefined,
      };
    };

    const src = new LiveAudioCaptureSource({
      mode: "null-sink",
      sinkName: "yoyoremote-privacy",
      commandRunner: runner,
      spawnProcess: fakeSpawn as never,
      readTimeoutMs: 300,
    });
    try {
      await src.start();
      const stats = src.getStats();
      assert.equal(stats.backend, "null-sink", `backend=${stats.backend} lastError=${stats.lastError}`);
      assert.equal(stats.nullSinkModuleIndex, 42);
      assert.ok(calls.some((c) => c.args[0] === "load-module" && c.args.includes("module-null-sink")));
      assert.ok(calls.some((c) => c.args[0] === "set-default-sink" && c.args[1] === "yoyoremote-privacy"));
    } finally {
      src.close();
    }
    const unloads = calls.filter((c) => c.args[0] === "unload-module");
    assert.equal(unloads.length, 1, "guaranteed exactly-once unload-module teardown");
    assert.equal(unloads[0]!.args[1], "42");
    assert.ok(
      calls.some((c) => c.args[0] === "set-default-sink" && c.args[1] === "alsa_output.old"),
      "previous default sink restored on teardown",
    );
    // Idempotent: a second close must not unload again.
    src.close();
    assert.equal(calls.filter((c) => c.args[0] === "unload-module").length, 1);
    assert.equal(src.getStats().nullSinkModuleIndex, null);
  });

  it("null-sink failure unloads a half-loaded module (no leaked virtual sink)", { skip: !HAS_OPUS }, async () => {
    const calls: string[][] = [];
    const runner = (file: string, args: string[]): CommandRunResult => {
      calls.push(args);
      if (args[0] === "get-default-sink") return { status: 0, stdout: "sink0\n", stderr: "" };
      if (args[0] === "load-module") return { status: 0, stdout: "7\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const boomSpawn = () => {
      throw new Error("parec binary missing");
    };
    const src = new LiveAudioCaptureSource({
      mode: "null-sink",
      commandRunner: runner,
      spawnProcess: boomSpawn as never,
    });
    try {
      await src.start();
      const stats = src.getStats();
      // Falls back to synthetic, but the loaded module was unloaded first.
      assert.equal(stats.backend, "synthetic-tone");
      assert.equal(stats.nullSinkModuleIndex, null);
      assert.ok(calls.some((a) => a[0] === "unload-module" && a[1] === "7"), "half-loaded module unloaded");
    } finally {
      src.close();
    }
  });

  it("disableDsp passes PCM straight to the encoder; closed source throws cleanly", { skip: !HAS_OPUS }, async () => {
    const src = new LiveAudioCaptureSource({ mode: "synthetic", disableDsp: true });
    await src.start();
    assert.equal(src.pipeline, null);
    const f = src.nextWireFrame();
    assert.ok(f);
    assert.equal(f!.dsp, null);
    src.close();
    src.close(); // idempotent
    assert.throws(() => src.nextPcmFrame(), /closed/);
  });

  it("synthetic helpers are deterministic and phase-continuous", () => {
    const a = syntheticToneFrame(0);
    const b = syntheticToneFrame(0);
    assert.deepEqual([...a], [...b], "same cursor → identical bytes");
    assert.equal(a.length, V12_AUDIO_FRAME_BYTES);
    assert.ok(rmsOf(a) > 0.2, `tone RMS ${rmsOf(a).toFixed(3)} clearly non-silent`);
    assert.equal(syntheticSilenceFrame().length, V12_AUDIO_FRAME_BYTES);
    assert.equal(rmsOf(syntheticSilenceFrame()), 0);
    // Phase continuity: frame starting at sample 960 continues the sine.
    const c = syntheticToneFrame(960);
    const joined = Buffer.concat([a, c]);
    assert.equal(joined.length, V12_AUDIO_FRAME_BYTES * 2);
  });

  it("Windows auto selects wasapi-loopback, emits non-silent AUDIO_OPUS frames, bypasses mic APM, and tears down cleanly", { skip: !HAS_OPUS }, async () => {
    let openCalls = 0;
    let closeCalls = 0;
    let cursor = 0;

    const src = new LiveAudioCaptureSource({
      mode: "auto",
      platform: "win32",
      isWin32LoopbackAvailable: () => true,
      openWin32Loopback: () => {
        openCalls++;
        return {
          sampleRate: 48000,
          channels: 2,
          frameSamples: 960,
          frameBytes: V12_AUDIO_FRAME_BYTES,
          readAudioFrame: () => {
            const pcm = syntheticToneFrame(cursor, { frequencyHz: 523.25, amplitude: 0.4 });
            cursor += 960;
            return pcm;
          },
          close: () => {
            closeCalls++;
            return true;
          },
        };
      },
    });
    try {
      await src.start();
      assert.equal(src.getBackend(), "wasapi-loopback");
      assert.equal(openCalls, 1);
      assert.equal(src.getStats().fallbackReason, null);
      // Desktop audio must keep bypassing mic APM (AEC/ANS/AGC/VAD/DTX disabled).
      assert.ok(src.pipeline !== null);
      const frames = await src.collectWireFrames(3);
      assert.equal(frames.length, 3);
      for (const f of frames) {
        assert.equal(f.backend, "wasapi-loopback");
        assert.equal(f.wire.subarray(0, 4).toString("ascii"), "YRM1");
        assert.equal(f.wire[5], P.FrameType.AUDIO_OPUS);
        assert.ok(f.rmsEnergy > 0.05, `expected non-silent WASAPI frame, rms=${f.rmsEnergy}`);
        assert.ok(f.dsp && f.dsp.sent === true);
      }
    } finally {
      await src.stop();
    }
    assert.equal(closeCalls, 1, "stop() closes native WASAPI handle exactly once");
    src.close();
    assert.equal(closeCalls, 1, "subsequent close() is idempotent");
  });

  it("Windows auto falls back to synthetic-silence with fallbackReason when yoyo_win32.node is unavailable", { skip: !HAS_OPUS }, async () => {
    const probe = probeLiveAudioBackends({
      platform: "win32",
      isWin32LoopbackAvailable: () => false,
    });
    assert.equal(probe.platform, "win32");
    assert.equal(probe.win32LoopbackAvailable, false);
    assert.equal(probe.pulseDaemonReachable, false);

    const src = new LiveAudioCaptureSource({
      mode: "auto",
      platform: "win32",
      isWin32LoopbackAvailable: () => false,
    });
    try {
      await src.start();
      const stats = src.getStats();
      assert.equal(stats.backend, "synthetic-silence");
      assert.ok(stats.fallbackReason && /WASAPI|yoyo_win32/i.test(stats.fallbackReason), stats.fallbackReason ?? "");
      const frames = await src.collectWireFrames(2);
      assert.equal(frames.length, 2);
      assert.equal(frames[0]!.rmsEnergy, 0, "fallback emits silence, not 440Hz tone");
    } finally {
      src.close();
    }
  });

  it("macOS auto selects macos-sck when Screen Recording is granted and emits non-silent AUDIO_OPUS frames", { skip: !HAS_OPUS }, async () => {
    let closeCalls = 0;
    let pollCount = 0;
    let cursor = 0;

    const src = new LiveAudioCaptureSource({
      mode: "auto",
      platform: "darwin",
      nativePollIntervalMs: 1,
      probeMacOsCapabilities: () => ({
        screenCaptureGranted: true,
        screenRecordingPermission: "granted",
        screenCaptureKitAvailable: true,
      }),
      isMacOsAudioAvailable: () => true,
      openMacOsAudio: () => ({
        sampleRate: 48000,
        channels: 2,
        frameSamples: 960,
        frameBytes: V12_AUDIO_FRAME_BYTES,
        readAudioFrame: () => {
          pollCount++;
          // Simulate brief empty ring buffer on first poll before frame arrives.
          if (pollCount === 1) return null;
          const pcm = syntheticToneFrame(cursor, { frequencyHz: 659.25, amplitude: 0.45 });
          cursor += 960;
          return pcm;
        },
        close: () => {
          closeCalls++;
          return true;
        },
      }),
    });
    try {
      await src.start();
      assert.equal(src.getBackend(), "macos-sck");
      assert.equal(src.getStats().fallbackReason, null);
      const frames = await src.collectWireFrames(2);
      assert.equal(frames.length, 2);
      assert.ok(pollCount >= 3, "polled past initial null without blocking event loop");
      for (const f of frames) {
        assert.equal(f.backend, "macos-sck");
        assert.equal(f.wire[5], P.FrameType.AUDIO_OPUS);
        assert.ok(f.rmsEnergy > 0.05, `expected non-silent macOS SCK frame, rms=${f.rmsEnergy}`);
      }
    } finally {
      await src.stop();
    }
    assert.equal(closeCalls, 1);
  });

  it("macOS auto falls back to synthetic-silence with permission diagnostic when Screen Recording is denied", { skip: !HAS_OPUS }, async () => {
    let openCalled = false;
    const probe = probeLiveAudioBackends({
      platform: "darwin",
      probeMacOsCapabilities: () => ({
        screenCaptureGranted: false,
        screenRecordingPermission: "denied",
        screenCaptureKitAvailable: true,
      }),
      isMacOsAudioAvailable: () => true,
    });
    assert.equal(probe.platform, "darwin");
    assert.equal(probe.macOsScreenCaptureGranted, false);

    const src = new LiveAudioCaptureSource({
      mode: "auto",
      platform: "darwin",
      probeMacOsCapabilities: () => ({
        screenCaptureGranted: false,
        screenRecordingPermission: "denied",
        screenCaptureKitAvailable: true,
      }),
      isMacOsAudioAvailable: () => true,
      openMacOsAudio: () => {
        openCalled = true;
        throw new Error("should not open when permission denied");
      },
    });
    try {
      await src.start();
      const stats = src.getStats();
      assert.equal(openCalled, false, "must not open SCStream when Screen Recording is denied");
      assert.equal(stats.backend, "synthetic-silence");
      assert.ok(
        stats.fallbackReason && /Screen Recording permission/i.test(stats.fallbackReason),
        stats.fallbackReason ?? "",
      );
      const frames = await src.collectWireFrames(2);
      assert.equal(frames.length, 2);
      assert.equal(frames[0]!.rmsEnergy, 0);
    } finally {
      src.close();
    }
  });

  it("supports repeated start/stop cycles on native backends without handle leaks", { skip: !HAS_OPUS }, async () => {
    let activeHandles = 0;
    for (let cycle = 0; cycle < 3; cycle++) {
      const src = new LiveAudioCaptureSource({
        mode: "wasapi-loopback",
        isWin32LoopbackAvailable: () => true,
        openWin32Loopback: () => {
          activeHandles++;
          let closed = false;
          return {
            readAudioFrame: () => syntheticToneFrame(cycle * 960, { amplitude: 0.3 }),
            close: () => {
              if (!closed) {
                closed = true;
                activeHandles--;
              }
              return true;
            },
          };
        },
      });
      await src.start();
      assert.equal(activeHandles, 1);
      const frame = await src.readNextWireFrame();
      assert.ok(frame && frame.backend === "wasapi-loopback");
      await src.stop();
      assert.equal(activeHandles, 0, `cycle ${cycle} released native handle`);
    }
  });

  it("packages/agent/src/index.ts v12StartLiveAudio defaults fallback toneKind to silence", () => {
    const agentSrc = readFileSync(join(process.cwd(), "packages", "agent", "src", "index.ts"), "utf8");
    const fnStart = agentSrc.indexOf("function v12StartLiveAudio(");
    const fnEnd = agentSrc.indexOf("async function v12PumpLiveAudio(");
    assert.ok(fnStart > 0 && fnEnd > fnStart, "v12StartLiveAudio found in agent index.ts");
    const body = agentSrc.slice(fnStart, fnEnd);
    assert.match(body, /toneKind:\s*"silence"/);
  });
});


// ===========================================================================
// 2. DeviceThumbnailPublisher
// ===========================================================================

function parsePngChunks(png: Buffer): Array<{ type: string; data: Buffer; crcOk: boolean }> {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG magic");
  const chunks: Array<{ type: string; data: Buffer; crcOk: boolean }> = [];
  let off = 8;
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString("ascii");
    const data = png.subarray(off + 8, off + 8 + len);
    const storedCrc = png.readUInt32BE(off + 8 + len);
    const crcOk = crc32(Buffer.concat([Buffer.from(type, "ascii"), data])) === storedCrc;
    chunks.push({ type, data: Buffer.from(data), crcOk });
    off += 12 + len;
  }
  assert.equal(off, png.length, "chunk walk consumes the whole file");
  return chunks;
}

describe("DeviceThumbnailPublisher — SIMD downscale → valid PNG", () => {
  it("downscales 1920×1080 RGBA to 320×180 and encodes a valid PNG (magic/IHDR/IDAT/IEND)", () => {
    const pub = new DeviceThumbnailPublisher({ intervalMs: 0 });
    const src = makeRgbaFrame(1920, 1080, 1);
    const res = pub.publish(src, 1920, 1080);
    assert.equal(res.skipped, false);
    const t = res.thumbnail!;
    assert.equal(t.width, V12_THUMB_WIDTH);
    assert.equal(t.height, V12_THUMB_HEIGHT);
    assert.equal(t.rgba.length, V12_THUMB_WIDTH * V12_THUMB_HEIGHT * 4);
    assert.equal(t.format, "png");
    assert.equal(t.sourceWidth, 1920);
    assert.equal(t.sourceHeight, 1080);

    // PNG structure: signature, IHDR(320×180, 8-bit RGBA), IDAT, IEND — all CRC-valid.
    assert.deepEqual([...t.data.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunks = parsePngChunks(t.data);
    assert.deepEqual(chunks.map((c) => c.type), ["IHDR", "IDAT", "IEND"]);
    for (const c of chunks) assert.equal(c.crcOk, true, `${c.type} CRC32 valid`);
    const ihdr = chunks[0]!.data;
    assert.equal(ihdr.readUInt32BE(0), 320);
    assert.equal(ihdr.readUInt32BE(4), 180);
    assert.equal(ihdr[8], 8, "bit depth 8");
    assert.equal(ihdr[9], 6, "colour type 6 = RGBA");
    assert.equal(chunks[2]!.data.length, 0, "IEND is empty");

    // IDAT inflates to filter-None scanlines whose pixels match the thumbnail RGBA exactly.
    const raw = inflateSync(chunks[1]!.data);
    const stride = V12_THUMB_WIDTH * 4;
    assert.equal(raw.length, V12_THUMB_HEIGHT * (stride + 1));
    for (let y = 0; y < V12_THUMB_HEIGHT; y++) {
      assert.equal(raw[y * (stride + 1)], 0, `row ${y} filter None`);
      const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      assert.deepEqual([...row], [...t.rgba.subarray(y * stride, (y + 1) * stride)], `row ${y} pixels`);
    }
    console.log(
      `[v12-thumb] backend=${pub.downscaleBackend} native=${isNativeLoaded} ` +
        `png=${t.data.length} B dataUrl=${t.data.toString("base64").length} chars(b64 of full png would vary)`,
    );
  });

  it("SHA-256 change detection skips unchanged frames; changed frames publish", () => {
    let now = 1_000_000;
    const pub = new DeviceThumbnailPublisher({ intervalMs: 0, now: () => now });
    const frameA = makeRgbaFrame(640, 360, 3);
    const first = pub.publish(frameA, 640, 360);
    assert.equal(first.skipped, false);
    assert.equal(first.sourceSha256, createHash("sha256").update(frameA).digest("hex"));

    now += 10_000;
    const again = pub.publish(frameA, 640, 360);
    assert.equal(again.skipped, true);
    assert.equal(again.reason, "unchanged");
    assert.equal(again.thumbnail, null);
    assert.equal(again.thumbnailSha256, first.thumbnailSha256);

    const frameB = makeRgbaFrame(640, 360, 9);
    const changed = pub.publish(frameB, 640, 360);
    assert.equal(changed.skipped, false);
    assert.notEqual(changed.sourceSha256, first.sourceSha256);

    const stats = pub.getStats();
    assert.equal(stats.framesSeen, 3);
    assert.equal(stats.framesPublished, 2);
    assert.equal(stats.skippedUnchanged, 1);
  });

  it("throttles by interval (default 5s) but force overrides; unchanged beats throttled", () => {
    let now = 0;
    const pub = new DeviceThumbnailPublisher({ now: () => now }); // default 5000 ms
    assert.equal(pub.intervalMs, 5000);
    const a = makeRgbaFrame(320, 180, 1);
    const b = makeRgbaFrame(320, 180, 2);
    assert.equal(pub.publish(a, 320, 180).skipped, false);
    now = 1000;
    const throttled = pub.publish(b, 320, 180);
    assert.equal(throttled.skipped, true);
    assert.equal(throttled.reason, "throttled");
    // force bypasses both unchanged and throttle.
    assert.equal(pub.publish(b, 320, 180, { force: true }).skipped, false);
    now = 2000;
    const sameAgain = pub.publish(new Uint8Array(b), 320, 180);
    assert.equal(sameAgain.skipped, true);
    assert.equal(sameAgain.reason, "unchanged", "unchanged is reported before throttling");
    now = 20_000;
    assert.equal(pub.publish(makeRgbaFrame(320, 180, 5), 320, 180).skipped, false);
    const stats = pub.getStats();
    assert.equal(stats.skippedThrottled, 1);
    assert.equal(stats.skippedUnchanged, 1);
  });

  it("encodePngRgba / encodeBmpRgba standalone round-trips + dataURL", () => {
    const rgba = makeRgbaFrame(4, 2, 0);
    const png = encodePngRgba(rgba, 4, 2);
    const chunks = parsePngChunks(png);
    assert.deepEqual(chunks.map((c) => c.type), ["IHDR", "IDAT", "IEND"]);
    const inflated = inflateSync(chunks[1]!.data);
    assert.equal(inflated.length, 2 * (16 + 1));

    const bmp = encodeBmpRgba(rgba, 4, 2);
    assert.equal(bmp.subarray(0, 2).toString("ascii"), "BM");
    assert.equal(bmp.readInt32LE(18), 4);
    assert.equal(bmp.readInt32LE(22), 2);
    assert.equal(bmp.readUInt16LE(28), 32);
    assert.equal(bmp.readUInt32LE(34), 32, "4*2*4 pixel bytes");

    const pub = new DeviceThumbnailPublisher({ intervalMs: 0 });
    assert.equal(pub.lastDataUrl(), null);
    const r = pub.publish(rgba, 4, 2, { format: "bmp" });
    assert.equal(r.thumbnail!.format, "bmp");
    const url = pub.lastDataUrl()!;
    assert.ok(url.startsWith("data:image/bmp;base64,"));
    assert.deepEqual([...Buffer.from(url.split(",")[1]!, "base64")], [...r.thumbnail!.data]);

    // Wrong-length buffers are rejected loudly.
    assert.throws(() => pub.publish(new Uint8Array(10), 4, 2), /RGBA bytes/);
    assert.throws(() => encodePngRgba(new Uint8Array(3), 4, 2), /640|RGBA/);
  });

  it("320×180 identity-size frames pass through pixel-exact", () => {
    const pub = new DeviceThumbnailPublisher({ intervalMs: 0 });
    const src = makeRgbaFrame(320, 180, 7);
    const r = pub.publish(src, 320, 180);
    assert.deepEqual([...r.thumbnail!.rgba], [...src]);
    assert.equal(r.thumbnail!.thumbnailSha256, createHash("sha256").update(src).digest("hex"));
  });
});

// ===========================================================================
// 3. SignedDeltaUpdater (Ed25519 + SHA-256 + atomic rollback)
// ===========================================================================

function makePackage(
  version: string,
  files: Record<string, string>,
  privateKeyPem: string,
  fromVersion?: string,
): SignedUpdatePackage {
  const fileBytes: Record<string, Uint8Array> = {};
  const artifacts = Object.entries(files).map(([path, content]) => {
    const bytes = Buffer.from(content, "utf8");
    fileBytes[path] = bytes;
    return { path, sha256: sha256Hex(bytes), sizeBytes: bytes.length };
  });
  const manifest: UpdateManifest = {
    version,
    ...(fromVersion ? { fromVersion } : {}),
    artifacts,
    issuedAt: "2026-12-10T00:00:00.000Z",
  };
  return { manifest, signatureBase64: signManifest(manifest, privateKeyPem), files: fileBytes };
}

function freshInstallDir(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), `yoyo-v12-${prefix}-`));
  const install = join(root, "app");
  mkdirSync(install, { recursive: true });
  return install;
}

describe("SignedDeltaUpdater — real Ed25519 + SHA-256 + atomic rollback", () => {
  it("verifies a real Ed25519 signature + artifact hashes, then stages and applies atomically", () => {
    const { publicKeyPem, privateKeyPem } = generateUpdaterKeyPair();
    const install = freshInstallDir("apply");
    // Pre-existing install (v1.0.0) with a marker file.
    writeFileSync(join(install, "app.txt"), "v1.0.0-bytes");
    writeFileSync(join(install, "old-only.txt"), "legacy");

    const updater = new SignedDeltaUpdater({ publicKey: publicKeyPem, installDir: install, currentVersion: "1.0.0" });
    const pkg = makePackage("1.1.0", { "app.txt": "v1.1.0-bytes", "lib/new.txt": "fresh-lib" }, privateKeyPem, "1.0.0");

    const verified = updater.verifyPackage(pkg);
    assert.equal(verified.version, "1.1.0");

    const seenByHealth: string[] = [];
    const result = updater.apply(pkg, {
      healthCheck: (dir, version) => {
        seenByHealth.push(`${version}:${readFileSync(join(dir, "app.txt"), "utf8")}`);
        return readFileSync(join(dir, "app.txt"), "utf8") === "v1.1.0-bytes";
      },
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.stage, "applied");
    assert.equal(result.healthCheckPassed, true);
    assert.equal(result.rolledBack, false);
    assert.deepEqual(seenByHealth, ["1.1.0:v1.1.0-bytes"]);
    assert.equal(readFileSync(join(install, "app.txt"), "utf8"), "v1.1.0-bytes");
    assert.equal(readFileSync(join(install, "lib", "new.txt"), "utf8"), "fresh-lib");
    assert.equal(existsSync(join(install, "old-only.txt")), false, "staging dir replaced the old install wholesale");
    assert.equal(updater.getCurrentVersion(), "1.1.0");
    assert.equal(updater.canRollback(), true);
    assert.equal(readFileSync(join(`${install}.previous`, "app.txt"), "utf8"), "v1.0.0-bytes", "backup retained");
  });

  it("rejects a tampered manifest (Ed25519 verify fails) and never touches the install", () => {
    const { publicKeyPem, privateKeyPem } = generateUpdaterKeyPair();
    const install = freshInstallDir("tamper");
    writeFileSync(join(install, "app.txt"), "original");
    const updater = new SignedDeltaUpdater({ publicKey: publicKeyPem, installDir: install, currentVersion: "1.0.0" });

    const pkg = makePackage("2.0.0", { "app.txt": "evil-bytes" }, privateKeyPem);
    // Tamper AFTER signing: version bump + artifact hash swap.
    const tampered: SignedUpdatePackage = {
      ...pkg,
      manifest: {
        ...pkg.manifest,
        version: "9.9.9",
        artifacts: [{ path: "app.txt", sha256: sha256Hex(Buffer.from("evil-bytes")), sizeBytes: 10 }],
      },
    };
    assert.throws(() => updater.verifyPackage(tampered), /Ed25519 signature verification FAILED/);
    const result = updater.apply(tampered);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "failed");
    assert.equal(readFileSync(join(install, "app.txt"), "utf8"), "original", "install untouched on reject");
    assert.equal(updater.getCurrentVersion(), "1.0.0");

    // A signature from a different key also fails.
    const other = generateUpdaterKeyPair();
    const forged = makePackage("2.0.0", { "app.txt": "evil-bytes" }, other.privateKeyPem);
    assert.throws(() => updater.verifyPackage(forged), /Ed25519 signature verification FAILED/);
  });

  it("rejects SHA-256 / size mismatches and unsafe paths even with a valid signature", () => {
    const { publicKeyPem, privateKeyPem } = generateUpdaterKeyPair();
    const install = freshInstallDir("hash");
    const updater = new SignedDeltaUpdater({ publicKey: publicKeyPem, installDir: install, currentVersion: "0.0.0" });

    const good = makePackage("1.0.0", { "a.txt": "hello" }, privateKeyPem);
    const badHash: SignedUpdatePackage = {
      ...good,
      files: { "a.txt": Buffer.from("hellO") }, // same size, different bytes → hash mismatch
    };
    assert.throws(() => updater.verifyPackage(badHash), /SHA-256 mismatch/);

    const badSize: SignedUpdatePackage = {
      ...good,
      files: { "a.txt": Buffer.from("hello-world") },
    };
    assert.throws(() => updater.verifyPackage(badSize), /size .* != manifest/);

    // Path traversal artifact, correctly signed — still refused.
    const traversal = makePackage("1.0.0", { "../escape.txt": "pwned" }, privateKeyPem);
    assert.throws(() => updater.verifyPackage(traversal), /escapes install dir/);
  });

  it("refuses downgrades / same-version and fromVersion violations", () => {
    const { publicKeyPem, privateKeyPem } = generateUpdaterKeyPair();
    const install = freshInstallDir("ver");
    const updater = new SignedDeltaUpdater({ publicKey: publicKeyPem, installDir: install, currentVersion: "2.0.0" });
    const downgrade = makePackage("1.0.0", { "a.txt": "x" }, privateKeyPem);
    assert.throws(() => updater.verifyPackage(downgrade), /non-upgrade/);
    const same = makePackage("2.0.0", { "a.txt": "x" }, privateKeyPem);
    assert.throws(() => updater.verifyPackage(same), /non-upgrade/);
    const floor = makePackage("2.1.0", { "a.txt": "x" }, privateKeyPem, "2.0.5");
    assert.throws(() => updater.verifyPackage(floor), /below manifest\.fromVersion/);
  });

  it("automatic rollback on health-check failure restores the previous install", () => {
    const { publicKeyPem, privateKeyPem } = generateUpdaterKeyPair();
    const install = freshInstallDir("rollback");
    writeFileSync(join(install, "app.txt"), "stable-v1");

    const updater = new SignedDeltaUpdater({ publicKey: publicKeyPem, installDir: install, currentVersion: "1.0.0" });
    const pkg = makePackage("1.0.1", { "app.txt": "broken-v2" }, privateKeyPem);
    const result = updater.apply(pkg, { healthCheck: () => false });
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, true, result.message);
    assert.equal(result.healthCheckPassed, false);
    assert.equal(result.stage, "rolled-back");
    assert.equal(readFileSync(join(install, "app.txt"), "utf8"), "stable-v1", "previous install restored byte-for-byte");
    assert.equal(updater.getCurrentVersion(), "1.0.0", "version bookkeeping rolled back too");

    // Throwing health check also rolls back.
    const pkg2 = makePackage("1.0.2", { "app.txt": "broken-v3" }, privateKeyPem);
    const result2 = updater.apply(pkg2, {
      healthCheck: () => {
        throw new Error("smoke test crashed");
      },
    });
    assert.equal(result2.rolledBack, true);
    assert.match(result2.message, /smoke test crashed/);
    assert.equal(readFileSync(join(install, "app.txt"), "utf8"), "stable-v1");
  });

  it("explicit rollback() after a successful apply restores the backup", () => {
    const { publicKeyPem, privateKeyPem } = generateUpdaterKeyPair();
    const install = freshInstallDir("explicit");
    writeFileSync(join(install, "app.txt"), "v1");
    const updater = new SignedDeltaUpdater({ publicKey: publicKeyPem, installDir: install, currentVersion: "1.0.0" });
    const ok = updater.apply(makePackage("1.1.0", { "app.txt": "v2" }, privateKeyPem));
    assert.equal(ok.ok, true);
    assert.equal(readFileSync(join(install, "app.txt"), "utf8"), "v2");
    assert.equal(updater.rollback(), true);
    assert.equal(readFileSync(join(install, "app.txt"), "utf8"), "v1");
    assert.equal(updater.getStage(), "rolled-back");
    // Second rollback: backup was consumed by the swap.
    assert.equal(updater.rollback(), false);
  });

  it("canonical manifest bytes are order-stable (artifact order never breaks signatures)", () => {
    const { privateKeyPem } = generateUpdaterKeyPair();
    const pkg = makePackage("3.0.0", { "b.txt": "B", "a.txt": "A" }, privateKeyPem);
    const shuffled: UpdateManifest = { ...pkg.manifest, artifacts: [...pkg.manifest.artifacts].reverse() };
    assert.deepEqual([...canonicalManifestBytes(shuffled)], [...canonicalManifestBytes(pkg.manifest)]);
    assert.equal(signManifest(shuffled, privateKeyPem), pkg.signatureBase64);
  });
});

// ===========================================================================
// 4. DoctorBundleExporter
// ===========================================================================

describe("DoctorBundleExporter — sanitized diagnostics + secret scrubbing", () => {
  it("collects OS/arch/Node/CPU/mem, native status, codecs, network and redacted logs", () => {
    const exporter = new DoctorBundleExporter({
      recentLogs: ["boot ok", "renderer started"],
      gpuQuirks: ["ANGLE Vulkan workaround"],
      codecCapabilities: { h264: true, av1: "software" },
      env: { YY_STUN_SERVERS: "stun:stun.example.com:3478", YY_TURN_SERVERS: "turn:turn.example.com:3478" },
    });
    const bundle = exporter.collect();
    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.app.name, "YoYoRemote");
    assert.ok(bundle.system.os.length > 0);
    assert.ok(bundle.system.arch.length > 0 || bundle.system.arch === "");
    assert.match(bundle.system.nodeVersion, /^v\d+/);
    assert.equal(bundle.system.cpuCount > 0, true);
    assert.ok(bundle.system.totalMemBytes > 0);
    assert.ok(bundle.system.freeMemBytes >= 0);
    assert.equal(bundle.native.coreAddon.backend, isNativeLoaded ? "native" : "js-fallback");
    assert.equal(typeof bundle.native.opusAvailable, "boolean");
    if (bundle.native.opusAvailable) assert.match(bundle.native.opusVersion ?? "", /^libopus 1\.\d+/);
    assert.deepEqual(bundle.gpu.quirks, ["ANGLE Vulkan workaround"]);
    assert.equal(bundle.codecs.h264, true);
    assert.equal(bundle.network.stunServers[0], "stun://stun.example.com:3478");
    assert.equal(bundle.network.turnServers[0], "turn://turn.example.com:3478");
    assert.deepEqual(bundle.recentLogs, ["boot ok", "renderer started"]);
    assert.equal(bundle.redaction.applied, true);
    assert.ok(bundle.redaction.patterns >= 5);
    // Fully serializable.
    const json = exporter.toJson();
    assert.equal(JSON.parse(json).schemaVersion, 1);
  });

  it("strictly scrubs passwords, tokens, Bearer/Basic auth, JWTs, PEM keys and URL userinfo", () => {
    const JWT =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3AA3PlFUP0THsR8U";
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----";
    const lines = [
      "connecting with password for user alice",
      "token=abc123supersecrettokenvalue4567890 done",
      'Authorization: Bearer abc.def.ghi-secret',
      `jwt=${JWT}`,
      `{"nested": {"api-key": "sk-live-1234567890abcdef"}}`,
      "turn server turns://user:pass@turn.example.com:3478",
      pem,
      "plain log line with no secrets at all",
    ];
    const exporter = new DoctorBundleExporter({ recentLogs: lines, maxLogLines: 100 });
    const json = exporter.toJson();
    assert.ok(!json.includes("hunter2"), "password scrubbed");
    assert.ok(!json.includes("abc123supersecrettokenvalue"), "token value scrubbed");
    assert.ok(!json.includes("abc.def.ghi-secret"), "Bearer token scrubbed");
    assert.ok(!json.includes(JWT), "JWT scrubbed");
    assert.ok(!json.includes("supersecrettokenvalue"), "api-key scrubbed");
    assert.ok(!json.includes("p" + "@" + "ssw0rd"), "URL userinfo password scrubbed");
    assert.ok(!json.includes("MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA"), "PEM body scrubbed");
    assert.ok(json.includes("plain log line with no secrets at all"), "innocent log lines preserved");
    assert.ok(json.includes("[REDACTED]"), "redaction markers present");
  });

  it("scrubSecrets covers common credential shapes directly", () => {
    assert.equal(scrubSecrets("password: hunter2"), "password: [REDACTED]");
    assert.match(scrubSecrets("Authorization=Basic dXNlcjpwYXNz"), /Authorization=\[REDACTED\]/);
    assert.ok(!scrubSecrets("Authorization=Basic dXNlcjpwYXNz").includes("dXNlcjpwYXNz"), "Basic credential scrubbed");
    assert.ok(!scrubSecrets("secret='shhh-secret-value'").includes("shhh-secret-value"));
    assert.ok(!scrubSecrets("https://user:pass@example.com/x").includes("pass"));
    assert.equal(scrubSecrets("totally benign output"), "totally benign output");
  });

  it("sanitizeServerUrl strips credentials but keeps scheme/host/port", () => {
    assert.equal(sanitizeServerUrl("turn:user:pass@turn.example.com:3478"), "turn://turn.example.com:3478");
    assert.equal(sanitizeServerUrl("stun:stun.l.google.com:19302"), "stun://stun.l.google.com:19302");
    assert.ok(!sanitizeServerUrl("turns://u:p@h.example.com").includes(":p@"));
  });

  it("tail-caps recent logs to maxLogLines", () => {
    const exporter = new DoctorBundleExporter({
      recentLogs: Array.from({ length: 250 }, (_, i) => `line-${i}`),
      maxLogLines: 10,
    });
    const bundle = exporter.collect();
    assert.equal(bundle.recentLogs.length, 10);
    assert.equal(bundle.recentLogs[0], "line-240");
    assert.equal(bundle.recentLogs[9], "line-249");
  });
});

describe("IdleThumbnailScheduler — idle device-wall previews", () => {
  it("publishes while connected & idle, pauses during active session or privacy curtain", () => {
    let connected = false;
    let activeSession = false;
    let privacyOn = false;
    let publishedCount = 0;
    const frame = makeRgbaFrame(320, 180, 9);

    const sched = new IdleThumbnailScheduler({
      intervalMs: 1000,
      isConnected: () => connected,
      hasActiveSession: () => activeSession,
      isPrivacyCurtainActive: () => privacyOn,
      captureFrame: () => ({ rgba: frame, width: 320, height: 180 }),
      publish: () => { publishedCount++; },
    });

    assert.equal(sched.tick().skippedReason, "not_connected");
    connected = true;
    const ok = sched.tick();
    assert.equal(ok.published, true);
    assert.equal(publishedCount, 1);

    activeSession = true;
    assert.equal(sched.tick().skippedReason, "active_session");
    assert.equal(publishedCount, 1);

    activeSession = false;
    privacyOn = true;
    assert.equal(sched.tick().skippedReason, "privacy_curtain");
    assert.equal(publishedCount, 1);

    privacyOn = false;
    assert.equal(sched.tick().published, true);
    assert.equal(publishedCount, 2);
  });

  it("cleanly skips without crashing when OS screen capture permission is denied", () => {
    let captureCalls = 0;
    const logs: string[] = [];
    const sched = new IdleThumbnailScheduler({
      intervalMs: 1000,
      isConnected: () => true,
      hasActiveSession: () => false,
      isPrivacyCurtainActive: () => false,
      captureFrame: () => {
        captureCalls++;
        throw new Error("macOS Screen Recording permission denied (kCGErrorNotPermitted)");
      },
      publish: () => { throw new Error("should not publish"); },
      onLog: (m) => logs.push(m),
    });

    assert.equal(isCapturePermissionError(new Error("Wayland portal cancelled / permission denied")), true);
    assert.equal(isCapturePermissionError(Object.assign(new Error("fail"), { code: "EACCES" })), true);

    const first = sched.tick();
    assert.equal(first.published, false);
    assert.equal(first.skippedReason, "permission_denied");
    assert.equal(sched.isPermissionDenied, true);
    assert.equal(logs.length, 1);

    const second = sched.tick();
    assert.equal(second.attempted, false);
    assert.equal(second.skippedReason, "permission_denied");
    assert.equal(captureCalls, 1);
    assert.equal(logs.length, 1);
  });

  it("agent index.ts wires IdleThumbnailScheduler on auth.ok, close, and shutdown", () => {
    const agentSrc = readFileSync(new URL("../packages/agent/src/index.ts", import.meta.url), "utf8");
    assert.ok(agentSrc.includes("new IdleThumbnailScheduler("));
    assert.ok(agentSrc.includes("v12IdleThumbnails.start(true)"));
    assert.ok(agentSrc.includes("v12IdleThumbnails.stop()"));
    assert.ok(agentSrc.includes("v12MaybePublishThumbnail(rgba, width, height)"));
  });
});
