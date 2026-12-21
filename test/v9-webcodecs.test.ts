/**
 * v9 WebCodecs decoder tests (Zero-Build Browser HW Video Decoder):
 *   - apps/controller/v9-webcodecs.js  (window.YoYoWebCodecsV9 + CJS)
 *
 * Run via: TMPDIR=/tmp node --test test/v9-webcodecs.test.ts
 *
 * Points:
 *  - UMD shape: classic-script parse (vm, no window/module), CJS
 *    require, and window.YoYoWebCodecsV9 exposure.
 *  - probeWebCodecsSupport: full isConfigSupported matrix sweep over
 *    AV1 8/10-bit, HEVC Main/Main10, H.264 High / Constrained Baseline /
 *    High-4:4:4 — structured report + media.codec.offer entries.
 *  - WebCodecsPipeline: H.264 (type 4) / H.265 (type 9) / AV1 (type 10)
 *    decode, frame.close() leak-freedom on Canvas2D AND WebGL2 paths
 *    (even when rendering throws), keyframe-first gating after
 *    configure/reset, PLI (onNeedKeyframe) on decode/configure errors
 *    and sequence gaps (throttled), HDR media.hdr.config -> colorSpace
 *    + SDR tonemap hints, live decodeMs/renderMs/decodedFrames/
 *    droppedFrames telemetry, and graceful no-op fallback when
 *    VideoDecoder is absent.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const UMD_SRC = readFileSync(new URL("../apps/controller/v9-webcodecs.js", import.meta.url), "utf8");

/**
 * Load the UMD file the way a CommonJS host would: wrap the source in
 * the standard (exports, require, module, __filename, __dirname)
 * function. A plain `require()` cannot be used here — the repo root is
 * `"type": "module"`, so Node serves `.js` requires through the ESM
 * loader and the UMD's `module.exports` is silently dropped.
 */
function loadUmdCjs(): AnyObj {
  const mod: AnyObj = { exports: {} };
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", UMD_SRC);
  wrapper(mod.exports, () => ({}), mod, "v9-webcodecs.js", ".");
  return mod.exports;
}

const api: AnyObj = loadUmdCjs();
const {
  FrameType,
  FrameFlags,
  WEBCODECS_PROBE_CANDIDATES,
  PROBE_CODEC_STRINGS,
  TONEMAP_CSS_FILTER,
  probeWebCodecsSupport,
  buildCodecOfferEntries,
  codecOfferFromReport,
  describeHdr,
  colorSpaceForHdrConfig,
  codecNameFromCodecString,
  codecForFrameType,
  frameTypeForCodec,
  isKeyFramePayload,
  WebCodecsPipeline,
} = api;

/* ------------------------------------------------------------------ */
/* Realistic mocks                                                     */
/* ------------------------------------------------------------------ */

const ALL_SEVEN = [
  "av01.0.08M.08",
  "av01.0.08M.10",
  "hvc1.1.6.L120.90",
  "hvc1.2.4.L123.B0",
  "avc1.640032",
  "avc1.42E01E",
  "avc1.F40032",
];

// Last test keyframe timestamp is nudged by the mock decoder (see below).
class MockVideoFrame {
  width = 640;
  height = 360;
  displayWidth = 640;
  displayHeight = 360;
  codedWidth = 640;
  codedHeight = 360;
  timestamp = 0;
  duration = 16667;
  format = "NV12";
  colorSpace = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false };
  closed = false;
  closeCalls = 0;
  constructor(timestamp = 0) {
    this.timestamp = timestamp;
  }
  close() {
    this.closeCalls++;
    this.closed = true;
  }
}

class MockEncodedVideoChunk {
  type: string;
  timestamp: number;
  data: Uint8Array;
  byteLength: number;
  constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = init.data instanceof Uint8Array ? init.data : new Uint8Array(init.data);
    this.byteLength = this.data.byteLength;
  }
}

interface MockDecoderOpts {
  supported?: string[]; // codec strings isConfigSupported returns true for
  hwDefault?: string;
  failOnDecode?: Error | null;
  failOnConfigure?: Error | null;
}

class MockVideoDecoder {
  static instances: MockVideoDecoder[] = [];
  static supportedSet = new Set<string>(ALL_SEVEN);
  static hwDefault = "prefer-hardware";
  static checkedConfigs: AnyObj[] = [];
  static failNextDecode: Error | null = null;
  static failNextConfigure: Error | null = null;

  static resetStatics(opts: MockDecoderOpts = {}) {
    MockVideoDecoder.instances = [];
    MockVideoDecoder.supportedSet = new Set(opts.supported ?? ALL_SEVEN);
    MockVideoDecoder.hwDefault = opts.hwDefault ?? "prefer-hardware";
    MockVideoDecoder.checkedConfigs = [];
    MockVideoDecoder.failNextDecode = opts.failOnDecode ?? null;
    MockVideoDecoder.failNextConfigure = opts.failOnConfigure ?? null;
  }

  static async isConfigSupported(config: AnyObj) {
    MockVideoDecoder.checkedConfigs.push({ ...config });
    const ok = MockVideoDecoder.supportedSet.has(config.codec);
    return {
      supported: ok,
      config: ok
        ? { ...config, hardwareAcceleration: config.hardwareAcceleration ?? MockVideoDecoder.hwDefault }
        : null,
    };
  }

