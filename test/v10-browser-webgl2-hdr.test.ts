/**
 * v10 WebGL2 HDR/CAS renderer tests (Zero-Build GPU VideoFrame/RGBA
 * Renderer with PQ HDR10 + HLG -> SDR ACES Filmic tonemapping,
 * Contrast-Adaptive Sharpening, and 0/90/180/270 GPU rotation):
 *   - apps/controller/v10-webgl2-renderer.js  (window.YoYoWebGl2V10 + CJS)
 *
 * Run via: TMPDIR=/tmp node --test test/v10-browser-webgl2-hdr.test.ts
 *
 * Points:
 *  - UMD shape: classic-script parse under `vm` (no window/module),
 *    CommonJS wrapper load, and `window.YoYoWebGl2V10` exposure.
 *  - GLSL 300 es sources carry every required uniform (u_rotation,
 *    u_sharpness, u_hdrMode, u_brightness/u_contrast/u_saturation)
 *    plus the PQ EOTF, ACES filmic, HLG inverse OETF and CAS kernel.
 *  - WebGl2VideoRenderer on a faithful mock WebGL2RenderingContext:
 *    exact context attributes, shader compile/link calls, VAO +
 *    fullscreen-quad buffer setup, and uniform uploads for rotation /
 *    CAS sharpness / HDR mode / colour adjustments.
 *  - `renderVideoFrame`: zero-copy `texImage2D(..., UNSIGNED_BYTE,
 *    frame)` against the live texture, fullscreen draw, `renderMs`
 *    telemetry, and the frame is NEVER closed by the renderer.
 *  - `renderRgba`: typed-array texture upload with w/h, short-buffer
 *    and bogus-dimension validation.
 *  - Pure-math mirrors verified against known values: ST.2084 PQ
 *    EOTF (0.5 code ~92 nits, 0.75 ~1000 nits), HLG inverse OETF
 *    (0.5 -> 1/12), ACES filmic (0 -> 0, 1 -> ~0.80, saturates < 1),
 *    CAS kernel (flat no-op, hard edge barely moves, texture
 *    sharpens), rotation snapping (450 -> 90, -90 -> 270).
 *  - Canvas2D fallback when WebGL2 creation returns null, the funny
 *    shader-compile-failure branch, and backend "none" hosts.
 *  - `destroy()`: every GPU resource deleted, context extension
 *    lost, idempotent, renders inert afterwards.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const UMD_SRC = readFileSync(new URL("../apps/controller/v10-webgl2-renderer.js", import.meta.url), "utf8");

/**
 * Load the UMD file the way a CommonJS host would: wrap the source in
 * the standard (exports, require, module, __filename, __dirname)
 * function. A plain `require()` cannot be used here — the repo root
 * is `"type": "module"`, so Node serves `.js` requires through the
 * ESM loader and the UMD's `module.exports` is silently dropped.
 */
function loadUmdCjs(): AnyObj {
  const mod: AnyObj = { exports: {} };
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", UMD_SRC);
  wrapper(mod.exports, () => ({}), mod, "v10-webgl2-renderer.js", ".");
  return mod.exports;
}

function loadUmdWindow(): AnyObj {
  const sandbox: AnyObj = { console };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(UMD_SRC, sandbox, { filename: "v10-webgl2-renderer.js" });
  return sandbox.window.YoYoWebGl2V10;
}

const api: AnyObj = loadUmdCjs();
const {
  HdrMode,
  WEBGL2_CONTEXT_ATTRS,
  VERTEX_SHADER_SRC,
  FRAGMENT_SHADER_SRC,
  normalizeRotation,
  normalizeHdrMode,
  hdrModeName,
  pqEotfToNits,
  pqToLinear,
  hlgToLinear,
  acesFilmic,
  acesFilmicVec3,
  casSharpenColor,
  WebGl2VideoRenderer,
} = api;

/* ------------------------------------------------------------------ */
/* Faithful mock WebGL2RenderingContext                                */
/*                                                                     */
/* Models the calls the renderer actually makes: object creation     */
/* with sequential ids, compile/link status (scriptable failure),    */
/* uniform/attrib locations by name, recorded draws/uploads, and a   */
/* WEBGL_lose_context extension handle. Unknown enums are echoed.    */
/* ------------------------------------------------------------------ */

