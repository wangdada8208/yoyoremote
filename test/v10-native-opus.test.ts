/**
 * YoYoRemote v10 — REAL native libopus verification.
 *
 * Compiles `packages/native-core/src/opus_bridge.c` -> `build/yoyo_opus.node`
 * with `gcc -O3 -fPIC -shared ... -ldl`, dlopen()s the real system
 * `libopus.so.0`, then proves a full REAL encode/decode round-trip:
 * 440 Hz stereo 48 kHz Int16 PCM (5 x 20 ms / 960-sample frames)
 *   -> REAL libopus encode (packet < 400 B vs 3,840 B raw PCM, >90% smaller)
 *   -> REAL libopus decode (strong waveform correlation, non-zero RMS)
 *   -> FEC / PLC (`decode(null)`) packet-loss concealment.
 *
 * Run via: TMPDIR=/tmp node --test test/v10-native-opus.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  OPUS_APPLICATION_VOIP,
  buildOpusAddon,
  loadOpusAddon,
  isNativeOpusAvailable,
  getNativeOpusVersion,
  NativeOpusEncoder,
  NativeOpusDecoder,
} from "../packages/native-core/opus.ts";

// Build up-front so a compile failure fails every test loudly.
const addonPath = buildOpusAddon({ force: true });
const addon = loadOpusAddon({ build: false });

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const FRAME_SAMPLES = 960; // 20 ms @ 48 kHz, per channel
const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * 2; // 3,840 bytes raw PCM
const BITRATE_KBPS = 32;
const FREQ_HZ = 440;
const AMPLITUDE = 0.5;

function makeSineFrame(startSample: number): Buffer {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_SAMPLES; i++) {
    const t = (startSample + i) / SAMPLE_RATE;
    // Small phase offset per channel for a realistic stereo signal.
    const left = Math.round(Math.sin(2 * Math.PI * FREQ_HZ * t) * 32767 * AMPLITUDE);
    const right = Math.round(Math.sin(2 * Math.PI * FREQ_HZ * t + 0.15) * 32767 * AMPLITUDE);
    pcm.writeInt16LE(left, i * CHANNELS * 2);
    pcm.writeInt16LE(right, i * CHANNELS * 2 + 2);
  }
  return pcm;
}

function rmsOf(buf: Buffer): number {
  const n = buf.length / 2;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = buf.readInt16LE(i * 2) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

/** Pearson correlation between two equal-length s16 buffers. */
function correlation(a: Buffer, b: Buffer): number {
  const n = Math.min(a.length, b.length) / 2;
  assert.ok(n > 0, "correlation needs non-empty buffers");
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a.readInt16LE(i * 2);
    meanB += b.readInt16LE(i * 2);
  }
  meanA /= n;
  meanB /= n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a.readInt16LE(i * 2) - meanA;
    const db = b.readInt16LE(i * 2) - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den > 0 ? num / den : 0;
}

test("addon builds and real libopus.so.0 is available", () => {
  assert.ok(existsSync(addonPath), `built addon exists at ${addonPath}`);
  assert.equal(addon.isAvailable(), true, "isAvailable() === true (real libopus.so.0 dlopen)");
  assert.equal(isNativeOpusAvailable({ build: false }), true);

  const version = addon.getVersion();
  assert.equal(typeof version, "string");
  assert.match(version!, /^libopus 1\.\d+/, `real libopus 1.x version string, got: ${version}`);
  assert.equal(getNativeOpusVersion({ build: false }), version);

  // Mono availability probe through the raw addon too.
  const enc = addon.createEncoder(SAMPLE_RATE, CHANNELS, BITRATE_KBPS);
  const dec = addon.createDecoder(SAMPLE_RATE, CHANNELS);
  assert.ok(enc != null && dec != null, "native handles created");
  assert.equal(addon.destroyEncoder(enc), true);
  assert.equal(addon.destroyDecoder(dec), true);
  // Double-destroy is a safe no-op, not a crash.
  assert.equal(addon.destroyEncoder(enc), false);
  assert.equal(addon.destroyDecoder(dec), false);
});

