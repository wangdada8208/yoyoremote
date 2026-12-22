/**
 * Tests for WebGL2 overlay alignment, upright UV orientation, GLSL ES 3.00
 * shader validity, profile-aware RFC 6381 WebCodecs codec string resolution,
 * BT.2020 / fullRange colorSpace wiring, and profile-keyed WebCodecs
 * reconfiguration + keyframe requests on media.color.config changes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { Window } from "happy-dom";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

function loadControllerUmd() {
  const webcodecsSrc = readFileSync(new URL("../apps/controller/v9-webcodecs.js", import.meta.url), "utf8");
  const webgl2Src = readFileSync(new URL("../apps/controller/v10-webgl2-renderer.js", import.meta.url), "utf8");
  const win: AnyObj = {};
  const sandbox: AnyObj = {
    window: win,
    console,
    Uint8Array,
    Uint8ClampedArray,
    Float32Array,
    Int32Array,
    DataView,
    ArrayBuffer,
    Math,
    Date,
    Promise,
    Error,
    TypeError,
    RangeError,
    Object,
    Array,
    Number,
    String,
    Boolean,
    performance: { now: () => Date.now() },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(webcodecsSrc, sandbox, { filename: "v9-webcodecs.js" });
  vm.runInContext(webgl2Src, sandbox, { filename: "v10-webgl2-renderer.js" });
  return {
    YoYoWebCodecsV9: win.YoYoWebCodecsV9,
    YoYoWebGl2V10: win.YoYoWebGl2V10,
    webcodecsSrc,
    webgl2Src,
  };
}

function extractFunction(src: string, fnName: string): string {
  const marker = `function ${fnName}(`;
  const start = src.indexOf(marker);
  assert.ok(start !== -1, `expected ${marker} in apps/controller/app.js`);
  const end = src.indexOf("\nfunction ", start + marker.length);
  return src.slice(start, end === -1 ? src.length : end);
}

describe("WebGL2 GLSL ES 3.00 shader validity & upright quad UVs", () => {
  it("uses valid GLSL ES 3.00 mix(lin, hi, greaterThan(c, vec3(0.5))) in hlgToLinear with no vector ternary", () => {
    const { YoYoWebGl2V10, webgl2Src } = loadControllerUmd();
    const fs: string = YoYoWebGl2V10.FRAGMENT_SHADER_SRC;
    const vs: string = YoYoWebGl2V10.VERTEX_SHADER_SRC;

    assert.ok(vs.startsWith("#version 300 es\n"));
    assert.ok(fs.startsWith("#version 300 es\n"));
    assert.ok(
      fs.includes("mix(lin, hi, greaterThan(c, vec3(0.5)))"),
      "hlgToLinear must use component-wise mix + greaterThan",
    );
    assert.ok(
      !fs.includes("c <= vec3(0.5)"),
      "fragment shader must not contain illegal GLSL ES 3.00 vec3 <= comparison",
    );
    assert.ok(
      !/vec3\([^)]*\)\s*\?/.test(fs),
      "fragment shader must not contain vector ternary expressions",
    );
    // Zero-build classic UMD script guardrail (no ESM import/export)
    assert.ok(!/^\s*(import|export)\s+/m.test(webgl2Src), "v10-webgl2-renderer.js must stay zero-build UMD");
  });

  it("flips quad V coordinates while keeping UNPACK_FLIP_Y_WEBGL false and produces upright UVs for 0/90/180/270 rotations", () => {
    const { YoYoWebGl2V10 } = loadControllerUmd();
    let uploadedVerts: Float32Array | null = null;
    const pixelStoreCalls: Array<[number, unknown]> = [];

    const gl: AnyObj = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE_2D: 0x0de1,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      CLAMP_TO_EDGE: 0x812f,
      LINEAR: 0x2601,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      UNPACK_FLIP_Y_WEBGL: 0x9240,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      useProgram: () => {},
      getUniformLocation: () => ({}),
      uniform1i: () => {},
      uniform1f: () => {},
      uniform2f: () => {},
      createTexture: () => ({}),
      bindTexture: () => {},
      texParameteri: () => {},
      pixelStorei: (pname: number, val: unknown) => pixelStoreCalls.push([pname, val]),
      createVertexArray: () => ({}),
      bindVertexArray: () => {},
      createBuffer: () => ({}),
      bindBuffer: () => {},
      bufferData: (_target: number, data: Float32Array) => {
        uploadedVerts = data;
      },
      getAttribLocation: (_p: unknown, name: string) => (name === "a_pos" ? 0 : 1),
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      disable: () => {},
      clearColor: () => {},
      viewport: () => {},
    };

    const canvas: AnyObj = { width: 640, height: 360, getContext: (k: string) => (k === "webgl2" ? gl : null) };
    const renderer = new YoYoWebGl2V10.WebGl2VideoRenderer(canvas);
    assert.equal(renderer.backend, "webgl2");
    assert.ok(
      pixelStoreCalls.some(([p, v]) => p === gl.UNPACK_FLIP_Y_WEBGL && v === false),
      "UNPACK_FLIP_Y_WEBGL must remain false for zero-copy VideoFrame uploads",
    );
    const verts = uploadedVerts as Float32Array | null;
    assert.ok(verts && verts.length === 24);

    // Map each quad vertex (x, y) -> (u, v) and verify top NDC (+1) samples v=0 and bottom NDC (-1) samples v=1
    const cornerUv = new Map<string, [number, number]>();
    for (let i = 0; i < 24; i += 4) {
      cornerUv.set(`${verts[i]},${verts[i + 1]}`, [verts[i + 2], verts[i + 3]]);
    }
    assert.deepEqual(cornerUv.get("-1,1"), [0, 0], "top-left NDC maps to texture top-left (0, 0)");
    assert.deepEqual(cornerUv.get("1,1"), [1, 0], "top-right NDC maps to texture top-right (1, 0)");
    assert.deepEqual(cornerUv.get("-1,-1"), [0, 1], "bottom-left NDC maps to texture bottom-left (0, 1)");
    assert.deepEqual(cornerUv.get("1,-1"), [1, 1], "bottom-right NDC maps to texture bottom-right (1, 1)");

    // Simulate exact vertex shader rotation `mat2(c, -s, s, c) * (a_uv - 0.5) + 0.5`
    // (GLSL mat2 is column-major: col0=(c,-s), col1=(s,c) -> (c*dx + s*dy, -s*dx + c*dy))
    const rotateUv = (u: number, v: number, deg: number): [number, number] => {
      const r = (deg * Math.PI) / 180;
      const c = Math.cos(r);
      const s = Math.sin(r);
      const dx = u - 0.5;
      const dy = v - 0.5;
      return [Math.round((c * dx + s * dy + 0.5) * 1000) / 1000, Math.round((-s * dx + c * dy + 0.5) * 1000) / 1000];
    };

    // For a top-center screen point (a_uv = (0.5, 0)):
    //   0°   -> samples top edge of texture (0.5, 0)
    //   90°  -> clockwise rotation: left edge of texture (0, 0.5) moves to top of screen
    //   180° -> bottom edge of texture (0.5, 1) moves to top of screen
    //   270° -> right edge of texture (1, 0.5) moves to top of screen
    assert.deepEqual(rotateUv(0.5, 0, 0), [0.5, 0]);
    assert.deepEqual(rotateUv(0.5, 0, 90), [0, 0.5]);
    assert.deepEqual(rotateUv(0.5, 0, 180), [0.5, 1]);
    assert.deepEqual(rotateUv(0.5, 0, 270), [1, 0.5]);
  });
});

describe("WebGL2 overlay CSS positioning, visibility toggling, dimension sync & Canvas2D fallback", () => {
  it("style.css overlays #v10-webgl2-canvas over #remote-canvas with pointer-events: none and grid-area: 1 / 1", () => {
    const css = readFileSync(new URL("../apps/controller/style.css", import.meta.url), "utf8");
    assert.match(css, /#remote-canvas\s*\{[^}]*grid-area:\s*1\s*\/\s*1/);
    assert.match(css, /#remote-canvas\.v10-webgl2-hidden\s*\{[^}]*opacity:\s*0/);
    assert.match(css, /#v10-webgl2-canvas\s*\{[^}]*grid-area:\s*1\s*\/\s*1/);
    assert.match(css, /#v10-webgl2-canvas\s*\{[^}]*pointer-events:\s*none/);
  });

  it("enableV10WebGl2Renderer aligns & syncs overlay on webgl2, hides #remote-canvas via opacity: 0, restores on disable, and keeps #remote-canvas visible on Canvas2D fallback", () => {
    const appSrc = readFileSync(new URL("../apps/controller/app.js", import.meta.url), "utf8");
    const win = new Window();
    const doc = win.document;
    const wrap = doc.createElement("div");
    wrap.className = "canvas-wrap";
    const remoteCanvas = doc.createElement("canvas");
    remoteCanvas.id = "remote-canvas";
    remoteCanvas.width = 1920;
    remoteCanvas.height = 1080;
    wrap.appendChild(remoteCanvas);
    doc.body.appendChild(wrap);

    const resizeCalls: Array<[number, number]> = [];
    let mockBackend = "webgl2";
    class MockRenderer {
      backend: string;
      canvas: AnyObj;
      hdrMode = 0;
      rotation = 0;
      constructor(canvas: AnyObj) {
        this.canvas = canvas;
        this.backend = mockBackend;
      }
      setHdrMode(m: number) { this.hdrMode = m; }
      setSharpness() {}
      setRotation(r: number) { this.rotation = r; }
      resize(w: number, h: number) {
        this.canvas.width = w;
        this.canvas.height = h;
        resizeCalls.push([w, h]);
      }
    }

    const telemetry: AnyObj[] = [];
    const state: AnyObj = {
      canvasW: 1920,
      canvasH: 1080,
      rotationDeg: 0,
      v10: { renderer: null, rendererCanvas: null, rendererActive: false },
    };
    const els = { canvas: remoteCanvas };

    const code = [
      extractFunction(appSrc, "syncV10WebGl2CanvasSize"),
      extractFunction(appSrc, "setRemoteCanvasWebGl2Hidden"),
      extractFunction(appSrc, "bindV10WebGl2"),
      extractFunction(appSrc, "enableV10WebGl2Renderer"),
      extractFunction(appSrc, "disableV10WebGl2Renderer"),
      "return { bindV10WebGl2, enableV10WebGl2Renderer, disableV10WebGl2Renderer, syncV10WebGl2CanvasSize };",
    ].join("\n");

    const fns = new Function("window", "document", "state", "els", "syncV10Telemetry", "console", code)(
      { YoYoWebGl2V10: { WebGl2VideoRenderer: MockRenderer } },
      doc,
      state,
      els,
      (t: AnyObj) => telemetry.push(t),
      console,
    );

    // 1. Enable WebGL2 -> creates #v10-webgl2-canvas with pointer-events: none, synced dims, hides #remote-canvas via opacity: 0
    assert.equal(fns.enableV10WebGl2Renderer({ hdrMode: 1 }), true);
    const glCanvas = doc.getElementById("v10-webgl2-canvas") as AnyObj;
    assert.ok(glCanvas, "#v10-webgl2-canvas must be inserted inside .canvas-wrap");
    assert.equal(glCanvas.parentNode, wrap);
    assert.equal(glCanvas.width, 1920);
    assert.equal(glCanvas.height, 1080);
    assert.equal(glCanvas.style.pointerEvents, "none");
    assert.equal(glCanvas.style.display, "");
    assert.equal(remoteCanvas.style.opacity, "0");
    assert.equal(remoteCanvas.classList.contains("v10-webgl2-hidden"), true);
    assert.equal(state.v10.rendererActive, true);

    // 2. Sync resize -> updates both canvases and calls renderer.resize
    fns.syncV10WebGl2CanvasSize(2560, 1440);
    assert.equal(remoteCanvas.width, 2560);
    assert.equal(remoteCanvas.height, 1440);
    assert.equal(glCanvas.width, 2560);
    assert.equal(glCanvas.height, 1440);
    assert.deepEqual(resizeCalls, [[2560, 1440]]);

    // 3. Disable WebGL2 -> hides overlay and restores #remote-canvas visibility
    fns.disableV10WebGl2Renderer();
    assert.equal(state.v10.rendererActive, false);
    assert.equal(glCanvas.style.display, "none");
    assert.equal(remoteCanvas.style.opacity, "");
    assert.equal(remoteCanvas.classList.contains("v10-webgl2-hidden"), false);

    // 4. Headless / GPU-blocked fallback (backend === "canvas2d") -> overlay stays hidden, #remote-canvas stays visible
    state.v10.renderer = null;
    mockBackend = "canvas2d";
    assert.equal(fns.enableV10WebGl2Renderer({ hdrMode: 1 }), false);
    assert.equal(state.v10.rendererActive, false);
    assert.equal(glCanvas.style.display, "none");
    assert.equal(remoteCanvas.style.opacity, "");
    assert.equal(remoteCanvas.classList.contains("v10-webgl2-hidden"), false);

    win.close();
  });
});

describe("RFC 6381 profile-aware codec string resolver & BT.2020/fullRange colorSpace", () => {
  it("resolves H.264, H.265 (8/10-bit 4:2:0 & 4:4:4 RExt), and AV1 (8/10-bit 4:2:0 & 4:4:4) RFC 6381 strings", () => {
    const { YoYoWebCodecsV9, webcodecsSrc } = loadControllerUmd();
    assert.ok(!/^\s*(import|export)\s+/m.test(webcodecsSrc), "v9-webcodecs.js must stay zero-build UMD");
    const resolve = YoYoWebCodecsV9.resolveCodecStringForProfile;
    assert.equal(typeof resolve, "function");

    // H.264
    assert.equal(resolve({ codec: "h264", bitDepthMinus8: 0, chromaSampling: "420" }), "avc1.42E01E");
    assert.equal(resolve({ codec: "h264", bitDepthMinus8: 0, chromaSampling: "444" }), "avc1.F40032");
    assert.equal(resolve({ codec: "h264", bitDepthMinus8: 2, chromaSampling: "420" }), "avc1.6E0032");

    // H.265 / HEVC
    assert.equal(resolve({ codec: "h265", bitDepthMinus8: 0, chromaSampling: "420" }), "hvc1.1.6.L120.90");
    assert.equal(resolve({ codec: "h265", bitDepthMinus8: 2, chromaSampling: "420" }), "hvc1.2.4.L123.B0");
    assert.equal(resolve({ codec: "h265", bitDepthMinus8: 0, chromaSampling: "444" }), "hvc1.4.10.L123.9E");
    assert.equal(resolve({ codec: "h265", bitDepthMinus8: 2, chromaSampling: "444" }), "hvc1.4.10.L123.9C");

    // AV1
    assert.equal(resolve({ codec: "av1", bitDepthMinus8: 0, chromaSampling: "420" }), "av01.0.08M.08");
    assert.equal(resolve({ codec: "av1", bitDepthMinus8: 2, chromaSampling: "420" }), "av01.0.08M.10");
    assert.equal(resolve({ codec: "av1", bitDepthMinus8: 0, chromaSampling: "444" }), "av01.1.08M.08");
    assert.equal(resolve({ codec: "av1", bitDepthMinus8: 2, chromaSampling: "444" }), "av01.1.08M.10");

    // Explicit codecString always wins
    assert.equal(resolve({ codec: "h265", codecString: "hvc1.2.4.L150.B0", bitDepthMinus8: 2 }), "hvc1.2.4.L150.B0");
  });

  it("wires colorPrimaries: bt2020 and fullRange into describeHdr, setHdrConfig, and _buildDecoderConfig", () => {
    const { YoYoWebCodecsV9 } = loadControllerUmd();
    const configured: AnyObj[] = [];
    class MockVideoDecoder {
      configure(cfg: AnyObj) { configured.push(cfg); }
      decode() {}
      reset() {}
      close() {}
    }

    const pipe = new YoYoWebCodecsV9.WebCodecsPipeline({
      VideoDecoder: MockVideoDecoder,
      EncodedVideoChunk: class {},
    });

    const info = pipe.setHdrConfig({
      enabled: true,
      transfer: "pq_hdr10",
      colorPrimaries: "bt2020",
      fullRange: true,
      tonemapFallback: true,
    });
    assert.equal(info.primaries, "bt2020");
    assert.equal(info.fullRange, true);
    assert.deepEqual({ ...info.colorSpace }, {
      primaries: "bt2020",
      transfer: "pq",
      matrix: "bt2020-ncl",
      fullRange: true,
    });

    pipe.configure({
      codec: "h265",
      bitDepthMinus8: 2,
      chromaSampling: "420",
      width: 1920,
      height: 1080,
    });
    assert.equal(configured.length, 1);
    assert.equal(configured[0].codec, "hvc1.2.4.L123.B0");
    assert.deepEqual({ ...configured[0].colorSpace }, {
      primaries: "bt2020",
      transfer: "pq",
      matrix: "bt2020-ncl",
      fullRange: true,
    });
  });
});

describe("Profile-keyed WebCodecs reconfiguration & keyframe request in app.js", () => {
  it("reconfigures VideoDecoder with matching RFC 6381 string & colorSpace on 10-bit HEVC HDR10, 10-bit AV1 HDR10, and H.264 4:4:4, and emits media.pli on profile invalidation", () => {
    const { YoYoWebCodecsV9 } = loadControllerUmd();
    const appSrc = readFileSync(new URL("../apps/controller/app.js", import.meta.url), "utf8");

    const configureCalls: AnyObj[] = [];
    const hdrCalls: AnyObj[] = [];
    const pliCalls: AnyObj[] = [];
    let resetCalls = 0;

    class MockVideoDecoder {
      configure(cfg: AnyObj) { configureCalls.push(cfg); }
      decode() {}
      reset() { resetCalls++; }
      close() {}
    }
    class MockEncodedVideoChunk {
      init: AnyObj;
      constructor(init: AnyObj) {
        this.init = init;
      }
    }

    const pipeline = new YoYoWebCodecsV9.WebCodecsPipeline({
      VideoDecoder: MockVideoDecoder,
      EncodedVideoChunk: MockEncodedVideoChunk,
    });
    const origSetHdr = pipeline.setHdrConfig.bind(pipeline);
    pipeline.setHdrConfig = (cfg: AnyObj) => {
      hdrCalls.push(cfg);
      return origSetHdr(cfg);
    };

    const state: AnyObj = {
      lastCodec: "h264",
      v9: { webcodecs: pipeline, _webcodecsCodec: null },
      v11: { chromaSampling: "420", bitDepthMinus8: 0, hdrMode: 0, lastColorConfig: null },
    };

    const code = [
      extractFunction(appSrc, "hdrModeFromColorConfig"),
      extractFunction(appSrc, "v9CodecNameFromInfo"),
      extractFunction(appSrc, "v9ActiveColorProfile"),
      extractFunction(appSrc, "routeVideoCodecFrameToV9"),
      extractFunction(appSrc, "routeV11Message"),
      "return { routeVideoCodecFrameToV9, routeV11Message, v9ActiveColorProfile };",
    ].join("\n");

    const fns = new Function(
      "window",
      "state",
      "enableV10WebGl2Renderer",
      "updateV11CapsuleTelemetry",
      "exposeV11State",
      "v11FirstNum",
      "sendV9",
      code,
    )(
      { YoYoWebCodecsV9 },
      state,
      () => true,
      () => {},
      () => {},
      (...vals: unknown[]) => vals.find((v) => typeof v === "number"),
      (msg: AnyObj) => pliCalls.push(msg),
    );

    // 1. Initial 8-bit 4:2:0 H.264 keyframe
    fns.routeVideoCodecFrameToV9({
      type: 4,
      seq: 1,
      width: 1920,
      height: 1080,
      keyframe: true,
      payload: new Uint8Array([0, 0, 1, 0x65]),
    });
    assert.equal(configureCalls.length, 1);
    assert.equal(configureCalls[0].codec, "avc1.42E01E");
    assert.equal(pliCalls.length, 0);

    // 2. Switch to H.264 4:4:4 (same codec family, chroma changed!) -> resets profile, calls reset(), emits media.pli
    fns.routeV11Message({
      v: 1,
      type: "media.color.config",
      chromaSampling: "444",
      bitDepthMinus8: 0,
      hdr: false,
      colorEncoding: "bt709",
      fullRange: true,
      codec: "h264",
    });
    assert.equal(state.v9._webcodecsCodec, null, "profile cache must reset on chroma change");
    assert.equal(resetCalls, 1, "decoder.reset() must be called when active profile is invalidated");
    assert.equal(pliCalls.length, 1, "media.pli must be emitted on profile invalidation");
    assert.equal(pliCalls[0].type, "media.pli");
    assert.equal(pliCalls[0].reason, "color-config-changed");

    fns.routeVideoCodecFrameToV9({
      type: 4,
      seq: 2,
      width: 1920,
      height: 1080,
      keyframe: true,
      payload: new Uint8Array([0, 0, 1, 0x65]),
    });
    const last444Cfg = configureCalls[configureCalls.length - 1];
    assert.equal(last444Cfg.codec, "avc1.F40032");
    assert.equal(last444Cfg.colorSpace.fullRange, true);

    // 3. Switch to 10-bit HEVC HDR10 (PQ + BT.2020)
    fns.routeV11Message({
      v: 1,
      type: "media.color.config",
      chromaSampling: "420",
      bitDepthMinus8: 2,
      hdr: true,
      colorEncoding: "bt2020",
      fullRange: false,
      codec: "h265",
    });
    assert.equal(state.v9._webcodecsCodec, null);
    assert.equal(resetCalls, 2);
    assert.equal(pliCalls.length, 2);
    assert.equal(hdrCalls[hdrCalls.length - 1].colorPrimaries, "bt2020");

    fns.routeVideoCodecFrameToV9({
      type: 9,
      seq: 3,
      width: 1920,
      height: 1080,
      keyframe: true,
      payload: new Uint8Array([0, 0, 1, 0x26]),
    });
    const lastHevcCfg = configureCalls[configureCalls.length - 1];
    assert.equal(lastHevcCfg.codec, "hvc1.2.4.L123.B0");
    assert.deepEqual({ ...lastHevcCfg.colorSpace }, {
      primaries: "bt2020",
      transfer: "pq",
      matrix: "bt2020-ncl",
      fullRange: false,
    });

    // 4. Switch to 10-bit AV1 HDR10
    fns.routeV11Message({
      v: 1,
      type: "media.color.config",
      chromaSampling: "420",
      bitDepthMinus8: 2,
      hdr: true,
      colorEncoding: "bt2020",
      fullRange: false,
      codec: "av1",
    });
    assert.equal(state.v9._webcodecsCodec, null);
    assert.equal(resetCalls, 3);
    assert.equal(pliCalls.length, 3);

    fns.routeVideoCodecFrameToV9({
      type: 10,
      seq: 4,
      width: 1920,
      height: 1080,
      keyframe: true,
      payload: new Uint8Array([0x0a, 0x00]),
    });
    const lastAv1Cfg = configureCalls[configureCalls.length - 1];
    assert.equal(lastAv1Cfg.codec, "av01.0.08M.10");
    assert.deepEqual({ ...lastAv1Cfg.colorSpace }, {
      primaries: "bt2020",
      transfer: "pq",
      matrix: "bt2020-ncl",
      fullRange: false,
    });
  });
});
