/**
 * v9 HW encoder tests — vendor x codec catalog, per-vendor ffmpeg argv
 * (ultra-low-latency, 10-bit HDR10, 4:4:4), probe verification filtering,
 * media.hw.report protocol compliance, MultiCodecHwPipeline hot-switching
 * (H.264 -> H.265 -> AV1 -> Tile), forceKeyframe, and a real local-ffmpeg
 * libx264/libx265 smoke when ffmpeg is installed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  HwEncoderCatalog,
  HW_ENCODER_CATALOG,
  MultiCodecHwPipeline,
  buildFfmpegArgs,
  buildSyntheticAccessUnit,
  encodeFrameOnceWithFfmpeg,
  ffmpegEncoderFor,
  frameTypeForHwCodec,
  getHwEncoderEntry,
  getHwEncoderEntryByFfmpegName,
  pixFmtForHwEncoder,
  probeHwEncoders,
  resolveHwConfig,
  type HwProbeRunner,
} from "../packages/agent/src/v9-hw-encoder.ts";
import {
  FrameType,
  decodeMediaFrame,
  decodeTileDiffPayload,
  isMediaHdrConfigMsg,
  isMediaHwReportMsg,
  isMediaPipelineSwitchMsg,
} from "../packages/protocol/src/index.ts";

const ROOM = "room-v9-hw";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function valAfter(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function hasPair(args: string[], flag: string, value: string): boolean {
  // Some flags occur twice legitimately (-pix_fmt input vs output, -f input vs
  // output muxer); match any occurrence.
  return args.some((a, i) => a === flag && args[i + 1] === value);
}

function joined(args: string[]): string {
  return args.join(" ");
}

/** Patterned RGBA8888 frame (frame-dependent luma). */
function makeRgba(w: number, h: number, seed = 0): Buffer {
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      buf[i] = (x + seed * 31) & 0xff;
      buf[i + 1] = (y + seed * 17) & 0xff;
      buf[i + 2] = (x ^ y ^ seed) & 0xff;
      buf[i + 3] = 0xff;
    }
  }
  return buf;
}

function ffmpegInstalled(): boolean {
  try {
    return spawnSync("ffmpeg", ["-hide_banner", "-version"], { stdio: "ignore", timeout: 3000 }).status === 0;
  } catch {
    return false;
  }
}

const HAS_FFMPEG = ffmpegInstalled();

function okRunner(accept: (args: string[]) => boolean): HwProbeRunner {
  return (args) =>
    accept(args)
      ? { status: 0, stdout: Buffer.alloc(2048, 0xab), stderr: "" }
      : { status: 1, stdout: Buffer.alloc(0), stderr: "injected failure" };
}

// ---------------------------------------------------------------------------
// Catalog matrix
// ---------------------------------------------------------------------------