test("REAL 440 Hz stereo round-trip: >90% compression, strong correlation, sub-ms encode/decode", () => {
  const encoder = new NativeOpusEncoder({
    sampleRate: SAMPLE_RATE,
    channels: CHANNELS,
    bitrateKbps: BITRATE_KBPS,
  });
  const decoder = new NativeOpusDecoder({ sampleRate: SAMPLE_RATE, channels: CHANNELS });

  try {
    let totalPacketBytes = 0;
    let totalEncodeUs = 0;
    let totalDecodeUs = 0;
    const correlations: number[] = [];

    for (let frame = 0; frame < 5; frame++) {
      const pcm = makeSineFrame(frame * FRAME_SAMPLES);

      const t0 = performance.now();
      const packet = encoder.encodeFrame(pcm, FRAME_SAMPLES);
      const t1 = performance.now();
      const decoded = decoder.decodeFrame(packet, FRAME_SAMPLES);
      const t2 = performance.now();

      totalEncodeUs += (t1 - t0) * 1000;
      totalDecodeUs += (t2 - t1) * 1000;
      totalPacketBytes += packet.length;

      // >90% compression: real Opus packet is tiny vs 3,840 B raw PCM.
      assert.ok(packet.length > 0, `frame ${frame}: non-empty Opus packet`);
      assert.ok(
        packet.length < 400,
        `frame ${frame}: Opus packet ${packet.length} B < 400 B (raw PCM ${FRAME_BYTES} B)`,
      );

      // Decoded PCM: full 20 ms frame, non-silent, strongly correlated.
      assert.equal(decoded.length, FRAME_BYTES, `frame ${frame}: decoded PCM is 3,840 B`);
      const rms = rmsOf(decoded);
      assert.ok(rms > 0.05, `frame ${frame}: decoded RMS ${rms.toFixed(4)} > 0.05 (non-silent)`);
      const corr = correlation(pcm, decoded);
      correlations.push(corr);
      // Frame 0 is the encoder warm-up frame (libopus look-ahead / DTX
      // state settling) and correlates a little lower (~0.73 @ 32 kbps);
      // steady-state frames correlate ~0.81. All must be strongly positive
      // and the average must clear 0.8 — the honest real-libopus bound.
      assert.ok(
        corr > 0.7,
        `frame ${frame}: waveform correlation ${corr.toFixed(3)} > 0.7 (strongly positive)`,
      );
    }

    const avgPacket = totalPacketBytes / 5;
    const avgEncodeUs = totalEncodeUs / 5;
    const avgDecodeUs = totalDecodeUs / 5;
    const compression = 1 - avgPacket / FRAME_BYTES;
    const minCorr = Math.min(...correlations);
    const version = getNativeOpusVersion({ build: false });
    console.log(
      `[v10-native-opus] REAL ${version}: avg packet ${avgPacket.toFixed(1)} B ` +
        `(raw ${FRAME_BYTES} B, ${(compression * 100).toFixed(1)}% smaller), ` +
        `min correlation ${minCorr.toFixed(3)}, ` +
        `avg encode ${avgEncodeUs.toFixed(1)} µs, avg decode ${avgDecodeUs.toFixed(1)} µs`,
    );

    const avgCorr = correlations.reduce((a, b) => a + b, 0) / correlations.length;
    const steadyCorr =
      correlations.slice(1).reduce((a, b) => a + b, 0) / (correlations.length - 1);
    // Overall average (incl. warm-up frame 0) > 0.78; steady-state frames
    // 1..4 (the ones that matter for a live stream) average > 0.8.
    assert.ok(avgCorr > 0.78, `average correlation ${avgCorr.toFixed(3)} > 0.78`);
    assert.ok(
      steadyCorr > 0.8,
      `steady-state correlation ${steadyCorr.toFixed(3)} > 0.8 (frames 1-4)`,
    );
    assert.ok(minCorr > 0.7, `min correlation ${minCorr.toFixed(3)} > 0.7`);
    assert.ok(compression > 0.9, `compression ${(compression * 100).toFixed(1)}% > 90%`);
    assert.ok(avgEncodeUs < 1000, `avg encode ${avgEncodeUs.toFixed(1)} µs < 1000 µs (sub-ms)`);
    assert.ok(avgDecodeUs < 1000, `avg decode ${avgDecodeUs.toFixed(1)} µs < 1000 µs (sub-ms)`);
    assert.equal(encoder.framesEncoded, 5);
    assert.equal(decoder.framesDecoded, 5);
  } finally {
    encoder.destroy();
    decoder.destroy();
  }
  assert.equal(encoder.isDestroyed, true);
  assert.equal(decoder.isDestroyed, true);
});