class MockWebGl2Context {
  // enums the renderer reads by property (values mirror real GL)
  readonly VERTEX_SHADER = 0x8b31;
  readonly FRAGMENT_SHADER = 0x8b30;
  readonly COMPILE_STATUS = 0x8b81;
  readonly LINK_STATUS = 0x8b82;
  readonly TEXTURE_2D = 0x0de1;
  readonly TEXTURE_WRAP_S = 0x2802;
  readonly TEXTURE_WRAP_T = 0x2803;
  readonly TEXTURE_MIN_FILTER = 0x2801;
  readonly TEXTURE_MAG_FILTER = 0x2800;
  readonly CLAMP_TO_EDGE = 0x812f;
  readonly LINEAR = 0x2601;
  readonly RGBA = 0x1908;
  readonly UNSIGNED_BYTE = 0x1401;
  readonly ARRAY_BUFFER = 0x8892;
  readonly STATIC_DRAW = 0x88e4;
  readonly FLOAT = 0x1406;
  readonly TRIANGLES = 0x0004;
  readonly COLOR_BUFFER_BIT = 0x4000;
  readonly DEPTH_TEST = 0x0b71;
  readonly BLEND = 0x0be2;
  readonly ENABLE = 0x0be2;
  readonly DISABLE = 0x0b72;
  readonly UNPACK_FLIP_Y_WEBGL = 0x9240;

  calls: Array<{ method: string; args: AnyObj[] }> = [];
  nextId = 1;
  compileOk = true;
  linkOk = true;
  uniforms = new Map<string, AnyObj>();
  attribs = new Map<string, number>();
  loseContextCalls = 0;
  deleted = {
    shaders: [] as AnyObj[],
    programs: [] as AnyObj[],
    textures: [] as AnyObj[],
    buffers: [] as AnyObj[],
    vertexArrays: [] as AnyObj[],
  };
  texImages: AnyObj[][] = [];
  draws: AnyObj[][] = [];
  shaderSources = new Map<AnyObj, string>();
  viewportCalls: AnyObj[][] = [];
  bufferDataCalls = 0;
  usedPrograms: AnyObj[] = [];
  clears = 0;

  private record(method: string, args: AnyObj[]): void {
    this.calls.push({ method, args });
  }

  createShader(type: number): AnyObj {
    this.record("createShader", [type]);
    return { id: this.nextId++, kind: "shader", type };
  }
  shaderSource(shader: AnyObj, src: string): void {
    this.record("shaderSource", [shader, src]);
    this.shaderSources.set(shader, src);
  }
  compileShader(shader: AnyObj): void {
    this.record("compileShader", [shader]);
  }
  getShaderParameter(shader: AnyObj, pname: number): boolean {
    this.record("getShaderParameter", [shader, pname]);
    return this.compileOk;
  }
  getShaderInfoLog(shader: AnyObj): string {
    return this.compileOk ? "" : "mock compile error";
  }
  deleteShader(shader: AnyObj): void {
    this.record("deleteShader", [shader]);
    this.deleted.shaders.push(shader);
  }
  createProgram(): AnyObj {
    this.record("createProgram", []);
    return { id: this.nextId++, kind: "program" };
  }
  attachShader(program: AnyObj, shader: AnyObj): void {
    this.record("attachShader", [program, shader]);
  }
  linkProgram(program: AnyObj): void {
    this.record("linkProgram", [program]);
  }
  getProgramParameter(program: AnyObj, pname: number): boolean {
    this.record("getProgramParameter", [program, pname]);
    return this.linkOk;
  }
  getProgramInfoLog(program: AnyObj): string {
    return this.linkOk ? "" : "mock link error";
  }
  deleteProgram(program: AnyObj): void {
    this.record("deleteProgram", [program]);
    this.deleted.programs.push(program);
  }
  useProgram(program: AnyObj): void {
    this.record("useProgram", [program]);
    this.usedPrograms.push(program);
  }
  getUniformLocation(program: AnyObj, name: string): AnyObj {
    this.record("getUniformLocation", [program, name]);
    if (!this.uniforms.has(name)) this.uniforms.set(name, { name });
    return this.uniforms.get(name);
  }
  uniform1i(loc: AnyObj, v: number): void {
    this.record("uniform1i", [loc, v]);
    if (loc) loc.value = v;
  }
  uniform1f(loc: AnyObj, v: number): void {
    this.record("uniform1f", [loc, v]);
    if (loc) loc.value = v;
  }
  uniform2f(loc: AnyObj, x: number, y: number): void {
    this.record("uniform2f", [loc, x, y]);
    if (loc) loc.value = [x, y];
  }
  getAttribLocation(program: AnyObj, name: string): number {
    this.record("getAttribLocation", [program, name]);
    if (!this.attribs.has(name)) this.attribs.set(name, this.attribs.size);
    return this.attribs.get(name) as number;
  }
  createTexture(): AnyObj {
    this.record("createTexture", []);
    return { id: this.nextId++, kind: "texture" };
  }
  bindTexture(target: number, tex: AnyObj): void {
    this.record("bindTexture", [target, tex]);
  }
  texParameteri(target: number, pname: number, param: number): void {
    this.record("texParameteri", [target, pname, param]);
  }
  pixelStorei(pname: number, param: number): void {
    this.record("pixelStorei", [pname, param]);
  }
  texImage2D(...args: AnyObj[]): void {
    this.record("texImage2D", args);
    this.texImages.push(args);
  }
  deleteTexture(tex: AnyObj): void {
    this.record("deleteTexture", [tex]);
    this.deleted.textures.push(tex);
  }
  createVertexArray(): AnyObj {
    this.record("createVertexArray", []);
    return { id: this.nextId++, kind: "vao" };
  }
  bindVertexArray(vao: AnyObj): void {
    this.record("bindVertexArray", [vao]);
  }
  deleteVertexArray(vao: AnyObj): void {
    this.record("deleteVertexArray", [vao]);
    this.deleted.vertexArrays.push(vao);
  }
  createBuffer(): AnyObj {
    this.record("createBuffer", []);
    return { id: this.nextId++, kind: "buffer" };
  }
  bindBuffer(target: number, buf: AnyObj): void {
    this.record("bindBuffer", [target, buf]);
  }
  bufferData(...args: AnyObj[]): void {
    this.record("bufferData", args);
    this.bufferDataCalls++;
  }
  deleteBuffer(buf: AnyObj): void {
    this.record("deleteBuffer", [buf]);
    this.deleted.buffers.push(buf);
  }
  enableVertexAttribArray(index: number): void {
    this.record("enableVertexAttribArray", [index]);
  }
  vertexAttribPointer(index: number, size: number, type: number, normalized: boolean, stride: number, offset: number): void {
    this.record("vertexAttribPointer", [index, size, type, normalized, stride, offset]);
  }
  viewport(x: number, y: number, w: number, h: number): void {
    this.record("viewport", [x, y, w, h]);
    this.viewportCalls.push([x, y, w, h]);
  }
  clearColor(r: number, g: number, b: number, a: number): void {
    this.record("clearColor", [r, g, b, a]);
  }
  clear(mask: number): void {
    this.record("clear", [mask]);
    this.clears++;
  }
  drawArrays(mode: number, first: number, count: number): void {
    this.record("drawArrays", [mode, first, count]);
    this.draws.push([mode, first, count]);
  }
  disable(cap: number): void {
    this.record("disable", [cap]);
  }
  getExtension(name: string): AnyObj {
    this.record("getExtension", [name]);
    if (name === "WEBGL_lose_context") {
      return {
        loseContext: () => {
          this.loseContextCalls++;
        },
        restoreContext: () => undefined,
      };
    }
    return null;
  }
}