describe("HwEncoderCatalog vendor x codec matrix", () => {
  it("covers all 6 encoder vendors plus the tile fallback rung", () => {
    const vendors = new Set(HwEncoderCatalog.map((e) => e.vendor));
    for (const v of ["nvenc", "vaapi", "qsv", "amf", "videotoolbox", "software", "tile"]) {
      assert.ok(vendors.has(v as never), `missing vendor ${v}`);
    }
  });

  it("names the exact ffmpeg encoder for every vendor x codec cell", () => {
    const expected: Array<[string, string, string]> = [
      ["nvenc", "h264", "h264_nvenc"], ["nvenc", "h265", "hevc_nvenc"], ["nvenc", "av1", "av1_nvenc"],
      ["vaapi", "h264", "h264_vaapi"], ["vaapi", "h265", "hevc_vaapi"], ["vaapi", "av1", "av1_vaapi"],
      ["qsv", "h264", "h264_qsv"], ["qsv", "h265", "hevc_qsv"], ["qsv", "av1", "av1_qsv"],
      ["amf", "h264", "h264_amf"], ["amf", "h265", "hevc_amf"],
      ["videotoolbox", "h264", "h264_videotoolbox"], ["videotoolbox", "h265", "hevc_videotoolbox"],
      ["software", "h264", "libx264"], ["software", "h265", "libx265"], ["software", "av1", "libsvtav1"],
    ];
    for (const [vendor, codec, encoder] of expected) {
      assert.equal(ffmpegEncoderFor(vendor, codec), encoder, `${vendor}/${codec}`);
      assert.equal(getHwEncoderEntryByFfmpegName(encoder)?.vendor, vendor);
      assert.equal(getHwEncoderEntryByFfmpegName(encoder)?.codec, codec);
    }
    assert.equal(HW_ENCODER_CATALOG, HwEncoderCatalog);
  });

  it("has no AV1 encode for amf/videotoolbox and no ffmpeg encoder for tile", () => {
    assert.equal(getHwEncoderEntry("amf", "av1"), undefined);
    assert.equal(getHwEncoderEntry("videotoolbox", "av1"), undefined);
    assert.throws(() => ffmpegEncoderFor("amf", "av1"), /no ffmpeg HW encoder/);
    const tile = getHwEncoderEntry("tile", "tile")!;
    assert.equal(tile.ffmpegEncoder, null);
    assert.equal(tile.hwAccelerated, false);
  });

  it("catalogues HW entries by chroma x bit-depth (h264 HW = 420/8, hevc carries 10-bit + 4:4:4)", () => {
    for (const vendor of ["nvenc", "vaapi", "qsv", "amf", "videotoolbox"]) {
      const h264 = getHwEncoderEntry(vendor, "h264")!;
      assert.deepEqual(h264.chromas, [420], `${vendor} h264 chroma gate`);
      assert.deepEqual(h264.bitDepths, [8], `${vendor} h264 depth gate`);
      assert.equal(h264.hwAccelerated, true);
    }
    const hevc = getHwEncoderEntry("nvenc", "h265")!;
    assert.ok(hevc.pixelFormats.includes("p010le"));
    assert.ok(hevc.pixelFormats.includes("yuv444p"));
    assert.ok(hevc.pixelFormats.includes("yuv444p10le"));
    assert.equal(hevc.supportsHdr10, true);
    assert.ok(getHwEncoderEntry("software", "h264")!.pixelFormats.includes("yuv444p"));
  });

  it("maps (chroma, bitDepth) to surface pixel formats", () => {
    assert.equal(pixFmtForHwEncoder(420, 8, "nvenc"), "nv12");
    assert.equal(pixFmtForHwEncoder(420, 10, "nvenc"), "p010le");
    assert.equal(pixFmtForHwEncoder(444, 8, "qsv"), "yuv444p");
    assert.equal(pixFmtForHwEncoder(444, 10, "vaapi"), "yuv444p10le");
    assert.equal(pixFmtForHwEncoder(420, 8, "software"), "yuv420p");
    assert.equal(pixFmtForHwEncoder(420, 10, "software"), "yuv420p10le");
    assert.equal(pixFmtForHwEncoder(444, 8, "software"), "yuv444p");
    assert.equal(pixFmtForHwEncoder(444, 10, "software"), "yuv444p10le");
  });

  it("frame types are VIDEO_H264=4 / VIDEO_H265=9 / VIDEO_AV1=10 / VIDEO_TILE_DIFF=2", () => {
    assert.equal(frameTypeForHwCodec("h264"), 4);
    assert.equal(frameTypeForHwCodec("h265"), 9);
    assert.equal(frameTypeForHwCodec("av1"), 10);
    assert.equal(frameTypeForHwCodec("tile"), 2);
    assert.equal(FrameType.VIDEO_H264, 4);
    assert.equal(FrameType.VIDEO_H265, 9);
    assert.equal(FrameType.VIDEO_AV1, 10);
    assert.equal(FrameType.VIDEO_TILE_DIFF, 2);
  });
});

// ---------------------------------------------------------------------------
// buildFfmpegArgs per vendor
// ---------------------------------------------------------------------------