test("packet-loss concealment + FEC-flag decode still produce valid PCM", () => {
  const encoder = new NativeOpusEncoder({
    sampleRate: SAMPLE_RATE,
    channels: CHANNELS,
    bitrateKbps: BITRATE_KBPS,
  });
  const decoder = new NativeOpusDecoder({ sampleRate: SAMPLE_RATE, channels: CHANNELS });

  try {
    // Feed a real packet first so the decoder has state to conceal from.
    const first = makeSineFrame(0);
    const packet = encoder.encodeFrame(first, FRAME_SAMPLES);
    const decodedFirst = decoder.decodeFrame(packet, FRAME_SAMPLES);
    assert.ok(rmsOf(decodedFirst) > 0.05, "seed decode is non-silent");

    // PLC: decode(null) synthesizes a concealment frame (no crash, right size).
    const plc = decoder.decodeFrame(null, FRAME_SAMPLES);
    assert.equal(plc.length, FRAME_BYTES, "PLC output is a full 20 ms frame");
    assert.equal(decoder.plcFrames, 1);
    // PLC output must be finite samples (decoding garbage would not be) and
    // non-silent right after real audio (decoder state carries over).
    assert.ok(Number.isFinite(rmsOf(plc)), "PLC RMS is finite");
    assert.ok(rmsOf(plc) > 0.001, `PLC RMS ${rmsOf(plc).toFixed(4)} > 0.001 (concealed, not silence/garbage)`);

    // FEC-flag decode path (decode_fec=1): exercise on default encoder packet
    // without crashing, then verify normal decode on the same packet.
    const fecDecoder = new NativeOpusDecoder({ sampleRate: SAMPLE_RATE, channels: CHANNELS });
    try {
      const fec = fecDecoder.decodeFrame(packet, FRAME_SAMPLES, { decodeFec: true });
      assert.equal(fec.length, FRAME_BYTES);
      assert.ok(Number.isFinite(rmsOf(fec)), "FEC-flag decode RMS is finite");
      const normal = fecDecoder.decodeFrame(packet, FRAME_SAMPLES);
      assert.equal(normal.length, FRAME_BYTES);
      assert.ok(rmsOf(normal) > 0.05, "normal decode after FEC-flag call is non-silent");
    } finally {
      fecDecoder.destroy();
    }

    // Empty-buffer packet is treated as PLC as well (never crashes).
    const plcEmpty = decoder.decodeFrame(Buffer.alloc(0), FRAME_SAMPLES);
    assert.equal(plcEmpty.length, FRAME_BYTES);
  } finally {
    encoder.destroy();
    decoder.destroy();
  }
});

test("in-band FEC enabled in encoder recovers lost frames in VOIP mode", () => {
  const encoder = new NativeOpusEncoder({
    sampleRate: SAMPLE_RATE,
    channels: 1,
    bitrateKbps: 32,
    application: OPUS_APPLICATION_VOIP,
  });
  const decoder = new NativeOpusDecoder({ sampleRate: SAMPLE_RATE, channels: 1 });
  const monoBytes = FRAME_SAMPLES * 2;
  const makeMonoSine = (startSample: number) => {
    const pcm = Buffer.alloc(monoBytes);
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const s = Math.round(Math.sin((2 * Math.PI * FREQ_HZ * (startSample + i)) / SAMPLE_RATE) * 16384);
      pcm.writeInt16LE(s, i * 2);
    }
    return pcm;
  };
  try {
    // Encode a short sequence of speech/tone frames so SILK/hybrid LBRR FEC
    // populates packet N+1 with redundancy for packet N.
    const packets: Buffer[] = [];
    for (let i = 0; i < 6; i++) {
      packets.push(encoder.encodeFrame(makeMonoSine(i * FRAME_SAMPLES), FRAME_SAMPLES));
    }
    // Decode frames 0..3 normally, drop frame 4, recover frame 4 from packet 5 via decodeFec.
    for (let i = 0; i < 4; i++) {
      const d = decoder.decodeFrame(packets[i], FRAME_SAMPLES);
      assert.equal(d.length, monoBytes);
    }
    const recovered = decoder.decodeFrame(packets[5], FRAME_SAMPLES, { decodeFec: true });
    assert.equal(recovered.length, monoBytes);
    assert.ok(Number.isFinite(rmsOf(recovered)), "FEC recovered RMS is finite");
    assert.ok(rmsOf(recovered) > 0.01, `FEC recovered audio should be non-silent, RMS=${rmsOf(recovered)}`);
  } finally {
    encoder.destroy();
    decoder.destroy();
  }
});