class MockCanvas2DContext {
  filter = "";
  calls: Array<{ method: string; args: AnyObj[] }> = [];
  imageDataCreated: Array<{ width: number; height: number; data: Uint8ClampedArray }> = [];
  putImageDataCalls: AnyObj[][] = [];
  drawImageCalls: AnyObj[][] = [];
  cleared = 0;

  private record(method: string, args: AnyObj[]): void {
    this.calls.push({ method, args });
  }
  save(): void {
    this.record("save", []);
  }
  restore(): void {
    this.record("restore", []);
  }
  translate(x: number, y: number): void {
    this.record("translate", [x, y]);
  }
  rotate(angle: number): void {
    this.record("rotate", [angle]);
  }
  drawImage(...args: AnyObj[]): void {
    this.record("drawImage", args);
    this.drawImageCalls.push(args);
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.record("clearRect", [x, y, w, h]);
    this.cleared++;
  }
  createImageData(width: number, height: number): AnyObj {
    const data = new Uint8ClampedArray(width * height * 4);
    const img = { width, height, data };
    this.imageDataCreated.push(img);
    return img;
  }
  putImageData(img: AnyObj, x: number, y: number): void {
    this.record("putImageData", [img, x, y]);
    this.putImageDataCalls.push([img, x, y]);
  }
}

class MockCanvas {
  width = 1280;
  height = 720;
  webgl2: AnyObj = null;
  ctx2d: AnyObj = null;
  getContextCalls: Array<{ type: string; attrs: AnyObj }> = [];

  constructor(opts: { webgl2?: AnyObj; ctx2d?: AnyObj; width?: number; height?: number } = {}) {
    if (opts.webgl2 !== undefined) this.webgl2 = opts.webgl2;
    if (opts.ctx2d !== undefined) this.ctx2d = opts.ctx2d;
    if (opts.width !== undefined) this.width = opts.width;
    if (opts.height !== undefined) this.height = opts.height;
  }

  getContext(type: string, attrs?: AnyObj): AnyObj {
    this.getContextCalls.push({ type, attrs });
    if (type === "webgl2") return this.webgl2;
    if (type === "2d") return this.ctx2d;
    return null;
  }
}

class MockVideoFrame {
  width = 1920;
  height = 1080;
  displayWidth = 1920;
  displayHeight = 1080;
  codedWidth = 1920;
  codedHeight = 1080;
  timestamp = 123456;
  format = "NV12";
  closeCalls = 0;
  close(): void {
    this.closeCalls++;
  }
}