describe("buildFfmpegArgs ultra-low-latency argv per vendor", () => {
  const base = { width: 1920, height: 1080, fps: 60, bitrateKbps: 8000 };

  it("nvenc: p1 + ull tune + CBR/VBV + bf=0 + GOP=fps + nv12", () => {
    const args = buildFfmpegArgs({ ...base, vendor: "nvenc", codec: "h264" });
    assert.ok(hasPair(args, "-c:v", "h264_nvenc"));
    assert.ok(hasPair(args, "-preset", "p1"));
    assert.ok(hasPair(args, "-tune", "ull") || hasPair(args, "-tune", "ll"));
    assert.ok(hasPair(args, "-rc", "cbr"));
    assert.ok(hasPair(args, "-b:v", "8000k"));
    assert.ok(hasPair(args, "-maxrate", "8000k"));
    assert.ok(hasPair(args, "-bufsize", "8000k"));
    assert.ok(hasPair(args, "-bf", "0"));
    assert.ok(hasPair(args, "-g", "60"), "GOP=fps");
    assert.ok(hasPair(args, "-pix_fmt", "nv12"));
    assert.ok(hasPair(args, "-f", "h264"));
    assert.equal(args[args.length - 1], "pipe:1");
    assert.ok(hasPair(args, "-color_primaries", "bt709"));
  });

  it("nvenc hevc 10-bit HDR10: p010le surface + BT.2020/PQ tagging", () => {
    const args = buildFfmpegArgs({
      ...base, vendor: "nvenc", codec: "h265", chroma: 420, bitDepth: 10,
      hdr: true, transfer: "pq_hdr10", colorPrimaries: "bt2020", maxCll: 1000, maxFall: 400,
    });
    assert.ok(hasPair(args, "-c:v", "hevc_nvenc"));
    assert.ok(hasPair(args, "-pix_fmt", "p010le"));
    assert.ok(hasPair(args, "-color_primaries", "bt2020"));
    assert.ok(hasPair(args, "-color_trc", "smpte2084"));
    assert.ok(hasPair(args, "-colorspace", "bt2020nc"));
    assert.ok(hasPair(args, "-color_range", "tv"));
    assert.ok(hasPair(args, "-f", "hevc"));
  });

  it("vaapi: device + format/hwupload filter + CBR rc_mode + p010le 10-bit", () => {
    const args = buildFfmpegArgs({ ...base, vendor: "vaapi", codec: "h265", chroma: 420, bitDepth: 10, vaapiDevice: "/dev/dri/renderD128" });
    assert.ok(hasPair(args, "-vaapi_device", "/dev/dri/renderD128"));
    assert.ok(hasPair(args, "-vf", "format=p010le,hwupload"));
    assert.ok(hasPair(args, "-c:v", "hevc_vaapi"));
    assert.ok(hasPair(args, "-rc_mode", "CBR"));
    assert.ok(hasPair(args, "-bf", "0"));
    assert.ok(hasPair(args, "-g", "60"));
    assert.ok(hasPair(args, "-sei", "hdr"), "HEVC VAAPI HDR SEI flag");
  });

  it("qsv: veryfast + async_depth=1, low_power=0 for HEVC, av1_qsv supported", () => {
    const av1 = buildFfmpegArgs({ ...base, vendor: "qsv", codec: "av1" });
    assert.ok(hasPair(av1, "-c:v", "av1_qsv"));
    assert.ok(hasPair(av1, "-preset", "veryfast"));
    assert.ok(hasPair(av1, "-async_depth", "1"));
    assert.ok(hasPair(av1, "-bf", "0"));
    assert.ok(hasPair(av1, "-f", "ivf"));
    const hevc = buildFfmpegArgs({ ...base, vendor: "qsv", codec: "h265" });
    assert.ok(hasPair(hevc, "-low_power", "0"));
  });

  it("amf: speed quality + ultralowlatency usage + CBR", () => {
    const args = buildFfmpegArgs({ ...base, vendor: "amf", codec: "h264" });
    assert.ok(hasPair(args, "-c:v", "h264_amf"));
    assert.ok(hasPair(args, "-quality", "speed"));
    assert.ok(hasPair(args, "-usage", "ultralowlatency"));
    assert.ok(hasPair(args, "-rc", "cbr"));
    assert.ok(hasPair(args, "-bf", "0"));
    assert.ok(hasPair(args, "-pix_fmt", "nv12"));
  });

  it("videotoolbox: realtime=1 + p010le for 10-bit HEVC", () => {
    const args = buildFfmpegArgs({ ...base, vendor: "videotoolbox", codec: "h265", bitDepth: 10 });
    assert.ok(hasPair(args, "-c:v", "hevc_videotoolbox"));
    assert.ok(hasPair(args, "-realtime", "1"));
    assert.ok(hasPair(args, "-pix_fmt", "p010le"));
    assert.ok(hasPair(args, "-bf", "0"));
  });

  it("software libx264: ultrafast + zerolatency, 4:4:4 and 10-bit planar formats", () => {
    const a420 = buildFfmpegArgs({ ...base, vendor: "software", codec: "h264" });
    assert.ok(hasPair(a420, "-c:v", "libx264"));
    assert.ok(hasPair(a420, "-preset", "ultrafast"));
    assert.ok(hasPair(a420, "-tune", "zerolatency"));
    assert.ok(hasPair(a420, "-pix_fmt", "yuv420p"));
    const a444 = buildFfmpegArgs({ ...base, vendor: "software", codec: "h264", chroma: 444, bitDepth: 8 });
    assert.ok(hasPair(a444, "-pix_fmt", "yuv444p"));
    const a10 = buildFfmpegArgs({ ...base, vendor: "software", codec: "h264", chroma: 444, bitDepth: 10 });
    assert.ok(hasPair(a10, "-pix_fmt", "yuv444p10le"));
  });

  it("software libx265 HDR10: x265-params carries master-display + MaxCLL/MaxFALL SEI", () => {
    const args = buildFfmpegArgs({
      ...base, vendor: "software", codec: "h265", chroma: 420, bitDepth: 10,
      hdr: true, transfer: "pq_hdr10", colorPrimaries: "bt2020", maxCll: 1000, maxFall: 400,
    });
    assert.ok(hasPair(args, "-pix_fmt", "yuv420p10le"));
    const params = valAfter(args, "-x265-params") ?? "";
    assert.ok(params.includes("master-display=G(13250,34500)"), params);
    assert.ok(params.includes("max-cll=1000"), params);
    assert.ok(params.includes("max-fall=400"), params);
    assert.ok(params.includes("repeat-headers=1"), params);
    assert.ok(hasPair(args, "-color_primaries", "bt2020"));
    assert.ok(hasPair(args, "-color_trc", "smpte2084"));
    // Custom MaxCLL flows through verbatim.
    const custom = buildFfmpegArgs({
      ...base, vendor: "software", codec: "h265", bitDepth: 10,
      transfer: "pq_hdr10", maxCll: 4000, maxFall: 100,
    });
    const cp = valAfter(custom, "-x265-params") ?? "";
    assert.ok(cp.includes("max-cll=4000") && cp.includes("max-fall=100"), cp);
  });

  it("software libsvtav1: fast preset + intra-period, capped VBR (SVT rejects CBR/maxrate)", () => {
    const args = buildFfmpegArgs({ ...base, vendor: "software", codec: "av1" });
    assert.ok(hasPair(args, "-c:v", "libsvtav1"));
    assert.ok(hasPair(args, "-preset", "10"));
    assert.ok((valAfter(args, "-svtav1-params") ?? "").includes("intra-period=60"));
    assert.ok(hasPair(args, "-b:v", "8000k"));
    assert.ok(hasPair(args, "-bufsize", "8000k"));
    assert.equal(args.includes("-maxrate"), false, "libsvtav1 rejects -maxrate/CBR in RA mode");
    assert.ok(hasPair(args, "-bf", "0"));
    assert.ok(hasPair(args, "-f", "ivf"));
  });

  it("GOP follows fps and keyframeIntervalSec; VBV tracks bitrate unless overridden", () => {
    assert.ok(hasPair(buildFfmpegArgs({ vendor: "nvenc", codec: "h264", fps: 30 }), "-g", "30"));
    assert.ok(hasPair(buildFfmpegArgs({ vendor: "nvenc", codec: "h264", fps: 30, keyframeIntervalSec: 2 }), "-g", "60"));
    assert.ok(hasPair(buildFfmpegArgs({ vendor: "nvenc", codec: "h264", fps: 30, gop: 15 }), "-g", "15"));
    const vbv = buildFfmpegArgs({ vendor: "nvenc", codec: "h264", bitrateKbps: 4000, vbvKbps: 2000 });
    assert.ok(hasPair(vbv, "-b:v", "4000k") && hasPair(vbv, "-maxrate", "4000k") && hasPair(vbv, "-bufsize", "2000k"));
  });

  it("HLG transfer tags arib-std-b67; SDR keeps bt709", () => {
    const hlg = buildFfmpegArgs({ vendor: "software", codec: "h265", bitDepth: 10, transfer: "hlg", colorPrimaries: "bt2020" });
    assert.ok(hasPair(hlg, "-color_trc", "arib-std-b67"));
    assert.ok(hasPair(hlg, "-colorspace", "bt2020nc"));
    const sdr = buildFfmpegArgs({ vendor: "software", codec: "h264" });
    assert.ok(hasPair(sdr, "-color_trc", "bt709") && hasPair(sdr, "-colorspace", "bt709"));
  });

  it("resolves encoder-name overrides and codec/vendor aliases", () => {
    assert.ok(hasPair(buildFfmpegArgs({ encoder: "hevc_nvenc", fps: 30 }), "-c:v", "hevc_nvenc"));
    assert.ok(hasPair(buildFfmpegArgs({ encoder: "libx265", fps: 30 }), "-preset", "ultrafast"));
    const r = resolveHwConfig({ encoder: "av1_qsv" });
    assert.equal(r.vendor, "qsv");
    assert.equal(r.codec, "av1");
    assert.equal(r.gop, r.fps, "default GOP=fps");
    assert.equal(resolveHwConfig({ vendor: "nvidia", codec: "hevc" }).ffmpegEncoder, "hevc_nvenc");
  });

  it("zeroLatency=false drops the zerolatency tune for software encoders", () => {
    const args = buildFfmpegArgs({ vendor: "software", codec: "h264", zeroLatency: false });
    assert.ok(hasPair(args, "-preset", "medium"));
    assert.equal(args.includes("zerolatency"), false);
  });

  it("rejects tile, AV1-on-amf/videotoolbox, and unknown encoders", () => {
    assert.throws(() => buildFfmpegArgs({ vendor: "tile", codec: "tile" }), /tile.*no ffmpeg encoder/);
    assert.throws(() => buildFfmpegArgs({ vendor: "amf", codec: "av1" }), /no av1 encoder for vendor "amf"/);
    assert.throws(() => buildFfmpegArgs({ vendor: "videotoolbox", codec: "av1" }), /no av1 encoder/);
    assert.throws(() => buildFfmpegArgs({ encoder: "h264_bogus99" }), /unknown ffmpeg encoder/);
    assert.throws(() => buildFfmpegArgs({ vendor: "bogus", codec: "h264" }), /unknown HW encoder vendor/);
  });

  it("lavfi probe argv carries the synthetic source and frame cap", () => {
    const args = buildFfmpegArgs({ vendor: "nvenc", codec: "h264", width: 256, height: 144, fps: 30, input: "lavfi", frames: 1 });
    const s = joined(args);
    assert.ok(s.includes("testsrc2=size=256x144:rate=30"), s);
    assert.ok(hasPair(args, "-frames:v", "1"));
  });
});