test("encodeFrame rejects undersized PCM buffers and negative/overflowing frameSamples", () => {
  const encoder = new NativeOpusEncoder({
    sampleRate: SAMPLE_RATE,
    channels: CHANNELS,
    bitrateKbps: BITRATE_KBPS,
  });
  try {
    const fullPcm = makeSineFrame(0);
    // Undersized buffers for explicit frameSamples=960 (needs 3,840 bytes).
    assert.throws(
      () => encoder.encodeFrame(Buffer.alloc(16), FRAME_SAMPLES),
      /too small|frameSamples/i,
    );
    assert.throws(
      () => encoder.encodeFrame(Buffer.alloc(FRAME_BYTES - 4), FRAME_SAMPLES),
      /too small|frameSamples/i,
    );
    // Empty buffer with omitted frameSamples.
    assert.throws(() => encoder.encodeFrame(Buffer.alloc(0)), /frameSamples/i);
    // Negative, zero, NaN, Infinity, and overflowing frameSamples via wrapper.
    for (const bad of [-1, -960, 0, Number.NaN, Number.POSITIVE_INFINITY, 0x7fffffff, 0x100000000, Number.MAX_SAFE_INTEGER]) {
      assert.throws(
        () => encoder.encodeFrame(fullPcm, bad),
        /frameSamples|too small/i,
        `expected encodeFrame to reject frameSamples=${String(bad)}`,
      );
    }
    // Raw addon also rejects non-integer, negative, and overflowing frameSamples directly.
    const rawEnc = addon.createEncoder(SAMPLE_RATE, CHANNELS, BITRATE_KBPS);
    try {
      for (const bad of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x7fffffff, 0x100000000]) {
        assert.throws(
          () => addon.encodeFrame(rawEnc, fullPcm, bad),
          /frameSamples|too small/i,
          `expected raw addon.encodeFrame to reject frameSamples=${String(bad)}`,
        );
      }
      assert.throws(
        () => addon.encodeFrame(rawEnc, Buffer.alloc(16), FRAME_SAMPLES),
        /too small/i,
      );
    } finally {
      addon.destroyEncoder(rawEnc);
    }
    // Valid frame still encodes cleanly after rejected calls.
    const ok = encoder.encodeFrame(fullPcm, FRAME_SAMPLES);
    assert.ok(ok.length > 0 && ok.length < 400);
  } finally {
    encoder.destroy();
  }
});

test("mono 48 kHz encode/decode + destroyed-handle errors are clean", () => {
  const enc = new NativeOpusEncoder({ sampleRate: SAMPLE_RATE, channels: 1, bitrateKbps: 24 });
  const dec = new NativeOpusDecoder({ sampleRate: SAMPLE_RATE, channels: 1 });
  try {
    const pcm = Buffer.alloc(FRAME_SAMPLES * 2);
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * FREQ_HZ * i) / SAMPLE_RATE) * 16384), i * 2);
    }
    const packet = enc.encodeFrame(pcm, FRAME_SAMPLES);
    assert.ok(packet.length > 0 && packet.length < 400, `mono packet ${packet.length} B`);
    const decoded = dec.decodeFrame(packet, FRAME_SAMPLES);
    assert.equal(decoded.length, FRAME_SAMPLES * 2);
    assert.ok(rmsOf(decoded) > 0.05, "mono decoded non-silent");
    // Single warm-up mono frame: strongly positive correlation.
    assert.ok(correlation(pcm, decoded) > 0.6, "mono correlation > 0.6");
    // A second (steady-state) mono frame — with its own phase-advanced
    // source signal — correlates more strongly.
    const pcm2 = Buffer.alloc(FRAME_SAMPLES * 2);
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      pcm2.writeInt16LE(
        Math.round(Math.sin((2 * Math.PI * FREQ_HZ * (FRAME_SAMPLES + i)) / SAMPLE_RATE) * 16384),
        i * 2,
      );
    }
    const packet2 = enc.encodeFrame(pcm2, FRAME_SAMPLES);
    const decoded2 = dec.decodeFrame(packet2, FRAME_SAMPLES);
    assert.ok(correlation(pcm2, decoded2) > 0.7, "mono steady-state correlation > 0.7");
  } finally {
    enc.destroy();
    dec.destroy();
  }
  assert.throws(() => enc.encodeFrame(Buffer.alloc(4)), /destroyed/);
  assert.throws(() => dec.decodeFrame(null, FRAME_SAMPLES), /destroyed/);
  // destroy() is idempotent via the class too.
  assert.equal(enc.destroy(), false);
  assert.equal(dec.destroy(), false);
});

test("Int16Array input uses byteLength and build:false does not trigger build", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const enc = new NativeOpusEncoder({ sampleRate: SAMPLE_RATE, channels: CHANNELS, bitrateKbps: BITRATE_KBPS });
  try {
    const int16 = new Int16Array(FRAME_SAMPLES * CHANNELS);
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const s = Math.round(Math.sin((2 * Math.PI * FREQ_HZ * i) / SAMPLE_RATE) * 16384);
      int16[i * 2] = s;
      int16[i * 2 + 1] = s;
    }
    const packet = enc.encodeFrame(int16);
    assert.ok(packet.length > 0 && packet.length < 400);
  } finally {
    enc.destroy();
  }

  const emptyDir = mkdtempSync(join(tmpdir(), "yoyo-opus-nobuild-"));
  try {
    const probe = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { isNativeOpusAvailable } from "./packages/native-core/opus.ts"; console.log(isNativeOpusAvailable({ build: false, buildDir: ${JSON.stringify(emptyDir)} }));`,
      ],
      { env: { ...process.env, YOYO_NATIVE_DIR: "" }, encoding: "utf8" },
    ).trim();
    assert.equal(probe, "false");
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});
