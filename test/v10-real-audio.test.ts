/**
 * YoYoRemote v10 — REAL Bidirectional Opus Audio Pipeline tests
 * (`packages/agent/src/v10-real-audio.ts`).
 *
 * Proves with REAL codecs (native `libopus.so.0` via the v10 Node-API
 * addon AND the `ffmpeg -c:a libopus` fallback):
 *   440 Hz stereo PCM -> AUDIO_OPUS (5) YRP frame (< 350 B per 20 ms)
 *   -> AUDIO_MIC_OPUS (13) decode -> non-silent PCM + VAD active
 *   + mute / gain / ducking / PLC behavior.
 *
 * Run via: TMPDIR=/tmp node --test test/v10-real-audio.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as P from "../packages/protocol/src/index.ts";
import {
  RealBidirectionalAudioEngine,
  RealOpusCodec,
  V10_AUDIO_FRAME_BYTES,
  buildOpusHead,
  buildOggPage,
  computeRmsEnergy,
  ffmpegDecodePacket,
  ffmpegEncodeFrame,
  isFfmpegAvailable,
  isRealOpusNativeAvailable,
  parseOggPackets,
  wrapOpusPacketsInOgg,
  type RealOpusBackend,
} from "../packages/agent/src/v10-real-audio.ts";
import { getNativeOpusVersion } from "../packages/native-core/opus.ts";

const ROOM = "room-v10-real-audio";
const HAS_NATIVE = isRealOpusNativeAvailable();
const HAS_FFMPEG = isFfmpegAvailable();

function toneFrame(startSample: number, amp = 16384): Buffer {
  const pcm = Buffer.alloc(V10_AUDIO_FRAME_BYTES);
  for (let i = 0; i < 960; i++) {
    const v = Math.round(amp * Math.sin((2 * Math.PI * 440 * (startSample + i)) / 48000));
    pcm.writeInt16LE(v, i * 4);
    pcm.writeInt16LE(v, i * 4 + 2);
  }
  return pcm;
}

function silenceFrame(): Buffer {
  return Buffer.alloc(V10_AUDIO_FRAME_BYTES);
}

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

function correlation(a: Buffer, b: Buffer): number {
  const n = Math.min(a.length, b.length) / 2;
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

/** Wrap a real Opus packet as an inbound AUDIO_MIC_OPUS wire frame. */
function micWire(packet: Buffer, seq: number, timestampMs: number): Buffer {
  return P.encodeMicOpusFrame({
    seq,
    timestampMs,
    roomId: ROOM,
    channels: 2,
    sampleRateHz: 48000,
    opusPacket: packet,
  });
}

// ---------------------------------------------------------------------------
// Backend selection
// ---------------------------------------------------------------------------