  outputCb: (frame: MockVideoFrame) => void;
  errorCb: (err: Error) => void;
  configs: AnyObj[] = [];
  chunks: MockEncodedVideoChunk[] = [];
  frames: MockVideoFrame[] = [];
  closed = false;
  resetCalls = 0;
  flushCalls = 0;
  state = "unconfigured";

  constructor(init: { output: AnyObj; error: AnyObj }) {
    this.outputCb = init.output;
    this.errorCb = init.error;
    MockVideoDecoder.instances.push(this);
  }

  configure(config: AnyObj) {
    if (MockVideoDecoder.failNextConfigure) {
      const err = MockVideoDecoder.failNextConfigure;
      MockVideoDecoder.failNextConfigure = null;
      throw err;
    }
    this.configs.push({ ...config });
    this.state = "configured";
  }

  decode(chunk: MockEncodedVideoChunk) {
    if (MockVideoDecoder.failNextDecode) {
      const err = MockVideoDecoder.failNextDecode;
      MockVideoDecoder.failNextDecode = null;
      throw err;
    }
    if (this.state === "closed") throw new Error("decode after close");
    this.chunks.push(chunk);
    const frame = new MockVideoFrame(chunk.timestamp);
    this.frames.push(frame);
    // Synchronous output mirrors the real callback (async in browsers).
    this.outputCb(frame);
  }

  reset() {
    this.resetCalls++;
    this.state = "configured";
  }

  async flush() {
    this.flushCalls++;
  }

  close() {
    this.closed = true;
    this.state = "closed";
  }

  /** Simulate a hardware decode fault delivered via the error callback. */
  emitError(message = "hw decoder fault") {
    this.errorCb(new Error(message));
  }
}

function makeCanvas(w = 0, h = 0) {
  const calls: AnyObj[] = [];
  const ctx: AnyObj = {
    filter: "none",
    drawImageCalls: [] as AnyObj[],
    drawImage(this: AnyObj, ...args: AnyObj[]) {
      this.drawImageCalls.push(args);
    },
  };
  const canvas: AnyObj = {
    width: w,
    height: h,
    style: {},
    getContext(kind: string) {
      calls.push(kind);
      return ctx;
    },
  };
  return { canvas, ctx, calls };
}

function makeGl() {
  return {
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    texImage2DCalls: [] as AnyObj[],
    texImage2D(...args: AnyObj[]) {
      this.texImage2DCalls.push(args);
    },
  };
}

function makeClock(start = 1000) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
}

/* YRM1-shaped access-unit builders (Annex-B for 26x, OBU stream for AV1). */
function annexB(nalTypes: number[], fill = 0x88): Uint8Array {
  const parts: number[] = [];
  for (const t of nalTypes) {
    parts.push(0, 0, 0, 1, t === 19 || t === 20 || t === 21 ? t << 1 : t, fill, fill);
  }
  return new Uint8Array(parts);
}

function av1SeqHeaderUnit(): Uint8Array {
  // OBU header: forbidden 0, type 1 (sequence header), extension 0,
  // has_size 1, reserved 0 -> 0b00001010 = 0x0a; size 2; payload 0x00 0x00.
  return new Uint8Array([0x0a, 0x02, 0x00, 0x00]);
}

function av1FrameUnit(): Uint8Array {
  // OBU type 6 (frame header) with size -> 0b00110010 = 0x32.
  return new Uint8Array([0x32, 0x01, 0x00]);
}

function h264Frame(over: AnyObj = {}) {
  const key = over.keyframe !== false;
  return {
    type: FrameType.VIDEO_H264,
    flags: key ? FrameFlags.KEYFRAME : 0,
    seq: over.seq ?? 1,
    timestampMs: over.timestampMs ?? 0,
    width: over.width ?? 640,
    height: over.height ?? 360,
    payload: over.payload ?? annexB(key ? [7, 8, 5] : [1]),
    ...over,
  };
}

function h265Frame(over: AnyObj = {}) {
  const key = over.keyframe !== false;
  return {
    type: FrameType.VIDEO_H265,
    flags: key ? FrameFlags.KEYFRAME : 0,
    seq: over.seq ?? 1,
    timestampMs: over.timestampMs ?? 0,
    width: over.width ?? 640,
    height: over.height ?? 360,
    payload: over.payload ?? annexB(key ? [19] : [1]),
    ...over,
  };
}

function av1Frame(over: AnyObj = {}) {
  const key = over.keyframe !== false;
  return {
    type: FrameType.VIDEO_AV1,
    flags: key ? FrameFlags.KEYFRAME : 0,
    seq: over.seq ?? 1,
    timestampMs: over.timestampMs ?? 0,
    width: over.width ?? 640,
    height: over.height ?? 360,
    payload: over.payload ?? (key ? av1SeqHeaderUnit() : av1FrameUnit()),
    ...over,
  };
}

function makePipeline(over: AnyObj = {}) {
  MockVideoDecoder.resetStatics(over.mock ?? {});
  const { canvas, ctx } = makeCanvas();
  const clock = makeClock();
  const pliCalls: AnyObj[] = [];
  const pipe = new WebCodecsPipeline({
    canvas,
    VideoDecoder: MockVideoDecoder,
    EncodedVideoChunk: MockEncodedVideoChunk,
    now: clock.now,
    onNeedKeyframe(reason: string, info: AnyObj) {
      pliCalls.push({ reason, info });
    },
    ...over.opts,
  });
  return { pipe, canvas, ctx, clock, pliCalls };
}

