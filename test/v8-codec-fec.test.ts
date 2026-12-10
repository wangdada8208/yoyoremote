/**
 * YoYoRemote v8 — Multi-Codec Negotiation, CodecDetectorProbe, NACK/RTX
 * Ring + PLI/FIR throttle, XOR FEC + headroom governor, ABR v2 tests.
 *
 * Run: node --test test/v8-codec-fec.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as P from "@yoyoremote/protocol";
import {
  CodecNegotiator,
  CodecDetectorProbe,
  RtxPacketRing,
  XorFecEngine,
  BitrateAbrV2,
  buildNackFrame,
  buildPliFrame,
  buildFirFrame,
  encodeCodecFrame,
  frameTypeForCodec,
  webCodecsProfileFor,
  xorParity,
  ffmpegEncoderFor,
  ffmpegDecoderFor,
  ffmpegPixFmt,
  encoderCapsFromProbe,
  ABR_V2_MIN_KBPS,
  ABR_V2_MAX_KBPS,
  ABR_V2_MIN_FPS,
  ABR_V2_MAX_FPS,
  DEFAULT_FEC_GROUP_SIZE,
  type EncoderCaps,
  type DecoderCaps,
  type ProbeCombo,
} from "../packages/agent/src/v8-codec-fec.ts";

const ROOM = "room-v8-codecfec";

const modernHost: EncoderCaps[] = [
  { codec: "av1", hardware: true, chroma: ["420"], bitDepths: [8, 10], hdr: true, impl: "av1_nvenc", maxWidth: 3840, maxHeight: 2160, maxFps: 120 },
  { codec: "h265", hardware: true, chroma: ["420", "444"], bitDepths: [8, 10], hdr: true, impl: "hevc_nvenc", maxWidth: 3840, maxHeight: 2160, maxFps: 120 },
  { codec: "h264", hardware: true, chroma: ["420", "444"], bitDepths: [8], impl: "h264_nvenc", maxWidth: 3840, maxHeight: 2160, maxFps: 144 },
];
const modernClient: DecoderCaps[] = [
  { codec: "av1", hardware: true, chroma: ["420"], bitDepths: [8, 10], hdr: true, profile: "av01.0.08M.10.0.110.01", maxWidth: 3840, maxHeight: 2160, maxFps: 120 },
  { codec: "h265", hardware: true, chroma: ["420", "444"], bitDepths: [8, 10], hdr: true, profile: "hvc1.1.6.L123.B0", maxWidth: 3840, maxHeight: 2160, maxFps: 120 },
  { codec: "h264", hardware: true, chroma: ["420", "444"], bitDepths: [8], profile: "avc1.640028", maxWidth: 3840, maxHeight: 2160, maxFps: 144 },
];
const modernProfile = { role: "controller" as const, platform: "windows" as const, gpuName: "NVIDIA GeForce RTX 4090", driverYear: 2025, hasHwH264: true };

// ---------------------------------------------------------------------------
// CodecNegotiator — codec x chroma x depth matrix + GPU policy overrides
// ---------------------------------------------------------------------------

test("negotiator prefers AV1 8-bit 420 on modern HW/HW pair (SDR default)", () => {
  const n = new CodecNegotiator();
  const r = n.negotiate({ hostEncoders: modernHost, clientDecoders: modernClient, hardwareProfile: modernProfile, width: 1920, height: 1080, fps: 60 })!;
  assert.ok(r);
  assert.equal(r.codec, "av1");
  assert.equal(r.chroma, "420");
  assert.equal(r.bitDepth, 8);
  assert.equal(r.hdr, false);
  assert.equal(r.encoderHardware, true);
  assert.equal(r.decoderHardware, true);
  assert.equal(r.width, 1920);
  assert.equal(r.height, 1080);
  assert.equal(r.fps, 60);
  assert.equal(r.policy.disableH265, false);
  assert.deepEqual(r.policy.matchedRules, []);
  assert.ok(r.ranked.length >= 3);
  assert.equal(r.ranked[0]!.codec, "av1");
});

test("negotiator honours 10-bit + HDR when source is HDR and both ends support it", () => {
  const n = new CodecNegotiator();
  const r = n.negotiate({
    hostEncoders: modernHost, clientDecoders: modernClient, hardwareProfile: modernProfile,
    sourceHdr: true, preferHdr: true, width: 3840, height: 2160, fps: 60,
  })!;
  assert.equal(r.codec, "av1");
  assert.equal(r.bitDepth, 10);
  assert.equal(r.hdr, true);
  assert.ok(r.reasons.some((s) => s.includes("HDR")));
});

test("negotiator honours 444 preference for h265/h264 but never offers AV1 444", () => {
  const n = new CodecNegotiator();
  const r = n.negotiate({
    hostEncoders: modernHost, clientDecoders: modernClient, hardwareProfile: modernProfile,
    prefer444: true, preferCodec: "h265",
  })!;
  assert.equal(r.codec, "h265");
  assert.equal(r.chroma, "444");

  // Even a lying host claiming AV1 444 must be clamped to 420.
  const lyingHost: EncoderCaps[] = [{ codec: "av1", hardware: true, chroma: ["444", "420"], bitDepths: [8] }];
  const r2 = n.negotiate({
    hostEncoders: lyingHost,
    clientDecoders: [{ codec: "av1", chroma: ["444", "420"], bitDepths: [8] }],
    hardwareProfile: modernProfile, prefer444: true,
  })!;
  assert.equal(r2.chroma, "420");
});

test("disableH265 policy (GTX 980 controller) removes HEVC deterministically", () => {
  const n = new CodecNegotiator();
  const r = n.negotiate({
    hostEncoders: modernHost.filter((e) => e.codec !== "av1"),
    clientDecoders: modernClient,
    hardwareProfile: { role: "controller", platform: "windows", gpuName: "NVIDIA GeForce GTX 980" },
  })!;
  assert.ok(r);
  assert.equal(r.policy.disableH265, true);
  assert.notEqual(r.codec, "h265");
  assert.equal(r.codec, "h264");
  assert.ok(r.rejected.some((x) => x.codec === "h265" && x.reason.includes("disableH265")));
  assert.ok(r.policy.matchedRules.includes("legacy-gpu-hevc-blacklist"));
});

test("forceSoftwareDecoder policy pins decoderHardware=false with reason trace", () => {
  const n = new CodecNegotiator();
  // Windows controller, driverYear 2024 -> force-software-decoder rule fires.
  const r = n.negotiate({
    hostEncoders: modernHost, clientDecoders: modernClient,
    hardwareProfile: { role: "controller", platform: "windows", gpuName: "NVIDIA GeForce RTX 4090", driverYear: 2024, hasHwH264: true },
  })!;
  assert.equal(r.policy.forceSoftwareDecoder, true);
  assert.equal(r.decoderHardware, false);
  assert.ok(r.reasons.some((s) => s.includes("forceSoftwareDecoder")));
});

test("maxDecoderCap (Lenovo TB371FC) caps negotiated geometry and fps", () => {
  const n = new CodecNegotiator();
  const r = n.negotiate({
    hostEncoders: modernHost, clientDecoders: modernClient,
    hardwareProfile: { role: "controller", platform: "android", brand: "Lenovo", model: "TB371FC" },
    width: 3840, height: 2160, fps: 120,
  })!;
  assert.ok(r);
  assert.ok(r.policy.maxDecoderCap);
  assert.equal(r.width, 1920);
  assert.equal(r.height, 1080);
  assert.equal(r.fps, 60);
  assert.ok(r.reasons.some((s) => s.includes("maxDecoderCap")));
});

test("prefer_tile_diff policy (weak 2-core headless host) wins tile rung", () => {
  const n = new CodecNegotiator();
  const r = n.negotiate({
    hostEncoders: modernHost, clientDecoders: modernClient,
    hardwareProfile: { ...modernProfile, cpuCores: 2, headless: true, hasHwH264: false },
  })!;
  assert.equal(r.codec, "tile");
  assert.equal(r.policy.preferredCodec, "tile");
  assert.ok(r.reasons.some((s) => s.includes("prefer_tile_diff")));
});

test("negotiator falls through broken/absent codecs to a viable rung, never crashes", () => {
  const n = new CodecNegotiator();
  // Client without AV1/HEVC decode (old tablet): only H.264 HW + tile.
  const r = n.negotiate({
    hostEncoders: modernHost,
    clientDecoders: [{ codec: "h264", hardware: true, chroma: ["420"], bitDepths: [8], profile: "avc1.42E01E" }],
    hardwareProfile: modernProfile,
  })!;
  assert.equal(r.codec, "h264");
  assert.equal(r.chroma, "420");
  assert.ok(r.rejected.some((x) => x.codec === "av1"));
  assert.ok(r.rejected.some((x) => x.codec === "h265"));

  // Nothing in common at all -> tile-diff still negotiates (zero-encode).
  const r2 = n.negotiate({
    hostEncoders: [{ codec: "av1", hardware: false, chroma: ["420"], bitDepths: [8] }],
    clientDecoders: [{ codec: "h264", chroma: ["420"], bitDepths: [8] }],
    hardwareProfile: modernProfile,
  })!;
  assert.equal(r2.codec, "tile");

  // Tile disabled + nothing in common -> explicit null (no black-frame lie).
  const r3 = n.negotiate({
    hostEncoders: [{ codec: "av1", hardware: false, chroma: ["420"], bitDepths: [8] }],
    clientDecoders: [{ codec: "h264", chroma: ["420"], bitDepths: [8] }],
    hardwareProfile: modernProfile, allowTileFallback: false,
  });
  assert.equal(r3, null);
});

test("negotiator builds media.codec.offer/answer control messages a v8 peer accepts", () => {
  const n = new CodecNegotiator();
  const r = n.negotiate({ hostEncoders: modernHost, clientDecoders: modernClient, hardwareProfile: modernProfile })!;
  const offer = n.buildOffer(ROOM, r);
  assert.equal(offer.type, "media.codec.offer");
  assert.ok(P.isMediaCodecOfferMsg(offer), JSON.stringify(offer));
  const answer = n.buildAnswer(ROOM, r);
  assert.equal(answer.type, "media.codec.answer");
  assert.equal(answer.codec, "av1");
  assert.ok(P.isMediaCodecAnswerMsg(answer), JSON.stringify(answer));
});

test("codec frame dispatch writes the right VIDEO_* FrameType", () => {
  const cases: Array<[Parameters<typeof encodeCodecFrame>[0], number]> = [
    ["h264", P.FrameType.VIDEO_H264],
    ["h265", P.FrameType.VIDEO_H265],
    ["av1", P.FrameType.VIDEO_AV1],
    ["tile", P.FrameType.VIDEO_TILE_DIFF],
  ];
  for (const [codec, expected] of cases) {
    assert.equal(frameTypeForCodec(codec), expected);
    const buf = encodeCodecFrame(codec, {
      seq: 7, timestampMs: 99, roomId: ROOM, width: 640, height: 360,
      payload: new Uint8Array([1, 2, 3, 4]), keyframe: true,
    });
    const dec = P.decodeMediaFrame(buf)!;
    assert.equal(dec.type, expected);
    assert.equal(dec.seq, 7);
    assert.ok(dec.flags & P.FrameFlags.KEYFRAME);
  }
  assert.match(webCodecsProfileFor("h264", "420", 8), /^avc1\./);
  assert.match(webCodecsProfileFor("h265", "420", 10), /^hvc1\./);
  assert.match(webCodecsProfileFor("av1", "420", 8), /^av01\./);
});

// ---------------------------------------------------------------------------
// CodecDetectorProbe — injected runner (deterministic) + BATCH_DIAG format
// ---------------------------------------------------------------------------

test("CodecDetectorProbe with injected runner emits structured BATCH_DIAG and BATCH_DONE", async () => {
  // Sabotaged impl: hevc_nvenc listed but fails at create stage.
  const probe = new CodecDetectorProbe({
    impl: "nvenc",
    combos: [
      { kind: "encoder", impl: "nvenc", codec: "h264", chroma: "420", bitDepth: 8, width: 1280, height: 720 },
      { kind: "encoder", impl: "nvenc", codec: "h265", chroma: "420", bitDepth: 10, width: 1280, height: 720 },
      { kind: "decoder", impl: "nvdec", codec: "av1", chroma: "420", bitDepth: 8, width: 1280, height: 720 },
    ],
    runner: (combo) => {
      if (combo.codec === "h265") return { stage: "create", result: "fail", error: "NVENC init failed", errorCategory: "create" };
      return { stage: "drain", result: "ok" };
    },
  });
  const report = await probe.probeBatch();
  assert.equal(report.done, true);
  assert.equal(report.passed, 2);
  assert.equal(report.failed, 1);
  assert.equal(report.lines.at(-1), "BATCH_DONE");
  assert.ok(report.lines.some((l) => l.startsWith("BATCH_DIAG,impl=nvenc,kind=encoder,codec=h264,chroma=420,bitdepth=8,size=1280x720,stage=drain,result=ok")));
  assert.ok(report.lines.some((l) => l.includes("codec=h265") && l.includes("result=fail")));
  // Round-trip through the UU-style parser.
  const parsed = CodecDetectorProbe.parseBatchOutput(report.lines.join("\n"), { impl: "nvenc" });
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.done, true);
  assert.equal(parsed.passed, 2);
  // Broken encoder yields NO negotiable caps (evidence acceptance §4.5).
  const caps = encoderCapsFromProbe(report);
  assert.deepEqual(caps.map((c) => c.codec).sort(), ["h264"]);
});

test("CodecDetectorProbe runner exceptions/timeouts become per-combo fails, batch survives", async () => {
  const probe = new CodecDetectorProbe({
    impl: "software",
    timeoutMs: 20,
    combos: [
      { kind: "encoder", impl: "software", codec: "h264", chroma: "420", bitDepth: 8, width: 640, height: 360 },
      { kind: "encoder", impl: "software", codec: "h265", chroma: "420", bitDepth: 8, width: 640, height: 360 },
    ],
    runner: (combo) => {
      if (combo.codec === "h264") throw new Error("driver exploded");
      return new Promise(() => {}); // never resolves -> timeout
    },
  });
  const report = await probe.probeBatch();
  assert.equal(report.failed, 2);
  assert.equal(report.rows[0]!.error, "probe_exception");
  assert.equal(report.rows[1]!.error, "probe_timeout");
  assert.equal(report.lines.at(-1), "BATCH_DONE");
});

test("ffmpeg mapping helpers and default combo matrix are complete", () => {
  assert.equal(ffmpegEncoderFor("nvenc", "h265"), "hevc_nvenc");
  assert.equal(ffmpegEncoderFor("software", "av1"), "libsvtav1");
  assert.equal(ffmpegDecoderFor("nvdec", "h264"), "h264_cuvid");
  assert.equal(ffmpegPixFmt("444", 10), "yuv444p10le");
  assert.equal(ffmpegPixFmt("420", 8), "yuv420p");
  const combos = CodecDetectorProbe.defaultCombos("software");
  // 2 kinds x 3 codecs x 2 chroma x 2 depths x 1 size
  assert.equal(combos.length, 24);
});

test("CodecDetectorProbe real ffmpeg path probes libx264 software encode ok", async () => {
  const probe = new CodecDetectorProbe({
    impl: "software",
    combos: [
      { kind: "encoder", impl: "software", codec: "h264", chroma: "420", bitDepth: 8, width: 320, height: 240 },
    ],
    timeoutMs: 8000,
  });
  const row = await probe.probeOne(probeRowH264());
  // Host ffmpeg (conda 9.x w/ libx264) must actually encode one frame.
  assert.equal(row.result, "ok", `ffmpeg probe failed: ${row.error} ${row.message ?? ""}`);
  assert.equal(row.codec, "h264");
  // Broken impl mapping: amf on this Linux box must fail cleanly, not throw.
  const bad = await probe.probeOne({ kind: "encoder", impl: "amf", codec: "h264", chroma: "420", bitDepth: 8, width: 320, height: 240 });
  assert.equal(bad.result, "fail");
});
function probeRowH264(): ProbeCombo {
  return { kind: "encoder", impl: "software", codec: "h264", chroma: "420", bitDepth: 8, width: 320, height: 240 };
}

test("parseBatchOutput reads UU-style BATCH_DIAG/BATCH_ERROR/BATCH_DONE exactly", () => {
  const text = [
    "BATCH_DIAG,decoder=D3D11H265Decoder,decoder_name=D3D11H265Decoder,codec=h265,codec_name=H265,chroma=420,chroma_name=NV12,bitdepth=10,size=1920x1080,stage=drain,result=ok,error=,error_category=,error_message=",
    "BATCH_ERROR,failed to init D3D11 for adapter 0",
    "BATCH_DONE",
  ].join("\n");
  const report = CodecDetectorProbe.parseBatchOutput(text);
  assert.equal(report.done, true);
  assert.equal(report.errors.length, 1);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0]!.codec, "h265");
  assert.equal(report.rows[0]!.bitDepth, 10);
  assert.equal(report.rows[0]!.width, 1920);
});

// ---------------------------------------------------------------------------
// RtxPacketRing — NACK hit/miss/expiry/exhaustion + PLI/FIR throttle
// ---------------------------------------------------------------------------

test("RTX ring stores frames and answers NACK with hit/miss classification", () => {
  let now = 1000;
  const ring = new RtxPacketRing({ capacity: 4, now: () => now });
  for (let seq = 1; seq <= 4; seq++) {
    ring.store(seq, new Uint8Array([seq, seq, seq]), { isKeyframe: seq === 1 });
  }
  assert.equal(ring.size, 4);
  // Eviction: storing seq 5 pushes out seq 1.
  ring.store(5, new Uint8Array([5]));
  assert.equal(ring.has(1), false);
  const res = ring.handleNack([2, 99]);
  assert.deepEqual(res.retransmits.map((r) => r.seq), [2]);
  assert.deepEqual([...res.retransmits[0]!.payload], [2, 2, 2]);
  assert.deepEqual(res.missed, [99]);
  assert.deepEqual(res.expired, []);
  assert.equal(ring.stats.hits >= 1, true);
});

test("RTX ring expires old frames, enforces retry cap and byte budget", () => {
  let now = 0;
  const ring = new RtxPacketRing({ capacity: 16, maxAgeMs: 1000, maxRetries: 2, now: () => now });
  ring.store(10, new Uint8Array(100));
  ring.store(11, new Uint8Array(50));
  now = 500;
  const first = ring.handleNack([10, 11]);
  assert.equal(first.retransmits.length, 2);
  now = 900;
  const second = ring.handleNack([10], { budgetBytes: 10 });
  assert.deepEqual(second.deferred, [10]); // 100B frame > 10B budget, retry preserved
  const third = ring.handleNack([10]);
  assert.equal(third.retransmits.length, 1); // second successful retry (count=2)
  const fourth = ring.handleNack([10]);
  assert.deepEqual(fourth.exhausted, [10]); // never_nack_more after maxRetries
  now = 2001;
  const fifth = ring.handleNack([11]);
  assert.deepEqual(fifth.expired, [11]);
  assert.equal(ring.has(11), false);
  assert.ok(ring.stats.expired >= 1);
});

test("RTX ring acknowledge/prune and byte-budget eviction", () => {
  let now = 0;
  const ring = new RtxPacketRing({ capacity: 100, maxBytes: 250, maxAgeMs: 1000, now: () => now });
  ring.store(1, new Uint8Array(100));
  ring.store(2, new Uint8Array(100));
  ring.store(3, new Uint8Array(100)); // 300 > 250 -> evicts seq 1
  assert.equal(ring.has(1), false);
  assert.equal(ring.bytes, 200);
  assert.equal(ring.acknowledge(2), true);
  assert.equal(ring.acknowledge(2), false);
  now = 5000;
  assert.equal(ring.prune(), 1);
  assert.equal(ring.size, 0);
});

test("PLI/FIR throttle dedups storms (500ms/250ms) and counts unanswered", () => {
  const ring = new RtxPacketRing({});
  assert.equal(ring.tryRequestPli(1000), true);
  assert.equal(ring.tryRequestPli(1100), false); // storm suppressed
  assert.equal(ring.tryRequestPli(1499), false);
  assert.equal(ring.tryRequestPli(1500), true); // exactly at min interval
  const fir1 = ring.requestKeyframe("fir", 2000);
  assert.equal(fir1.send, true);
  const fir2 = ring.requestKeyframe("fir", 2100);
  assert.equal(fir2.send, false);
  assert.equal(fir2.retryInMs, 150);
  assert.equal(fir1.firCount, 1);
  assert.equal(ring.stats.unansweredKeyframes, 3); // 2 PLI + 1 FIR admitted
  ring.noteKeyframeSent();
  assert.equal(ring.stats.unansweredKeyframes, 0);
  ring.resetKeyframeThrottle();
  assert.equal(ring.tryRequestPli(2200), true);
});

test("NACK/PLI/FIR feedback frames round-trip through MEDIA_FEEDBACK codec", () => {
  const nack = P.decodeMediaFeedbackFrame(P.decodeMediaFrame(buildNackFrame({ seq: 1, timestampMs: 5, roomId: ROOM, seqs: [41, 42] }))!)!;
  assert.deepEqual(nack.seqs, [41, 42]);
  assert.equal(nack.kind, P.MediaFeedbackKind.NACK);
  const pli = P.decodeMediaFeedbackFrame(P.decodeMediaFrame(buildPliFrame({ seq: 2, timestampMs: 6, roomId: ROOM, atSeq: 42 }))!)!;
  assert.equal(pli.kind, P.MediaFeedbackKind.PLI);
  assert.equal(pli.extra, 42);
  const fir = P.decodeMediaFeedbackFrame(P.decodeMediaFrame(buildFirFrame({ seq: 3, timestampMs: 7, roomId: ROOM }))!)!;
  assert.equal(fir.kind, P.MediaFeedbackKind.FIR);
  // Full sender loop: NACK frame -> ring retransmit.
  const ring = new RtxPacketRing({});
  ring.store(42, new Uint8Array([9, 9]));
  const res = ring.handleNack(nack.seqs!);
  assert.deepEqual(res.retransmits.map((r) => r.seq), [42]);
  assert.deepEqual(res.missed, [41]);
});

// ---------------------------------------------------------------------------
// XorFecEngine — single-loss recovery roundtrip + headroom governor
// ---------------------------------------------------------------------------

function packet(seq: number, len: number): FecPacketFixture {
  const data = new Uint8Array(len);
  for (let i = 0; i < len; i++) data[i] = (seq * 31 + i * 7) & 0xff;
  return { seq, data };
}
type FecPacketFixture = { seq: number; data: Uint8Array };

test("xorParity is the XOR of zero-padded packets", () => {
  const parity = xorParity([new Uint8Array([0xff, 0x0f]), new Uint8Array([0x0f])]);
  assert.deepEqual([...parity], [0xf0, 0x0f]);
});

test("XOR FEC recovers any single lost packet in a group (exact length)", () => {
  const fec = new XorFecEngine({ groupSize: 4 });
  const group = [packet(100, 5), packet(101, 9), packet(102, 3), packet(103, 7)];
  const repair = fec.encodeGroup(group)!;
  assert.ok(repair);
  assert.equal(repair.baseSeq, 100);
  assert.equal(repair.groupSize, 4);
  assert.equal(repair.maxLen, 9);
  for (const lostIdx of [0, 1, 2, 3]) {
    const received = new Map(group.filter((_, i) => i !== lostIdx).map((p) => [p.seq, p.data]));
    const recovered = fec.recoverMissing(received, repair)!;
    assert.ok(recovered, `lost idx ${lostIdx} must recover`);
    assert.equal(recovered.seq, group[lostIdx]!.seq);
    assert.deepEqual([...recovered.payload], [...group[lostIdx]!.data]);
  }
  // No loss -> nothing to recover. Two losses -> unrecoverable (counted).
  const full = new Map(group.map((p) => [p.seq, p.data]));
  assert.equal(fec.recoverMissing(full, repair), null);
  const twoGone = new Map(group.slice(2).map((p) => [p.seq, p.data]));
  assert.equal(fec.recoverMissing(twoGone, repair), null);
  assert.ok(fec.governor.unrecoverableGroups >= 1);
  assert.ok(fec.governor.recoveredPackets >= 4);
});

test("FEC repair survives the MEDIA_FEEDBACK FEC_REPAIR wire roundtrip", () => {
  const fec = new XorFecEngine({});
  const group = [packet(200, 8), packet(201, 4), packet(202, 6)];
  const repair = fec.encodeGroup(group)!;
  const wire = fec.encodeRepairFrame(repair, { seq: 900, timestampMs: 1234, roomId: ROOM });
  const decoded = P.decodeMediaFrame(wire)!;
  assert.equal(decoded.type, P.FrameType.MEDIA_FEEDBACK);
  assert.equal(decoded.width, P.MediaFeedbackKind.FEC_REPAIR);
  const parsed = fec.decodeRepairFrame(wire)!;
  assert.ok(parsed);
  assert.equal(parsed.baseSeq, 200);
  assert.deepEqual(parsed.lengths, [8, 4, 6]);
  assert.deepEqual([...parsed.parity], [...repair.parity]);
  const received = new Map([[200, group[0]!.data], [202, group[2]!.data]]);
  const recovered = fec.recoverMissing(received, parsed)!;
  assert.deepEqual([...recovered.payload], [...group[1]!.data]);
  // Non-consecutive groups are rejected loudly (addressing invariant).
  assert.throws(() => fec.encodeGroup([packet(300, 3), packet(305, 3)]), /consecutive/);
});

test("headroom governor suppresses FEC on sustained overuse, resumes on safe headroom", () => {
  const fec = new XorFecEngine({ suppressBelowRatio: 0.1, resumeAboveRatio: 0.2 });
  const group = [packet(400, 4), packet(401, 4)];
  assert.ok(fec.encodeGroup(group)); // healthy start: FEC on
  // One bad sample must NOT flap (streak hysteresis).
  fec.updateHeadroom({ headroomRatio: 0.02, nowMs: 1000 });
  assert.equal(fec.fecEnabled, true);
  fec.updateHeadroom({ headroomRatio: 0.02, nowMs: 1100 });
  fec.updateHeadroom({ headroomRatio: 0.01, nowMs: 1200 });
  assert.equal(fec.fecEnabled, false);
  assert.equal(fec.governor.reason, "sustained_overuse");
  assert.equal(fec.encodeGroup(group), null); // suppressed: no overhead spent
  assert.ok(fec.governor.suppressedGroups >= 1);
  // Neutral zone holds suppression; sustained safe headroom resumes.
  fec.updateHeadroom({ headroomRatio: 0.15, nowMs: 1300 });
  assert.equal(fec.fecEnabled, false);
  fec.updateHeadroom({ estimatedKbps: 10000, currentKbps: 5000, nowMs: 1400 });
  fec.updateHeadroom({ headroomRatio: 0.5, nowMs: 1500 });
  fec.updateHeadroom({ headroomRatio: 0.5, nowMs: 1600 });
  assert.equal(fec.fecEnabled, true);
  assert.equal(fec.governor.reason, "safe_headroom");
  assert.ok(fec.encodeGroup(group));
  // Heavy loss also counts as overuse even with nominal headroom.
  fec.setHeadroomRatio(0.9);
  fec.updateHeadroom({ headroomRatio: 0.9, lossRate: 0.3 });
  fec.updateHeadroom({ headroomRatio: 0.9, lossRate: 0.3 });
  fec.updateHeadroom({ headroomRatio: 0.9, lossRate: 0.3 });
  assert.equal(fec.fecEnabled, false);
  const cfg = fec.toFecConfigMsg(ROOM);
  assert.equal(cfg.type, "media.fec.config");
  assert.equal(cfg.groupSize, DEFAULT_FEC_GROUP_SIZE);
  assert.ok(P.isMediaFecConfigMsg(cfg));
});

// ---------------------------------------------------------------------------
// BitrateAbrV2 — convergence, bounds, hysteresis
// ---------------------------------------------------------------------------

test("ABR v2 stays inside 300..80000 kbps / 5..144 fps under adversarial samples", () => {
  const abr = new BitrateAbrV2({ initialBitrateKbps: 2500, initialFps: 30 });
  assert.equal(ABR_V2_MIN_KBPS, 300);
  assert.equal(ABR_V2_MAX_KBPS, 80000);
  let now = 0;
  for (let i = 0; i < 200; i++) {
    now += 100;
    const s = abr.feed({ rttMs: 900, lossRate: 0.4, oneWayDelayMs: 800 + i * 30, nowMs: now });
    assert.ok(s.bitrateKbps >= 300 && s.bitrateKbps <= 80000, `kbps ${s.bitrateKbps}`);
    assert.ok(s.fps >= 5 && s.fps <= 144, `fps ${s.fps}`);
  }
  assert.equal(abr.current.bitrateKbps, 300);
  for (let i = 0; i < 500; i++) {
    now += 100;
    const s = abr.feed({ rttMs: 20, lossRate: 0, oneWayDelayMs: 10, nowMs: now });
    assert.ok(s.bitrateKbps <= 80000 && s.fps <= 144);
  }
  assert.equal(abr.current.bitrateKbps, 80000);
  assert.equal(abr.current.fps, 144);
});

test("ABR v2 converges: cuts under loss/gradient, ramps smoothly under healthy link", () => {
  const abr = new BitrateAbrV2({ initialBitrateKbps: 10000, initialFps: 60 });
  let now = 0;
  // Healthy link: steady ramp-up, never a >20% jump in one sample-to-state gap
  // beyond the +8%-per-3-samples probe discipline.
  let prev = abr.current.bitrateKbps;
  let maxJumpRatio = 0;
  for (let i = 0; i < 60; i++) {
    now += 100;
    const s = abr.feed({ rttMs: 30, lossRate: 0.001, oneWayDelayMs: 15, nowMs: now });
    if (s.bitrateKbps !== prev) maxJumpRatio = Math.max(maxJumpRatio, s.bitrateKbps / prev);
    prev = s.bitrateKbps;
  }
  assert.ok(abr.current.bitrateKbps > 10000, "healthy link must probe upward");
  assert.ok(maxJumpRatio <= 1.09, `smooth ramp violated: jump x${maxJumpRatio}`);
  assert.ok(abr.diagnostics.delayGradientMsPerSec !== null);
  // Congestion storm (rising delay gradient + loss): must step DOWN quickly.
  const before = abr.current.bitrateKbps;
  for (let i = 0; i < 12; i++) {
    now += 100;
    abr.feed({ rttMs: 280, lossRate: 0.08, oneWayDelayMs: 140 + i * 25, nowMs: now });
  }
  assert.ok(abr.current.bitrateKbps < before * 0.85, `expected congestion cut from ${before}, got ${abr.current.bitrateKbps}`);
  assert.equal(abr.diagnostics.overuse, true);
  assert.ok(abr.diagnostics.ewmaLossRate! > 0.05);
});

test("ABR v2 hysteresis: single bad sample does not cut, bounds clamp on reset", () => {
  const abr = new BitrateAbrV2({ initialBitrateKbps: 5000, initialFps: 60 });
  abr.feed({ rttMs: 350, lossRate: 0.09, nowMs: 1000 });
  assert.equal(abr.current.bitrateKbps, 5000); // first overloaded sample held
  abr.feed({ rttMs: 350, lossRate: 0.09, nowMs: 1100 });
  assert.ok(abr.current.bitrateKbps < 5000); // second consecutive -> step down
  // Severe loss cuts immediately.
  const abr2 = new BitrateAbrV2({ initialBitrateKbps: 20000, initialFps: 120 });
  abr2.feed({ lossRate: 0.5, nowMs: 1000 });
  assert.ok(abr2.current.bitrateKbps < 20000);
  // Reset clamps to the documented bounds.
  const s = abr.reset(999999, 9999);
  assert.equal(s.bitrateKbps, 80000);
  assert.equal(s.fps, 144);
  const s2 = abr.reset(1, 1);
  assert.equal(s2.bitrateKbps, 300);
  assert.equal(s2.fps, 5);
});

test("end-to-end: negotiate -> RTX recovery loop -> FEC rescue -> ABR reacts to loss", () => {
  const n = new CodecNegotiator();
  const negotiated = n.negotiate({ hostEncoders: modernHost, clientDecoders: modernClient, hardwareProfile: modernProfile, width: 1920, height: 1080, fps: 60 })!;
  assert.equal(negotiated.codec, "av1");
  const ring = new RtxPacketRing({});
  const fec = new XorFecEngine({ groupSize: 3 });
  const abr = new BitrateAbrV2({ initialBitrateKbps: 8000, initialFps: 60 });
  const frames = [packet(500, 64), packet(501, 32), packet(502, 48)];
  let repairWire: Buffer | null = null;
  for (const f of frames) ring.store(f.seq, f.data);
  const repair = fec.encodeGroup(frames)!;
  repairWire = fec.encodeRepairFrame(repair, { seq: 999, timestampMs: 1, roomId: ROOM });
  // Packet 501 lost on the wire; receiver NACKs 501; ring RTX rescues it.
  const res = ring.handleNack([501]);
  assert.equal(res.retransmits.length, 1);
  // Even without RTX, the FEC repair alone would have rescued it.
  const parsed = fec.decodeRepairFrame(repairWire)!;
  const recovered = fec.recoverMissing(new Map([[500, frames[0]!.data], [502, frames[2]!.data]]), parsed)!;
  assert.deepEqual([...recovered.payload], [...frames[1]!.data]);
  // ABR sees the loss interval and backs off within its bounds.
  const s = abr.feed({ rttMs: 260, lossRate: 0.3, nowMs: 5000 });
  assert.ok(s.bitrateKbps <= 8000 && s.bitrateKbps >= ABR_V2_MIN_KBPS);
  assert.ok(ring.tryRequestPli(6000));
});