function approx(actual: number, expected: number, epsilon: number): boolean {
  return Math.abs(actual - expected) <= epsilon;
}

/* ------------------------------------------------------------------ */
/* UMD shape                                                           */
/* ------------------------------------------------------------------ */

describe("UMD shape", () => {
  it("parses as a classic script under vm (no ESM syntax) and exposes window.YoYoWebGl2V10", () => {
    assert.doesNotThrow(() => new vm.Script(UMD_SRC));
    assert.equal(/\bimport\s*[\w*{(]/.test(UMD_SRC), false, "UMD must not contain ESM import");
    assert.equal(/^\s*export\s/m.test(UMD_SRC), false, "UMD must not contain ESM export");
    const fromWindow = loadUmdWindow();
    assert.ok(fromWindow, "window.YoYoWebGl2V10 must be set");
    assert.equal(typeof fromWindow.WebGl2VideoRenderer, "function");
  });

  it("loads via the CommonJS wrapper with the full API surface", () => {
    assert.equal(typeof WebGl2VideoRenderer, "function");
    for (const name of [
      "normalizeRotation",
      "normalizeHdrMode",
      "hdrModeName",
      "pqEotfToNits",
      "pqToLinear",
      "hlgToLinear",
      "acesFilmic",
      "acesFilmicVec3",
      "casSharpenColor",
    ]) {
      assert.equal(typeof api[name], "function", `${name} must be exported`);
    }
    assert.deepEqual(HdrMode, { SDR: 0, PQ: 1, HDR10: 1, PQ_HDR10: 1, HLG: 2 });
    assert.deepEqual(WEBGL2_CONTEXT_ATTRS, {
      alpha: false,
      antialias: false,
      desynchronized: true,
      powerPreference: "high-performance",
    });
    assert.ok(VERTEX_SHADER_SRC.includes("#version 300 es"));
    assert.ok(FRAGMENT_SHADER_SRC.includes("#version 300 es"));
  });
});

/* ------------------------------------------------------------------ */
/* GLSL sources                                                        */
/* ------------------------------------------------------------------ */

describe("GLSL 300 es shaders", () => {
  it("vertex shader rotates UVs by u_rotation in the GPU", () => {
    assert.ok(VERTEX_SHADER_SRC.includes("uniform float u_rotation"));
    assert.ok(VERTEX_SHADER_SRC.includes("radians(u_rotation)"));
    assert.ok(VERTEX_SHADER_SRC.includes("mat2 rot"));
    assert.ok(VERTEX_SHADER_SRC.includes("v_uv = rot * (a_uv"));
  });

  it("fragment shader exposes every required uniform", () => {
    for (const u of [
      "uniform int u_hdrMode",
      "uniform float u_sharpness",
      "uniform float u_brightness",
      "uniform float u_contrast",
      "uniform float u_saturation",
      "uniform sampler2D u_texture",
    ]) {
      assert.ok(FRAGMENT_SHADER_SRC.includes(u), `${u} missing from fragment shader`);
    }
  });

  it("fragment shader contains the PQ EOTF, ACES filmic, HLG inverse OETF and CAS kernel", () => {
    assert.ok(FRAGMENT_SHADER_SRC.includes("pqToLinear"));
    assert.ok(FRAGMENT_SHADER_SRC.includes("2610.0 / 16384.0"), "PQ m1 constant");
    assert.ok(FRAGMENT_SHADER_SRC.includes("acesFilmic"));
    assert.ok(FRAGMENT_SHADER_SRC.includes("2.51"), "ACES Narkowicz fit");
    assert.ok(FRAGMENT_SHADER_SRC.includes("hlgToLinear"));
    assert.ok(FRAGMENT_SHADER_SRC.includes("0.17883277"), "HLG a constant");
    assert.ok(FRAGMENT_SHADER_SRC.includes("casSharpen"));
    assert.ok(FRAGMENT_SHADER_SRC.includes("u_hdrMode == 1"), "PQ branch");
    assert.ok(FRAGMENT_SHADER_SRC.includes("u_hdrMode == 2"), "HLG branch");
  });
});

/* ------------------------------------------------------------------ */
/* Pure colour math mirrors                                            */
/* ------------------------------------------------------------------ */

describe("colour math (PQ / HLG / ACES / CAS / rotation)", () => {
  it("PQ EOTF maps codes to known luminances", () => {
    assert.equal(pqEotfToNits(0), 0);
    assert.ok(approx(pqEotfToNits(0.25), 5.3, 0.6), `0.25 -> ${pqEotfToNits(0.25)} nits, expected ~5.3`);
    assert.ok(approx(pqEotfToNits(0.5), 92, 2), `0.5 -> ${pqEotfToNits(0.5)} nits, expected ~92`);
    assert.ok(approx(pqEotfToNits(0.75), 1000, 40), `0.75 -> ${pqEotfToNits(0.75)} nits, expected ~1000`);
    assert.ok(approx(pqEotfToNits(1), 10000, 0.01), `1.0 -> ${pqEotfToNits(1)} nits, expected 10000`);
    assert.ok(approx(pqToLinear(0.75), 1.0, 0.04), "0.75 code == 1000 nits == 1.0 linear");
  });

  it("HLG inverse OETF matches BT.2100 values", () => {
    assert.equal(hlgToLinear(0), 0);
    assert.ok(approx(hlgToLinear(0.25), 1 / 48, 1e-9), `0.25 -> ${hlgToLinear(0.25)}, expected 1/48`);
    assert.ok(approx(hlgToLinear(0.5), 1 / 12, 1e-9), `0.5 -> ${hlgToLinear(0.5)}, expected 1/12`);
    assert.ok(hlgToLinear(0.75) > hlgToLinear(0.5), "HLG segment is monotonic above 0.5");
    assert.ok(hlgToLinear(1) > 1, "HLG peak linear exceeds the 0.75-signal reference-white plateau");
  });

  it("ACES filmic maps 0 -> 0, midtones down, and saturates below 1", () => {
    assert.equal(acesFilmic(0), 0);
    assert.ok(approx(acesFilmic(1), 0.8, 0.01), `ACES(1) = ${acesFilmic(1)}, expected ~0.80`);
    assert.ok(approx(acesFilmic(0.18), 0.267, 0.01), `ACES(0.18) = ${acesFilmic(0.18)}, expected ~0.267 (Narkowicz mid-grey point)`);
    assert.ok(Math.abs(acesFilmic(100) - 1) < 0.02, "ACES saturates toward its 1.0 asymptote for huge inputs (clamp01 keeps it <= 1)");
    assert.deepEqual(acesFilmicVec3([0, 1, 0.18]).map((v: number) => Math.round(v * 100) / 100), [0, 0.8, 0.27]);
  });

  it("PQ -> ACES end to end tonemaps highlights into SDR", () => {
    const sdr = acesFilmic(pqToLinear(0.75)); // 1000-nit code value
    assert.ok(sdr > 0.75 && sdr < 0.85, `1000 nits through ACES = ${sdr}, expected ~0.80`);
    const peak = acesFilmic(pqToLinear(1)); // 10000 nits -> linear 10.0
    assert.ok(peak <= 1 && peak > 0.97, `10000 nits through ACES = ${peak} (Narkowicz asymptote is 2.51/2.43 > 1, clamp01 caps it)`);
  });

  it("CAS mirror: flat areas untouched, textures sharpen, hard edges barely move", () => {
    const flat = casSharpenColor([0.5, 0.5, 0.5], [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]], 1);
    assert.deepEqual(flat, [0.5, 0.5, 0.5]);

    // Centre brighter than a textured neighbourhood -> boosted.
    const textured = casSharpenColor([0.6, 0.6, 0.6], [[0.5, 0.5, 0.5], [0.55, 0.55, 0.55], [0.5, 0.5, 0.5], [0.55, 0.55, 0.55]], 1);
    assert.ok(textured[0] > 0.6, `textured centre should sharpen up, got ${textured[0]}`);

    // Hard vertical edge: neighbours far apart -> weight ~0 -> almost unchanged.
    const edge = casSharpenColor([0.9, 0.9, 0.9], [[0.9, 0.9, 0.9], [0.9, 0.9, 0.9], [0.05, 0.05, 0.05], [0.05, 0.05, 0.05]], 1);
    assert.ok(Math.abs(edge[0] - 0.9) < 0.06, `hard edge must barely move (0.05 here vs ~0.21 for a fixed unsharp kernel), got ${edge[0]}`);

    // Zero sharpness is an identity even on texture.
    const none = casSharpenColor([0.6, 0.6, 0.6], [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]], 0);
    assert.deepEqual(none, [0.6, 0.6, 0.6]);
  });

  it("normalizeRotation snaps and wraps degrees", () => {
    assert.equal(normalizeRotation(0), 0);
    assert.equal(normalizeRotation(90), 90);
    assert.equal(normalizeRotation(180), 180);
    assert.equal(normalizeRotation(270), 270);
    assert.equal(normalizeRotation(360), 0);
    assert.equal(normalizeRotation(450), 90);
    assert.equal(normalizeRotation(-90), 270);
    assert.equal(normalizeRotation(-180), 180);
    assert.equal(normalizeRotation(44), 0);
    assert.equal(normalizeRotation(46), 90);
    assert.throws(() => normalizeRotation(Number.NaN), TypeError);
    assert.throws(() => normalizeRotation(Infinity), TypeError);
  });

  it("normalizeHdrMode accepts numbers and strings, rejects junk", () => {
    assert.equal(normalizeHdrMode(0), 0);
    assert.equal(normalizeHdrMode(1), 1);
    assert.equal(normalizeHdrMode(2), 2);
    assert.equal(normalizeHdrMode("pq"), 1);
    assert.equal(normalizeHdrMode("HDR10"), 1);
    assert.equal(normalizeHdrMode(" hlg "), 2);
    assert.equal(normalizeHdrMode("sdr"), 0);
    assert.equal(hdrModeName(1), "pq_hdr10");
    assert.equal(hdrModeName(2), "hlg");
    assert.throws(() => normalizeHdrMode(3), RangeError);
    assert.throws(() => normalizeHdrMode("dolby-vision"), RangeError);
    assert.throws(() => normalizeHdrMode(undefined), RangeError);
  });
});