// ---------------------------------------------------------------------------
// probeHwEncoders
// ---------------------------------------------------------------------------

describe("probeHwEncoders verification filtering + media.hw.report compliance", () => {
  it("advertises only encoders whose synthetic encode produced bytes (broken nvenc filtered)", async () => {
    const report = await probeHwEncoders(okRunner((a) => !joined(a).includes("_nvenc")), { roomId: ROOM });
    assert.ok(isMediaHwReportMsg(report), "report must pass isMediaHwReportMsg");
    assert.equal(report.roomId, ROOM);
    assert.equal(report.platform, process.platform);
    assert.ok(report.encoders.every((e) => e.verified), "no unverified entry may be advertised");
    assert.ok(!report.encoders.some((e) => e.vendor === "nvenc"), "broken nvenc must be filtered");
    assert.ok(report.encoders.some((e) => e.vendor === "vaapi" && e.codec === "h264"));
    assert.ok(report.encoders.some((e) => e.vendor === "qsv" && e.codec === "av1"));
    assert.ok(report.encoders.some((e) => e.vendor === "software" && e.codec === "h265"));
  });

  it("exit-0 with zero bytes is still a failure (bytes>0 gate)", async () => {
    const runner: HwProbeRunner = (args) =>
      joined(args).includes("_qsv")
        ? { status: 0, stdout: Buffer.alloc(0) } // lies about success, produces nothing
        : { status: 0, stdout: Buffer.alloc(1024) };
    const report = await probeHwEncoders(runner, { roomId: ROOM });
    assert.ok(!report.encoders.some((e) => e.vendor === "qsv"));
    assert.ok(report.encoders.some((e) => e.vendor === "nvenc"));
  });

  it("when every ffmpeg encoder fails, only the tile rung remains", async () => {
    const report = await probeHwEncoders(okRunner(() => false), { roomId: ROOM });
    assert.ok(isMediaHwReportMsg(report));
    assert.deepEqual(report.encoders.map((e) => e.vendor), ["tile"]);
    assert.equal(report.encoders[0].codec, "tile");
    assert.equal(report.encoders[0].hwAccelerated, false);
  });

  it("advertises only probe-passed pixel formats per entry (p010le failures pruned)", async () => {
    const report = await probeHwEncoders(okRunner((a) => !joined(a).includes("p010le")), { roomId: ROOM });
    const hevc = report.encoders.find((e) => e.vendor === "nvenc" && e.codec === "h265")!;
    assert.ok(hevc.pixelFormats.includes("nv12"));
    assert.ok(!hevc.pixelFormats.includes("p010le"), "failed 10-bit combo must not be advertised");
    assert.ok(isMediaHwReportMsg(report));
  });

  it("actually submits synthetic 1-frame lavfi encodes (runner sees testsrc2 + frames:v 1 + pipe)", async () => {
    const seen: string[][] = [];
    const runner: HwProbeRunner = (args) => {
      seen.push(args);
      return { status: 0, stdout: Buffer.alloc(512) };
    };
    await probeHwEncoders(runner, { roomId: ROOM, vendors: ["software"] });
    assert.ok(seen.length >= 3, "software has 3 encoders to probe");
    for (const args of seen) {
      assert.ok(joined(args).includes("testsrc2="), joined(args));
      assert.ok(hasPair(args, "-frames:v", "1"));
      assert.equal(args[args.length - 1], "pipe:1");
    }
    const encoders = seen.map((a) => valAfter(a, "-c:v"));
    assert.ok(encoders.includes("libx264") && encoders.includes("libx265") && encoders.includes("libsvtav1"));
  });

  it("honors the vendors filter and the (roomId, runner) call shape", async () => {
    const report = await probeHwEncoders(ROOM, okRunner(() => true));
    assert.equal(report.roomId, ROOM);
    assert.ok(isMediaHwReportMsg(report));
    const swOnly = await probeHwEncoders(okRunner(() => true), { roomId: ROOM, vendors: ["software"] });
    assert.ok(swOnly.encoders.length >= 3);
    assert.ok(swOnly.encoders.every((e) => e.vendor === "software"), "tile excluded when filter omits it");
  });

  it("real ffmpeg: software probe verifies libx264 with real encoded bytes", async () => {
    if (!HAS_FFMPEG) return; // env without ffmpeg: injected-runner tests above cover the logic
    const report = await probeHwEncoders(undefined, { roomId: ROOM, vendors: ["software"] });
    assert.ok(isMediaHwReportMsg(report));
    const x264 = report.encoders.find((e) => e.vendor === "software" && e.codec === "h264");
    assert.ok(x264?.verified, `libx264 must verify on a real ffmpeg: ${JSON.stringify(report.encoders)}`);
    assert.ok(x264!.pixelFormats.includes("yuv420p"));
  });
});