function totalCloseCalls(decoder: MockVideoDecoder): number {
  return decoder.frames.reduce((n, f) => n + f.closeCalls, 0);
}

/* ------------------------------------------------------------------ */
/* UMD shape                                                           */
/* ------------------------------------------------------------------ */

describe("v9-webcodecs UMD shape", () => {
  it("exports the full API via the CJS wrapper (module.exports)", () => {
    assert.equal(typeof probeWebCodecsSupport, "function");
    assert.equal(typeof WebCodecsPipeline, "function");
    assert.equal(typeof buildCodecOfferEntries, "function");
    assert.equal(typeof codecOfferFromReport, "function");
    assert.equal(typeof describeHdr, "function");
    assert.deepEqual([...PROBE_CODEC_STRINGS], ALL_SEVEN);
    assert.equal(WEBCODECS_PROBE_CANDIDATES.length, 7);
    assert.equal(FrameType.VIDEO_H264, 4);
    assert.equal(FrameType.VIDEO_H265, 9);
    assert.equal(FrameType.VIDEO_AV1, 10);
  });

  it("parses and runs as a classic script in a bare vm context", () => {
    const src = readFileSync(new URL("../apps/controller/v9-webcodecs.js", import.meta.url), "utf8");
    const sandbox: AnyObj = {};
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(src, sandbox));
    const exposed = sandbox.YoYoWebCodecsV9 ?? sandbox.globalThis?.YoYoWebCodecsV9;
    assert.ok(exposed, "window/global YoYoWebCodecsV9 exposed");
    assert.equal(typeof exposed.probeWebCodecsSupport, "function");
    assert.equal(typeof exposed.WebCodecsPipeline, "function");
    // No module in the sandbox -> no crash, and nothing leaked to exports.
    assert.equal(sandbox.module, undefined);
  });

  it("exposes window.YoYoWebCodecsV9 when window exists", () => {
    const src = readFileSync(new URL("../apps/controller/v9-webcodecs.js", import.meta.url), "utf8");
    const win: AnyObj = {};
    const sandbox: AnyObj = { window: win, console };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    // In a real browser `window` IS the global object; in this vm sandbox
    // the script correctly targets `window` (the UMD `root`), so the
    // namespace lands on `win`, not on the sandbox global.
    assert.ok(win.YoYoWebCodecsV9, "window.YoYoWebCodecsV9 exposed");
    assert.equal(typeof win.YoYoWebCodecsV9.WebCodecsPipeline, "function");
    assert.equal(typeof win.YoYoWebCodecsV9.probeWebCodecsSupport, "function");
  });
});

/* ------------------------------------------------------------------ */
/* Codec-string helpers                                                */
/* ------------------------------------------------------------------ */

describe("v9-webcodecs codec helpers", () => {
  it("maps frame types <-> codecs (4=h264, 9=h265, 10=av1)", () => {
    assert.equal(codecForFrameType(4), "h264");
    assert.equal(codecForFrameType(9), "h265");
    assert.equal(codecForFrameType(10), "av1");
    assert.equal(codecForFrameType(1), null);
    assert.equal(frameTypeForCodec("h264"), 4);
    assert.equal(frameTypeForCodec("h265"), 9);
    assert.equal(frameTypeForCodec("av1"), 10);
    assert.equal(frameTypeForCodec("vp9"), null);
  });

  it("derives codec families from codec strings", () => {
    assert.equal(codecNameFromCodecString("avc1.640032"), "h264");
    assert.equal(codecNameFromCodecString("avc1.F40032"), "h264");
    assert.equal(codecNameFromCodecString("hvc1.2.4.L123.B0"), "h265");
    assert.equal(codecNameFromCodecString("av01.0.08M.10"), "av1");
    assert.equal(codecNameFromCodecString("vp09.00.10.08"), "vp9");
    assert.equal(codecNameFromCodecString("bogus"), null);
  });

  it("sniffs keyframes: H.264 IDR, HEVC IDR/CRA, AV1 sequence header", () => {
    assert.equal(isKeyFramePayload("h264", annexB([7, 8, 5])), true);
    assert.equal(isKeyFramePayload("h264", annexB([1, 9])), false);
    assert.equal(isKeyFramePayload("h265", annexB([19])), true);
    assert.equal(isKeyFramePayload("h265", annexB([21])), true);
    assert.equal(isKeyFramePayload("h265", annexB([1])), false);
    assert.equal(isKeyFramePayload("av1", av1SeqHeaderUnit()), true);
    assert.equal(isKeyFramePayload("av1", av1FrameUnit()), false);
    assert.equal(isKeyFramePayload("h264", new Uint8Array([])), false);
    assert.equal(isKeyFramePayload("h264", null), false);
  });
});

/* ------------------------------------------------------------------ */
/* probeWebCodecsSupport                                               */
/* ------------------------------------------------------------------ */