/* ------------------------------------------------------------------ */
/* WebGL2 renderer on the mock GL                                      */
/* ------------------------------------------------------------------ */

describe("WebGl2VideoRenderer (mock WebGL2)", () => {
  function makeRenderer(options?: AnyObj) {
    const gl = new MockWebGl2Context();
    const canvas = new MockCanvas({ webgl2: gl, ctx2d: new MockCanvas2DContext() });
    const renderer = new WebGl2VideoRenderer(canvas, options);
    return { gl, canvas, renderer };
  }

  it("requests the exact WebGL2 context attributes", () => {
    const { canvas, renderer } = makeRenderer();
    assert.equal(renderer.backend, "webgl2");
    assert.equal(canvas.getContextCalls[0].type, "webgl2");
    assert.deepEqual(canvas.getContextCalls[0].attrs, {
      alpha: false,
      antialias: false,
      desynchronized: true,
      powerPreference: "high-performance",
    });
  });

  it("compiles, links, and binds a fullscreen-quad program with a VAO", () => {
    const { gl, renderer } = makeRenderer({ rotation: 90, sharpness: 0.5, hdrMode: 2 });
    const methods = gl.calls.map((c) => c.method);
    assert.ok(methods.includes("createShader"));
    assert.equal(methods.filter((m) => m === "compileShader").length, 2);
    assert.ok(methods.includes("linkProgram"));
    assert.ok(methods.includes("createVertexArray"));
    assert.ok(methods.includes("createBuffer"));
    const drawSetup = gl.calls.find((c) => c.method === "bufferData");
    assert.ok(drawSetup, "quad vertices must be uploaded");
    const verts = drawSetup.args[1] as Float32Array;
    assert.equal(verts.length, 24, "6 vertices x (pos2 + uv2)");
    assert.deepEqual(gl.viewportCalls[0], [0, 0, 1280, 720]);
    const stats = renderer.getStats();
    assert.equal(stats.rotation, 90);
    assert.equal(stats.sharpness, 0.5);
    assert.equal(stats.hdrMode, 2);
    assert.equal(stats.hdrModeName, "hlg");
    assert.equal(stats.available, true);
  });

  it("uploads rotation / sharpness / HDR / colour uniforms on construct and on set*", () => {
    const { gl, renderer } = makeRenderer({ rotation: 90, sharpness: 0.5, hdrMode: 1, brightness: 0.1, contrast: 1.2, saturation: 0.8 });
    const hdrLoc = gl.uniforms.get("u_hdrMode");
    const rotLoc = gl.uniforms.get("u_rotation");
    const sharpLoc = gl.uniforms.get("u_sharpness");
    const brightLoc = gl.uniforms.get("u_brightness");
    const contrastLoc = gl.uniforms.get("u_contrast");
    const satLoc = gl.uniforms.get("u_saturation");
    assert.equal(hdrLoc.value, 1);
    assert.equal(rotLoc.value, 90);
    assert.equal(sharpLoc.value, 0.5);
    assert.equal(brightLoc.value, 0.1);
    assert.equal(contrastLoc.value, 1.2);
    assert.equal(satLoc.value, 0.8);

    renderer.setRotation(270);
    assert.equal(rotLoc.value, 270);
    renderer.setSharpness(0.9);
    assert.equal(sharpLoc.value, 0.9);
    renderer.setHdrMode("hlg");
    assert.equal(hdrLoc.value, 2);
    renderer.setHdrMode(0);
    assert.equal(hdrLoc.value, 0);
    renderer.setColorAdjustments({ brightness: -0.2, contrast: 1.5, saturation: 1.1, exposure: 2 });
    assert.equal(brightLoc.value, -0.2);
    assert.equal(contrastLoc.value, 1.5);
    assert.equal(satLoc.value, 1.1);
    assert.equal(gl.uniforms.get("u_exposure").value, 2);
  });

  it("clamps sharpness / brightness / contrast / saturation ranges", () => {
    const { renderer } = makeRenderer();
    assert.equal(renderer.setSharpness(7), 1);
    assert.equal(renderer.setSharpness(-2), 0);
    assert.equal(renderer.setBrightness(3), 1);
    assert.equal(renderer.setBrightness(-3), -1);
    assert.equal(renderer.setContrast(9), 2);
    assert.equal(renderer.setSaturation(-1), 0);
    assert.equal(renderer.setExposure(0), 0);
    assert.throws(() => renderer.setRotation(Number.NaN), TypeError);
    assert.throws(() => renderer.setHdrMode(9), RangeError);
  });

  it("renderVideoFrame does a zero-copy texImage2D upload and draws the quad", () => {
    const { gl, renderer } = makeRenderer();
    const frame = new MockVideoFrame();
    const texBefore = gl.texImages.length;
    const drawsBefore = gl.draws.length;

    const ok = renderer.renderVideoFrame(frame);
    assert.equal(ok, true);
    assert.equal(gl.texImages.length, texBefore + 1);
    const args = gl.texImages[gl.texImages.length - 1];
    assert.equal(args[0], gl.TEXTURE_2D);
    assert.equal(args[1], 0);
    assert.equal(args[2], gl.RGBA);
    assert.equal(args[3], gl.RGBA);
    assert.equal(args[4], gl.UNSIGNED_BYTE);
    assert.equal(args[5], frame, "the VideoFrame itself must be the upload source (zero-copy)");
    assert.equal(gl.draws.length, drawsBefore + 1);
    assert.deepEqual(gl.draws[gl.draws.length - 1], [gl.TRIANGLES, 0, 6]);

    const stats = renderer.getStats();
    assert.equal(stats.framesRendered, 1);
    assert.ok(typeof stats.renderMs === "number" && stats.renderMs >= 0);
    assert.equal(stats.width, 1920);
    assert.equal(stats.height, 1080);
    assert.equal(frame.closeCalls, 0, "renderer must never close a caller-owned VideoFrame");
  });

  it("renderRgba uploads typed-array pixels with explicit dimensions", () => {
    const { gl, renderer } = makeRenderer();
    const data = new Uint8Array(4 * 2 * 4);
    for (let i = 0; i < data.length; i++) data[i] = i;
    assert.equal(renderer.renderRgba(data, 4, 2), true);
    const args = gl.texImages[gl.texImages.length - 1];
    assert.equal(args[2], gl.RGBA);
    assert.equal(args[3], 4);
    assert.equal(args[4], 2);
    assert.equal(args[6], gl.RGBA);
    assert.equal(args[7], gl.UNSIGNED_BYTE);
    assert.equal(args[8], data);
    const stats = renderer.getStats();
    assert.equal(stats.framesRendered, 1);
    assert.equal(stats.width, 4);
    assert.equal(stats.height, 2);
  });

  it("renderRgba validates buffer size and dimensions", () => {
    const { renderer } = makeRenderer();
    assert.throws(() => renderer.renderRgba(new Uint8Array(10), 4, 2), RangeError);
    assert.throws(() => renderer.renderRgba(new Uint8Array(32), 0, 2), RangeError);
    assert.throws(() => renderer.renderRgba(new Uint8Array(32), 4.5, 2), RangeError);
    assert.throws(() => renderer.renderRgba(null as unknown as Uint8Array, 4, 2), TypeError);
    assert.equal(renderer.getStats().framesRendered, 0);
  });

  it("renders nothing for a null frame without throwing", () => {
    const { gl, renderer } = makeRenderer();
    assert.equal(renderer.renderVideoFrame(null as unknown as AnyObj), false);
    assert.equal(gl.draws.length, 0);
    assert.equal(renderer.getStats().framesRendered, 0);
  });

  it("resize updates the canvas and the GL viewport", () => {
    const { gl, canvas, renderer } = makeRenderer();
    gl.viewportCalls.length = 0;
    const size = renderer.resize(640, 480);
    assert.deepEqual(size, { width: 640, height: 480 });
    assert.equal(canvas.width, 640);
    assert.deepEqual(gl.viewportCalls[gl.viewportCalls.length - 1], [0, 0, 640, 480]);
    assert.throws(() => renderer.resize(0, 480), RangeError);
  });

  it("rejects a canvas without getContext and bad constructor options", () => {
    assert.throws(() => new WebGl2VideoRenderer(null), TypeError);
    assert.throws(() => new WebGl2VideoRenderer({} as AnyObj), TypeError);
    const gl = new MockWebGl2Context();
    const canvas = new MockCanvas({ webgl2: gl });
    assert.throws(() => new WebGl2VideoRenderer(canvas, { rotation: Number.NaN }), TypeError);
    assert.throws(() => new WebGl2VideoRenderer(canvas, { hdrMode: 7 }), RangeError);
  });

  it("destroy() frees every GPU resource, loses the context, and is idempotent", () => {
    const { gl, renderer } = makeRenderer();
    renderer.renderVideoFrame(new MockVideoFrame());
    renderer.destroy();

    assert.equal(gl.deleted.textures.length, 1);
    assert.equal(gl.deleted.vertexArrays.length, 1);
    assert.equal(gl.deleted.buffers.length, 1);
    assert.equal(gl.deleted.programs.length, 1);
    assert.equal(gl.deleted.shaders.length, 2, "both shaders must be freed");
    assert.equal(gl.loseContextCalls, 1);

    const stats = renderer.getStats();
    assert.equal(stats.destroyed, true);
    assert.equal(stats.available, false);
    assert.equal(stats.backend, "none");
    assert.equal(renderer.renderVideoFrame(new MockVideoFrame()), false);
    assert.equal(renderer.renderRgba(new Uint8Array(16), 2, 2), false);

    const deletesAfterFirst = gl.deleted.shaders.length + gl.deleted.programs.length;
    renderer.destroy(); // idempotent: no second wave of deletes
    assert.equal(gl.deleted.shaders.length + gl.deleted.programs.length, deletesAfterFirst);
    assert.equal(gl.loseContextCalls, 1);
  });
});