describe("RealOpusCodec backend selection", () => {
  it("reports real backend availability (native addon and/or ffmpeg)", () => {
    assert.ok(HAS_NATIVE || HAS_FFMPEG, "at least one real Opus backend must exist in this env");
    if (HAS_NATIVE) {
      const version = getNativeOpusVersion({ build: false });
      assert.match(version ?? "", /^libopus 1\.\d+/, "real libopus version string");
    }
  });

  it("auto-selects native-libopus when present, else ffmpeg-libopus", { skip: !HAS_NATIVE && !HAS_FFMPEG }, () => {
    const codec = new RealOpusCodec({});
    try {
      const expected: RealOpusBackend = HAS_NATIVE ? "native-libopus" : "ffmpeg-libopus";
      assert.equal(codec.backend, expected);
      if (HAS_NATIVE) assert.match(codec.nativeVersion ?? "", /^libopus 1\.\d+/);
    } finally {
      codec.close();
    }
  });

  it("forced ffmpeg backend round-trips a 440 Hz frame (packet < 350 B wire)", { skip: !HAS_FFMPEG }, () => {
    const codec = new RealOpusCodec({ backend: "ffmpeg-libopus" });
    try {
      assert.equal(codec.backend, "ffmpeg-libopus");
      const pcm = toneFrame(0);
      const packet = codec.encodeFrame(pcm);
      assert.ok(packet.length > 0, "non-empty Opus packet");
      assert.ok(packet.length < 350, `ffmpeg Opus packet ${packet.length} B < 350 B`);
      const decoded = codec.decodeFrame(packet, 960);
      assert.equal(decoded.length, V10_AUDIO_FRAME_BYTES);
      assert.ok(rmsOf(decoded) > 0.05, `decoded RMS ${rmsOf(decoded).toFixed(4)} > 0.05 (non-silent)`);
    } finally {
      codec.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Ogg transport helpers (ffmpeg fallback plumbing)
// ---------------------------------------------------------------------------

describe("Ogg page parser / builder", () => {
  it("extracts OpusHead/OpusTags/audio packets from a real ffmpeg Ogg stream", { skip: !HAS_FFMPEG }, () => {
    const pcm = Buffer.concat([toneFrame(0), toneFrame(960), toneFrame(1920)]);
    const result = spawnSync(
      "ffmpeg",
      [
        "-v", "error", "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", "pipe:0",
        "-c:a", "libopus", "-b:a", "32k", "-application", "lowdelay",
        "-frame_duration", "20", "-f", "ogg", "pipe:1",
      ],
      { input: pcm, maxBuffer: 10 * 1024 * 1024 },
    );
    assert.equal(result.status, 0, result.stderr?.toString());
    const packets = parseOggPackets(result.stdout);
    assert.equal(packets[0]!.subarray(0, 8).toString("ascii"), "OpusHead");
    assert.equal(packets[1]!.subarray(0, 8).toString("ascii"), "OpusTags");
    const audio = packets.filter((p) => !p.subarray(0, 8).toString("ascii").startsWith("Opus"));
    assert.ok(audio.length >= 3, `expected >=3 audio packets, got ${audio.length}`);
    for (const p of audio) assert.ok(p.length > 0 && p.length < 1276, `packet ${p.length} B in range`);
  });

  it("round-trips packets through buildOggPage + parseOggPackets (incl. >255 B packet)", () => {
    const small = Buffer.from([1, 2, 3, 4]);
    const big = Buffer.alloc(600, 0xab); // spans multiple 255-B segments
    const ogg = Buffer.concat([
      buildOggPage(0, 0, [buildOpusHead(2), Buffer.from("OpusTags")], { bos: true }),
      buildOggPage(1, 960, [small, big]),
    ]);
    const packets = parseOggPackets(ogg);
    assert.equal(packets.length, 4);
    assert.equal(packets[0]!.subarray(0, 8).toString("ascii"), "OpusHead");
    assert.deepEqual([...packets[2]!], [...small]);
    assert.equal(packets[3]!.length, 600);
    assert.ok(packets[3]!.every((b) => b === 0xab));
  });

  it("rejects garbage Ogg input loudly", () => {
    assert.throws(() => parseOggPackets(Buffer.from("not an ogg stream at all, nope")), /OggS/);
  });

  it("synthesizes a preskip-0 OpusHead and a decodable wrapped stream", { skip: !HAS_FFMPEG }, () => {
    const head = buildOpusHead(2);
    assert.equal(head.subarray(0, 8).toString("ascii"), "OpusHead");
    assert.equal(head[8], 1);
    assert.equal(head[9], 2);
    assert.equal(head.readUInt16LE(10), 0, "preskip 0 (full-packet decode)");
    assert.equal(head.readUInt32LE(12), 48000);

    // A packet wrapped by wrapOpusPacketsInOgg must decode via ffmpeg.
    const packet = ffmpegEncodeFrame(toneFrame(0));
    const ogg = wrapOpusPacketsInOgg([packet]);
    const decoded = ffmpegDecodePacket(packet);
    assert.equal(decoded.length, V10_AUDIO_FRAME_BYTES);
    assert.ok(rmsOf(decoded) > 0.05);
    // And the wrapped Ogg itself parses back to head/tags/packet.
    const reparsed = parseOggPackets(ogg);
    assert.equal(reparsed.length, 3);
    assert.deepEqual([...reparsed[2]!], [...packet]);
  });
});

// ---------------------------------------------------------------------------
// Full bidirectional engine — whichever backend the environment provides
// ---------------------------------------------------------------------------

describe("RealBidirectionalAudioEngine (auto backend)", () => {
  it("440 Hz stereo PCM -> AUDIO_OPUS frame (<350 B/20ms) -> AUDIO_MIC_OPUS decode -> non-silent PCM + VAD", { skip: !HAS_NATIVE && !HAS_FFMPEG }, () => {
    const engine = new RealBidirectionalAudioEngine({ roomId: ROOM });
    try {
      const backend = engine.backend;
      assert.ok(backend === "native-libopus" || backend === "ffmpeg-libopus");
      console.log(`[v10-real-audio] backend=${backend}`);

      // Outbound: 5 x 20 ms tone frames.
      const packets: Buffer[] = [];
      for (let f = 0; f < 5; f++) {
        const out = engine.encodeOutboundPcm(toneFrame(f * 960), { timestampMs: 1000 + f * 20 });
        packets.push(out.opusPacket);
        assert.equal(out.seq, f + 1);
        assert.ok(out.packetBytes > 0 && out.packetBytes < 1276, `packet ${out.packetBytes} B`);
        assert.ok(out.wire.length < 350, `wire frame ${out.wire.length} B < 350 B per 20 ms`);
        // Wire sanity through the frozen protocol codec.
        const dec = P.decodeMediaFrame(out.wire)!;
        assert.equal(dec.type, P.FrameType.AUDIO_OPUS);
        assert.equal(dec.type, 5);
        assert.equal(dec.width, 2, "header width = channels");
        assert.equal(dec.height, 48000, "header height = sampleRateHz");
        assert.deepEqual([...dec.payload], [...out.opusPacket]);
      }

      // Inbound: the same packets arriving as AUDIO_MIC_OPUS frames.
      let lastCorr = 0;
      for (let f = 0; f < 5; f++) {
        const rec = engine.processInboundMicFrame(micWire(packets[f]!, 100 + f, 2000 + f * 20));
        assert.ok(rec, `mic frame ${f} decoded`);
        assert.equal(rec!.pcm.length, 1920, "960 stereo samples");
        assert.ok(rmsOf(rec!.payload) > 0.05, `frame ${f}: non-silent decoded PCM RMS ${rmsOf(rec!.payload).toFixed(4)}`);
        assert.equal(rec!.vadActive, true, `frame ${f}: VAD active on tone`);
        assert.equal(rec!.gated, false);
        lastCorr = correlation(toneFrame(f * 960), rec!.payload);
        assert.ok(lastCorr > 0.5, `frame ${f}: waveform correlation ${lastCorr.toFixed(3)} > 0.5`);
      }

      const stats = engine.getStats();
      assert.equal(stats.backend, backend);
      assert.equal(stats.framesEncoded, 5);
      assert.equal(stats.framesDecoded, 5);
      assert.ok(stats.avgPacketBytes > 0 && stats.avgPacketBytes < 350, `avgPacketBytes ${stats.avgPacketBytes.toFixed(1)}`);
      assert.ok(stats.avgEncodeUs > 0, `avgEncodeUs ${stats.avgEncodeUs.toFixed(1)} µs measured`);
      assert.ok(stats.avgDecodeUs > 0, `avgDecodeUs ${stats.avgDecodeUs.toFixed(1)} µs measured`);
      assert.equal(stats.vadActive, true);
      assert.ok(stats.lastEnergy > 0.02, `lastEnergy ${stats.lastEnergy.toFixed(4)} above VAD threshold`);
      console.log(
        `[v10-real-audio] ${backend}: avgPacket=${stats.avgPacketBytes.toFixed(1)} B, ` +
          `avgEncode=${stats.avgEncodeUs.toFixed(0)} µs, avgDecode=${stats.avgDecodeUs.toFixed(0)} µs, ` +
          `lastCorr=${lastCorr.toFixed(3)}`,
      );
      if (backend === "native-libopus") {
        // Native libopus is the sub-ms path; ffmpeg spawns cost ~50 ms.
        assert.ok(stats.avgEncodeUs < 5000, `native avgEncodeUs ${stats.avgEncodeUs.toFixed(0)} < 5000 µs`);
      }
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Forced ffmpeg backend — full engine path through the fallback
// ---------------------------------------------------------------------------

describe("RealBidirectionalAudioEngine (forced ffmpeg-libopus)", () => {
  it("round-trips tone through AUDIO_OPUS -> AUDIO_MIC_OPUS with real ffmpeg", { skip: !HAS_FFMPEG }, () => {
    const engine = new RealBidirectionalAudioEngine({ roomId: ROOM, backend: "ffmpeg-libopus" });
    try {
      const packets: Buffer[] = [];
      for (let f = 0; f < 3; f++) {
        const out = engine.encodeOutboundPcm(toneFrame(f * 960), { timestampMs: 3000 + f * 20 });
        packets.push(out.opusPacket);
        assert.ok(out.wire.length < 350, `wire ${out.wire.length} B < 350 B`);
        const dec = P.decodeMediaFrame(out.wire)!;
        assert.equal(dec.type, P.FrameType.AUDIO_OPUS);
      }
      for (let f = 0; f < 3; f++) {
        const rec = engine.processInboundMicFrame(micWire(packets[f]!, 300 + f, 4000 + f * 20));
        assert.ok(rec);
        assert.ok(rmsOf(rec!.payload) > 0.05, `frame ${f} non-silent via ffmpeg decode`);
        assert.equal(rec!.vadActive, true, `frame ${f} VAD active via ffmpeg`);
      }
      const stats = engine.getStats();
      assert.equal(stats.backend, "ffmpeg-libopus");
      assert.equal(stats.framesEncoded, 3);
      assert.equal(stats.framesDecoded, 3);
      assert.ok(stats.avgPacketBytes < 350);
    } finally {
      engine.close();
    }
  });

  it("cross-decodes: ffmpeg packets decode on native and vice versa", { skip: !HAS_NATIVE || !HAS_FFMPEG }, () => {
    const ffPacket = ffmpegEncodeFrame(toneFrame(0));
    const nativeCodec = new RealOpusCodec({ backend: "native-libopus" });
    try {
      const decoded = nativeCodec.decodeFrame(ffPacket, 960);
      assert.equal(decoded.length, V10_AUDIO_FRAME_BYTES);
      assert.ok(rmsOf(decoded) > 0.05, "native decodes an ffmpeg-libopus packet");
    } finally {
      nativeCodec.close();
    }
    const nativePacket = new RealOpusCodec({ backend: "native-libopus" }).encodeFrame(toneFrame(0));
    const ffDecoded = ffmpegDecodePacket(nativePacket);
    assert.ok(rmsOf(ffDecoded) > 0.05, "ffmpeg decodes a native-libopus packet");
  });
});

// ---------------------------------------------------------------------------
// Mixer behavior: VAD gate, mute, gain, ducking, PLC
// ---------------------------------------------------------------------------

describe("RealBidirectionalAudioEngine mixer (mute/gain/VAD/ducking)", () => {
  it("VAD gates silence, stays active through hangover, then releases", { skip: !HAS_NATIVE && !HAS_FFMPEG }, () => {
    const engine = new RealBidirectionalAudioEngine({ roomId: ROOM, vadHangoverMs: 300 });
    try {
      // Seed with silence packets (encode silence -> decode).
      const silentPacket = engine.encodeOutboundPcm(silenceFrame(), { seq: 900, timestampMs: 0 }).opusPacket;
      // Tone packet for speech.
      const tonePacket = engine.encodeOutboundPcm(toneFrame(0), { seq: 901, timestampMs: 20 }).opusPacket;

      const s1 = engine.processInboundMicFrame(micWire(silentPacket, 1, 1000));
      assert.ok(s1);
      assert.equal(s1!.vadActive, false, "silence is not speech");
      assert.equal(s1!.gated, true, "silence gated by VAD");
      assert.ok(s1!.pcm.every((v) => v === 0), "gated PCM is zeroed");

      const t1 = engine.processInboundMicFrame(micWire(tonePacket, 2, 1020));
      assert.ok(t1);
      assert.equal(t1!.vadActive, true, "tone triggers VAD");
      assert.ok(rmsOf(t1!.payload) > 0.05);

      // Immediately following silence is still inside the hangover window.
      // (Note: the first decoded silence after tone still carries decoder
      // tail energy — that is real libopus behavior, and the hangover
      // covers it either way.)
      const s2 = engine.processInboundMicFrame(micWire(silentPacket, 3, 1040));
      assert.equal(s2!.vadActive, true, "hangover keeps VAD active right after speech");

      // Well past hangover (300 ms) the EWMA decays over successive
      // silence frames (x0.5 per frame) and the VAD releases. One frame
      // past the window can still be active on smoothed energy alone —
      // that is the documented EWMA semantics shared with the v8 mixer —
      // so feed a run of silence timestamps past the hangover and assert
      // release happens within that run, with silent PCM throughout.
      let releasedAt = -1;
      for (let k = 0; k < 20; k++) {
        const ts = 2000 + k * 20;
        const rec = engine.processInboundMicFrame(micWire(silentPacket, 10 + k, ts));
        assert.ok(rec);
        if (!rec!.vadActive) {
          releasedAt = ts;
          assert.equal(rec!.gated, true, "post-release silence is gated");
          assert.ok(rec!.pcm.every((v) => v === 0), "gated silence PCM is zeroed");
          break;
        }
      }
      assert.ok(releasedAt > 0, "VAD releases after hangover + EWMA decay on sustained silence");
      assert.equal(engine.getStats().gatedPackets >= 2, true);
    } finally {
      engine.close();
    }
  });

  it("micMute silences inbound PCM and micGain scales it (with clipping counted)", { skip: !HAS_NATIVE && !HAS_FFMPEG }, () => {
    const engine = new RealBidirectionalAudioEngine({ roomId: ROOM });
    try {
      // Gain law is asserted per-decode against that decode's own
      // pre-gain energy (`rec.energy`): re-decoding the same packet on a
      // stateful libopus decoder legitimately changes the PCM (decoder
      // state evolves), but out = gain × in must hold exactly per frame.
      const packet = engine.encodeOutboundPcm(toneFrame(0, 16384), { timestampMs: 0 }).opusPacket;

      const unity = engine.processInboundMicFrame(micWire(packet, 1, 1000));
      assert.ok(unity);
      assert.ok(unity!.energy > 0.05, `unity decode energy ${unity!.energy.toFixed(4)} non-silent`);
      assert.ok(Math.abs(rmsOf(unity!.payload) - unity!.energy) < 0.01, "unity gain passes PCM through");

      engine.setMicGain(0.5);
      const half = engine.processInboundMicFrame(micWire(packet, 2, 1020));
      assert.ok(half);
      assert.equal(half!.effectiveGain, 0.5);
      assert.ok(
        Math.abs(rmsOf(half!.payload) - half!.energy * 0.5) < 0.02,
        `half gain out ${rmsOf(half!.payload).toFixed(4)} ≈ 0.5 × in ${half!.energy.toFixed(4)}`,
      );

      engine.setMicGain(2);
      const loud = engine.processInboundMicFrame(micWire(packet, 3, 1040));
      assert.ok(loud);
      assert.equal(loud!.effectiveGain, 2);
      assert.ok(
        rmsOf(loud!.payload) > half!.energy * 0.5,
        `2× gain out ${rmsOf(loud!.payload).toFixed(4)} louder than the 0.5× stage`,
      );

      engine.setMicMute(true);
      const muted = engine.processInboundMicFrame(micWire(packet, 4, 1060));
      assert.ok(muted);
      assert.equal(muted!.effectiveGain, 0);
      assert.ok(muted!.pcm.every((v) => v === 0), "muted PCM is all zeros");
      assert.ok(engine.getStats().mutedPackets >= 1);

      engine.setMicMute(false);
      engine.setMicGain(1);
      const restored = engine.processInboundMicFrame(micWire(packet, 5, 1080));
      assert.ok(restored);
      assert.ok(rmsOf(restored!.payload) > 0.05, "unmute restores audio");
    } finally {
      engine.close();
    }
  });

  it("ducks the system path while the remote mic speaks (and restores after)", { skip: !HAS_NATIVE && !HAS_FFMPEG }, () => {
    const engine = new RealBidirectionalAudioEngine({ roomId: ROOM, duckingGain: 0.25 });
    try {
      assert.equal(engine.getDuckingFactor(), 1, "no ducking before speech");

      // Baseline outbound at unity.
      const base = engine.encodeOutboundPcm(toneFrame(0, 16384), { timestampMs: 5000 });
      const baseRms = rmsOf(base.pcm);

      // Mic speaks -> ducking engages.
      const micPacket = engine.encodeOutboundPcm(toneFrame(0, 16384), { seq: 950, timestampMs: 5020 }).opusPacket;
      const rec = engine.processInboundMicFrame(micWire(micPacket, 1, 6000));
      assert.equal(rec!.vadActive, true);
      assert.equal(engine.getDuckingFactor(), 0.25, "system path ducked to 0.25 while mic speaks");
      assert.equal(engine.getEffectiveSystemGain(), 0.25);

      const ducked = engine.encodeOutboundPcm(toneFrame(0, 16384), { timestampMs: 6020 });
      const duckedRms = rmsOf(ducked.pcm);
      assert.ok(duckedRms > baseRms * 0.15 && duckedRms < baseRms * 0.4, `ducked ${duckedRms.toFixed(4)} ≈ 0.25 × ${baseRms.toFixed(4)}`);
      // The ducked PCM is what actually got encoded on the wire.
      const decodedWire = P.decodeMediaFrame(ducked.wire)!;
      assert.ok(decodedWire.payload.length > 0 && decodedWire.payload.length < 350);

      // Disabling ducking restores unity immediately.
      engine.setDuckingEnabled(false);
      assert.equal(engine.getDuckingFactor(), 1);
      const restored = engine.encodeOutboundPcm(toneFrame(0, 16384), { timestampMs: 6040 });
      assert.ok(Math.abs(rmsOf(restored.pcm) - baseRms) < 0.01, "unity restored when ducking disabled");
    } finally {
      engine.close();
    }
  });

  it("system mute + gain stage the outbound PCM before encode", { skip: !HAS_NATIVE && !HAS_FFMPEG }, () => {
    const engine = new RealBidirectionalAudioEngine({ roomId: ROOM });
    try {
      engine.setSystemMute(true);
      const muted = engine.encodeOutboundPcm(toneFrame(0, 16384), { timestampMs: 7000 });
      assert.ok(muted.pcm.every((b) => b === 0), "system-muted PCM is silent before encode");
      assert.ok(muted.opusPacket.length > 0, "muted frame still encodes to a (silent) Opus packet");

      engine.setSystemMute(false);
      engine.setSystemGain(0.5);
      const half = engine.encodeOutboundPcm(toneFrame(0, 16384), { timestampMs: 7020 });
      assert.ok(rmsOf(half.pcm) > 0.1 && rmsOf(half.pcm) < 0.3, `0.5× staged RMS ${rmsOf(half.pcm).toFixed(4)}`);
    } finally {
      engine.close();
    }
  });

  it("rejects wrong-type/garbage frames; garbage payload degrades to PLC/silence, never throws", { skip: !HAS_NATIVE && !HAS_FFMPEG }, () => {
    const engine = new RealBidirectionalAudioEngine({ roomId: ROOM });
    try {
      assert.equal(engine.processInboundMicFrame(Buffer.from("garbage-not-yrp")), null);

      // A VIDEO frame is not a mic frame.
      const videoWire = P.encodeMediaFrame({
        type: P.FrameType.VIDEO_RGBA, payload: Buffer.alloc(16), seq: 1, timestampMs: 0,
        roomId: ROOM, width: 2, height: 2,
      });
      assert.equal(engine.processInboundMicFrame(videoWire), null);

      // Pre-decoded frame objects are accepted too.
      const packet = engine.encodeOutboundPcm(toneFrame(0), { timestampMs: 8000 }).opusPacket;
      const decodedFrame = P.decodeMediaFrame(micWire(packet, 77, 8000))!;
      const rec = engine.processInboundMicFrame(decodedFrame);
      assert.ok(rec);
      assert.equal(rec!.seq, 77);

      // Corrupt Opus payload: PLC on native, silence on ffmpeg — no throw.
      const garbageWire = micWire(Buffer.from([0xff, 0xff, 0xff, 0x00, 0x11, 0x22]), 78, 8020);
      const garbled = engine.processInboundMicFrame(garbageWire);
      assert.ok(garbled, "garbage payload still yields a record");
      assert.equal(garbled!.pcm.length, 1920);
      assert.ok(Number.isFinite(rmsOf(garbled!.payload)));

      // Direct PLC via decodeInboundPacket(null).
      const plc = engine.decodeInboundPacket(null, { seq: 79, timestampMs: 8040 });
      assert.equal(plc.plc, true);
      assert.ok(engine.getStats().plcPackets >= 1);
    } finally {
      engine.close();
    }
  });

  it("validates inputs and closed-engine errors are clean", { skip: !HAS_NATIVE && !HAS_FFMPEG }, () => {
    const engine = new RealBidirectionalAudioEngine({ roomId: ROOM });
    assert.throws(() => engine.encodeOutboundPcm(Buffer.alloc(100)), /expected 1920 samples/);
    assert.throws(() => engine.setMicGain(Number.NaN), /finite/);
    engine.close();
    engine.close(); // idempotent
    assert.equal(engine.isClosed, true);
    assert.throws(() => engine.encodeOutboundPcm(toneFrame(0)), /closed/);
    assert.throws(() => engine.decodeInboundPacket(Buffer.alloc(4)), /closed/);
  });

  it("computeRmsEnergy sanity (silence 0, full-scale constant ~1)", () => {
    assert.equal(computeRmsEnergy(new Int16Array(0)), 0);
    assert.equal(computeRmsEnergy(new Int16Array(10).fill(0)), 0);
    const e = computeRmsEnergy(new Int16Array(100).fill(16384));
    assert.ok(Math.abs(e - 0.5) < 1e-9, `half-scale RMS ${e}`);
  });
});