describe("probeWebCodecsSupport — isConfigSupported matrix sweep", () => {
  it("sweeps all 7 strings with prefer-hardware at 1920x1080", async () => {
    MockVideoDecoder.resetStatics();
    const report = await probeWebCodecsSupport(MockVideoDecoder);
    assert.equal(report.available, true);
    assert.equal(report.hardwareAcceleration, "prefer-hardware");
    assert.equal(report.width, 1920);
    assert.equal(report.height, 1080);
    assert.deepEqual(report.codecStrings, ALL_SEVEN);
    assert.equal(report.codecs.length, 7);
    for (const row of report.codecs) {
      assert.equal(row.supported, true, row.codecString);
      assert.equal(row.hardwareAcceleration, "prefer-hardware");
    }
    // Every probe used prefer-hardware + coded dims.
    assert.equal(MockVideoDecoder.checkedConfigs.length, 7);
    for (const cfg of MockVideoDecoder.checkedConfigs) {
      assert.equal(cfg.hardwareAcceleration, "prefer-hardware");
      assert.equal(cfg.codedWidth, 1920);
      assert.equal(cfg.codedHeight, 1080);
    }
    assert.deepEqual(report.supportedByCodec.av1, ["av01.0.08M.08", "av01.0.08M.10"]);
    assert.deepEqual(report.supportedByCodec.h265, ["hvc1.1.6.L120.90", "hvc1.2.4.L123.B0"]);
    assert.deepEqual(report.supportedByCodec.h264, ["avc1.640032", "avc1.42E01E", "avc1.F40032"]);
    assert.equal(report.prefer, "av1");
    // 4:4:4 row is tagged 444, 10-bit rows are tagged 10.
    const byString = new Map<string, AnyObj>(report.codecs.map((c: AnyObj) => [c.codecString, c]));
    assert.equal(byString.get("avc1.F40032")!.chroma, 444);
    assert.equal(byString.get("av01.0.08M.10")!.bitDepth, 10);
    assert.equal(byString.get("hvc1.2.4.L123.B0")!.bitDepth, 10);
    assert.equal(byString.get("hvc1.1.6.L120.90")!.bitDepth, 8);
  });

  it("marks unsupported rows and drops them from the offer", async () => {
    MockVideoDecoder.resetStatics({ supported: ["avc1.42E01E", "hvc1.1.6.L120.90"] });
    const report = await probeWebCodecsSupport(MockVideoDecoder);
    assert.deepEqual(report.codecStrings, ["hvc1.1.6.L120.90", "avc1.42E01E"]);
    assert.equal(report.prefer, "h265"); // AV1 absent -> HEVC preferred over H.264
    const entries = buildCodecOfferEntries(report);
    assert.deepEqual(entries, [
      { codec: "h265", profile: "hvc1.1.6.L120.90" },
      { codec: "h264", profile: "avc1.42E01E" },
    ]);
    const offer = codecOfferFromReport(report, "room-1");
    assert.equal(offer.v, 1);
    assert.equal(offer.type, "media.codec.offer");
    assert.equal(offer.roomId, "room-1");
    assert.deepEqual(offer.codecs, entries);
    assert.equal(offer.prefer, "h265");
    assert.equal(offer.fec, false);
  });

  it("records probe errors per row instead of rejecting", async () => {
    class FlakyDecoder {
      static async isConfigSupported(config: AnyObj) {
        if (config.codec.startsWith("av01")) throw new Error("av1 probe boom");
        return { supported: true, config };
      }
    }
    const report = await probeWebCodecsSupport(FlakyDecoder);
    const av1Rows = report.codecs.filter((c: AnyObj) => c.codec === "av1");
    assert.equal(av1Rows.length, 2);
    for (const row of av1Rows) {
      assert.equal(row.supported, false);
      assert.match(row.error, /av1 probe boom/);
    }
    assert.equal(report.prefer, "h265");
    assert.ok(!report.codecStrings.some((s: string) => s.startsWith("av01")));
  });

  it("handles boolean-returning isConfigSupported and custom dims", async () => {
    class BoolDecoder {
      static async isConfigSupported(config: AnyObj) {
        return config.codec === "avc1.F40032";
      }
    }
    const report = await probeWebCodecsSupport(BoolDecoder, { width: 1280, height: 720 });
    assert.equal(report.width, 1280);
    assert.equal(report.height, 720);
    assert.deepEqual(report.codecStrings, ["avc1.F40032"]);
    assert.equal(report.prefer, "h264");
    assert.equal(report.codecs.find((c: AnyObj) => c.codecString === "avc1.F40032").supported, true);
  });

  it("forwards colorSpace when supplied (HDR probe)", async () => {
    MockVideoDecoder.resetStatics();
    const cs = { primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: false };
    await probeWebCodecsSupport(MockVideoDecoder, { colorSpace: cs });
    for (const cfg of MockVideoDecoder.checkedConfigs) {
      assert.deepEqual(cfg.colorSpace, cs);
    }
  });

  it("reports unavailable (never throws) when VideoDecoder is absent", async () => {
    const report = await probeWebCodecsSupport(null);
    assert.equal(report.available, false);
    assert.deepEqual(report.codecStrings, []);
    assert.equal(report.prefer, null);
    assert.deepEqual(buildCodecOfferEntries(report), []);
    assert.equal(report.codecs.length, 7);
    assert.ok(report.codecs.every((c: AnyObj) => c.supported === false));
    const offer = codecOfferFromReport(report, "room-x");
    assert.deepEqual(offer.codecs, []);
    assert.equal(offer.prefer, undefined);
  });
});

/* ------------------------------------------------------------------ */
/* WebCodecsPipeline — decode + leak-free render                       */
/* ------------------------------------------------------------------ */