/* ------------------------------------------------------------------ */
/* Fallback paths                                                      */
/* ------------------------------------------------------------------ */

describe("Canvas2D fallback", () => {
  it("falls back to Canvas2D when WebGL2 context creation returns null", () => {
    const ctx2d = new MockCanvas2DContext();
    const canvas = new MockCanvas({ webgl2: null, ctx2d });
    const renderer = new WebGl2VideoRenderer(canvas, { rotation: 90, sharpness: 1, hdrMode: 1 });
    assert.equal(renderer.backend, "canvas2d");
    assert.equal(canvas.getContextCalls.map((c) => c.type).join(","), "webgl2,2d");

    const frame = new MockVideoFrame();
    assert.equal(renderer.renderVideoFrame(frame), true);
    assert.equal(ctx2d.drawImageCalls.length, 1);
    assert.equal(ctx2d.drawImageCalls[0][0], frame);
    assert.equal(frame.closeCalls, 0, "fallback must not close the caller frame either");
    // 90-degree rotation goes through ctx.rotate on the 2D path.
    assert.ok(ctx2d.calls.some((c) => c.method === "rotate" && approx(c.args[0], Math.PI / 2, 1e-9)));

    const stats = renderer.getStats();
    assert.equal(stats.backend, "canvas2d");
    assert.equal(stats.framesRendered, 1);
    assert.equal(stats.rotation, 90);
    assert.equal(stats.hdrMode, 1);

    renderer.destroy();
    assert.equal(ctx2d.cleared >= 1, true);
    assert.equal(renderer.renderVideoFrame(new MockVideoFrame()), false);
  });

  it("renderRgba on the 2D path goes through createImageData + putImageData", () => {
    const ctx2d = new MockCanvas2DContext();
    const canvas = new MockCanvas({ webgl2: null, ctx2d });
    const renderer = new WebGl2VideoRenderer(canvas);
    const data = new Uint8Array(2 * 1 * 4);
    data.set([255, 0, 0, 255, 0, 255, 0, 255]);
    assert.equal(renderer.renderRgba(data, 2, 1), true);
    assert.equal(ctx2d.putImageDataCalls.length, 1);
    const img = ctx2d.putImageDataCalls[0][0] as AnyObj;
    assert.equal(img.width, 2);
    assert.equal(img.height, 1);
    assert.equal(img.data[0], 255);
    assert.equal(img.data[5], 255);
    assert.equal(renderer.getStats().backend, "canvas2d");
  });

  it("falls back when shader compilation fails on an otherwise live context", () => {
    const gl = new MockWebGl2Context();
    gl.compileOk = false;
    const ctx2d = new MockCanvas2DContext();
    const canvas = new MockCanvas({ webgl2: gl, ctx2d });
    const renderer = new WebGl2VideoRenderer(canvas);
    assert.equal(renderer.backend, "canvas2d");
    assert.equal(renderer.getStats().shaderError, "mock compile error");
    assert.ok(gl.deleted.shaders.length >= 1, "failed shader must be cleaned up");
  });

  it("backend none hosts are inert no-ops, never throws", () => {
    const canvas = new MockCanvas({ webgl2: null, ctx2d: null });
    const renderer = new WebGl2VideoRenderer(canvas);
    assert.equal(renderer.backend, "none");
    assert.equal(renderer.getStats().available, false);
    assert.equal(renderer.renderVideoFrame(new MockVideoFrame()), false);
    assert.equal(renderer.renderRgba(new Uint8Array(16), 2, 2), false);
    assert.equal(renderer.clear(), false);
    renderer.setRotation(180); // state setters stay safe with no backend
    assert.equal(renderer.getStats().rotation, 180);
    renderer.destroy();
    assert.equal(renderer.getStats().destroyed, true);
  });
});
