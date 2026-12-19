import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { Writable, Readable } from "node:stream";
import vm from "node:vm";
import {
  FrameType,
  encodeMediaFrame,
} from "@yoyoremote/protocol";
import {
  buildLiveFfmpegArgs,
  LiveVideoStreamEncoder,
} from "../packages/agent/src/v10-live-codec-stream.ts";
import {
  probeHostGraphicCard,
  buildV11DeviceFacts,
} from "../packages/agent/src/gpu-probe.ts";
import {
  GpuQuirkEngine,
} from "../packages/agent/src/v11-chroma444-abr.ts";
import {
  EncoderWatchdog,
  attachWatchdogToLiveEncoder,
  buildCandidateList,
} from "../packages/agent/src/v13-hw-fallback.ts";

/* -------------------------------------------------------------------------- */
/* Helpers to load browser UMD modules into a clean VM                        */
/* -------------------------------------------------------------------------- */

function loadControllerModules() {
  const decoderSrc = readFileSync(new URL("../apps/controller/decoder.js", import.meta.url), "utf8");
  const webcodecsSrc = readFileSync(new URL("../apps/controller/v9-webcodecs.js", import.meta.url), "utf8");
  const webgl2Src = readFileSync(new URL("../apps/controller/v10-webgl2-renderer.js", import.meta.url), "utf8");

  const win: Record<string, any> = {};
  const sandbox: Record<string, any> = {
    window: win,
    console,
    Uint8Array,
    Uint8ClampedArray,
    DataView,
    ArrayBuffer,
    Int32Array,
    Float32Array,
    Map,
    Set,
    Math,
    Date,
    Promise,
    Error,
    TypeError,
    RangeError,
    performance: { now: () => Date.now() },
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(decoderSrc, sandbox);
  vm.runInContext(webcodecsSrc, sandbox);
  vm.runInContext(webgl2Src, sandbox);
  return {
    YoYoDecoder: win.YoYoDecoder,
    YoYoWebCodecsV9: win.YoYoWebCodecsV9,
    YoYoWebGl2V10: win.YoYoWebGl2V10,
  };
}

function createMockWebGl2Context() {
  const calls: string[] = [];
  const uniforms: Record<string, unknown> = {};
  const gl: Record<string, any> = {
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE0: 0x84c0,
    TRIANGLES: 0x0004,
    COLOR_BUFFER_BIT: 0x4000,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: () => {},
    useProgram: () => {},
    createVertexArray: () => ({}),
    bindVertexArray: () => {},
    deleteVertexArray: () => {},
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    deleteBuffer: () => {},
    getAttribLocation: () => 0,
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    createTexture: () => ({}),
    bindTexture: () => {},
    deleteTexture: () => {},
    texParameteri: () => {},
    activeTexture: () => {},
    getUniformLocation: (_p: unknown, name: string) => name,
    uniform1i: (loc: string, val: number) => { uniforms[loc] = val; },
    uniform1f: (loc: string, val: number) => { uniforms[loc] = val; },
    uniform2f: (loc: string, a: number, b: number) => { uniforms[loc] = [a, b]; },
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    texImage2D: (...args: unknown[]) => { calls.push(`texImage2D:${args.length}`); },
    drawArrays: () => { calls.push("drawArrays"); },
    getExtension: () => null,
    isContextLost: () => false,
  };
  return { gl, calls, uniforms };
}

function createMockCanvas(opts: { webgl2?: boolean; canvas2d?: boolean } = {}) {
  const draw2dCalls: unknown[] = [];
  const glPack = opts.webgl2 ? createMockWebGl2Context() : null;
  const ctx2d = opts.canvas2d !== false
    ? {
        filter: "none",
        save: () => {},
        restore: () => {},
        translate: () => {},
        rotate: () => {},
        drawImage: (frame: unknown) => { draw2dCalls.push(frame); },
        putImageData: () => {},
      }
    : null;
  const canvas: Record<string, any> = {
    width: 1280,
    height: 720,
    style: { filter: "", display: "" },
    getContext(kind: string) {
      if (kind === "webgl2") return glPack ? glPack.gl : null;
      if (kind === "2d") return ctx2d;
      return null;
    },
  };
  return { canvas, glPack, ctx2d, draw2dCalls };
}

class MockVideoFrame {
  codedWidth: number;
  codedHeight: number;
  displayWidth: number;
  displayHeight: number;
  closeCalls = 0;
  constructor(w = 1280, h = 720) {
    this.codedWidth = w;
    this.codedHeight = h;
    this.displayWidth = w;
    this.displayHeight = h;
  }
  close() {
    this.closeCalls++;
  }
}

class MockEncodedVideoChunk {
  type: string;
  timestamp: number;
  data: Uint8Array;
  constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = init.data;
  }
}

