/**
 * YoYoRemote v8 — Bidirectional Audio Mixer / EDID Display Profile Manager /
 * Peripheral Redirect Broker tests (packages/agent/src/v8-audio-edid-hw.ts).
 *
 * Proves: AUDIO_MIC_OPUS (13) roundtrip through the mixer, gain/mute clamping,
 * energy VAD + hangover + gating, loopback ducking, AEC flag propagation,
 * queue overflow + jitter/loss stats; valid 128-byte EDID 1.4 blocks
 * (checksum 0 mod 256) + CVT-RB modelines + CTA HDR extension and the
 * apply/revert state machine (including xrandr backend failure rollback);
 * USB/Printer allowlist/denylist policy, claim/release lifecycle, spool
 * caps, and audit events.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as P from "../packages/protocol/src/index.ts";
import {
  BidirectionalAudioMixer,
  EdidDisplayProfileManager,
  PeripheralRedirectBroker,
  STANDARD_DISPLAY_PROFILES,
  calculateCvtRbModeline,
  computePcmEnergy,
  createDisplayProfile,
  deviceKeyFor,
  edidChecksumValid,
  formatCvtModeline,
  formatModeString,
  generateCtaExtension,
  generateEdid,
  int16ToPcmBytes,
  isMassStorageDevice,
  normalizeVidPid,
  parseModeString,
  parseVidPidPair,
  pcmBytesToInt16,
  validateEdid,
} from "../packages/agent/src/v8-audio-edid-hw.ts";

const ROOM = "room-v8-audio-hw";
const constSamples = (v: number, n = 480) => new Int16Array(n).fill(v);
const sum256 = (b: Uint8Array) => [...b].reduce((a, x) => a + x, 0) % 256;

// ===========================================================================
// BidirectionalAudioMixer
// ===========================================================================

describe("BidirectionalAudioMixer — AUDIO_MIC_OPUS roundtrip", () => {
  it("decodes a controller mic frame, queues post-gain PCM, and pops it back", () => {
    const mixer = new BidirectionalAudioMixer({ roomId: ROOM });
    const samples = constSamples(8000);
    const payload = int16ToPcmBytes(samples);
    const wire = P.encodeMicOpusFrame({
      seq: 11, timestampMs: 1000, roomId: ROOM, channels: 1, sampleRateHz: 48000, opusPacket: payload,
    });
    // Wire sanity through the frozen protocol codec.
    const decoded = P.decodeMicOpusFrame(P.decodeMediaFrame(wire)!);
    assert.ok(decoded);
    assert.equal(decoded.channels, 1);
    assert.equal(decoded.sampleRateHz, 48000);
    assert.deepEqual([...decoded.opusPacket], [...payload]);

    const rec = mixer.processMicOpusFrame(wire);
    assert.ok(rec);
    assert.equal(rec.stream, "mic");
    assert.equal(rec.seq, 11);
    assert.equal(rec.timestampMs, 1000);
    assert.equal(rec.channels, 1);
    assert.equal(rec.sampleRateHz, 48000);
    assert.equal(rec.pcm.length, 480);
    assert.ok(rec.pcm.every((s) => s === 8000), "unity gain must pass samples through");
    assert.equal(mixer.queueDepths().mic, 1);

    const popped = mixer.popMicPacket();
    assert.ok(popped);
    assert.equal(popped.seq, 11);
    assert.deepEqual([...pcmBytesToInt16(popped.payload)], [...samples]);
    assert.equal(mixer.popMicPacket(), null);
  });

  it("rejects wrong-type and garbage frames, accepts pre-decoded frame objects", () => {
    const mixer = new BidirectionalAudioMixer();
    const sysWire = P.encodeAudioOpusFrame({
      seq: 1, timestampMs: 0, roomId: ROOM, channels: 1, sampleRateHz: 48000,
      opusPacket: int16ToPcmBytes(constSamples(1000)),
    });
    assert.equal(mixer.processMicOpusFrame(sysWire), null); // type 5 != 13
    assert.equal(mixer.processMicOpusFrame(new Uint8Array([1, 2, 3])), null);
    assert.ok(mixer.processSystemOpusFrame(sysWire), "system path accepts AUDIO_OPUS (5)");

    const micWire = P.encodeMicOpusFrame({
      seq: 2, timestampMs: 20, roomId: ROOM, channels: 2, sampleRateHz: 16000,
      opusPacket: int16ToPcmBytes(constSamples(2000, 160)),
    });
    const rec = mixer.processMicOpusFrame(P.decodeMediaFrame(micWire)!);
    assert.ok(rec);
    assert.equal(rec.channels, 2);
    assert.equal(rec.sampleRateHz, 16000);
  });

  it("encodeMicPacket / encodeSystemPacket produce protocol-decodable frames", () => {
    const mixer = new BidirectionalAudioMixer({ roomId: ROOM, vadGateEnabled: false });
    const mic = mixer.encodeMicPacket(constSamples(4000), { seq: 77, timestampMs: 500 });
    assert.equal(mic.packet.seq, 77);
    assert.equal(P.decodeMediaFrame(mic.frame)!.type, P.FrameType.AUDIO_MIC_OPUS);
    const decMic = P.decodeMicOpusFrame(P.decodeMediaFrame(mic.frame)!);
    assert.ok(decMic);
    assert.deepEqual([...decMic.opusPacket], [...mic.packet.payload]);

    // A second mixer can ingest the first mixer's encoded mic frame.
    const rx = new BidirectionalAudioMixer();
    const rec = rx.processMicOpusFrame(mic.frame);
    assert.ok(rec);
    assert.equal(rec.seq, 77);
    assert.ok(rec.pcm.every((s) => s === 4000));

    const sys = mixer.encodeSystemPacket(constSamples(12000), { seq: 78, timestampMs: 520 });
    assert.equal(P.decodeMediaFrame(sys.frame)!.type, P.FrameType.AUDIO_OPUS);
    const decSys = P.decodeAudioOpusFrame(P.decodeMediaFrame(sys.frame)!);
    assert.ok(decSys);
    assert.deepEqual([...decSys.opusPacket], [...sys.packet.payload]);
  });
});

describe("BidirectionalAudioMixer — gain, mute, mixer messages", () => {
  it("clamps gains to 0..2, rejects NaN, and applies sample-accurate scaling", () => {
    const mixer = new BidirectionalAudioMixer();
    assert.equal(mixer.setMicGain(5).micGain, 2);
    assert.equal(mixer.setMicGain(-1).micGain, 0);
    assert.equal(mixer.setMasterGain(2.5).masterGain, 2);
    assert.throws(() => mixer.setMicGain(Number.NaN), RangeError);
    assert.throws(() => mixer.setVadThreshold(Number.NaN), RangeError);

    mixer.setMicGain(2);
    const rec = mixer.pushMicPcm(constSamples(10000), { timestampMs: 0 });
    assert.equal(rec.effectiveGain, 2);
    assert.ok(rec.pcm.every((s) => s === 20000));

    mixer.setMicGain(0.5);
    const rec2 = mixer.pushMicPcm(constSamples(10000), { timestampMs: 20 });
    assert.ok(rec2.pcm.every((s) => s === 5000));
  });

  it("mutes zero the effective gain and silence the samples", () => {
    const mixer = new BidirectionalAudioMixer({ vadGateEnabled: false });
    mixer.setMicMute(true);
    assert.equal(mixer.getEffectiveMicGain(), 0);
    const mic = mixer.pushMicPcm(constSamples(9000), { timestampMs: 0 });
    assert.ok(mic.pcm.every((s) => s === 0));

    mixer.setSystemMute(true);
    assert.equal(mixer.getEffectiveMasterGain(), 0);
    const sys = mixer.pushSystemPcm(constSamples(9000), { timestampMs: 0 });
    assert.equal(sys.effectiveGain, 0);
    assert.ok(sys.pcm.every((s) => s === 0));
  });

  it("applies v8 audio.mixer.set / audio.mic.state messages and renders them back", () => {
    const mixer = new BidirectionalAudioMixer();
    mixer.applyMixerSetMessage({
      masterGain: 0.5, micGain: 1.5, systemMute: true, micMute: false, aecEnabled: true, vadThreshold: 0.05,
    });
    const s = mixer.getState();
    assert.equal(s.masterGain, 0.5);
    assert.equal(s.micGain, 1.5);
    assert.equal(s.systemMute, true);
    assert.equal(s.aecEnabled, true);
    assert.equal(s.vadThreshold, 0.05);

    const msg = mixer.toMixerSetMessage(ROOM);
    assert.equal(msg.v, 1);
    assert.equal(msg.type, "audio.mixer.set");
    assert.equal(msg.roomId, ROOM);
    assert.equal(msg.masterGain, 0.5);
    assert.equal(msg.aecEnabled, true);

    mixer.applyMicStateMessage({ enabled: false, muted: true });
    assert.equal(mixer.settings.micEnabled, false);
    assert.equal(mixer.settings.micMute, true);
    const micMsg = mixer.toMicStateMessage(ROOM);
    assert.equal(micMsg.type, "audio.mic.state");
    assert.equal(micMsg.enabled, false);
    assert.equal(micMsg.muted, true);
  });

  it("clips gain-staged samples and counts them", () => {
    const mixer = new BidirectionalAudioMixer({ micGain: 2 });
    const rec = mixer.pushMicPcm(constSamples(30000, 10), { timestampMs: 0 });
    assert.ok(rec.pcm.every((v) => v === 32767));
    assert.equal(rec.clippedSamples, 10);
    assert.equal(mixer.getMicStats().clippedSamples, 10);
  });
});

describe("BidirectionalAudioMixer — VAD gate, hangover, ducking, AEC", () => {
  it("computePcmEnergy returns normalized RMS", () => {
    assert.equal(computePcmEnergy(new Int16Array(0)), 0);
    assert.ok(Math.abs(computePcmEnergy(constSamples(16384, 100)) - 0.5) < 1e-9);
    assert.ok(Math.abs(computePcmEnergy(constSamples(-32768, 10)) - 1) < 1e-9);
  });

  it("energy VAD with hangover: loud speaks, quiet holds through hangover, then gates", () => {
    let t = 1000;
    const mixer = new BidirectionalAudioMixer({ now: () => t, vadThreshold: 0.1, vadHangoverMs: 300 });
    const loud = mixer.pushSystemPcm(constSamples(12000), { timestampMs: t });
    assert.equal(loud.speaking, true);
    assert.equal(loud.gated, false);
    assert.equal(mixer.isSystemSpeaking(), true);

    t = 1200; // inside hangover (300 ms), smoothed energy now below threshold
    const held = mixer.pushSystemPcm(constSamples(50), { timestampMs: t });
    assert.ok(held.smoothedEnergy < 0.1, `smoothed=${held.smoothedEnergy}`);
    assert.equal(held.vadActive, true);
    assert.equal(held.gated, false);

    t = 1400; // past hangover
    const quiet = mixer.pushSystemPcm(constSamples(50), { timestampMs: t });
    assert.equal(quiet.speaking, false);
    assert.equal(quiet.gated, true);
    assert.ok(quiet.pcm.every((s) => s === 0), "gated packets are silenced");
    assert.equal(mixer.getSystemStats().gatedPackets, 1);
  });

  it("disabling the VAD gate lets quiet packets through untouched", () => {
    const mixer = new BidirectionalAudioMixer({ vadGateEnabled: false });
    const rec = mixer.pushSystemPcm(constSamples(50), { timestampMs: 0 });
    assert.equal(rec.speaking, false);
    assert.equal(rec.gated, false);
    assert.ok(rec.pcm.every((s) => s === 50));
    mixer.setVadGateEnabled(true);
    const rec2 = mixer.pushSystemPcm(constSamples(50), { timestampMs: 20 });
    assert.equal(rec2.gated, true);
  });

  it("loopback ducking attenuates the system path while the remote mic speaks", () => {
    const mixer = new BidirectionalAudioMixer({ duckingGain: 0.25 });
    assert.equal(mixer.getDuckingFactor(), 1);
    assert.equal(mixer.getEffectiveMasterGain(), 1);

    mixer.pushMicPcm(constSamples(12000), { timestampMs: 0 });
    assert.equal(mixer.isMicSpeaking(), true);
    assert.equal(mixer.getDuckingFactor(), 0.25);
    assert.equal(mixer.getEffectiveMasterGain(), 0.25);

    const sys = mixer.pushSystemPcm(constSamples(8000), { timestampMs: 20 });
    assert.equal(sys.effectiveGain, 0.25);
    assert.ok(sys.pcm.every((s) => s === 2000));

    mixer.setDuckingEnabled(false);
    assert.equal(mixer.getDuckingFactor(), 1);
    assert.equal(mixer.getEffectiveMasterGain(), 1);
    mixer.setDuckingEnabled(true);
    mixer.setDuckingGain(0.5);
    assert.equal(mixer.getDuckingFactor(), 0.5);
  });

  it("ducking gain above 1 is clamped to 1 rather than throwing", () => {
    const mixer = new BidirectionalAudioMixer();
    // clampNumber bounds 0..1, so 2 becomes 1 (no throw).
    const s = mixer.setDuckingGain(2);
    assert.equal(s.duckingGain, 1);
  });

  it("AEC flag engages only while system audio is playing", () => {
    const mixer = new BidirectionalAudioMixer({ aecEnabled: true, vadGateEnabled: false });
    const before = mixer.pushMicPcm(constSamples(6000), { timestampMs: 0 });
    assert.equal(before.aecApplied, false);

    mixer.pushSystemPcm(constSamples(12000), { timestampMs: 20 });
    assert.equal(mixer.isSystemSpeaking(), true);
    const during = mixer.pushMicPcm(constSamples(6000), { timestampMs: 40 });
    assert.equal(during.aecApplied, true);
    assert.equal(mixer.getMicStats().aecPackets, 1);

    mixer.applyMixerSetMessage({ aecEnabled: false });
    const after = mixer.pushMicPcm(constSamples(6000), { timestampMs: 60 });
    assert.equal(after.aecApplied, false);
  });
});

describe("BidirectionalAudioMixer — queues, jitter, loss", () => {
  it("tracks inter-arrival jitter (EWMA/max/last) and sequence gaps", () => {
    const mixer = new BidirectionalAudioMixer();
    mixer.pushMicPcm(constSamples(5000, 16), { seq: 1, timestampMs: 0 });
    mixer.pushMicPcm(constSamples(5000, 16), { seq: 2, timestampMs: 50 }); // jitter 30
    mixer.pushMicPcm(constSamples(5000, 16), { seq: 5, timestampMs: 60 }); // jitter 10, gap of 2
    const stats = mixer.getMicStats();
    assert.equal(stats.packetsReceived, 3);
    assert.equal(stats.missingSeqs, 2);
    assert.equal(stats.maxJitterMs, 30);
    assert.equal(stats.lastJitterMs, 10);
    assert.ok(Math.abs(stats.meanJitterMs - 6.8) < 1e-9, `mean=${stats.meanJitterMs}`);
    assert.equal(stats.lastSeq, 5);
    assert.equal((mixer.getJitterStats("system") as { packetsReceived: number }).packetsReceived, 0);
    const both = mixer.getStats();
    assert.equal(both.mic.packetsReceived, 3);
    assert.equal(both.system.packetsReceived, 0);
  });

  it("drops oldest packets on queue overflow and counts them", () => {
    const mixer = new BidirectionalAudioMixer({ maxQueuePackets: 3 });
    for (let i = 0; i < 5; i++) {
      mixer.pushMicPcm(constSamples(4000, 16), { timestampMs: i * 20 });
    }
    assert.equal(mixer.queueDepths().mic, 3);
    const stats = mixer.getMicStats();
    assert.equal(stats.packetsReceived, 5);
    assert.equal(stats.droppedOverflow, 2);
    assert.equal(stats.queueDepth, 3);
    const head = mixer.popMicPacket();
    assert.equal(head?.seq, 3); // seqs 1,2 dropped, 3 is now oldest
    const rest = mixer.drainMicPackets();
    assert.deepEqual(rest.map((r) => r.seq), [4, 5]);
    assert.equal(mixer.queueDepths().mic, 0);
    assert.equal(mixer.getMicStats().packetsDequeued, 3);
  });

  it("reset clears queues/VAD/stats but keeps settings; resetStats keeps packets", () => {
    const mixer = new BidirectionalAudioMixer({ micGain: 1.25 });
    mixer.pushMicPcm(constSamples(9000), { timestampMs: 0 });
    assert.equal(mixer.isMicSpeaking(), true);
    mixer.resetStats();
    assert.equal(mixer.getMicStats().packetsReceived, 0);
    assert.equal(mixer.queueDepths().mic, 1);
    mixer.reset();
    assert.equal(mixer.queueDepths().mic, 0);
    assert.equal(mixer.isMicSpeaking(), false);
    assert.equal(mixer.settings.micGain, 1.25);
  });
});

// ===========================================================================
// EDID / CVT-RB / EdidDisplayProfileManager
// ===========================================================================

describe("EDID generation — 128-byte VESA 1.4 block", () => {
  it("builtin profiles carry the expected modes", () => {
    assert.deepEqual(
      [STANDARD_DISPLAY_PROFILES["1080p60"].width, STANDARD_DISPLAY_PROFILES["1080p60"].height, STANDARD_DISPLAY_PROFILES["1080p60"].refreshHz],
      [1920, 1080, 60],
    );
    assert.equal(STANDARD_DISPLAY_PROFILES["1440p120"].refreshHz, 120);
    assert.equal(STANDARD_DISPLAY_PROFILES["4k60"].width, 3840);
    assert.equal(STANDARD_DISPLAY_PROFILES["4k120-hdr"].hdr, true);
    assert.equal(STANDARD_DISPLAY_PROFILES["4k120-hdr"].colorSpace, "bt2020");
    assert.equal(STANDARD_DISPLAY_PROFILES["ultrawide-3440x1440"].width, 3440);
    assert.equal(STANDARD_DISPLAY_PROFILES["ultrawide-3440x1440"].height, 1440);
  });

  it("every builtin yields a valid 128-byte EDID with checksum 0 mod 256", () => {
    for (const profile of Object.values(STANDARD_DISPLAY_PROFILES)) {
      const edid = generateEdid(profile);
      assert.equal(edid.length, 128, profile.id);
      assert.equal(sum256(edid), 0, `${profile.id} checksum`);
      assert.equal(edidChecksumValid(edid), true);
      assert.deepEqual([...edid.subarray(0, 8)], [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00]);
      assert.equal(edid[18], 1);
      assert.equal(edid[19], 4);
      assert.equal(edid[126], 0, "no extension blocks by default");
      const v = validateEdid(edid);
      assert.equal(v.valid, true, `${profile.id}: ${v.errors.join("; ")}`);
      assert.equal(v.manufacturerId, "YOY");
      assert.equal(v.isDigital, true);
      assert.ok(v.detailedTiming, profile.id);
      assert.equal(v.detailedTiming!.width, profile.width, profile.id);
      assert.equal(v.detailedTiming!.height, profile.height, profile.id);
      assert.ok(Math.abs(v.detailedTiming!.refreshHz - profile.refreshHz) < 0.5, `${profile.id} refresh ${v.detailedTiming!.refreshHz}`);
    }
  });

  it("encodes spec-layout fields: features, established, standard timing, descriptors", () => {
    const edid = generateEdid(STANDARD_DISPLAY_PROFILES["1080p60"]);
    assert.equal(edid[25], 0x06); // features: sRGB default + preferred timing
    assert.equal(edid[36], 0x21); // established timings I
    assert.equal(edid[38], 209); // standard timing 0: 1920/8-31
    assert.equal(edid[39], 0xc0); // 16:9 aspect code 3 << 6 | (60-60)
    assert.equal(edid[20], 0x92); // digital, HDMI, 8-bit color (SDR)
    const hdr = generateEdid(STANDARD_DISPLAY_PROFILES["4k120-hdr"]);
    assert.equal(hdr[20], 0xa2); // digital, HDMI, 10-bit color (HDR)
    // Monitor name descriptor tag at 72+3, range limits tag at 90+3.
    assert.equal(edid[75], 0xfc);
    assert.equal(edid[93], 0xfd);
    const nameBytes = edid.subarray(77, 90);
    const name = [...nameBytes].map((b) => String.fromCharCode(b)).join("").trim();
    assert.ok(name.startsWith("YoYo"), name);
  });

  it("detects corruption and truncation", () => {
    const edid = generateEdid(STANDARD_DISPLAY_PROFILES["1080p60"]);
    const corrupted = Uint8Array.from(edid);
    corrupted[30] = (corrupted[30]! + 1) % 256;
    const v = validateEdid(corrupted);
    assert.equal(v.valid, false);
    assert.equal(v.checksumOk, false);
    assert.ok(v.errors.some((e) => e.includes("checksum")));
    assert.equal(validateEdid(edid.subarray(0, 64)).valid, false);
    assert.equal(edidChecksumValid(new Uint8Array(10)), false);
  });

  it("custom W×H×Hz profiles validate ranges and multiple-of-8 width", () => {
    const p = createDisplayProfile({ width: 2560, height: 1440, refreshHz: 144 });
    assert.equal(p.id, "custom-2560x1440@144");
    assert.equal(p.fps, 144);
    assert.throws(() => createDisplayProfile({ width: 100, height: 1080 }), /width/);
    assert.throws(() => createDisplayProfile({ width: 1922, height: 1080 }), /multiple of 8/);
    assert.throws(() => createDisplayProfile({ width: 1920, height: 1081 }), /even/);
    assert.throws(() => createDisplayProfile({ width: 1920, height: 1080, refreshHz: 300 }), /refreshHz/);
    assert.throws(() => createDisplayProfile({ width: 1920, height: 1080, colorSpace: "xyz" as never }), /colorSpace/);
    const edid = generateEdid(p);
    assert.equal(validateEdid(edid).valid, true);
    assert.equal(validateEdid(edid).detailedTiming!.width, 2560);
  });

  it("parseModeString / formatModeString round-trip", () => {
    assert.deepEqual(parseModeString("3440x1440@144"), { width: 3440, height: 1440, refreshHz: 144 });
    assert.deepEqual(parseModeString("1920x1080"), { width: 1920, height: 1080, refreshHz: 60 });
    assert.throws(() => parseModeString("banana"), /invalid mode/);
    assert.throws(() => parseModeString("100x100@60"), /width/);
    assert.equal(formatModeString({ width: 3840, height: 2160, refreshHz: 120 }), "3840x2160@120");
  });

  it("CTA extension carries HDR static metadata for HDR profiles only", () => {
    const both = generateEdid(STANDARD_DISPLAY_PROFILES["4k120-hdr"], { includeExtension: true });
    assert.equal(both.length, 256);
    assert.equal(sum256(both.subarray(0, 128)), 0);
    assert.equal(sum256(both.subarray(128)), 0);
    assert.equal(both[126], 1); // one extension block declared
    assert.equal(both[128], 0x02); // CTA tag
    assert.equal(both[128 + 4], 0x07); // HDR static metadata tag
    assert.equal(both[128 + 5], 6); // HDR block length
    const sdrExt = generateCtaExtension(STANDARD_DISPLAY_PROFILES["1080p60"]);
    assert.equal(sdrExt.length, 128);
    assert.equal(edidChecksumValid(sdrExt), true);
    assert.equal(sdrExt[4], 0); // no data blocks for SDR
  });
});

describe("CVT-RB modeline calculator", () => {
  it("1920x1080@60 matches CVT-RB porch/total arithmetic and refresh", () => {
    const m = calculateCvtRbModeline(1920, 1080, 60);
    assert.equal(m.hActive, 1920);
    assert.equal(m.hBlank, 160);
    assert.equal(m.hFrontPorch, 8);
    assert.equal(m.hSyncWidth, 32);
    assert.equal(m.hBackPorch, 120);
    assert.equal(m.hSyncStart, 1928);
    assert.equal(m.hSyncEnd, 1960);
    assert.equal(m.hTotal, 2080);
    assert.equal(m.vFrontPorch, 3);
    assert.equal(m.vSyncWidth, 5);
    assert.equal(m.vSyncStart, 1083);
    assert.equal(m.vSyncEnd, 1088);
    assert.equal(m.vTotal, 1120);
    assert.ok(Math.abs(m.refreshHz - 60) < 0.1, `refresh=${m.refreshHz}`);
    assert.ok(Math.abs(m.pixelClockHz - m.hTotal * m.vTotal * 60) < 20000);
    assert.equal(formatCvtModeline(m), 'Modeline "1920x1080_60.00" 139.78 1920 1928 1960 2080 1080 1083 1088 1120 -hsync +vsync');
  });

  it("scales to 4k120 and ultrawide with accurate refresh", () => {
    const uhd = calculateCvtRbModeline(3840, 2160, 120);
    assert.equal(uhd.hTotal, 4000);
    assert.equal(uhd.vTotal, 2240);
    assert.ok(Math.abs(uhd.refreshHz - 120) < 0.1, `refresh=${uhd.refreshHz}`);
    const uw = calculateCvtRbModeline(3440, 1440, 60);
    assert.equal(uw.hActive, 3440);
    assert.equal(uw.hTotal, 3600);
    assert.ok(Math.abs(uw.refreshHz - 60) < 0.1);
    assert.throws(() => calculateCvtRbModeline(100, 1080, 60), /width/);
    assert.throws(() => calculateCvtRbModeline(1920, 1080, 1000), /refreshHz/);
  });
});

describe("EdidDisplayProfileManager — apply/revert state machine", () => {
  it("synthetic backend: apply swaps current/previous, revert swaps back", () => {
    const mgr = new EdidDisplayProfileManager();
    assert.equal(mgr.getState().status, "idle");
    assert.equal(mgr.getState().currentId, "1080p60");

    const r1 = mgr.applyProfile("4k120-hdr");
    assert.equal(r1.ok, true);
    assert.equal(r1.status, "active");
    assert.equal(r1.profile?.id, "4k120-hdr");
    assert.equal(r1.previousProfileId, "1080p60");
    assert.equal(r1.modeline?.width, 3840);
    assert.ok(r1.edid && validateEdid(r1.edid).valid);
    assert.equal(mgr.getState().currentId, "4k120-hdr");
    assert.equal(mgr.getState().previousId, "1080p60");

    const r2 = mgr.revertProfile();
    assert.equal(r2.ok, true);
    assert.equal(mgr.getState().currentId, "1080p60");
    assert.equal(mgr.getState().previousId, "4k120-hdr");

    const r3 = mgr.revertProfile(); // revert of revert = redo
    assert.equal(r3.ok, true);
    assert.equal(mgr.getState().currentId, "4k120-hdr");

    const hist = mgr.getHistory();
    assert.deepEqual(hist.map((h) => h.action), ["apply", "revert", "revert"]);
    assert.ok(hist.every((h) => h.ok));
  });

  it("unknown profile fails cleanly without changing current; revert with no previous errors", () => {
    const mgr = new EdidDisplayProfileManager();
    const rev = mgr.revertProfile();
    assert.equal(rev.ok, false);
    assert.equal(rev.error, "no-previous-profile");

    const bad = mgr.applyProfile("does-not-exist");
    assert.equal(bad.ok, false);
    assert.match(bad.error!, /unknown display profile/);
    assert.equal(mgr.getState().currentId, "1080p60");
    assert.equal(mgr.getState().status, "failed");
    assert.equal(mgr.getHistory().at(-1)?.ok, false);
  });

  it("applies custom specs and registered profiles; reset restores initial", () => {
    const mgr = new EdidDisplayProfileManager();
    const r = mgr.applyProfile({ width: 2560, height: 1440, refreshHz: 144 });
    assert.equal(r.ok, true);
    assert.equal(r.profile?.id, "custom-2560x1440@144");
    assert.equal(mgr.getEdid().length, 128);
    assert.equal(mgr.getModeline().width, 2560);

    const reg = mgr.createCustomProfile(3440, 1440, 100, { hdr: true });
    assert.equal(reg.id, "custom-3440x1440@100");
    assert.equal(mgr.hasProfile(reg.id), true);
    assert.equal(mgr.listProfiles().some((p) => p.id === "ultrawide-3440x1440"), true);
    assert.equal(mgr.applyProfile(reg.id).ok, true);
    assert.equal(mgr.getCurrentProfile().hdr, true);

    mgr.reset();
    assert.equal(mgr.getState().currentId, "1080p60");
    assert.equal(mgr.getState().previousId, null);
    assert.equal(mgr.getState().status, "idle");
    assert.equal(mgr.getHistory().length, 0);
  });

  it("xrandr backend runs newmode/addmode/output and rolls back on failure", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const okMgr = new EdidDisplayProfileManager({
      backend: "xrandr",
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        return { ok: true };
      },
    });
    const r = okMgr.applyProfile("4k60");
    assert.equal(r.ok, true);
    assert.equal(r.commands.length, 3);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.args[0], "--newmode");
    assert.equal(calls[0]!.args[1], "3840x2160_60.00");
    assert.equal(calls[1]!.args[0], "--addmode");
    assert.equal(calls[2]!.args[0], "--output");

    const failCalls: Array<{ cmd: string; args: string[] }> = [];
    const failMgr = new EdidDisplayProfileManager({
      backend: "xrandr",
      commandRunner: (cmd, args) => {
        failCalls.push({ cmd, args: [...args] });
        return { ok: args[0] !== "--addmode" };
      },
    });
    const bad = failMgr.applyProfile("1440p120");
    assert.equal(bad.ok, false);
    assert.match(bad.error!, /--addmode/);
    assert.equal(failMgr.getState().currentId, "1080p60", "current profile untouched on failure");
    assert.equal(failMgr.getState().status, "failed");
    // newmode + failed addmode + rollback (newmode/addmode/output for previous)
    assert.ok(failCalls.length >= 4, `calls=${failCalls.length}`);
    assert.equal(failCalls.filter((c) => c.args[0] === "--newmode").length, 2);
  });
});

// ===========================================================================
// PeripheralRedirectBroker
// ===========================================================================

describe("PeripheralRedirectBroker — VID:PID policy", () => {
  it("normalizes numbers and hex strings; parses pairs and keys", () => {
    assert.equal(normalizeVidPid(0x1234), "1234");
    assert.equal(normalizeVidPid(4660), "1234");
    assert.equal(normalizeVidPid("0XABCD"), "abcd");
    assert.equal(normalizeVidPid("046d"), "046d");
    assert.throws(() => normalizeVidPid(0x10000), /range/);
    assert.throws(() => normalizeVidPid("zz"), /hex/);
    assert.deepEqual(parseVidPidPair("1234:5678:SN1"), { vid: "1234", pid: "5678", serial: "SN1" });
    assert.throws(() => parseVidPidPair("1234"), /VID:PID/);
    assert.equal(deviceKeyFor({ vid: 0x1234, pid: 0x5678 }), "1234:5678");
    assert.equal(deviceKeyFor({ vid: "1234", pid: "5678", serial: "SN9" }), "1234:5678:SN9");
    assert.equal(isMassStorageDevice({ vid: 1, pid: 2, classCode: 0x08 }), true);
    assert.equal(isMassStorageDevice({ vid: 1, pid: 2, class: "mass-storage" }), true);
    assert.equal(isMassStorageDevice({ vid: 1, pid: 2, class: "hid" }), false);
  });

  it("secure default-deny: unlisted devices cannot be claimed", () => {
    const broker = new PeripheralRedirectBroker();
    const decision = broker.evaluatePolicy({ vid: 0x1111, pid: 0x2222, class: "hid" });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "denied:default-deny");
    const reg = broker.registerDevice({ vid: 0x1111, pid: 0x2222, class: "hid", name: "kbd" });
    assert.equal(reg.state, "blocked");
    const claim = broker.claimDevice(reg.key, "sess-a");
    assert.equal(claim.ok, false);
    assert.equal(claim.error, "policy-denied");
    assert.equal(broker.getDevice(reg.key)?.state, "blocked");
  });

  it("allowlist grants, denylist overrides, removal restores", () => {
    const broker = new PeripheralRedirectBroker();
    const dev = { vid: 0x1234, pid: 0x5678, class: "hid" };
    broker.allowDevice(0x1234, 0x5678);
    assert.equal(broker.evaluatePolicy(dev).reason, "allowed:allowlist");
    broker.denyDevice("1234:5678");
    assert.equal(broker.evaluatePolicy(dev).allowed, false);
    assert.equal(broker.evaluatePolicy(dev).reason, "denied:denylist");
    assert.equal(broker.removeDenyEntry(0x1234, 0x5678), true);
    assert.equal(broker.evaluatePolicy(dev).allowed, true);
    assert.equal(broker.removeAllowEntry({ vid: 0x1234, pid: 0x5678 }), true);
    assert.equal(broker.evaluatePolicy(dev).allowed, false);
    const policy = broker.getPolicy();
    assert.equal(policy.defaultPolicy, "deny");
    assert.deepEqual(policy.allowlist, []);
  });

  it("serial-scoped allowlist entries only match that serial", () => {
    const broker = new PeripheralRedirectBroker();
    broker.allowDevice({ vid: "1234", pid: "5678", serial: "SN9" });
    assert.equal(broker.isAllowed({ vid: 0x1234, pid: 0x5678, serial: "SN9" }), true);
    assert.equal(broker.isAllowed({ vid: 0x1234, pid: 0x5678, serial: "SN10" }), false);
    assert.equal(broker.isAllowed({ vid: 0x1234, pid: 0x5678 }), false);
    assert.deepEqual(broker.getPolicy().allowlist, ["1234:5678:SN9"]);
  });

  it("mass-storage is blocked by default but explicit allow or policy flip permits it", () => {
    const broker = new PeripheralRedirectBroker({ defaultPolicy: "allow" });
    const stick = { vid: 0x08aa, pid: 1, classCode: 0x08 };
    const d = broker.evaluatePolicy(stick);
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "denied:mass-storage-blocked");
    broker.allowDevice(0x08aa, 1);
    assert.equal(broker.evaluatePolicy(stick).reason, "allowed:allowlist");

    const broker2 = new PeripheralRedirectBroker({ defaultPolicy: "allow", blockMassStorage: false });
    assert.equal(broker2.evaluatePolicy(stick).reason, "allowed:default-allow");
    broker2.setBlockMassStorage(true);
    assert.equal(broker2.evaluatePolicy(stick).allowed, false);
  });
});

describe("PeripheralRedirectBroker — claim/release lifecycle + audit", () => {
  it("claim is exclusive, idempotent for the owner, and release enforces ownership", () => {
    let t = 5000;
    const broker = new PeripheralRedirectBroker({ allowlist: ["1234:5678"], now: () => t });
    const reg = broker.registerDevice({ vid: 0x1234, pid: 0x5678, name: "gamepad", class: "hid" });
    assert.equal(reg.state, "available");

    const c1 = broker.claimDevice(reg.key, "sess-a");
    assert.equal(c1.ok, true);
    assert.equal(broker.getDevice(reg.key)?.owner, "sess-a");
    assert.equal(broker.getDevice(reg.key)?.claimedAt, 5000);

    t = 5100;
    const again = broker.claimDevice(reg.key, "sess-a");
    assert.equal(again.ok, true);
    assert.equal(again.alreadyClaimed, true);

    const conflict = broker.claimDevice(reg.key, "sess-b");
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, "already-claimed");
    assert.equal(conflict.owner, "sess-a");

    const wrongRelease = broker.releaseDevice(reg.key, "sess-b");
    assert.equal(wrongRelease.ok, false);
    assert.equal(wrongRelease.error, "not-owner");

    const rel = broker.releaseDevice(reg.key, "sess-a");
    assert.equal(rel.ok, true);
    assert.equal(rel.owner, "sess-a");
    assert.equal(broker.getDevice(reg.key)?.state, "available");
    assert.equal(broker.getDevice(reg.key)?.owner, null);

    // Re-claim, then force-release by admin path.
    assert.equal(broker.claimDevice(reg.key, "sess-b").ok, true);
    assert.equal(broker.releaseDevice(reg.key, "anyone", { force: true }).ok, true);
    assert.equal(broker.releaseAllByOwner("sess-b"), 0);
  });

  it("unknown keys fail; device objects auto-register on claim; releaseAll drains", () => {
    const broker = new PeripheralRedirectBroker({ allowlist: ["aaaa:0001", "bbbb:0002"] });
    const unknown = broker.claimDevice("9999:8888", "sess");
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, "unknown-device");

    const c = broker.claimDevice({ vid: 0xaaaa, pid: 1, name: "mouse" }, "sess");
    assert.equal(c.ok, true);
    assert.equal(broker.getDevice("aaaa:0001")?.state, "claimed");
    assert.equal(broker.claimDevice({ vid: 0xbbbb, pid: 2 }, "sess").ok, true);
    assert.equal(broker.listClaimed("sess").length, 2);
    assert.equal(broker.listClaimed("other").length, 0);
    assert.equal(broker.releaseAllByOwner("sess"), 2);
    assert.equal(broker.listClaimed().length, 0);

    const noOwner = broker.claimDevice("aaaa:0001", "");
    assert.equal(noOwner.ok, false);
    assert.equal(noOwner.error, "owner-required");
  });

  it("audit log records discovery/claim/release/policy events with monotonic seq", () => {
    const seen: string[] = [];
    const broker = new PeripheralRedirectBroker({ onEvent: (e) => seen.push(e.type) });
    broker.allowDevice(0x1234, 0x5678);
    broker.registerDevice({ vid: 0x1234, pid: 0x5678 });
    broker.claimDevice("1234:5678", "sess-a");
    broker.claimDevice("1234:5678", "sess-b"); // denied
    broker.releaseDevice("1234:5678", "sess-a");

    const log = broker.getAuditLog();
    assert.ok(log.length >= 5);
    for (let i = 1; i < log.length; i++) assert.ok(log[i]!.seq > log[i - 1]!.seq, "seq monotonic");
    const types = log.map((e) => e.type);
    assert.ok(types.includes("policy.changed"));
    assert.ok(types.includes("device.discovered"));
    assert.ok(types.includes("device.claimed"));
    assert.ok(types.includes("device.claim-denied"));
    assert.ok(types.includes("device.released"));
    assert.equal(seen.length, log.length, "subscriber saw every event");

    const unsub = broker.subscribe(() => seen.push("extra"));
    unsub();
    broker.registerDevice({ vid: 0x9999, pid: 1 });
    assert.ok(!seen.includes("extra"), "unsubscribed listener stays silent");
  });
});

describe("PeripheralRedirectBroker — print spool", () => {
  it("queues PDF/raw jobs as metadata, processes oldest first, tracks stats", () => {
    let t = 1000;
    const broker = new PeripheralRedirectBroker({ now: () => t });
    const pdf = broker.submitPrintJob({ jobId: "job-a", title: "Report", format: "pdf", sizeBytes: 120_000, copies: 2, owner: "sess-a", printerVid: 0x2222, printerPid: 0x3333 });
    assert.equal(pdf.ok, true);
    assert.equal(pdf.job?.status, "queued");
    assert.equal(pdf.job?.printerKey, "2222:3333");
    assert.equal(pdf.job?.submittedAt, 1000);

    const raw = broker.submitPrintJob({ format: "raw", data: new Uint8Array(500) });
    assert.equal(raw.ok, true);
    assert.equal(raw.job?.sizeBytes, 500);
    assert.match(raw.job!.jobId, /^job-\d+$/);

    let stats = broker.getPrintStats();
    assert.equal(stats.queued, 2);
    assert.equal(stats.queuedBytes, 120_500);

    t = 2000;
    const done = broker.processNextPrintJob();
    assert.equal(done?.jobId, "job-a");
    assert.equal(done?.status, "completed");
    assert.equal(done?.startedAt, 2000);
    assert.equal(done?.completedAt, 2000);
    stats = broker.getPrintStats();
    assert.equal(stats.completed, 1);
    assert.equal(stats.queued, 1);

    const cancelled = broker.cancelPrintJob(raw.job!.jobId);
    assert.equal(cancelled?.status, "cancelled");
    assert.equal(broker.processNextPrintJob(), null);
    assert.equal(broker.listPrintJobs("completed").length, 1);
    assert.equal(broker.getPrintJob("job-a")?.status, "completed");
    assert.equal(broker.getPrintJob("nope"), undefined);
  });

  it("enforces format/size/copies/duplicate/queue-full policies and job lifecycle guards", () => {
    const broker = new PeripheralRedirectBroker({ maxPrintJobBytes: 1000, maxQueuedJobs: 2 });
    assert.equal(broker.submitPrintJob({ format: "docx", sizeBytes: 10 }).error, "unsupported-format");
    assert.equal(broker.submitPrintJob({ format: "pdf" }).error, "size-required");
    assert.equal(broker.submitPrintJob({ format: "pdf", sizeBytes: 1001 }).error, "job-too-large");
    assert.equal(broker.submitPrintJob({ format: "pdf", sizeBytes: 10, copies: 0 }).error, "invalid-copies");
    assert.equal(broker.submitPrintJob({ format: "pdf", sizeBytes: 10, copies: 100 }).error, "invalid-copies");

    assert.equal(broker.submitPrintJob({ jobId: "j1", format: "pdf", sizeBytes: 10 }).ok, true);
    assert.equal(broker.submitPrintJob({ jobId: "j1", format: "pdf", sizeBytes: 10 }).error, "duplicate-job-id");
    assert.equal(broker.submitPrintJob({ jobId: "j2", format: "raw", sizeBytes: 10 }).ok, true);
    assert.equal(broker.submitPrintJob({ jobId: "j3", format: "pdf", sizeBytes: 10 }).error, "queue-full");

    const failed = broker.failPrintJob("j1", "paper-jam");
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.error, "paper-jam");
    // Terminal jobs cannot transition.
    assert.equal(broker.completePrintJob("j1")?.status, "failed");
    assert.equal(broker.cancelPrintJob("j1")?.status, "failed");
    assert.equal(broker.completePrintJob("missing"), null);

    const done = broker.completePrintJob("j2");
    assert.equal(done?.status, "completed");
    const stats = broker.getPrintStats();
    assert.equal(stats.failed, 1);
    assert.equal(stats.completed, 1);
    assert.equal(stats.queued, 0);
    const types = broker.getAuditLog().map((e) => e.type);
    assert.ok(types.includes("print.queued"));
    assert.ok(types.includes("print.failed"));
    assert.ok(types.includes("print.completed"));
    assert.ok(types.includes("print.rejected"));
  });

  it("getState summarizes devices, policy, print stats and audit count; reset clears runtime", () => {
    const broker = new PeripheralRedirectBroker({ allowlist: ["1234:5678"] });
    broker.registerDevice({ vid: 0x1234, pid: 0x5678 });
    broker.submitPrintJob({ format: "pdf", sizeBytes: 42 });
    const state = broker.getState();
    assert.equal(state.devices.length, 1);
    assert.deepEqual(state.policy.allowlist, ["1234:5678"]);
    assert.equal(state.printStats.queued, 1);
    assert.ok(state.auditCount >= 2);

    broker.reset();
    assert.equal(broker.listDevices().length, 0);
    assert.equal(broker.getPrintStats().totalJobs, 0);
    assert.equal(broker.getAuditLog().length, 0);
    assert.deepEqual(broker.getPolicy().allowlist, ["1234:5678"], "policy survives reset");
  });
});