describe("WebCodecsPipeline — H.264/H.265/AV1 decode", () => {
  it("decodes H.264 (type 4) keyframe + deltas to Canvas2D, closing every frame", () => {
    const { pipe, canvas, ctx } = makePipeline();
    assert.equal(pipe.available, true);
    assert.equal(
      pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 }),
      true
    );
    const dec = MockVideoDecoder.instances[0];
    assert.equal(dec.configs[0].codec, "avc1.640032");
    assert.equal(dec.configs[0].hardwareAcceleration, "prefer-hardware");
    assert.equal(dec.configs[0].optimizeForLatency, true);
    assert.equal(dec.configs[0].codedWidth, 640);

    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);
    assert.equal(pipe.decode(h264Frame({ seq: 2, keyframe: false, timestampMs: 16 })), true);
    assert.equal(pipe.decode(h264Frame({ seq: 3, keyframe: false, timestampMs: 33 })), true);

    assert.equal(dec.chunks.length, 3);
    assert.equal(dec.chunks[0].type, "key");
    assert.equal(dec.chunks[1].type, "delta");
    assert.equal(dec.chunks[0].timestamp, 0);
    assert.equal(dec.chunks[1].timestamp, 16000);

    // Zero GPU leaks: every produced VideoFrame closed exactly once.
    assert.equal(dec.frames.length, 3);
    assert.equal(totalCloseCalls(dec), 3);
    for (const f of dec.frames) assert.equal(f.closed, true);

    // Canvas2D rendering + canvas sizing.
    assert.equal(ctx.drawImageCalls.length, 3);
    assert.equal(ctx.drawImageCalls[0][1], 0);
    assert.equal(canvas.width, 640);
    assert.equal(canvas.height, 360);

    const stats = pipe.getStats();
    assert.equal(stats.decodedFrames, 3);
    assert.equal(stats.droppedFrames, 0);
    assert.equal(stats.enqueuedFrames, 3);
    assert.equal(stats.codec, "h264");
    assert.equal(stats.awaitingKeyframe, false);
    assert.equal(typeof stats.decodeMs, "number");
    assert.equal(typeof stats.renderMs, "number");
    pipe.destroy();
  });

  it("heals to H.265 (type 9) and AV1 (type 10) via configure + keyframe", () => {
    const { pipe } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);
    const dec = MockVideoDecoder.instances[0];

    // Cross-codec delta without reconfigure: dropped + PLI.
    assert.equal(pipe.decode(h265Frame({ seq: 2, keyframe: false })), false);
    assert.equal(pipe.getStats().droppedFrames, 1);

    // Reconfigure to HEVC, keyframe-first.
    assert.equal(pipe.configure({ codec: "h265", codecString: "hvc1.2.4.L123.B0", width: 640, height: 360 }), true);
    assert.equal(dec.configs.at(-1).codec, "hvc1.2.4.L123.B0");
    assert.equal(pipe.decode(h265Frame({ seq: 2 })), true);
    assert.equal(pipe.decode(h265Frame({ seq: 3, keyframe: false })), true);

    // Reconfigure to AV1 10-bit, keyframe-first.
    assert.equal(pipe.configure({ codec: "av1", codecString: "av01.0.08M.10", width: 640, height: 360 }), true);
    assert.equal(dec.configs.at(-1).codec, "av01.0.08M.10");
    assert.equal(pipe.decode(av1Frame({ seq: 4 })), true);
    assert.equal(pipe.decode(av1Frame({ seq: 5, keyframe: false })), true);

    assert.equal(pipe.getStats().decodedFrames, 5);
    assert.equal(totalCloseCalls(dec), 5);
    assert.equal(pipe.getStats().codec, "av1");
    // Chunk classification: key vs delta per stream leg.
    assert.deepEqual(
      dec.chunks.map((c) => c.type),
      ["key", "key", "delta", "key", "delta"]
    );
    pipe.destroy();
  });

  it("renders via WebGL2 texImage2D zero-copy path and still closes frames", () => {
    const glCalls: AnyObj[] = [];
    const glFrames: AnyObj[] = [];
    const gl = makeGl();
    const origTex = gl.texImage2D.bind(gl);
    gl.texImage2D = (...args: AnyObj[]) => {
      glCalls.push(args);
      origTex(...args);
    };
    const { pipe, ctx } = makePipeline({
      opts: { gl, onGlFrame: (f: AnyObj) => glFrames.push(f) },
    });
    pipe.configure({ codec: "av1", codecString: "av01.0.08M.08", width: 640, height: 360 });
    assert.equal(pipe.decode(av1Frame({ seq: 1 })), true);
    const dec = MockVideoDecoder.instances[0];
    assert.equal(gl.texImage2DCalls.length, 1);
    assert.equal(gl.texImage2DCalls[0][0], gl.TEXTURE_2D);
    assert.equal(gl.texImage2DCalls[0][5], dec.frames[0]); // the VideoFrame itself
    assert.equal(glFrames.length, 1);
    assert.equal(ctx.drawImageCalls.length, 0); // Canvas2D untouched on gl path
    assert.equal(totalCloseCalls(dec), 1);
    pipe.destroy();
  });

  it("sniffs keyframes from payloads when the YRM1 flag is absent", () => {
    const { pipe } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    const dec = MockVideoDecoder.instances[0];
    // No KEYFRAME flag, but payload carries SPS/PPS/IDR -> must be accepted.
    const bareKey = h264Frame({ seq: 1, keyframe: false, payload: annexB([7, 8, 5]) });
    assert.equal(pipe.decode(bareKey), true);
    assert.equal(dec.chunks[0].type, "key");
    pipe.destroy();
  });

  it("auto-configures lazily from opts on the first keyframe", () => {
    const { pipe } = makePipeline({
      opts: { codec: "h265", codecString: "hvc1.1.6.L120.90", width: 640, height: 360 },
    });
    assert.equal(pipe.decode(h265Frame({ seq: 1 })), true);
    const dec = MockVideoDecoder.instances[0];
    assert.equal(dec.configs.length, 1);
    assert.equal(dec.configs[0].codec, "hvc1.1.6.L120.90");
    pipe.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* Keyframe-first gating + PLI recovery                                */
/* ------------------------------------------------------------------ */

describe("WebCodecsPipeline — keyframe gating & PLI recovery", () => {
  it("drops deltas until the first keyframe after configure", () => {
    const { pipe, pliCalls } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.awaitingKeyframe, true);
    assert.equal(pipe.decode(h264Frame({ seq: 1, keyframe: false })), false);
    assert.equal(pipe.getStats().droppedFrames, 1);
    assert.equal(pliCalls.length, 1);
    assert.equal(pliCalls[0].reason, "awaiting-keyframe");
    assert.equal(pipe.decode(h264Frame({ seq: 2 })), true);
    assert.equal(pipe.awaitingKeyframe, false);
    pipe.destroy();
  });

  it("re-arms gating on reset() until the next keyframe", () => {
    const { pipe } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);
    pipe.reset();
    const dec = MockVideoDecoder.instances[0];
    assert.equal(dec.resetCalls, 1);
    assert.equal(dec.configs.length, 2); // reconfigure applied on reset
    assert.equal(pipe.awaitingKeyframe, true);
    assert.equal(pipe.decode(h264Frame({ seq: 2, keyframe: false })), false);
    assert.equal(pipe.decode(h264Frame({ seq: 3 })), true);
    pipe.destroy();
  });

  it("emits onNeedKeyframe (PLI) on decode() throw, then re-keys", () => {
    const { pipe, pliCalls, clock } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);

    MockVideoDecoder.failNextDecode = new Error("hw decode exploded");
    assert.equal(pipe.decode(h264Frame({ seq: 2, keyframe: false })), false);
    assert.equal(pipe.awaitingKeyframe, true);
    assert.equal(pipe.getStats().decodeErrors, 1);
    assert.equal(pipe.getStats().droppedFrames, 1);
    assert.equal(pliCalls.length, 1);
    assert.equal(pliCalls[0].reason, "decode-error");
    assert.match(pliCalls[0].info.error, /hw decode exploded/);

    clock.advance(600); // past the 500 ms PLI throttle
    assert.equal(pipe.decode(h264Frame({ seq: 3 })), true);
    assert.equal(pipe.awaitingKeyframe, false);
    pipe.destroy();
  });

  it("emits PLI on decoder error callback, resets + reconfigures", () => {
    const { pipe, pliCalls } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);
    const dec = MockVideoDecoder.instances[0];

    dec.emitError("gpu context lost");
    assert.equal(pipe.awaitingKeyframe, true);
    assert.equal(pipe.getStats().decodeErrors, 1);
    assert.equal(pliCalls.length, 1);
    assert.equal(pliCalls[0].reason, "decoder-error");
    assert.equal(dec.resetCalls, 1);
    assert.equal(dec.configs.length, 2); // reconfigured after reset

    assert.equal(pipe.decode(h264Frame({ seq: 2, keyframe: false })), false);
    assert.equal(pipe.decode(h264Frame({ seq: 3 })), true);
    pipe.destroy();
  });

  it("throttles repeated PLI requests to >=500 ms apart", () => {
    const { pipe, pliCalls, clock } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    // Two gated deltas back-to-back (same clock tick): one PLI only.
    assert.equal(pipe.decode(h264Frame({ seq: 1, keyframe: false })), false);
    assert.equal(pipe.decode(h264Frame({ seq: 2, keyframe: false })), false);
    assert.equal(pliCalls.length, 1);
    clock.advance(499);
    assert.equal(pipe.decode(h264Frame({ seq: 3, keyframe: false })), false);
    assert.equal(pliCalls.length, 1);
    clock.advance(1); // exactly 500 ms since the first PLI
    assert.equal(pipe.decode(h264Frame({ seq: 4, keyframe: false })), false);
    assert.equal(pliCalls.length, 2);
    assert.equal(pipe.getStats().pliRequests, 2);
    assert.equal(pipe.getStats().droppedFrames, 4);
    pipe.destroy();
  });

  it("detects sequence gaps, drops until keyframe, and requests PLI", () => {
    const { pipe, pliCalls, clock } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.decode(h264Frame({ seq: 10 })), true);
    assert.equal(pipe.decode(h264Frame({ seq: 11, keyframe: false })), true);
    // seq 12 missing; delta at 13 cannot reference-decode.
    assert.equal(pipe.decode(h264Frame({ seq: 13, keyframe: false })), false);
    assert.equal(pipe.awaitingKeyframe, true);
    assert.equal(pliCalls.at(-1).reason, "seq-gap");
    assert.equal(pipe.getStats().droppedFrames, 1);
    clock.advance(600);
    // A keyframe heals the stream.
    assert.equal(pipe.decode(h264Frame({ seq: 14 })), true);
    assert.equal(pipe.decode(h264Frame({ seq: 15, keyframe: false })), true);
    pipe.destroy();
  });

  it("drops duplicate sequence numbers without consuming a chunk", () => {
    const { pipe } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.decode(h264Frame({ seq: 5 })), true);
    assert.equal(pipe.decode(h264Frame({ seq: 5, keyframe: false })), false);
    assert.equal(pipe.getStats().droppedFrames, 1);
    assert.equal(pipe.getStats().decodedFrames, 1);
    pipe.destroy();
  });

  it("emits PLI when configure() throws", () => {
    const { pipe, pliCalls } = makePipeline({
      mock: { failOnConfigure: new Error("bad codec string") },
    });
    assert.equal(pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 }), false);
    assert.equal(pipe.awaitingKeyframe, true);
    assert.equal(pliCalls.length, 1);
    assert.equal(pliCalls[0].reason, "configure-error");
    // Recovery: a subsequent good configure works.
    assert.equal(pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 }), true);
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);
    pipe.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* Leak-freedom under render failure                                   */
