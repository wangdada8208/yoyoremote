/**
 * v11 chroma/HDR + quirk + GCC + QoS tests.
 *
 * Covers: UU-parity colour negotiation (h264_requires_420_8bit on HW,
 * software libx264/libx264rgb 4:4:4 high444, 10-bit HDR bt2020/
 * smpte2084/bt2020nc/yuv420p10le), real-ffmpeg encodes of the built
 * args, the ConfigUtils quirk matcher (GTX 750 Ti H.265 disable,
 * Lenovo TB371FC decoder cap, custom JSON, driver-year ranges,
 * gpu_fingerprint probe-cache SW refusal), GCC (trendline overuse
 * backoff, severe bounded cut, random-loss immunity, congestion
 * cut, underuse ramp, PLI 600 ms floor, 350-frame admission),
 * SetBitRate tiers with 1.35x 4:4:4 scaling, and 5-stage QoS
 * avg/p50/p90/p99 + 4-way FPS + FEC + media.qos.stats snapshot.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  BITRATE_TIERS,
  Chroma444Abr,
  ColorPipelineNegotiator,
  DEFAULT_HDR_META,
  FACTORY_DEFAULT_BITRATES,
  FiveStageQosTracker,
  GccRateController,
  GpuProbeCache,
  GpuQuirkEngine,
  LinkPressureDetector,
  LossObservationBand,
  TrendlineEstimator,
  buildChromaHdrFfmpegArgs,
  buildSetBitRate,
  computeGpuFingerprint,
  computeStageStats,
  encodeOnceWithChromaArgs,
  formatByteFactor,
  formatGpuFingerprint,
  masteringDisplayString,
  percentile,
  pixelFormatForSurface,
  type DeviceFacts,
  type NegotiatedColorPipeline,
} from "../packages/agent/src/v11-chroma444-abr.ts";
import { isV11ControlMessage, isV11MediaQosStatsMsg } from "../packages/protocol/src/v11-types.ts";

function hasPair(args: string[], flag: string, value: string): boolean {
  return args.some((a, i) => a === flag && args[i + 1] === value);
}

function valueAfter(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function ffmpegInstalled(): boolean {
  try {
    return spawnSync("ffmpeg", ["-hide_banner", "-version"], { stdio: "ignore", timeout: 3000 }).status === 0;
  } catch {
    return false;
  }
}

const HAS_FFMPEG = ffmpegInstalled();

function negotiateOk(negotiator: ColorPipelineNegotiator, want: Parameters<ColorPipelineNegotiator["negotiate"]>[0]): NegotiatedColorPipeline {
  const r = negotiator.negotiate(want);
  assert.equal(r.ok, true, r.ok ? "" : r.errors.join("; "));
  return (r as { negotiated: NegotiatedColorPipeline }).negotiated;
}

// ---------------------------------------------------------------------------
// Colour pipeline negotiation
// ---------------------------------------------------------------------------

describe("ColorPipelineNegotiator UU-parity gates", () => {
  it("prunes HW H.264 4:4:4 with h264_requires_420_8bit", () => {
    const hw = new ColorPipelineNegotiator({ mode: "hardware", vendor: "nvenc" });
    const r = hw.negotiate({ codec: "h264", chromaSampling: "444", bitDepthMinus8: 0 });
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.reason, "h264_requires_420_8bit");
      assert.ok(r.errors.includes("h264_requires_420_8bit"));
    }
  });

  it("prunes HW H.264 10-bit with h264_requires_420_8bit", () => {
    const hw = new ColorPipelineNegotiator({ mode: "hardware", vendor: "nvenc" });
    const r = hw.negotiate({ codec: "h264", chromaSampling: "420", bitDepthMinus8: 2, hdr: true });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "h264_requires_420_8bit");
  });

  it("allows HW H.264 420/8bit and derives NV12", () => {
    const hw = new ColorPipelineNegotiator({ mode: "hardware", vendor: "nvenc" });
    const neg = negotiateOk(hw, { codec: "h264", chromaSampling: "420", bitDepthMinus8: 0 });
    assert.equal(neg.pixelFormat, "NV12");
    assert.equal(neg.bitDepth, 8);
    assert.equal(neg.ffmpegEncoder, "h264_nvenc");
    assert.equal(neg.ffmpegPixFmt, "nv12");
  });

  it("allows a probed HW tuple past the prune (cached probe row wins)", () => {
    const hw = new ColorPipelineNegotiator({ mode: "hardware", vendor: "nvenc" });
    const neg = negotiateOk(hw, { codec: "h264", chromaSampling: "444", bitDepthMinus8: 0, probedOk: true });
    assert.equal(neg.chromaSampling, "444");
    assert.equal(neg.pixelFormat, "AYUV");
  });

  it("allows software H.264 4:4:4 via libx264/yuv444p/high444", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h264", chromaSampling: "444", bitDepthMinus8: 0 });
    assert.equal(neg.pixelFormat, "I444");
    assert.equal(neg.ffmpegEncoder, "libx264");
    assert.equal(neg.ffmpegPixFmt, "yuv444p");
  });

  it("allows software H.264 4:4:4 via libx264rgb (gbrp)", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h264", chromaSampling: "444", bitDepthMinus8: 0, encoder: "libx264rgb" });
    assert.equal(neg.ffmpegEncoder, "libx264rgb");
    assert.equal(neg.ffmpegPixFmt, "gbrp");
  });

  it("rejects software H.264 4:4:4/10-bit (not the evidenced SW path)", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const r = sw.negotiate({ codec: "h264", chromaSampling: "444", bitDepthMinus8: 2 });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.errors.includes("h264_requires_420_8bit"));
  });

  it("rejects 4:2:2 (parse vocabulary only, no encoder support)", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const errors = sw.validate({ codec: "h265", chromaSampling: "422" });
    assert.ok(errors.some((e) => e.includes("unsupported chroma_sampling")));
  });

  it("rejects a mismatched surface pixel format instead of downconverting", () => {
    const hw = new ColorPipelineNegotiator({ mode: "hardware" });
    const r = hw.negotiate({ codec: "h265", chromaSampling: "420", bitDepthMinus8: 0, pixelFormat: "Y410" });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.errors.some((e) => e.includes("pixel_format_mismatch")));
  });

  it("maps surfaces: 420/8 NV12, 420/10 P010, 444/8 AYUV|I444, 444/10 Y410|I444", () => {
    assert.equal(pixelFormatForSurface("420", 0, "hardware"), "NV12");
    assert.equal(pixelFormatForSurface("420", 2, "hardware"), "P010");
    assert.equal(pixelFormatForSurface("444", 0, "hardware"), "AYUV");
    assert.equal(pixelFormatForSurface("444", 2, "hardware"), "Y410");
    assert.equal(pixelFormatForSurface("444", 0, "software"), "I444");
    assert.equal(pixelFormatForSurface("444", 2, "software"), "I444");
  });

  it("HDR negotiation fills bt2020 + default PQ meta and keeps a supplied meta verbatim", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h265", chromaSampling: "420", bitDepthMinus8: 2, hdr: true });
    assert.equal(neg.colorEncoding, "bt2020");
    assert.equal(neg.pixelFormat, "P010");
    assert.equal(neg.ffmpegPixFmt, "yuv420p10le");
    assert.deepEqual(neg.hdrMeta, { ...DEFAULT_HDR_META, bitsPerColor: 10 });

    const custom = { ...DEFAULT_HDR_META, luminanceMax: 4000, maxFullFrameLuminance: 300 };
    const neg2 = negotiateOk(sw, { codec: "h265", chromaSampling: "420", bitDepthMinus8: 2, hdr: true, hdrMeta: custom });
    assert.equal(neg2.hdrMeta?.luminanceMax, 4000);
  });

  it("rejects hdr_meta whose bitsPerColor disagrees with bit_depth_minus8", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const r = sw.negotiate({
      codec: "h265", chromaSampling: "420", hdr: true,
      hdrMeta: { ...DEFAULT_HDR_META, bitsPerColor: 10 }, // depth defaults to 8-bit (minus8 0) -> mismatch
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.reason.includes("bits_per_color_mismatch"));
  });

  it("dual-negotiates the intersection (444 only when both sides offer it)", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const both444 = sw.dualNegotiate(
      { codec: "h265", chromaSampling: "444", bitDepthMinus8: 2, hdr: true },
      { codec: "h265", chromaSampling: "444", bitDepthMinus8: 2, hdr: true },
    );
    assert.equal(both444.ok, true);
    if (both444.ok) {
      assert.equal(both444.negotiated.chromaSampling, "444");
      assert.equal(both444.negotiated.hdr, true);
    }
    const remote420 = sw.dualNegotiate(
      { codec: "h265", chromaSampling: "444", bitDepthMinus8: 0 },
      { codec: "h265", chromaSampling: "420", bitDepthMinus8: 0 },
    );
    assert.equal(remote420.ok, true);
    if (remote420.ok) assert.equal(remote420.negotiated.chromaSampling, "420");

    const codecClash = sw.dualNegotiate({ codec: "h264" }, { codec: "h265" });
    assert.equal(codecClash.ok, false);
  });

  it("mastering-display string scales xy/luminance into 1e-4 units", () => {
    assert.equal(
      masteringDisplayString(DEFAULT_HDR_META),
      "G(1700,7970)B(1310,460)R(7080,2920)WP(3127,3290)L(50,10000000)",
    );
  });
});

// ---------------------------------------------------------------------------
// buildChromaHdrFfmpegArgs (string-exact) + real ffmpeg
// ---------------------------------------------------------------------------

describe("buildChromaHdrFfmpegArgs", () => {
  it("software 4:4:4 H.264: libx264 + yuv444p + high444, zerolatency, bf 0", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h264", chromaSampling: "444", bitDepthMinus8: 0 });
    const args = buildChromaHdrFfmpegArgs(neg, { width: 1920, height: 1080, fps: 60, bitrateBps: 21_600_000, frames: 3 });
    assert.equal(valueAfter(args, "-c:v"), "libx264");
    assert.ok(hasPair(args, "-pix_fmt", "yuv444p"));
    assert.ok(hasPair(args, "-profile:v", "high444"));
    assert.ok(hasPair(args, "-tune", "zerolatency"));
    assert.ok(hasPair(args, "-bf", "0"));
    assert.ok(hasPair(args, "-b:v", "21600000"));
    assert.ok(hasPair(args, "-f", "h264"));
  });

  it("libx264rgb variant uses gbrp", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h264", chromaSampling: "444", bitDepthMinus8: 0, encoder: "libx264rgb" });
    const args = buildChromaHdrFfmpegArgs(neg, { frames: 2 });
    assert.equal(valueAfter(args, "-c:v"), "libx264rgb");
    assert.ok(hasPair(args, "-pix_fmt", "gbrp"));
    assert.ok(hasPair(args, "-profile:v", "high444"));
  });

  it("10-bit HDR: yuv420p10le + bt2020 + smpte2084 + bt2020nc + main10 + SEI params", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h265", chromaSampling: "420", bitDepthMinus8: 2, hdr: true });
    const args = buildChromaHdrFfmpegArgs(neg, { frames: 3 });
    assert.equal(valueAfter(args, "-c:v"), "libx265");
    assert.ok(hasPair(args, "-pix_fmt", "yuv420p10le"));
    assert.ok(hasPair(args, "-profile:v", "main10"));
    assert.ok(hasPair(args, "-color_primaries", "bt2020"));
    assert.ok(hasPair(args, "-color_trc", "smpte2084"));
    assert.ok(hasPair(args, "-colorspace", "bt2020nc"));
    assert.ok(hasPair(args, "-color_range", "tv"));
    assert.ok(hasPair(args, "-f", "hevc"));
    const params = valueAfter(args, "-x265-params") ?? "";
    assert.ok(params.includes("master-display=G(1700,7970)"), params);
    assert.ok(params.includes("max-cll=1000"), params);
    assert.ok(params.includes("max-fall=400"), params);
  });

  it("full-range 4:4:4 SDR: pc range + bt709", () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h265", chromaSampling: "444", bitDepthMinus8: 0, fullRange: true });
    const args = buildChromaHdrFfmpegArgs(neg, { frames: 2 });
    assert.ok(hasPair(args, "-pix_fmt", "yuv444p"));
    assert.ok(hasPair(args, "-profile:v", "main444-8"));
    assert.ok(hasPair(args, "-color_range", "pc"));
    assert.ok(hasPair(args, "-color_primaries", "bt709"));
  });

  it("HW NVENC 444/10 tuple renders hevc_nvenc args (probe-gated choice)", () => {
    const hw = new ColorPipelineNegotiator({ mode: "hardware", vendor: "nvenc" });
    const neg = negotiateOk(hw, { codec: "h265", chromaSampling: "444", bitDepthMinus8: 2, hdr: true });
    const args = buildChromaHdrFfmpegArgs(neg, { frames: 2 });
    assert.equal(valueAfter(args, "-c:v"), "hevc_nvenc");
    assert.ok(hasPair(args, "-pix_fmt", "yuv444p10le"));
  });

  it("refuses HW H.264 444 args even when negotiation was probe-overridden", () => {
    const hw = new ColorPipelineNegotiator({ mode: "hardware", vendor: "nvenc" });
    const neg = negotiateOk(hw, { codec: "h264", chromaSampling: "444", bitDepthMinus8: 0, probedOk: true });
    assert.throws(() => buildChromaHdrFfmpegArgs(neg, {}), /h264_requires_420_8bit/);
  });
});

describe("real ffmpeg encodes of built args", () => {
  it("software 4:4:4 libx264/yuv444p/high444 encodes real bytes", { skip: !HAS_FFMPEG }, () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h264", chromaSampling: "444", bitDepthMinus8: 0 });
    const args = buildChromaHdrFfmpegArgs(neg, { width: 320, height: 240, fps: 30, bitrateBps: 2_000_000, frames: 5 });
    const r = encodeOnceWithChromaArgs(args);
    assert.equal(r.ok, true, r.stderr);
    assert.ok(r.bytes > 1000, `bytes=${r.bytes}`);
  });

  it("libx264rgb 4:4:4 encodes real bytes", { skip: !HAS_FFMPEG }, () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h264", chromaSampling: "444", bitDepthMinus8: 0, encoder: "libx264rgb" });
    const args = buildChromaHdrFfmpegArgs(neg, { width: 320, height: 240, fps: 30, bitrateBps: 2_000_000, frames: 5 });
    const r = encodeOnceWithChromaArgs(args);
    assert.equal(r.ok, true, r.stderr);
    assert.ok(r.bytes > 1000, `bytes=${r.bytes}`);
  });

  it("10-bit HDR libx265/yuv420p10le/bt2020/smpte2084 encodes real bytes", { skip: !HAS_FFMPEG }, () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h265", chromaSampling: "420", bitDepthMinus8: 2, hdr: true });
    const args = buildChromaHdrFfmpegArgs(neg, { width: 320, height: 240, fps: 30, bitrateBps: 2_000_000, frames: 5 });
    const r = encodeOnceWithChromaArgs(args);
    assert.equal(r.ok, true, r.stderr);
    assert.ok(r.bytes > 1000, `bytes=${r.bytes}`);
  });

  it("4:4:4 10-bit libx265 main444-10 encodes real bytes", { skip: !HAS_FFMPEG }, () => {
    const sw = new ColorPipelineNegotiator({ mode: "software" });
    const neg = negotiateOk(sw, { codec: "h265", chromaSampling: "444", bitDepthMinus8: 2, hdr: true });
    const args = buildChromaHdrFfmpegArgs(neg, { width: 320, height: 240, fps: 30, bitrateBps: 2_000_000, frames: 3 });
    assert.ok(hasPair(args, "-profile:v", "main444-10"));
    const r = encodeOnceWithChromaArgs(args);
    assert.equal(r.ok, true, r.stderr);
    assert.ok(r.bytes > 1000, `bytes=${r.bytes}`);
  });
});

// ---------------------------------------------------------------------------
// GpuQuirkEngine
// ---------------------------------------------------------------------------

function facts(patch: Partial<DeviceFacts>): DeviceFacts {
  return {
    role: "controller",
    platform: "windows",
    graphicCard: "NVIDIA GeForce GTX 750 Ti",
    graphicDriver: "31.0.15.3623",
    driverDateYear: 2023,
    streamerVersion: "4.50.0.6652",
    ...patch,
  };
}

describe("GpuQuirkEngine shipped UU rules", () => {
  it("disables H.265 on a GTX 750 Ti controller (GTX 7xx)", () => {
    const engine = new GpuQuirkEngine();
    const snap = engine.evaluate(facts({}));
    assert.equal(snap.disable_h265_codec, true);
    assert.ok(snap.matched.includes("disable_h265_codec"));
  });

  it("does not disable H.265 for the same card in the agent role", () => {
    const engine = new GpuQuirkEngine();
    assert.equal(engine.evaluate(facts({ role: "agent" })).disable_h265_codec, false);
  });

  it("does not disable H.265 on a GTX 1660 (outside GTX 6-9xx)", () => {
    const engine = new GpuQuirkEngine();
    assert.equal(engine.evaluate(facts({ graphicCard: "NVIDIA GeForce GTX 1660 SUPER" })).disable_h265_codec, false);
  });

  it("disables H.265 on GT 730 and on NVIDIA QUADRO cards", () => {
    const engine = new GpuQuirkEngine();
    assert.equal(engine.evaluate(facts({ graphicCard: "NVIDIA GeForce GT 730" })).disable_h265_codec, true);
    assert.equal(engine.evaluate(facts({ graphicCard: "NVIDIA QUADRO K620" })).disable_h265_codec, true);
    assert.equal(engine.evaluate(facts({ graphicCard: "AMD Radeon RX 580" })).disable_h265_codec, false);
  });

  it("sets the decoder cap on Lenovo TB371FC (android) only", () => {
    const engine = new GpuQuirkEngine();
    const hit = engine.evaluate({ platform: "android", brand: "Lenovo", model: "TB371FC" });
    assert.equal(hit.set_max_decoder_cap, true);
    const wrongBrand = engine.evaluate({ platform: "android", brand: "Samsung", model: "TB371FC" });
    assert.equal(wrongBrand.set_max_decoder_cap, false);
    const wrongPlatform = engine.evaluate({ platform: "windows", brand: "Lenovo", model: "TB371FC", role: "controller" });
    assert.equal(wrongPlatform.set_max_decoder_cap, false);
  });

  it("serializes the exact UU telemetry snapshot prefix", () => {
    const engine = new GpuQuirkEngine();
    const snap = engine.evaluate(facts({}));
    const s = engine.serializeSnapshot(snap);
    assert.ok(
      s.startsWith(
        "v=4.50.0.6652;n=NVIDIA GeForce GTX 750 Ti;disable_h265_codec=true;disable_nvenc_encoder=false;",
      ),
      s,
    );
    assert.ok(s.endsWith("force_software_encoder=false;"), s);
    assert.match(engine.telemetrySnapshot(facts({})), /GPU fingerprint: 1 adapters, hash=[0-9a-f]{16}$/);
  });

  it("nv_realtime_hags hint resolves realtime on Windows NVIDIA and never throws when the setter fails", () => {
    const engine = new GpuQuirkEngine();
    const snap = engine.evaluate(facts({ graphicCard: "NVIDIA GeForce RTX 4070" }));
    assert.equal(snap.nv_realtime_hags, "enabled");
    assert.equal(engine.resolveHagsPriority(facts({ graphicCard: "NVIDIA GeForce RTX 4070" })), "realtime");

    let seen: string | undefined;
    const ok = engine.tryApplyHagsPriority(facts({ graphicCard: "NVIDIA GeForce RTX 4070" }), (p) => {
      seen = p;
    });
    assert.equal(ok.applied, true);
    assert.equal(seen, "realtime");

    const failed = engine.tryApplyHagsPriority(facts({}), () => {
      throw new Error("access denied (status=5)");
    });
    assert.equal(failed.applied, false);
    assert.ok(String(failed.error).includes("Failed to set GPU process scheduling priority"));

    const noSetter = engine.tryApplyHagsPriority(facts({ graphicCard: "AMD Radeon" }));
    assert.equal(noSetter.applied, false);
    assert.equal(noSetter.priority, "high");
  });
});

describe("GpuQuirkEngine ConfigUtils matcher (custom rules)", () => {
  it("loads custom JSON rules (object and text) incl. drivers alias", () => {
    const engine = new GpuQuirkEngine();
    const res = engine.loadRules(
      JSON.stringify({
        disable_nvenc_encoder: [
          { enable: true, roles: ["agent"], platforms: ["linux"], graphic_drivers: ["^510\\."] },
        ],
      }),
    );
    assert.equal(res.loaded, 1);
    const hit = engine.evaluate({ role: "agent", platform: "linux", graphicDriver: "510.60.02" });
    assert.equal(hit.disable_nvenc_encoder, true);
    const miss = engine.evaluate({ role: "agent", platform: "linux", graphicDriver: "535.1" });
    assert.equal(miss.disable_nvenc_encoder, false);
  });

  it("matches driver_date_year ranges (tuple, upper-bound alias, missing fact)", () => {
    const engine = new GpuQuirkEngine({ disable_dxva: [{ enable: true, driver_date_year: [2020, 2024] }] });
    // Replace defaults entirely for a deterministic matcher check is unnecessary:
    // our custom key only exists because of the passed rule.
    assert.equal(engine.evaluate({ driverDateYear: 2022 }).disable_dxva, true);
    assert.equal(engine.evaluate({ driverDateYear: 2025 }).disable_dxva, false);
    assert.equal(engine.evaluate({ driverDateYear: 2019 }).disable_dxva, false);
    assert.equal(engine.evaluate({}).disable_dxva, false);

    const upper = new GpuQuirkEngine({ disable_amf_decoder: [{ enable: true, driver_date_year_upper: 2021 }] });
    assert.equal(upper.evaluate({ driverDateYear: 2020 }).disable_amf_decoder, true);
    assert.equal(upper.evaluate({ driverDateYear: 2022 }).disable_amf_decoder, false);
  });

  it("requires every present field (cpu_infos + versions)", () => {
    const engine = new GpuQuirkEngine({
      force_software_encoder: [
        { enable: true, cpu_infos: ["Intel.*13th Gen"], versions: ["4\\.50\\..*"] },
      ],
    });
    const both = engine.evaluate({ cpuInfo: "Intel Core i7-13700 13th Gen", streamerVersion: "4.50.0.6652" });
    assert.equal(both.force_software_encoder, true);
    const cpuOnly = engine.evaluate({ cpuInfo: "Intel Core i7-13700 13th Gen", streamerVersion: "4.40.0" });
    assert.equal(cpuOnly.force_software_encoder, false);
  });

  it("honours enable:false and skips invalid regexes without throwing", () => {
    const engine = new GpuQuirkEngine({
      disable_qsv_encoder: [{ enable: false, graphic_cards: ["Intel.*"] }],
      disable_onevpl_decoder: [{ enable: true, graphic_cards: ["[invalid"] }],
    });
    const snap = engine.evaluate({ graphicCard: "Intel UHD Graphics 770" });
    assert.equal(snap.disable_qsv_encoder, false);
    assert.equal(snap.disable_onevpl_decoder, false);
    assert.ok(engine.warnings.some((w) => w.includes("invalid regex skipped")));
  });

  it("warns (not fatal) on an inverted driver_date_year range", () => {
    const engine = new GpuQuirkEngine({
      disable_nvdec_decoder: [{ enable: true, driver_date_year: [2025, 2020] }],
    });
    assert.equal(engine.evaluate({ driverDateYear: 2022 }).disable_nvdec_decoder, false);
    assert.ok(engine.warnings.some((w) => w.includes("driver_date_year lower than upper")));
  });

  it("skips unknown keys and unparseable JSON with warnings", () => {
    const engine = new GpuQuirkEngine();
    const unknown = engine.loadRules({ bogus_key: [{ enable: true }] } as never);
    assert.equal(unknown.loaded, 0);
    assert.ok(unknown.warnings.some((w) => w.includes("unknown quirk key")));
    const bad = engine.loadRules("{not json");
    assert.equal(bad.loaded, 0);
    assert.ok(bad.warnings.some((w) => w.includes("setting json value parsed error")));
  });

  it("matches brands/models/boards/board_platforms/hardwares/versions lists", () => {
    const engine = new GpuQuirkEngine({
      force_software_decoder: [
        {
          enable: true,
          brands: ["Acme"],
          boards: ["ACME-BOARD-2"],
          board_platforms: ["x86_64"],
          hardwares: ["HW-9"],
          webrtc_versions: ["v11.*"],
          system_versions: ["win-10"],
        },
      ],
    });
    const full: DeviceFacts = {
      brand: "Acme",
      board: "ACME-BOARD-2",
      boardPlatform: "x86_64",
      hardware: "HW-9",
      webrtcVersion: "v11.3",
      systemVersion: "win-10",
    };
    assert.equal(engine.evaluate(full).force_software_decoder, true);
    assert.equal(engine.evaluate({ ...full, hardware: "HW-1" }).force_software_decoder, false);
  });
});

describe("gpu_fingerprint probe cache", () => {
  it("is deterministic, card-sensitive, and formats like UU telemetry", () => {
    const a = computeGpuFingerprint(facts({}));
    assert.equal(a, computeGpuFingerprint(facts({})));
    assert.match(a, /^[0-9a-f]{16}$/);
    assert.notEqual(a, computeGpuFingerprint(facts({ graphicCard: "NVIDIA GeForce RTX 4070" })));
    assert.match(formatGpuFingerprint(facts({ adapters: ["RTX 4070", "UHD 770"] })), /^GPU fingerprint: 2 adapters, hash=/);
  });

  it("refuses to cache a SW-only probe (never poisons the HW cache)", () => {
    const cache = new GpuProbeCache();
    const fp = computeGpuFingerprint(facts({}));
    const r = cache.cacheProbeResult({
      kind: "encoder",
      gpuFingerprint: fp,
      entries: [{ impl: "Software", codec: "h264", ok: true, software: true }],
    });
    assert.equal(r.cached, false);
    assert.ok(String(r.reason).includes("only software fallback (no hardware success)"));
    assert.equal(cache.size, 0);
    assert.equal(cache.getCachedProbe("encoder", fp), undefined);

    const empty = cache.cacheProbeResult({ kind: "decoder", gpuFingerprint: fp, entries: [] });
    assert.equal(empty.cached, false);
    assert.ok(String(empty.reason).includes("decoder probe produced only software fallback"));
  });

  it("caches HW successes keyed by fingerprint+adapter+version, JSON round-trips", () => {
    const cache = new GpuProbeCache();
    const fp = computeGpuFingerprint(facts({}));
    const r = cache.cacheProbeResult({
      kind: "encoder",
      gpuFingerprint: fp,
      adapterId: 1,
      version: "v1",
      entries: [
        { impl: "NVIDIA NVENC", codec: "h265", chromaSampling: "444", bitDepthMinus8: 2, ok: true },
        { impl: "Software", codec: "h264", ok: true, software: true },
      ],
      nowMs: 1234,
    });
    assert.equal(r.cached, true);
    assert.equal(cache.getCachedProbe("encoder", fp, 1, "v1")?.entries.length, 2);
    assert.equal(cache.getCachedProbe("encoder", fp, 0, "v1"), undefined); // adapter mismatch
    assert.equal(cache.getCachedProbe("encoder", fp, 1, "v2"), undefined); // version mismatch
    assert.equal(cache.getCachedProbe("encoder", "deadbeefdeadbeef", 1, "v1"), undefined); // fingerprint changed

    const restored = new GpuProbeCache();
    const load = restored.loadJson(cache.toJson());
    assert.equal(load.loaded, 1);
    assert.equal(restored.getCachedProbe("encoder", fp, 1, "v1")?.cachedAtMs, 1234);
    assert.deepEqual(restored.loadJson("{broken"), { loaded: 0, skipped: 0 });
  });

  it("engine delegates cache storage to its probeCache", () => {
    const engine = new GpuQuirkEngine();
    const fp = engine.fingerprintFor(facts({}));
    const r = engine.cacheProbeResult({
      kind: "decoder",
      gpuFingerprint: fp,
      entries: [{ impl: "nvdec", codec: "h265", ok: true }],
    });
    assert.equal(r.cached, true);
    assert.ok(engine.getCachedProbe("decoder", fp));
  });
});

// ---------------------------------------------------------------------------
// GCC components
// ---------------------------------------------------------------------------

describe("TrendlineEstimator", () => {
  it("detects overuse on a rising delay ramp (20 ms/s) after persistence", () => {
    const est = new TrendlineEstimator({ windowMs: 600, thresholdMsPerSec: 7.5, overuseSamples: 2 });
    let out = est.addSample(0, 0);
    for (let t = 100; t <= 1000; t += 100) out = est.addSample(t, t * 0.02);
    assert.ok(out.slopeMsPerSec > 7.5, `slope=${out.slopeMsPerSec}`);
    assert.equal(out.state, "overuse");
    assert.ok(out.overuseCount >= 2);
  });

  it("stays normal on flat delay and reports underuse on a falling ramp", () => {
    const flat = new TrendlineEstimator({});
    for (let t = 0; t <= 500; t += 100) flat.addSample(t, 10);
    assert.equal(flat.state, "normal");
    assert.ok(Math.abs(flat.slopeMsPerSec) < 0.001);

    const falling = new TrendlineEstimator({});
    let out = falling.addSample(0, 100);
    for (let t = 100; t <= 500; t += 100) out = falling.addSample(t, 100 - t * 0.05);
    assert.equal(out.state, "underuse");
    assert.ok(out.slopeMsPerSec < -7.5);
  });
});

describe("LinkPressureDetector (300 ms Pearson)", () => {
  it("reports r ~ +1 when rate and delay rise together", () => {
    const det = new LinkPressureDetector({ windowMs: 300 });
    let r: number | null = null;
    for (let i = 0; i <= 10; i++) r = det.addSample(i * 25, 1_000_000 + i * 500_000, i * 3);
    assert.ok(r !== null && r > 0.99, `r=${r}`);
    assert.equal(det.isPressure, true);
    assert.equal(det.ratio, r);
  });

  it("returns null with too few samples or constant delay", () => {
    const det = new LinkPressureDetector({});
    assert.equal(det.addSample(0, 1_000_000, 5), null);
    det.addSample(25, 2_000_000, 5);
    det.addSample(50, 3_000_000, 5);
    assert.equal(det.pearson(), null);
    assert.equal(det.isPressure, false);
  });
});

describe("LossObservationBand EWMA bands", () => {
  it("classifies ok <2%, burst 2-10%, congestion >10%", () => {
    const ok = new LossObservationBand({});
    assert.equal(ok.update(0.015).state, "ok");
    const burst = new LossObservationBand({});
    const b = burst.update(0.05);
    assert.equal(b.state, "burst");
    assert.equal(b.randomLossImmune, true);
    const cong = new LossObservationBand({});
    const c = cong.update(0.2);
    assert.equal(c.state, "congestion");
    assert.equal(c.randomLossImmune, false);
  });
});

describe("SetBitRate tier presets", () => {
  it("exposes hd/general/fast/bluray with ordered envelopes", () => {
    for (const tier of ["hd", "general", "fast", "bluray"] as const) {
      const s = buildSetBitRate(tier, {});
      assert.ok(s.min_bps <= s.start_bps && s.start_bps <= s.max_bps && s.max_bps <= s.max_probe_bps, tier);
      assert.equal(s.tier, tier);
    }
    assert.equal(buildSetBitRate("general").start_bps, 16_000_000);
    assert.equal(buildSetBitRate("fast").adaptive_bitrate, true);
    assert.equal(buildSetBitRate("hd").adaptive_bitrate, false);
    assert.equal(BITRATE_TIERS.bluray.maxBps, 40_000_000);
  });

  it("scales 4:4:4 by 1.35x and 4:4:4/10-bit by 1.35*1.15", () => {
    assert.equal(formatByteFactor("444", 0), 1.35);
    assert.equal(formatByteFactor("420", 0), 1);
    assert.ok(Math.abs(formatByteFactor("444", 2) - 1.5525) < 1e-9);
    const s444 = buildSetBitRate("general", { chromaSampling: "444" });
    assert.equal(s444.start_bps, 21_600_000);
    assert.equal(s444.min_bps, 10_800_000);
    assert.equal(s444.formatByteFactor, 1.35);
  });

  it("default startup allocation is the 8.1 Mbps factory start", () => {
    assert.equal(FACTORY_DEFAULT_BITRATES.startBps, 8_100_000);
    const gcc = new GccRateController();
    assert.equal(gcc.bweBps, 8_100_000);
    const gcc444 = new GccRateController({ chromaSampling: "444" });
    assert.equal(gcc444.bweBps, Math.round(8_100_000 * 1.35)); // tier path: general scaled? see below
  });
});

// ---------------------------------------------------------------------------
// GccRateController integration
// ---------------------------------------------------------------------------

describe("GccRateController", () => {
  it("first decision: factory start, pacing 1.1x, normal/ok", () => {
    const gcc = new GccRateController();
    assert.equal(gcc.snapshot(), null);
    const d = gcc.onFeedback({ atMs: 0, delayMs: 0, lostPackets: 0, totalPackets: 100 });
    assert.equal(d.bweBps, 8_100_000);
    assert.equal(d.pacingBps, 8_910_000);
    assert.equal(d.delayState, "normal");
    assert.equal(d.lossState, "ok");
    assert.equal(d.keyframeDue, false);
    assert.equal(gcc.snapshot()?.bweBps, 8_100_000);
  });

  it("trendline overuse backs off multiplicatively (beta 0.85)", () => {
    const gcc = new GccRateController();
    let d = gcc.onFeedback({ atMs: 0, delayMs: 0, lostPackets: 0, totalPackets: 100 });
    for (let i = 1; i <= 9; i++) {
      d = gcc.onFeedback({ atMs: i * 100, delayMs: i * 2, lostPackets: 0, totalPackets: 100 }); // 20 ms/s
    }
    assert.equal(d.delayState, "overuse");
    assert.ok(d.delayGradientMsPerSec !== null && d.delayGradientMsPerSec > 7.5);
    assert.ok(d.bweBps < 8_100_000, `bwe=${d.bweBps}`);
    assert.ok(d.bweBps >= 300_000);
  });

  it("severe gradient (>45 ms/s) cuts hard but stays bounded below", () => {
    const gcc = new GccRateController();
    gcc.onFeedback({ atMs: 0, delayMs: 0, lostPackets: 0, totalPackets: 100 });
    let d = gcc.onFeedback({ atMs: 100, delayMs: 10, lostPackets: 0, totalPackets: 100 });
    for (let i = 2; i <= 6; i++) {
      d = gcc.onFeedback({ atMs: i * 100, delayMs: i * 10, lostPackets: 0, totalPackets: 100 }); // 100 ms/s
    }
    assert.ok(d.bweBps <= 4_100_000, `bwe=${d.bweBps}`); // <= ~0.5x initial after severe cuts
    assert.ok(d.bweBps >= 300_000);
  });

  it("random loss (5%) holds rate: BweRandomLossNoBackoff immunity", () => {
    const gcc = new GccRateController();
    let d = gcc.onFeedback({ atMs: 0, delayMs: 10, lostPackets: 5, totalPackets: 100 });
    for (let i = 1; i <= 7; i++) {
      d = gcc.onFeedback({ atMs: i * 100, delayMs: 10, lostPackets: 5, totalPackets: 100 });
    }
    assert.equal(d.lossState, "burst");
    assert.equal(d.bweBps, 8_100_000);
  });

  it("low random loss (1.5%) is ok-band and also holds", () => {
    const gcc = new GccRateController();
    let d = gcc.onFeedback({ atMs: 0, delayMs: 10, lostPackets: 3, totalPackets: 200 });
    for (let i = 1; i <= 4; i++) {
      d = gcc.onFeedback({ atMs: i * 100, delayMs: 10, lostPackets: 3, totalPackets: 200 });
    }
    assert.equal(d.lossState, "ok");
    assert.equal(d.bweBps, 8_100_000);
  });

  it("congestion loss (>10%) cuts the rate", () => {
    const gcc = new GccRateController();
    gcc.onFeedback({ atMs: 0, delayMs: 10, lostPackets: 0, totalPackets: 100 });
    // EWMA (forget 0.95) needs ~14 sustained 20% batches to cross the 10% congestion band.
    let d = gcc.onFeedback({ atMs: 100, delayMs: 10, lostPackets: 20, totalPackets: 100 });
    for (let i = 2; i <= 25; i++) {
      d = gcc.onFeedback({ atMs: i * 100, delayMs: 10, lostPackets: 20, totalPackets: 100 });
    }
    assert.equal(d.lossState, "congestion");
    assert.ok(d.bweBps < 8_100_000, `bwe=${d.bweBps}`);
  });

  it("sustained underuse ramps up x1.3 after 3 samples", () => {
    const gcc = new GccRateController({ startBps: 4_000_000, minBps: 300_000, maxBps: 16_000_000 });
    assert.equal(gcc.bweBps, 4_000_000);
    let d = gcc.onFeedback({ atMs: 0, delayMs: 100, lostPackets: 0, totalPackets: 100 });
    d = gcc.onFeedback({ atMs: 100, delayMs: 95, lostPackets: 0, totalPackets: 100 });
    d = gcc.onFeedback({ atMs: 200, delayMs: 90, lostPackets: 0, totalPackets: 100 });
    assert.equal(d.delayState, "underuse");
    assert.equal(d.bweBps, 4_000_000); // 3-sample underuse streak not yet complete
    d = gcc.onFeedback({ atMs: 300, delayMs: 85, lostPackets: 0, totalPackets: 100 });
    assert.equal(d.bweBps, 5_200_000); // x1.3 ramp on the 3rd underuse sample
  });

  it("TWCC send/recv deltas derive the delay point", () => {
    const gcc = new GccRateController();
    // Cumulative drift grows 0,10,20,... ms across batches -> positive gradient.
    let d = gcc.onFeedback({
      atMs: 0, sendTimesMs: [0, 10, 20], recvTimesMs: [0, 10, 20], lostPackets: 0, totalPackets: 30,
    });
    for (let i = 1; i <= 6; i++) {
      d = gcc.onFeedback({
        atMs: i * 100,
        sendTimesMs: [0, 10, 20],
        recvTimesMs: [0, 10 + i * 4, 20 + i * 8],
        lostPackets: 0,
        totalPackets: 30,
      });
    }
    assert.ok((d.delayGradientMsPerSec ?? 0) > 0, `gradient=${d.delayGradientMsPerSec}`);
  });

  it("PLI/IDR 600 ms floor gates canSendKeyframe and requests", () => {
    const gcc = new GccRateController();
    assert.equal(gcc.canSendKeyframe(0), true); // first keyframe always allowed
    gcc.markKeyframeSent(1000);
    assert.equal(gcc.canSendKeyframe(1599), false);
    assert.equal(gcc.canSendKeyframe(1600), true);

    const deferred = gcc.onKeyFrameRequest("pli", 1200);
    assert.equal(deferred.accepted, false);
    assert.equal(deferred.retryAtMs, 1600);

    assert.equal(gcc.requestKeyframe(1600, "pli"), true);
    assert.equal(gcc.canSendKeyframe(1700), false); // floor restarted at 1600
    assert.equal(gcc.requestKeyframe(1700, "fir"), false);
  });

  it("decoder-restart requests use the tighter 250 ms floor", () => {
    const gcc = new GccRateController();
    gcc.markKeyframeSent(1000);
    assert.equal(gcc.canSendKeyframe(1249, "decoder-restart"), false);
    assert.equal(gcc.canSendKeyframe(1300, "decoder-restart"), true);
    assert.equal(gcc.canSendKeyframe(1300, "pli"), false);
  });

  it("accepted PLI surfaces keyframeDue once on the next decision", () => {
    const gcc = new GccRateController();
    gcc.onFeedback({ atMs: 0, delayMs: 0, lostPackets: 0, totalPackets: 100 });
    const req = gcc.onKeyFrameRequest("pli", 100);
    assert.equal(req.accepted, true);
    const d1 = gcc.onFeedback({ atMs: 100, delayMs: 0, lostPackets: 0, totalPackets: 100 });
    assert.equal(d1.keyframeDue, true);
    const d2 = gcc.onFeedback({ atMs: 200, delayMs: 0, lostPackets: 0, totalPackets: 100 });
    assert.equal(d2.keyframeDue, false);
  });

  it("frame admission drops beyond 350 queued frames but never keyframes", () => {
    const gcc = new GccRateController();
    for (let i = 0; i < 350; i++) {
      assert.equal(gcc.enqueueFrame({ seq: i, keyframe: false, nowMs: i }).admitted, true);
    }
    assert.equal(gcc.queueDepthFrames, 350);
    const dropped = gcc.enqueueFrame({ seq: 350, keyframe: false, nowMs: 350 });
    assert.equal(dropped.admitted, false);
    assert.equal(dropped.reason, "queue_full");
    assert.equal(gcc.droppedFrameCount, 1);
    const kf = gcc.enqueueFrame({ seq: 351, keyframe: true, nowMs: 351 });
    assert.equal(kf.admitted, true);
    assert.equal(gcc.queueDepthFrames, 351);
  });

  it("frame admission drops deltas below the 30 kbps floor", () => {
    const gcc = new GccRateController({ startBps: 20_000, minBps: 10_000, maxBps: 20_000 });
    assert.ok(gcc.bweBps < 30_000);
    const d = gcc.enqueueFrame({ seq: 1, keyframe: false });
    assert.equal(d.admitted, false);
    assert.equal(d.reason, "below_min_bitrate");
    assert.equal(gcc.enqueueFrame({ seq: 2, keyframe: true }).admitted, true);
  });

  it("onFrameSent drains the queue and stamps the keyframe floor", () => {
    const gcc = new GccRateController();
    gcc.enqueueFrame({ seq: 1, keyframe: false });
    gcc.enqueueFrame({ seq: 2, keyframe: true });
    gcc.onFrameSent({ seq: 2, sendMs: 5000, bytes: 12000, keyframe: true });
    assert.equal(gcc.queueDepthFrames, 1);
    assert.equal(gcc.canSendKeyframe(5100), false);
    assert.equal(gcc.state().lastKeyframeSentMs, 5000);
  });

  it("setTier re-bounds the estimate and keeps the 444 scaling", () => {
    const gcc = new GccRateController({ chromaSampling: "444" });
    const p = gcc.setTier("general");
    assert.equal(p.tier, "general");
    assert.equal(p.start_bps, 21_600_000);
    assert.ok(gcc.bweBps <= p.max_bps);
  });
});

// ---------------------------------------------------------------------------
// FiveStageQosTracker
// ---------------------------------------------------------------------------

describe("percentile / stage stats math", () => {
  it("nearest-rank p50/p90/p99 over 1..100", () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(values, 50), 50);
    assert.equal(percentile(values, 90), 90);
    assert.equal(percentile(values, 99), 99);
    assert.equal(percentile([], 90), 0);
    const s = computeStageStats(values);
    assert.equal(s.avg, 50.5);
    assert.equal(s.max, 100);
    assert.equal(s.count, 100);
  });
});

describe("FiveStageQosTracker", () => {
  it("computes rolling avg/p50/p90/p99 per stage", () => {
    const q = new FiveStageQosTracker({});
    for (let i = 1; i <= 100; i++) {
      q.record({ captureMs: i, encodeMs: 4, pacerMs: 2, networkMs: 6, decodeMs: 3, renderMs: 1.5, glassToGlassMs: i + 16.5 });
    }
    const snap = q.snapshot();
    assert.equal(snap.stages.captureMs.p50, 50);
    assert.equal(snap.stages.captureMs.p90, 90);
    assert.equal(snap.stages.captureMs.p99, 99);
    assert.equal(snap.stages.encodeMs.avg, 4);
    assert.equal(snap.stages.encodeMs.p90, 4);
    assert.equal(snap.framesRecorded, 100);
  });

  it("derives glassToGlass as the sum when not supplied, respects explicit value", () => {
    const q = new FiveStageQosTracker({});
    q.record({ captureMs: 10, encodeMs: 5, decodeMs: 2 });
    assert.equal(q.snapshot().stages.glassToGlassMs.avg, 17);
    q.record({ captureMs: 1, glassToGlassMs: 42 });
    const g = q.snapshot().stages.glassToGlassMs;
    assert.equal(g.count, 2);
    assert.equal(g.max, 42);
    assert.equal(g.p50, 17); // nearest-rank of [17,42]
  });

  it("recordTimestamps derives stage durations from UU stamps", () => {
    const q = new FiveStageQosTracker({});
    q.recordTimestamps({
      startCaptureMs: 0,
      capturedMs: 4,
      encodeStartMs: 4,
      encodeFinishMs: 14,
      pacerExitMs: 20,
      recvStartMs: 30,
      recvFinishMs: 38,
      decodeStartMs: 40,
      decodeFinishMs: 46,
      renderStartMs: 46,
      renderEndMs: 50,
    });
    const s = q.snapshot();
    assert.equal(s.stages.captureMs.avg, 4);
    assert.equal(s.stages.encodeMs.avg, 10);
    assert.equal(s.stages.pacerMs.avg, 6);
    assert.equal(s.stages.networkMs.avg, 18);
    assert.equal(s.stages.decodeMs.avg, 6);
    assert.equal(s.stages.renderMs.avg, 4);
    assert.equal(s.stages.glassToGlassMs.avg, 50);
  });

  it("4-way FPS from event stamps (capture/encode/recv/render)", () => {
    const q = new FiveStageQosTracker({ fpsWindowMs: 60_000 });
    for (let i = 0; i <= 120; i++) {
      const t = (i * 1000) / 60;
      q.record({
        recvAtMs: t,
        renderAtMs: t + 1,
        captureAtMs: (i * 1000) / 30,
        encodeAtMs: (i * 1000) / 60,
      });
    }
    const fps = q.snapshot().fps;
    assert.ok(Math.abs(fps.renderFps - 60) < 0.6, `renderFps=${fps.renderFps}`);
    assert.ok(Math.abs(fps.recvFps - 60) < 0.6, `recvFps=${fps.recvFps}`);
    assert.ok(Math.abs(fps.encodeFps - 60) < 0.6, `encodeFps=${fps.encodeFps}`);
    assert.ok(Math.abs(fps.captureFps - 30) < 0.4, `captureFps=${fps.captureFps}`);
  });

  it("FEC recovered/lost counters derive recovery and loss percentages", () => {
    const q = new FiveStageQosTracker({});
    q.recordFec({ received: 50, recovered: 30, lost: 100, packetsReceived: 1000 });
    q.noteFecRecovered(10);
    q.notePacketLost(0);
    const fec = q.snapshot().fec;
    assert.equal(fec.totalFecPacketsReceived, 50);
    assert.equal(fec.totalFecPacketsRecovered, 40);
    assert.equal(fec.totalPacketsLost, 100);
    assert.equal(fec.fecRecoveredPct, 40);
    assert.equal(fec.packetLossPct, 10);
  });

  it("rolling window keeps only the newest windowSize samples", () => {
    const q = new FiveStageQosTracker({ windowSize: 10 });
    for (let i = 1; i <= 20; i++) q.record({ captureMs: i });
    const s = q.snapshot().stages.captureMs;
    assert.equal(s.count, 10);
    assert.equal(s.max, 20);
    assert.equal(s.p50, 15);
  });

  it("emits the exact media.qos.stats JSON snapshot", () => {
    const q = new FiveStageQosTracker({});
    for (let i = 1; i <= 100; i++) q.record({ captureMs: i, encodeMs: 4, renderMs: 1 });
    q.recordFec({ received: 20, recovered: 25, lost: 100, packetsReceived: 1000 });
    const json = q.toQosStatsJson({ timestampMs: 777, codec: "h265" });
    assert.equal(json.type, "media.qos.stats");
    assert.equal(json.timestamp, 777);
    assert.equal(json.codec, "h265");
    const stages = json.stages as Record<string, { p90: number }>;
    assert.equal(stages.captureMs.p90, 90);
    assert.equal(stages.encodeMs.p90, 4);
    assert.equal(typeof json.captureFps, "number");
    assert.equal(json.total_fec_packets_recovered, 25);
    assert.equal(json.fec_recovered_pct, 25);
    assert.equal(json.packet_loss_pct, 10);
    const e2e = json.frame_total_delay as { p99: number };
    assert.equal(typeof e2e.p99, "number");
    // Fully JSON-serializable (no undefined/functions leak) and YRP v11 protocol-valid.
    const roundTripped = JSON.parse(JSON.stringify(json)) as Record<string, unknown>;
    assert.equal(roundTripped.type, "media.qos.stats");
    assert.equal(isV11MediaQosStatsMsg(roundTripped), true);
    assert.equal(isV11ControlMessage(roundTripped), true);
  });
});

// ---------------------------------------------------------------------------
// Facade
// ---------------------------------------------------------------------------

describe("Chroma444Abr facade", () => {
  it("wires negotiator + gcc + qos together", () => {
    const abr = new Chroma444Abr();
    const r = abr.negotiate({ codec: "h265", chromaSampling: "444", bitDepthMinus8: 2, hdr: true, mode: "software" });
    assert.equal(r.ok, true);
    if (r.ok) {
      const args = abr.buildChromaHdrFfmpegArgs(r.negotiated, { frames: 1 });
      assert.ok(hasPair(args, "-pix_fmt", "yuv444p10le"));
    }
    const p = abr.setBitRate("bluray");
    assert.equal(p.max_bps, 40_000_000);
    abr.gcc.onFeedback({ atMs: 0, delayMs: 0, lostPackets: 0, totalPackets: 10 });
    abr.qos.record({ captureMs: 2, encodeMs: 3, renderMs: 1 });
    assert.equal(abr.qos.toQosStatsJson({}).type, "media.qos.stats");
  });
});