// ---------------------------------------------------------------------------
// MultiCodecHwPipeline
// ---------------------------------------------------------------------------

describe("MultiCodecHwPipeline hot-switching and frame emission", () => {
  it("emits wire-valid VIDEO_H264 frames with SPS on keyframes and measured encodeMs", () => {
    const seen: number[] = [];
    const p = new MultiCodecHwPipeline({
      roomId: ROOM, vendor: "nvenc", codec: "h264", width: 64, height: 48,
      onFrame: (f) => seen.push(f.type),
    });
    const rgba = makeRgba(64, 48, 1);
    const f1 = p.encodeFrame(rgba, 64, 48, 1000);
    assert.equal(f1.type, FrameType.VIDEO_H264);
    assert.equal(f1.keyframe, true);
    assert.ok(f1.payload.includes(Buffer.from([0, 0, 0, 1, 0x67])), "keyframe carries SPS");
    assert.ok(f1.payload.includes(Buffer.from([0, 0, 0, 1, 0x68])), "keyframe carries PPS");
    assert.ok(Number.isFinite(f1.encodeMs) && f1.encodeMs >= 0);
    const decoded = decodeMediaFrame(f1.wire)!;
    assert.equal(decoded.type, 4);
    assert.equal(decoded.seq, f1.seq);
    assert.equal(decoded.width, 64);
    const f2 = p.encodeFrame(makeRgba(64, 48, 2), 64, 48, 1016);
    assert.equal(f2.keyframe, false);
    assert.equal(f2.payload[4] & 0x1f, 1, "non-keyframe is a non-IDR slice (NAL type 1)");
    assert.equal(f2.seq, f1.seq + 1);
    assert.deepEqual(seen, [4, 4], "onFrame fired per frame");
  });

  it("forceKeyframe makes the next frame an IDR; GOP expiry does it automatically", () => {
    const p = new MultiCodecHwPipeline({ roomId: ROOM, vendor: "software", codec: "h264", fps: 2, width: 32, height: 32 });
    const keys: boolean[] = [];
    for (let i = 0; i < 5; i++) keys.push(p.encodeFrame(makeRgba(32, 32, i), 32, 32).keyframe);
    assert.deepEqual(keys, [true, false, true, false, true], "GOP=fps=2 frames");

    const q = new MultiCodecHwPipeline({ roomId: ROOM, vendor: "software", codec: "h264", fps: 30, width: 32, height: 32 });
    assert.equal(q.encodeFrame(makeRgba(32, 32, 0), 32, 32).keyframe, true);
    assert.equal(q.encodeFrame(makeRgba(32, 32, 1), 32, 32).keyframe, false);
    q.forceKeyframe();
    assert.equal(q.encodeFrame(makeRgba(32, 32, 2), 32, 32).keyframe, true);
  });

  it("hot-switches H.264 -> H.265 -> AV1 -> Tile emitting the right YRP frame types", () => {
    const p = new MultiCodecHwPipeline({ roomId: ROOM, vendor: "nvenc", codec: "h264", width: 64, height: 64, fps: 30, bitrateKbps: 4000 });
    const rgba = makeRgba(64, 64, 3);

    const h264 = p.encodeFrame(rgba, 64, 64, 0);
    assert.equal(h264.type, 4);

    const sw265: unknown = {
      v: 1, type: "media.pipeline.switch", roomId: ROOM, codec: "h265", encoderVendor: "nvenc",
      chroma: 420, bitDepth: 10, bitrateKbps: 8000, fps: 60, keyframeIntervalSec: 1, zeroLatency: true,
    };
    assert.ok(isMediaPipelineSwitchMsg(sw265));
    const cfg265 = p.switchPipeline(sw265 as never);
    assert.equal(cfg265.codec, "h265");
    assert.equal(cfg265.pixFmt, "p010le");
    assert.equal(cfg265.bitrateKbps, 8000);
    const h265 = p.encodeFrame(rgba, 64, 64, 16);
    assert.equal(h265.type, 9);
    assert.equal(h265.keyframe, true, "switch forces a keyframe");
    assert.ok(h265.payload.includes(Buffer.from([0, 0, 0, 1, 0x40])), "H.265 keyframe carries VPS");
    assert.equal(decodeMediaFrame(h265.wire)!.type, FrameType.VIDEO_H265);

    p.switchPipeline({ codec: "av1", encoderVendor: "nvenc", chroma: 420, bitDepth: 8, bitrateKbps: 6000, fps: 60 });
    const av1 = p.encodeFrame(rgba, 64, 64, 33);
    assert.equal(av1.type, 10);
    assert.equal(av1.keyframe, true);
    assert.equal(av1.payload[0], (1 << 3) | 0x02, "AV1 keyframe starts with sequence-header OBU");
    assert.equal(decodeMediaFrame(av1.wire)!.type, FrameType.VIDEO_AV1);

    p.switchPipeline({ codec: "tile", encoderVendor: "tile", chroma: 420, bitDepth: 8, bitrateKbps: 6000, fps: 60 });
    const tile = p.encodeFrame(rgba, 64, 64, 50);
    assert.equal(tile.type, 2);
    assert.equal(tile.keyframe, true);
    const decodedTile = decodeTileDiffPayload(decodeMediaFrame(tile.wire)!.payload)!;
    assert.ok(decodedTile.tiles.length >= 1);
    // Identical follow-up frame collapses to an empty diff.
    const tile2 = p.encodeFrame(rgba, 64, 64, 66);
    assert.equal(decodeMediaFrame(tile2.wire)!.payload.length, 2);
    assert.equal(tile2.keyframe, false);
  });

  it("applyHdrConfig (media.hdr.config) flips to the 10-bit P010 path and back, forcing keyframes", () => {
    const p = new MultiCodecHwPipeline({ roomId: ROOM, vendor: "nvenc", codec: "h265", width: 64, height: 64, bitDepth: 8 });
    const rgba = makeRgba(64, 64, 4);
    p.encodeFrame(rgba, 64, 64, 0);
    assert.equal(p.getConfig().pixFmt, "nv12");

    const hdrMsg: unknown = {
      v: 1, type: "media.hdr.config", roomId: ROOM, enabled: true, transfer: "pq_hdr10",
      colorPrimaries: "bt2020", maxCll: 1000, maxFall: 400, tonemapFallback: true,
    };
    assert.ok(isMediaHdrConfigMsg(hdrMsg));
    const applied = p.applyHdrConfig(hdrMsg as never);
    assert.equal(applied.enabled, true);
    assert.equal(applied.maxCll, 1000);
    const cfg = p.getConfig();
    assert.equal(cfg.bitDepth, 10);
    assert.equal(cfg.pixFmt, "p010le");
    assert.equal(cfg.transfer, "pq_hdr10");
    const hdrFrame = p.encodeFrame(rgba, 64, 64, 16);
    assert.equal(hdrFrame.keyframe, true, "HDR config change forces IDR");
    // The resolved config renders HDR10 ffmpeg args end-to-end.
    const args = buildFfmpegArgs(cfg);
    assert.ok(hasPair(args, "-pix_fmt", "p010le"));
    assert.ok(hasPair(args, "-color_trc", "smpte2084"));

    p.applyHdrConfig({ enabled: false, transfer: "sdr", colorPrimaries: "bt709" });
    assert.equal(p.getConfig().bitDepth, 8);
    assert.equal(p.getConfig().pixFmt, "nv12");
  });

  it("setBitrateKbps hot-reconfigures CBR without forcing a keyframe; rejects junk", () => {
    const p = new MultiCodecHwPipeline({ roomId: ROOM, vendor: "software", codec: "h264", width: 32, height: 32, bitrateKbps: 2000 });
    p.encodeFrame(makeRgba(32, 32, 0), 32, 32, 0);
    assert.equal(p.setBitrateKbps(9000), 9000);
    assert.equal(p.getConfig().bitrateKbps, 9000);
    assert.ok(hasPair(buildFfmpegArgs(p.getConfig()), "-b:v", "9000k"));
    const next = p.encodeFrame(makeRgba(32, 32, 1), 32, 32, 16);
    assert.equal(next.bitrateKbps, 9000);
    assert.equal(next.keyframe, false, "pure rate change does not force IDR");
    for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => p.setBitrateKbps(bad), RangeError);
    }
  });

  it("encodeMs is the measured clock delta (injected monotonic clock)", () => {
    let t = 5000;
    const p = new MultiCodecHwPipeline({
      roomId: ROOM, vendor: "software", codec: "h264", width: 32, height: 32,
      now: () => { const v = t; t += 7; return v; },
    });
    const f = p.encodeFrame(makeRgba(32, 32, 0), 32, 32, 0);
    assert.equal(f.encodeMs, 7);
    assert.equal(p.getStats().lastEncodeMs, 7);
  });

  it("injected encoder hook supplies the payload; its failure degrades to synthetic", () => {
    const custom = Buffer.from([0, 0, 0, 1, 0x67, 9, 9, 9]);
    let seenArgs: string[] = [];
    const p = new MultiCodecHwPipeline({
      roomId: ROOM, vendor: "nvenc", codec: "h264", width: 32, height: 32,
      encodeFn: (req) => { seenArgs = req.args; return custom; },
    });
    const f = p.encodeFrame(makeRgba(32, 32, 0), 32, 32, 0);
    assert.deepEqual(Buffer.from(f.payload), custom);
    assert.equal(f.source, "injected");
    assert.ok(hasPair(seenArgs, "-c:v", "h264_nvenc"), "hook receives the real vendor argv");

    const failing = new MultiCodecHwPipeline({
      roomId: ROOM, vendor: "nvenc", codec: "h264", width: 32, height: 32,
      encodeFn: () => { throw new Error("driver exploded"); },
    });
    const g = failing.encodeFrame(makeRgba(32, 32, 0), 32, 32, 0);
    assert.equal(g.source, "synthetic");
    assert.ok(g.payload.includes(Buffer.from([0, 0, 0, 1, 0x67])));
    assert.ok((failing.lastFallbackReason ?? "").includes("synthetic fallback"));
  });

  it("handleControlMessage dispatches pipeline.switch and hdr.config, ignores the rest", () => {
    const p = new MultiCodecHwPipeline({ roomId: ROOM, vendor: "software", codec: "h264", width: 32, height: 32 });
    assert.equal(p.handleControlMessage({ v: 1, type: "rtc.state", roomId: ROOM, state: "connected", activePath: "ws_relay" }), false);
    assert.equal(p.handleControlMessage({
      v: 1, type: "media.pipeline.switch", roomId: ROOM, codec: "h265", encoderVendor: "software",
      chroma: 420, bitDepth: 8, bitrateKbps: 3000, fps: 30,
    }), true);
    assert.equal(p.getConfig().codec, "h265");
    assert.equal(p.handleControlMessage({
      v: 1, type: "media.hdr.config", roomId: ROOM, enabled: true, transfer: "pq_hdr10", colorPrimaries: "bt2020", maxCll: 800, maxFall: 200,
    }), true);
    assert.equal(p.getConfig().bitDepth, 10);
    assert.equal(p.handleControlMessage(null), false);
    assert.equal(p.handleControlMessage("media.pipeline.switch"), false);
  });

  it("rejects malformed RGBA frames", () => {
    const p = new MultiCodecHwPipeline({ roomId: ROOM, vendor: "software", codec: "h264" });
    assert.throws(() => p.encodeFrame(Buffer.alloc(10), 64, 64), /rgba length/);
  });

  it("synthetic access units are codec-shaped for h265/av1 non-keyframes too", () => {
    const rgba = makeRgba(64, 64, 5);
    const hevcKey = buildSyntheticAccessUnit("h265", rgba, 64, 64, 0, true);
    assert.ok(hevcKey.includes(Buffer.from([0, 0, 0, 1, 0x40])));
    assert.ok(hevcKey.includes(Buffer.from([0, 0, 0, 1, 0x42])));
    assert.ok(hevcKey.includes(Buffer.from([0, 0, 0, 1, 0x44])));
    const hevcNon = buildSyntheticAccessUnit("h265", rgba, 64, 64, 1, false);
    assert.equal(hevcNon[4], 0x02, "TRAIL_R NAL header");
    const av1Non = buildSyntheticAccessUnit("av1", rgba, 64, 64, 1, false);
    assert.equal(av1Non[0], (3 << 3) | 0x02, "bare frame OBU without sequence header");
    assert.throws(() => buildSyntheticAccessUnit("tile", rgba, 64, 64, 0, true), /tile codec/);
  });
});