/* -------------------------------------------------------------------------- */
/* 1. Controller: H.264/H.265/AV1 -> WebCodecsPipeline -> WebGl2VideoRenderer */
/* -------------------------------------------------------------------------- */

describe("Controller WebCodecs + WebGL2 HDR rendering pipeline", () => {
  it("routes VIDEO_H264, VIDEO_H265, and VIDEO_AV1 through WebCodecsPipeline to WebGl2VideoRenderer with negotiated hdrMode", () => {
    const { YoYoDecoder, YoYoWebCodecsV9, YoYoWebGl2V10 } = loadControllerModules();
    const { canvas: mainCanvas, draw2dCalls: main2dCalls } = createMockCanvas({ webgl2: false, canvas2d: true });
    const { canvas: glCanvas, glPack } = createMockCanvas({ webgl2: true, canvas2d: true });

    const renderer = new YoYoWebGl2V10.WebGl2VideoRenderer(glCanvas, { hdrMode: 0 });
    assert.equal(renderer.backend, "webgl2");

    // Apply negotiated HDR10 mode (1)
    renderer.setHdrMode("pq_hdr10");
    assert.equal(renderer.getStats().hdrMode, 1);

    const emittedFrames: MockVideoFrame[] = [];
    class MockVideoDecoder {
      private _output: (f: MockVideoFrame) => void;
      constructor(init: { output: (f: MockVideoFrame) => void }) {
        this._output = init.output;
      }
      configure() {}
      decode() {
        const vf = new MockVideoFrame(1280, 720);
        emittedFrames.push(vf);
        this._output(vf);
      }
      reset() {}
      close() {}
      flush() { return Promise.resolve(); }
    }

    // Construct WebCodecsPipeline WITHOUT a separate `gl` handle — only `onGlFrame`
    const pipeline = new YoYoWebCodecsV9.WebCodecsPipeline({
      canvas: mainCanvas,
      VideoDecoder: MockVideoDecoder,
      EncodedVideoChunk: MockEncodedVideoChunk,
      onGlFrame: (frame: MockVideoFrame) => renderer.renderVideoFrame(frame),
    });

    let activeCodec: string | null = null;
    const decoder = new YoYoDecoder.FrameDecoder({
      canvas: mainCanvas,
      onVideoCodecFrame: (info: any) => {
        const name = info.type === 4 ? "h264" : info.type === 9 ? "h265" : "av1";
        if (info.keyframe && activeCodec !== name) {
          pipeline.configure({ codec: name, width: info.width, height: info.height });
          activeCodec = name;
        }
        pipeline.decode({
          type: info.type,
          codec: name,
          seq: info.seq,
          width: info.width,
          height: info.height,
          keyframe: info.keyframe,
          payload: info.payload,
        });
        return true;
      },
    });

    // Feed H.264 (type 4), H.265 (type 9), and AV1 (type 10) keyframes
    const h264Buf = encodeMediaFrame({
      type: FrameType.VIDEO_H264,
      seq: 1,
      timestampMs: 0,
      roomId: "test-room",
      width: 1280,
      height: 720,
      keyframe: true,
      payload: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f]),
    });
    const h265Buf = encodeMediaFrame({
      type: FrameType.VIDEO_H265,
      seq: 2,
      timestampMs: 16,
      roomId: "test-room",
      width: 1280,
      height: 720,
      keyframe: true,
      payload: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01]),
    });
    const av1Buf = encodeMediaFrame({
      type: FrameType.VIDEO_AV1,
      seq: 3,
      timestampMs: 33,
      roomId: "test-room",
      width: 1280,
      height: 720,
      keyframe: true,
      payload: Buffer.from([0x0a, 0x0b, 0x00, 0x00, 0x00]),
    });

    decoder.feed(h264Buf);
    decoder.feed(h265Buf);
    // Switch to HLG (2) before AV1 frame
    renderer.setHdrMode("hlg");
    decoder.feed(av1Buf);

    assert.equal(emittedFrames.length, 3, "all 3 codecs decoded through WebCodecsPipeline");
    assert.equal(renderer.getStats().framesRendered, 3, "all 3 frames rendered through WebGl2VideoRenderer");
    assert.equal(glPack!.calls.filter((c) => c === "drawArrays").length, 3);
    assert.equal(glPack!.calls.filter((c) => c.startsWith("texImage2D")).length, 3, "single zero-copy upload per frame");
    assert.equal(glPack!.uniforms.u_hdrMode, 2, "HLG hdrMode uniform pushed to WebGL2 shader");
    assert.equal(main2dCalls.length, 0, "no redundant Canvas2D drawImage when WebGL2 renderer handled frame");
    for (const vf of emittedFrames) {
      assert.equal(vf.closeCalls, 1, "every VideoFrame closed exactly once");
    }
  });

  it("falls back to legacy _decodeH264 when WebCodecsPipeline is absent/inactive", () => {
    const { YoYoDecoder } = loadControllerModules();
    const { canvas } = createMockCanvas();
    let legacyCalls = 0;

    const decoder = new YoYoDecoder.FrameDecoder({
      canvas,
      // Explicitly returning false signals WebCodecsPipeline is unavailable
      onVideoCodecFrame: () => false,
    });
    decoder._decodeH264 = () => {
      legacyCalls++;
      decoder.frames++;
      return true;
    };

    const h264Buf = encodeMediaFrame({
      type: FrameType.VIDEO_H264,
      seq: 1,
      timestampMs: 0,
      roomId: "test-room",
      width: 640,
      height: 360,
      keyframe: true,
      payload: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]),
    });
    decoder.feed(h264Buf);
    assert.equal(legacyCalls, 1, "legacy _decodeH264 invoked as fallback");
  });

  it("falls back to Canvas2D when onGlFrame returns false and always closes VideoFrame even if WebGL2 throws", () => {
    const { YoYoWebCodecsV9 } = loadControllerModules();
    const { canvas, draw2dCalls } = createMockCanvas({ webgl2: false, canvas2d: true });

    const frames: MockVideoFrame[] = [];
    class MockVideoDecoder {
      private _output: (f: MockVideoFrame) => void;
      constructor(init: { output: (f: MockVideoFrame) => void }) { this._output = init.output; }
      configure() {}
      decode() {
        const vf = new MockVideoFrame(640, 360);
        frames.push(vf);
        this._output(vf);
      }
      reset() {}
      close() {}
    }

    // Case A: onGlFrame returns false -> Canvas2D fallback runs
    const fallbackPipe = new YoYoWebCodecsV9.WebCodecsPipeline({
      canvas,
      VideoDecoder: MockVideoDecoder,
      EncodedVideoChunk: MockEncodedVideoChunk,
      onGlFrame: () => false,
    });
    fallbackPipe.configure({ codec: "h264", width: 640, height: 360 });
    fallbackPipe.decode({ type: 4, codec: "h264", keyframe: true, payload: new Uint8Array([0, 0, 1, 0x65]) });
    assert.equal(draw2dCalls.length, 1, "Canvas2D drawImage ran when WebGL2 unavailable");
    assert.equal(frames[0]!.closeCalls, 1, "VideoFrame closed after Canvas2D fallback");

    // Case B: onGlFrame throws -> renderErrors increments AND VideoFrame still closes
    const throwPipe = new YoYoWebCodecsV9.WebCodecsPipeline({
      canvas,
      VideoDecoder: MockVideoDecoder,
      EncodedVideoChunk: MockEncodedVideoChunk,
      onGlFrame: () => { throw new Error("simulated WebGL2 context loss"); },
    });
    throwPipe.configure({ codec: "h264", width: 640, height: 360 });
    throwPipe.decode({ type: 4, codec: "h264", keyframe: true, payload: new Uint8Array([0, 0, 1, 0x65]) });
    assert.equal(throwPipe.renderErrors, 1, "renderErrors incremented on throw");
    assert.equal(frames[1]!.closeCalls, 1, "VideoFrame closed even when WebGL2 render threw");
  });

  it("app.js wires enableV10WebGl2Renderer on session startup and media.color.config", () => {
    const appSrc = readFileSync(new URL("../apps/controller/app.js", import.meta.url), "utf8");
    const calls = appSrc.match(/enableV10WebGl2Renderer\(/g) ?? [];
    assert.ok(calls.length >= 4, `expected enableV10WebGl2Renderer definition + callers, found ${calls.length}`);
    assert.match(appSrc, /hdrModeFromColorConfig/);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Agent: buildLiveFfmpegArgs VAAPI/Vulkan/HDR10/10-bit/4:4:4              */
/* -------------------------------------------------------------------------- */

describe("Agent buildLiveFfmpegArgs hardware encoder flags", () => {
  const base = { width: 1920, height: 1080, fps: 60, bitrateKbps: 12000, gop: 60 };

  it("emits VAAPI device + hwupload filter (8-bit nv12 and 10-bit HDR p010) matching buildHwProbeArgs", () => {
    const vaapi8 = buildLiveFfmpegArgs({ ...base, codec: "h264", vendor: "vaapi" });
    const s8 = vaapi8.join(" ");
    assert.ok(s8.includes("-vaapi_device /dev/dri/renderD128"));
    assert.ok(s8.includes("-f rawvideo -pix_fmt rgba"));
    assert.ok(s8.includes("-vf format=nv12,hwupload"));
    assert.ok(s8.includes("-c:v h264_vaapi"));
    assert.ok(!s8.includes("-pix_fmt yuv420p"), "VAAPI must not force -pix_fmt yuv420p");

    const vaapiHdr = buildLiveFfmpegArgs({
      ...base,
      codec: "h265",
      vendor: "vaapi",
      bitDepthMinus8: 2,
      hdr: true,
      vaapiDevice: "/dev/dri/renderD129",
    });
    const sHdr = vaapiHdr.join(" ");
    assert.ok(sHdr.includes("-vaapi_device /dev/dri/renderD129"));
    assert.ok(sHdr.includes("-vf format=p010,hwupload"));
    assert.ok(sHdr.includes("-c:v hevc_vaapi"));
    assert.ok(sHdr.includes("-profile:v main10"));
    assert.ok(sHdr.includes("-color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc"));
    assert.ok(sHdr.includes("-f hevc pipe:1"));
  });

  it("emits Vulkan init_hw_device, filter_hw_device, and hwupload filter for 8-bit and 10-bit HDR", () => {
    const vk8 = buildLiveFfmpegArgs({ ...base, codec: "h264", vendor: "vulkan" });
    const s8 = vk8.join(" ");
    assert.ok(s8.includes("-init_hw_device vulkan=vk:0 -filter_hw_device vk"));
    assert.ok(s8.includes("-vf format=nv12,hwupload"));
    assert.ok(s8.includes("-c:v h264_vulkan"));
    assert.ok(!s8.includes("-pix_fmt yuv420p"));

    const vkHdr = buildLiveFfmpegArgs({ ...base, codec: "h265", vendor: "vulkan", hdr: true });
    const sHdr = vkHdr.join(" ");
    assert.ok(sHdr.includes("-init_hw_device vulkan=vk:0 -filter_hw_device vk"));
    assert.ok(sHdr.includes("-vf format=p010,hwupload"));
    assert.ok(sHdr.includes("-c:v hevc_vulkan"));
    assert.ok(sHdr.includes("-color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc"));
  });

  it("applies 10-bit p010le, HDR10 VUI tags, and 4:4:4 profiles on NVENC/QSV/AMF/VideoToolbox", () => {
    const nvHdr = buildLiveFfmpegArgs({ ...base, codec: "h265", vendor: "nvenc", bitDepthMinus8: 2, hdr: true });
    const sNvHdr = nvHdr.join(" ");
    assert.ok(sNvHdr.includes("-c:v hevc_nvenc"));
    assert.ok(sNvHdr.includes("-profile:v main10"));
    assert.ok(sNvHdr.includes("-pix_fmt p010le"));
    assert.ok(sNvHdr.includes("-color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc"));

    const nvH264_444 = buildLiveFfmpegArgs({ ...base, codec: "h264", vendor: "nvenc", chromaSampling: "444" });
    assert.ok(nvH264_444.join(" ").includes("-profile:v high444p"));
    assert.ok(nvH264_444.join(" ").includes("-pix_fmt yuv444p"));

    const nvHevc444Hdr = buildLiveFfmpegArgs({
      ...base,
      codec: "h265",
      vendor: "nvenc",
      chromaSampling: "444",
      bitDepthMinus8: 2,
      hdr: true,
    });
    assert.ok(nvHevc444Hdr.join(" ").includes("-profile:v rext"));
    assert.ok(nvHevc444Hdr.join(" ").includes("-pix_fmt yuv444p16le"));
    assert.ok(nvHevc444Hdr.join(" ").includes("-color_primaries bt2020"));

    for (const vendor of ["qsv", "amf", "videotoolbox"] as const) {
      const args = buildLiveFfmpegArgs({ ...base, codec: "h265", vendor, hdr: true });
      const s = args.join(" ");
      assert.ok(s.includes(`-c:v hevc_${vendor}`), `${vendor} keeps HW HEVC for 10-bit HDR`);
      assert.ok(s.includes("-pix_fmt p010le"), `${vendor} uses p010le for 10-bit HDR`);
      assert.ok(s.includes("-color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc"));
    }
  });

  it("explicitly downgrades unsupported hardware color tuples to software encoding", () => {
    // HW H.264 10-bit / HDR -> libx264
    const h264Hdr = buildLiveFfmpegArgs({ ...base, codec: "h264", vendor: "nvenc", hdr: true });
    assert.ok(h264Hdr.includes("libx264"), "HW H.264 HDR downgrades to libx264");
    assert.ok(h264Hdr.join(" ").includes("-pix_fmt yuv420p10le"));
    assert.ok(h264Hdr.join(" ").includes("-color_primaries bt2020"));

    // VAAPI HEVC 4:4:4 -> libx265 (no vaapi_device / hwupload)
    const vaapi444 = buildLiveFfmpegArgs({ ...base, codec: "h265", vendor: "vaapi", chromaSampling: "444" });
    assert.ok(vaapi444.includes("libx265"), "VAAPI 4:4:4 downgrades to libx265");
    assert.ok(!vaapi444.includes("-vaapi_device"), "downgraded software path omits -vaapi_device");
    assert.ok(vaapi444.join(" ").includes("-pix_fmt yuv444p"));

    // VideoToolbox AV1 -> libsvtav1
    const vtAv1 = buildLiveFfmpegArgs({ ...base, codec: "av1", vendor: "videotoolbox", hdr: true });
    assert.ok(vtAv1.includes("libsvtav1"), "VideoToolbox AV1 downgrades to libsvtav1");
    assert.ok(vtAv1.join(" ").includes("-pix_fmt yuv420p10le"));
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Agent: GPU quirk probing + v11DeviceFacts + GpuQuirkEngine matching     */
/* -------------------------------------------------------------------------- */

describe("Agent GPU probing and GpuQuirkEngine matching", () => {
  it("probes GPU adapter names on Linux, Windows, and macOS", () => {
    const linuxCard = probeHostGraphicCard({
      platform: "linux",
      env: {},
      run: (cmd) => {
        if (cmd === "lspci") {
          return {
            status: 0,
            stdout: "01:00.0 VGA compatible controller: NVIDIA Corporation GA102 [GeForce RTX 3080] (rev a1)\n",
          };
        }
        return { status: 1, stdout: "" };
      },
    });
    assert.equal(linuxCard, "NVIDIA Corporation GA102 [GeForce RTX 3080]");

    const winCard = probeHostGraphicCard({
      platform: "win32",
      env: {},
      run: (cmd) => {
        if (cmd === "powershell") {
          return { status: 0, stdout: "NVIDIA GeForce GTX 680\r\n" };
        }
        return { status: 1, stdout: "" };
      },
    });
    assert.equal(winCard, "NVIDIA GeForce GTX 680");

    const macCard = probeHostGraphicCard({
      platform: "darwin",
      env: {},
      run: (cmd) => {
        if (cmd === "system_profiler") {
          return { status: 0, stdout: "Graphics/Displays:\n    Apple M2 Max:\n      Chipset Model: Apple M2 Max\n" };
        }
        return { status: 1, stdout: "" };
      },
    });
    assert.equal(macCard, "Apple M2 Max");
  });

  it("populates v11DeviceFacts.graphicCard so GpuQuirkEngine matches known rules", () => {
    const graphicCard = probeHostGraphicCard({
      platform: "win32",
      env: {},
      run: () => ({ status: 0, stdout: "NVIDIA GeForce GTX 680\n" }),
    });
    assert.ok(graphicCard.length > 0);

    const facts = buildV11DeviceFacts({
      platform: "windows",
      encoders: { h264_nvenc: true, libx264: true, preferred: "h264_nvenc" },
      graphicCard,
      streamerVersion: "1.0.0",
      role: "controller",
    });
    assert.equal(facts.graphicCard, "NVIDIA GeForce GTX 680");
    assert.deepEqual(facts.adapters, ["h264_nvenc", "libx264"]);

    const engine = new GpuQuirkEngine();
    const snap = engine.evaluate(facts);
    assert.equal(snap.disable_h265_codec, true, "GTX 680 matches shipped disable_h265_codec quirk");
    assert.equal(snap.nv_realtime_hags, "enabled", "NVIDIA Windows matches nv_realtime_hags quirk");
    assert.ok(snap.matched.includes("disable_h265_codec"));
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Agent: LiveVideoStreamEncoder.switchCodec concurrency safety            */
/* -------------------------------------------------------------------------- */

describe("LiveVideoStreamEncoder.switchCodec concurrency safety", () => {
  it("never spawns FFmpeg with the previous codec or vendor when pushRgbaFrame races drain", async () => {
    const spawns: Array<{ args: string[]; proc: EventEmitter & { pid: number; stdin: Writable; stdout: Readable; stderr: Readable; kill: () => boolean } }> = [];
    let nextPid = 1000;

    const fakeSpawn = ((_cmd: string, args: string[]) => {
      const proc = new EventEmitter() as any;
      proc.pid = nextPid++;
      proc.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
      proc.stdout = new Readable({ read() {} });
      proc.stderr = new Readable({ read() {} });
      proc.kill = () => {
        proc.emit("exit", 0);
        return true;
      };
      // Delay exit after stdin.end() to create a wide drain race window.
      proc.stdin.on("finish", () => {
        setTimeout(() => proc.emit("exit", 0), 40);
      });
      spawns.push({ args: [...args], proc });
      return proc;
    }) as any;

    const enc = new LiveVideoStreamEncoder({
      codec: "h264",
      vendor: "nvenc",
      width: 16,
      height: 16,
      fps: 30,
      spawnFn: fakeSpawn,
    });
    const frame = new Uint8Array(16 * 16 * 4);

    // Initial push spawns h264_nvenc
    assert.equal(enc.pushRgbaFrame(frame), true);
    assert.equal(spawns.length, 1);
    assert.ok(spawns[0]!.args.includes("h264_nvenc"));

    // Start async switchCodec to h265 + software (libx265)
    const switchPromise = enc.switchCodec("h265", { vendor: "software" });

    // Hammer pushRgbaFrame while draining — must return false and NEVER spawn stale h264_nvenc
    for (let i = 0; i < 10; i++) {
      assert.equal(enc.pushRgbaFrame(frame), false, "pushRgbaFrame held while switching");
    }
    assert.equal(spawns.length, 1, "no stale child spawned during drain");

    await switchPromise;
    assert.equal(spawns.length, 2, "exactly one new child spawned after drain");
    assert.ok(spawns[1]!.args.includes("libx265"), "new child uses committed h265/software encoder");
    assert.equal(enc.currentCodec, "h265");
    assert.equal(enc.currentVendor, "software");

    // Subsequent push succeeds on the new generation
    assert.equal(enc.pushRgbaFrame(frame), true);
    assert.equal(spawns.length, 2);

    await enc.stop();
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Agent: EncoderWatchdog cumulative baseline handling                     */
/* -------------------------------------------------------------------------- */

describe("EncoderWatchdog cumulative baseline handling", () => {
  it("triggers a second fallback within stallMs when zero new frames arrive after a prior-frames fallback", () => {
    const chain = buildCandidateList("h264");
    const wd = new EncoderWatchdog({
      candidates: chain,
      stallMs: 1000,
      keyframeTimeoutMs: 1000,
      maxRestarts: 3,
      now: () => 0,
    });

    // Attach with initial baseline 0, emit 100 cumulative frames & 3 keyframes
    wd.attach(chain[0]!, 0, { framesEmitted: 0, keyframesEmitted: 0 });
    assert.equal(wd.check(200, { framesEmitted: 50, keyframesEmitted: 2 }).action, "ok");
    assert.equal(wd.check(500, { framesEmitted: 100, keyframesEmitted: 3 }).action, "ok");

    // First stall at t=1600 -> fallback to candidate[1] (qsv), baseline anchored at 100 / 3
    const first = wd.check(1600, { framesEmitted: 100, keyframesEmitted: 3 });
    assert.equal(first.action, "fallback");
    assert.equal(first.nextCandidate!.vendor, chain[1]!.vendor);

    // New candidate emits ZERO new frames (cumulative counter stays at 100 / 3).
    // Before the fix, 100 - 0 > 0 falsely marked the stalled candidate healthy!
    assert.equal(wd.check(2100, { framesEmitted: 100, keyframesEmitted: 3 }).action, "ok");
    const second = wd.check(2700, { framesEmitted: 100, keyframesEmitted: 3 });
    assert.equal(second.action, "fallback", "second fallback fires within stallMs despite 100 prior cumulative frames");
    assert.equal(second.reason, "stall-no-au");
    assert.equal(second.nextCandidate!.vendor, chain[2]!.vendor);
  });

  it("attachWatchdogToLiveEncoder anchors initial and post-switchCodec cumulative counters", async () => {
    const chain = buildCandidateList("h264");
    let nowMs = 0;
    const fakeLive = {
      stats: { framesEmitted: 250, keyframesEmitted: 5, running: true, encoder: "h264_nvenc", codec: "h264" },
      onFrame() { return this; },
      async switchCodec() {
        // Simulate 2 tail frames flushed during drain before new generation starts
        fakeLive.stats.framesEmitted += 2;
      },
    };
    const wd = new EncoderWatchdog({
      candidates: chain,
      stallMs: 1000,
      keyframeTimeoutMs: 1000,
      sleep: async () => {},
      now: () => nowMs,
    });

    const detach = attachWatchdogToLiveEncoder(wd, fakeLive, chain[0]!, { pollIntervalMs: 60000 });
    try {
      // With 250 pre-existing frames and zero new frames, stall must fire after stallMs
      nowMs = 1100;
      const d1 = wd.check(nowMs, {
        framesEmitted: fakeLive.stats.framesEmitted,
        keyframesEmitted: fakeLive.stats.keyframesEmitted,
      });
      assert.equal(d1.action, "fallback");

      // Run restart (which flushes 2 tail frames to 252) and re-anchor
      await wd.restart(d1, async (next) => {
        await fakeLive.switchCodec();
        wd.attach(next, nowMs, {
          framesEmitted: fakeLive.stats.framesEmitted,
          keyframesEmitted: fakeLive.stats.keyframesEmitted,
        });
      });

      // Zero new frames beyond 252 -> second fallback fires at nowMs + 1100
      nowMs = 2200;
      const d2 = wd.check(nowMs, {
        framesEmitted: fakeLive.stats.framesEmitted,
        keyframesEmitted: fakeLive.stats.keyframesEmitted,
      });
      assert.equal(d2.action, "fallback");
      assert.equal(d2.reason, "stall-no-au");
    } finally {
      detach();
    }
  });
});