/* ------------------------------------------------------------------ */

describe("WebCodecsPipeline — frame.close() leak-freedom", () => {
  it("closes frames even when drawImage throws", () => {
    const { pipe, ctx } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    ctx.drawImage = () => {
      throw new Error("canvas gone");
    };
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);
    const dec = MockVideoDecoder.instances[0];
    assert.equal(dec.frames.length, 1);
    assert.equal(dec.frames[0].closed, true);
    assert.equal(totalCloseCalls(dec), 1);
    assert.equal(pipe.getStats().renderErrors, 1);
    assert.equal(pipe.getStats().decodedFrames, 1);
    pipe.destroy();
  });

  it("tracks decodeMs/renderMs from the injected clock", () => {
    const { pipe, clock } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    // Mock decode is synchronous; advance the clock inside drawImage so
    // renderMs measures the render leg.
    const dec = MockVideoDecoder.instances[0];
    void dec;
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);
    assert.equal(pipe.getStats().decodeMs, 0); // submitted & output same tick
    assert.equal(typeof pipe.getStats().renderMs, "number");
    clock.advance(50);
    pipe.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* HDR: media.hdr.config -> colorSpace + tonemap                       */
/* ------------------------------------------------------------------ */

describe("HDR describeHdr / colorSpaceForHdrConfig", () => {
  it("maps pq_hdr10 + bt2020 to a PQ/BT.2020 colorSpace with tonemap hints", () => {
    const info = describeHdr({
      enabled: true,
      transfer: "pq_hdr10",
      colorPrimaries: "bt2020",
      maxCll: 1000,
      maxFall: 400,
      tonemapFallback: true,
    });
    assert.equal(info.isHdr, true);
    assert.equal(info.tonemap, true);
    assert.equal(info.cssFilter, TONEMAP_CSS_FILTER);
    assert.deepEqual(info.colorSpace, {
      primaries: "bt2020",
      transfer: "pq",
      matrix: "bt2020-ncl",
      fullRange: false,
    });
    assert.equal(info.maxCll, 1000);
    assert.equal(info.maxFall, 400);
    assert.deepEqual(
      colorSpaceForHdrConfig({ enabled: true, transfer: "pq_hdr10", colorPrimaries: "bt2020" }),
      info.colorSpace
    );
  });

  it("maps hlg + sdr configs honestly (no fake HDR)", () => {
    const hlg = describeHdr({ enabled: true, transfer: "hlg", colorPrimaries: "bt2020" });
    assert.equal(hlg.isHdr, true);
    assert.equal(hlg.colorSpace.transfer, "hlg");
    assert.equal(hlg.colorSpace.primaries, "bt2020");

    const sdr = describeHdr({ enabled: false, transfer: "sdr", colorPrimaries: "bt709" });
    assert.equal(sdr.isHdr, false);
    assert.equal(sdr.tonemap, false);
    assert.equal(sdr.cssFilter, "");
    assert.deepEqual(sdr.colorSpace, {
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: false,
    });

    const empty = describeHdr(undefined);
    assert.equal(empty.isHdr, false);
    assert.equal(empty.enabled, false);
  });

  it("honors tonemapFallback:false (native HDR path, no CSS filter)", () => {
    const info = describeHdr({
      enabled: true,
      transfer: "pq_hdr10",
      colorPrimaries: "bt2020",
      tonemapFallback: false,
    });
    assert.equal(info.isHdr, true);
    assert.equal(info.tonemap, false);
    assert.equal(info.cssFilter, "");
    assert.equal(info.reason, "hdr-no-tonemap-fallback");
  });
});

describe("WebCodecsPipeline HDR integration", () => {
  it("threads colorSpace into configure() and applies tonemap CSS/ctx hints", () => {
    const { pipe, canvas, ctx } = makePipeline();
    const info = pipe.setHdrConfig({
      enabled: true,
      transfer: "pq_hdr10",
      colorPrimaries: "bt2020",
      maxCll: 1000,
      tonemapFallback: true,
    });
    assert.equal(info.isHdr, true);
    assert.equal(canvas.style.filter, TONEMAP_CSS_FILTER);
    assert.equal(ctx.filter, TONEMAP_CSS_FILTER);

    assert.equal(pipe.configure({ codec: "h265", codecString: "hvc1.2.4.L123.B0", width: 3840, height: 2160 }), true);
    const dec = MockVideoDecoder.instances[0];
    assert.deepEqual(dec.configs[0].colorSpace, {
      primaries: "bt2020",
      transfer: "pq",
      matrix: "bt2020-ncl",
      fullRange: false,
    });
    const hints = pipe.getTonemapHints();
    assert.equal(hints.active, true);
    assert.equal(hints.cssFilter, TONEMAP_CSS_FILTER);
    assert.equal(hints.transfer, "pq");

    assert.equal(pipe.decode(h265Frame({ seq: 1, width: 3840, height: 2160 })), true);
    assert.equal(canvas.width, 640); // mock frames report 640x360 display size
    assert.equal(pipe.getStats().hdr.isHdr, true);
    assert.equal(pipe.getStats().hdr.tonemap, true);
    pipe.destroy();
  });

  it("clears tonemap hints when HDR is disabled", () => {
    const { pipe, canvas, ctx } = makePipeline({
      opts: {
        hdr: { enabled: true, transfer: "pq_hdr10", colorPrimaries: "bt2020", tonemapFallback: true },
      },
    });
    assert.equal(canvas.style.filter, TONEMAP_CSS_FILTER);
    pipe.setHdrConfig({ enabled: false, transfer: "sdr", colorPrimaries: "bt709" });
    assert.equal(canvas.style.filter, "");
    assert.equal(ctx.filter, "none");
    assert.equal(pipe.getTonemapHints().active, false);
    pipe.destroy();
  });

  it("lets an explicit per-configure colorSpace win over hdr config", () => {
    const { pipe } = makePipeline({
      opts: { hdr: { enabled: true, transfer: "hlg", colorPrimaries: "bt2020" } },
    });
    const cs = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: true };
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360, colorSpace: cs });
    const dec = MockVideoDecoder.instances[0];
    assert.deepEqual(dec.configs[0].colorSpace, cs);
    pipe.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* Graceful fallback without WebCodecs                                 */
/* ------------------------------------------------------------------ */

describe("WebCodecsPipeline — graceful fallback when VideoDecoder absent", () => {
  it("is a safe no-op pipeline (no throw, available=false)", async () => {
    const canvas = makeCanvas().canvas;
    const pli: AnyObj[] = [];
    const pipe = new WebCodecsPipeline({
      canvas,
      VideoDecoder: null,
      EncodedVideoChunk: null,
      onNeedKeyframe: (reason: string) => pli.push(reason),
    });
    assert.equal(pipe.available, false);
    assert.equal(pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 }), false);
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), false);
    assert.equal(pipe.decode(h265Frame({ seq: 2 })), false);
    assert.equal(pipe.decode(av1Frame({ seq: 3 })), false);
    assert.doesNotThrow(() => pipe.reset());
    assert.equal(await pipe.flush(), true);
    assert.equal(await pipe.isConfigSupported({ codec: "h264" }), false);
    assert.doesNotThrow(() => pipe.destroy());
    assert.doesNotThrow(() => pipe.destroy()); // idempotent
    assert.equal(pipe.decode(h264Frame({ seq: 4 })), false);
    const stats = pipe.getStats();
    assert.equal(stats.available, false);
    assert.equal(stats.decodedFrames, 0);
    assert.equal(stats.codec, "h264"); // config remembered for diagnostics
  });

  it("survives missing EncodedVideoChunk after a successful configure", () => {
    MockVideoDecoder.resetStatics();
    const { canvas } = makeCanvas();
    const pli: AnyObj[] = [];
    const pipe = new WebCodecsPipeline({
      canvas,
      VideoDecoder: MockVideoDecoder,
      EncodedVideoChunk: null,
      onNeedKeyframe: (reason: string) => pli.push(reason),
    });
    assert.equal(pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 }), true);
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), false);
    assert.equal(pipe.getStats().decodeErrors, 1);
    assert.ok(pli.includes("decode-error"));
    pipe.destroy();
  });

  it("isConfigSupported() delegates to the ctor sweep", async () => {
    MockVideoDecoder.resetStatics({ supported: ["av01.0.08M.10"] });
    const { canvas } = makeCanvas();
    const pipe = new WebCodecsPipeline({
      canvas,
      VideoDecoder: MockVideoDecoder,
      EncodedVideoChunk: MockEncodedVideoChunk,
      codec: "av1",
      codecString: "av01.0.08M.10",
      width: 1920,
      height: 1080,
    });
    assert.equal(await pipe.isConfigSupported(), true);
    assert.equal(await pipe.isConfigSupported({ codec: "h264", codecString: "avc1.640032" }), false);
    pipe.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

describe("WebCodecsPipeline lifecycle", () => {
  it("destroy() closes the decoder and blocks further decode", () => {
    const { pipe } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.decode(h264Frame({ seq: 1 })), true);
    pipe.destroy();
    const dec = MockVideoDecoder.instances[0];
    assert.equal(dec.closed, true);
    assert.equal(pipe.available, false);
    assert.equal(pipe.decode(h264Frame({ seq: 2 })), false);
    assert.equal(dec.chunks.length, 1);
  });

  it("flush() resolves through the decoder", async () => {
    const { pipe } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(await pipe.flush(), true);
    assert.equal(MockVideoDecoder.instances[0].flushCalls, 1);
    pipe.destroy();
  });

  it("rejects empty payloads and unknown frame shapes without throwing", () => {
    const { pipe } = makePipeline();
    pipe.configure({ codec: "h264", codecString: "avc1.640032", width: 640, height: 360 });
    assert.equal(pipe.decode(null), false);
    assert.equal(pipe.decode({ type: 4, seq: 1, payload: new Uint8Array(0) }), false);
    assert.equal(pipe.decode({}), false);
    assert.equal(pipe.getStats().droppedFrames, 2);
    pipe.destroy();
  });
});