// ---------------------------------------------------------------------------
// Real ffmpeg smoke (skipped when ffmpeg is absent)
// ---------------------------------------------------------------------------

describe("real local ffmpeg smoke", () => {
  it("libx264 one-shot encode through buildFfmpegArgs produces a real Annex-B SPS", () => {
    if (!HAS_FFMPEG) return;
    const w = 320, h = 180;
    const args = buildFfmpegArgs({ vendor: "software", codec: "h264", width: w, height: h, fps: 30, bitrateKbps: 2000 });
    const res = encodeFrameOnceWithFfmpeg(args, makeRgba(w, h, 7));
    assert.equal(res.status, 0, res.stderr.slice(-500));
    assert.ok(res.stdout.length > 100);
    assert.ok(res.stdout.includes(Buffer.from([0, 0, 0, 1, 0x67])), "real x264 SPS start code");
  });

  it("MultiCodecHwPipeline with useFfmpegSync encodes real libx264 + libx265 HDR10 frames", () => {
    if (!HAS_FFMPEG) return;
    const w = 320, h = 180;
    const p = new MultiCodecHwPipeline({
      roomId: ROOM, vendor: "software", codec: "h264", width: w, height: h, fps: 30, bitrateKbps: 2000, useFfmpegSync: true,
    });
    const f = p.encodeFrame(makeRgba(w, h, 8), w, h, 0);
    assert.equal(f.source, "ffmpeg", p.lastFallbackReason ?? "");
    assert.equal(f.type, FrameType.VIDEO_H264);
    assert.ok(f.payload.includes(Buffer.from([0, 0, 0, 1, 0x67])));
    assert.ok(f.encodeMs > 0);
    assert.equal(decodeMediaFrame(f.wire)!.type, 4);

    p.switchPipeline({ codec: "h265", encoderVendor: "software", chroma: 420, bitDepth: 10, bitrateKbps: 3000, fps: 30 });
    p.applyHdrConfig({ enabled: true, transfer: "pq_hdr10", colorPrimaries: "bt2020", maxCll: 1000, maxFall: 400 });
    const g = p.encodeFrame(makeRgba(w, h, 9), w, h, 33);
    assert.equal(g.source, "ffmpeg", p.lastFallbackReason ?? "");
    assert.equal(g.type, FrameType.VIDEO_H265);
    assert.ok(g.payload.includes(Buffer.from([0, 0, 0, 1, 0x40])), "real x265 VPS");
    assert.ok(g.encodeMs > 0);
  });
});
