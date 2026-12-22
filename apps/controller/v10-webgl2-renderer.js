/* YoYoRemote controller — v10 Zero-Build GPU WebGL2 Video Renderer
 * (PQ HDR10 / HLG -> SDR ACES Filmic tonemapping, Contrast-Adaptive
 * Sharpening, 0/90/180/270 GPU rotation, Canvas2D fallback).
 *
 * Zero bundler — classic-script UMD: exposes `window.YoYoWebGl2V10`
 * and, when present, `module.exports` (CJS). No ESM syntax anywhere,
 * so the file parses as a classic <script>, under Node `vm`, and when
 * loaded from CommonJS (see the wrapper loader in the test file).
 *
 * Rendering model:
 *   - Preferred path is WebGL2 (GLSL 300 es) on the SAME canvas:
 *     `canvas.getContext("webgl2", { alpha: false, antialias: false,
 *     desynchronized: true, powerPreference: "high-performance" })`.
 *     VideoFrames upload zero-copy via
 *     `texImage2D(TEXTURE_2D, 0, RGBA, RGBA, UNSIGNED_BYTE, frame)`
 *     and RGBA frames via the width/height overload — no CPU pixel
 *     copy in either path. One fullscreen triangle-strip quad (6
 *     vertices, one VAO) is drawn per frame.
 *   - The vertex shader rotates UVs by `u_rotation` (degrees,
 *     snapped to 0/90/180/270) — rotation costs nothing on the CPU
 *     and never touches pixels.
 *   - The fragment shader removes the HDR range before display:
 *       u_hdrMode 0 — SDR passthrough (values already display-ready)
 *       u_hdrMode 1 — ST.2084 PQ (HDR10): PQ EOTF to linear nits,
 *                     exposure, then ACES Filmic approximation
 *                     (Narkowicz fit) down to SDR.
 *       u_hdrMode 2 — HLG: HLG inverse OETF to linear scene, then
 *                     the same ACES Filmic SDR tonemap.
 *     BT.2020 -> BT.709 gamut conversion happens inside the browser
 *     when a 10-bit/HDR VideoFrame is uploaded to the RGBA8 texture;
 *     the tonemap here operates on the resulting RGB values, which
 *     is the standard canvas-compositing contract (a plain canvas
 *     never presents native HDR).
 *   - Contrast-Adaptive Sharpening (`u_sharpness` 0..1): like AMD's
 *     CAS, the sharpening amount is scaled per-channel by
 *     sqrt(minNeighbour/maxNeighbour) over the 4-neighbour cross, so
 *     textured areas sharpen while hard edges (halo-prone) and flat
 *     areas stay clean. The pure-JS mirror `casSharpenColor` uses
 *     the identical kernel so hosts/tests can reason about it
 *     without a GPU.
 *   - `u_brightness` / `u_contrast` / `u_saturation` are applied in
 *     display space after tonemapping + CAS.
 *
 * Fallback: if the WebGL2 context or shader program cannot be
 * created (headless, software GL, blocked GPU), the renderer falls
 * back seamlessly to Canvas2D (`drawImage` / `putImageData`) on the
 * same canvas. If neither context is available the renderer is an
 * inert no-op (`backend: "none"`, renders return false) — hosts
 * never need try/catch around construction for environment reasons.
 *
 * Ownership: `renderVideoFrame` does NOT close the VideoFrame (the
 * caller owns its lifecycle, matching WebCodecsPipeline), and
 * `destroy()` frees the texture, VAO, program and both shaders and
 * loses the GL context when the extension is present.
 *
 * Telemetry: `getStats()` exposes `renderMs` (last frame), the
 * running average, frame count, current uniform state and backend.
 */
(function (root) {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Constants                                                           */
  /* ------------------------------------------------------------------ */

  /** Tonemap modes for `u_hdrMode` / `setHdrMode`. */
  var HdrMode = {
    SDR: 0,
    PQ: 1,
    HDR10: 1,
    PQ_HDR10: 1,
    HLG: 2,
  };

  var HDR_MODE_NAMES = { 0: "sdr", 1: "pq_hdr10", 2: "hlg" };

  var HDR_MODE_FROM_STRING = {
    sdr: 0,
    sdrtv: 0,
    pq: 1,
    hdr10: 1,
    pq_hdr10: 1,
    pqhdr10: 1,
    st2084: 1,
    "2084": 1,
    hlg: 2,
    hybridloggamma: 2,
    hybrid_log_gamma: 2,
  };

  /** Exact context attributes requested for the WebGL2 path. */
  var WEBGL2_CONTEXT_ATTRS = {
    alpha: false,
    antialias: false,
    desynchronized: true,
    powerPreference: "high-performance",
  };

  /* ------------------------------------------------------------------ */
  /* GLSL shaders (300 es)                                               */
  /* ------------------------------------------------------------------ */

  var VERTEX_SHADER_SRC = [
    "#version 300 es",
    "precision highp float;",
    "layout(location = 0) in vec2 a_pos;",
    "layout(location = 1) in vec2 a_uv;",
    "uniform float u_rotation; // degrees, snapped to 0/90/180/270 by the host",
    "out vec2 v_uv;",
    "void main() {",
    "  float r = radians(u_rotation);",
    "  float c = cos(r);",
    "  float s = sin(r);",
    "  mat2 rot = mat2(c, -s, s, c);",
    "  v_uv = rot * (a_uv - vec2(0.5)) + vec2(0.5);",
    "  gl_Position = vec4(a_pos, 0.0, 1.0);",
    "}",
    "",
  ].join("\n");

  var FRAGMENT_SHADER_SRC = [
    "#version 300 es",
    "precision highp float;",
    "uniform sampler2D u_texture;",
    "uniform int u_hdrMode; // 0=SDR passthrough, 1=PQ HDR10 -> ACES, 2=HLG -> ACES",
    "uniform float u_sharpness; // 0..1 Contrast-Adaptive Sharpening amount",
    "uniform float u_brightness; // -1..1, added in display space",
    "uniform float u_contrast; // 0..2 multiplier around 0.5",
    "uniform float u_saturation; // 0..2, 1 = unchanged",
    "uniform float u_exposure; // linear multiplier before tonemapping (HDR modes)",
    "uniform vec2 u_texelSize; // 1/texture-dimension, for the CAS kernel",
    "in vec2 v_uv;",
    "out vec4 fragColor;",
    "",
    "// --- ACES Filmic approximation (Narkowicz), input linear RGB ---",
    "vec3 acesFilmic(vec3 x) {",
    "  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);",
    "}",
    "",
    "// --- ST.2084 PQ electro-optical transfer function ---",
    "// Decodes a normalised PQ code value [0,1] to linear light in",
    "// units of 1000 nits (so 1000 nits == 1.0 before exposure/ACES).",
    "vec3 pqToLinear(vec3 c) {",
    "  const float m1 = 2610.0 / 16384.0;",
    "  const float m2 = 2523.0 / 32.0;",
    "  const float c1 = 3424.0 / 4096.0;",
    "  const float c2 = 2413.0 / 128.0;",
    "  const float c3 = 2392.0 / 128.0;",
    "  c = clamp(c, 0.0, 1.0);",
    "  vec3 cp = pow(c, vec3(1.0 / m2));",
    "  vec3 num = max(cp - c1, 0.0);",
    "  vec3 den = c2 - c3 * cp;",
    "  return 10.0 * pow(num / den, vec3(1.0 / m1)); // 10000 nits / 1000",
    "}",
    "",
    "// --- HLG inverse OETF (BT.2100) to linear scene RGB ---",
    "vec3 hlgToLinear(vec3 c) {",
    "  const float a = 0.17883277;",
    "  const float b = 0.28466892; // 1 - 4a",
    "  const float cc = 0.55991073; // 0.5 - a * ln(4a)",
    "  c = clamp(c, 0.0, 1.0);",
    "  vec3 lin = c * c / 3.0;",
    "  vec3 hi = (exp((c - cc) / a) + b) / 12.0;",
    "  return mix(lin, hi, greaterThan(c, vec3(0.5)));",
    "}",
    "",
    "// --- Contrast-Adaptive Sharpening (CAS-style) ---",
    "// Per channel: weight = sqrt(minNeighbour / maxNeighbour) over",
    "// the 4-neighbour cross. Flat/textured areas (weight ~1) get the",
    "// full amount; hard edges (weight -> 0) are barely touched, which",
    "// avoids the haloing a fixed unsharp kernel produces.",
    "vec3 casSharpen(vec3 center, vec3 n, vec3 s, vec3 e, vec3 w) {",
    "  vec3 avg = (n + s + e + w) * 0.25;",
    "  vec3 lo = min(min(n, s), min(e, w));",
    "  vec3 hi = max(max(n, s), max(e, w));",
    "  vec3 weight = sqrt(clamp(lo / max(hi, vec3(1e-5)), 0.0, 1.0));",
    "  vec3 amp = vec3(u_sharpness) * weight * 0.5;",
    "  return clamp(center + (center - avg) * amp, 0.0, 1.0);",
    "}",
    "",
    "vec3 toDisplay(vec3 c) {",
    "  if (u_hdrMode == 1) return acesFilmic(pqToLinear(c) * u_exposure);",
    "  if (u_hdrMode == 2) return acesFilmic(hlgToLinear(c) * u_exposure);",
    "  return c;",
    "}",
    "",
    "void main() {",
    "  vec3 c = toDisplay(texture(u_texture, v_uv).rgb);",
    "  if (u_sharpness > 0.0) {",
    "    vec2 px = u_texelSize;",
    "    vec3 n = toDisplay(texture(u_texture, v_uv + vec2(0.0, px.y)).rgb);",
    "    vec3 s = toDisplay(texture(u_texture, v_uv - vec2(0.0, px.y)).rgb);",
    "    vec3 e = toDisplay(texture(u_texture, v_uv + vec2(px.x, 0.0)).rgb);",
    "    vec3 w = toDisplay(texture(u_texture, v_uv - vec2(px.x, 0.0)).rgb);",
    "    c = casSharpen(c, n, s, e, w);",
    "  }",
    "  c = (c - 0.5) * u_contrast + 0.5 + u_brightness;",
    "  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));",
    "  c = mix(vec3(luma), c, u_saturation);",
    "  fragColor = vec4(clamp(c, 0.0, 1.0), 1.0);",
    "}",
    "",
  ].join("\n");

  /* ------------------------------------------------------------------ */
  /* Small pure helpers (also the JS mirror of the shader maths)         */
  /* ------------------------------------------------------------------ */

  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  function clampRange(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  /** Number(value), falling back only for undefined/null/NaN — an explicit 0 must survive (saturation 0 = grayscale). */
  function numOr(value, fallback) {
    if (value === undefined || value === null) return fallback;
    var n = Number(value);
    return isNaN(n) ? fallback : n;
  }

  function nowMs() {
    if (typeof performance !== "undefined" && performance && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  /**
   * Snap any degree value to 0/90/180/270. Wraps negatives and values
   * over 360 (450 -> 90, -90 -> 270), snapping to the nearest right
   * angle (44 -> 0, 46 -> 90). Non-finite input is a TypeError.
   */
  function normalizeRotation(degrees) {
    if (typeof degrees !== "number" || !isFinite(degrees)) {
      throw new TypeError("rotation must be a finite number of degrees, got: " + degrees);
    }
    var wrapped = ((degrees % 360) + 360) % 360;
    return (Math.round(wrapped / 90) * 90) % 360;
  }

  /**
   * Normalise an HDR mode given as 0/1/2 or a string
   * ("sdr", "pq", "hdr10", "hlg", ...). Anything else is a RangeError.
   */
  function normalizeHdrMode(mode) {
    if (typeof mode === "number") {
      if (mode === 0 || mode === 1 || mode === 2) return mode;
      throw new RangeError("hdrMode must be 0 (SDR), 1 (PQ HDR10) or 2 (HLG), got: " + mode);
    }
    if (typeof mode === "string") {
      var key = mode.trim().toLowerCase();
      if (Object.prototype.hasOwnProperty.call(HDR_MODE_FROM_STRING, key)) {
        return HDR_MODE_FROM_STRING[key];
      }
    }
    throw new RangeError("hdrMode must be 0/1/2 or sdr/pq/hdr10/hlg, got: " + mode);
  }

  function hdrModeName(mode) {
    return HDR_MODE_NAMES[normalizeHdrMode(mode)];
  }

  /** ST.2084 PQ EOTF: normalised code [0,1] -> luminance in nits [0,10000]. */
  function pqEotfToNits(c) {
    var m1 = 2610 / 16384;
    var m2 = 2523 / 32;
    var c1 = 3424 / 4096;
    var c2 = 2413 / 128;
    var c3 = 2392 / 128;
    var cp = Math.pow(clamp01(c), 1 / m2);
    var num = Math.max(cp - c1, 0);
    var den = c2 - c3 * cp;
    return 10000 * Math.pow(num / den, 1 / m1);
  }

  /** PQ code -> linear light in 1000-nit units (mirrors the GLSL). */
  function pqToLinear(c) {
    return pqEotfToNits(c) / 1000;
  }

  /** HLG inverse OETF (BT.2100): signal [0,1] -> linear scene [0,1]. */
  function hlgToLinear(c) {
    var a = 0.17883277;
    var b = 0.28466892;
    var cc = 0.55991073;
    var x = clamp01(c);
    return x <= 0.5 ? (x * x) / 3 : (Math.exp((x - cc) / a) + b) / 12;
  }

  /** ACES Filmic approximation (Narkowicz), scalar or per-channel. */
  function acesFilmic(x) {
    var v = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
    if (typeof x === "number") return clamp01(v);
    return v;
  }

  function acesFilmicVec3(rgb) {
    return [acesFilmic(rgb[0]), acesFilmic(rgb[1]), acesFilmic(rgb[2])];
  }

  /**
   * JS mirror of the GLSL CAS kernel. `center` and each of
   * `neighbors` ([n, s, e, w]) are [r,g,b] arrays; returns a new
   * [r,g,b] with per-channel contrast-adaptive sharpening applied.
   * amp = sharpness * sqrt(minN/maxN) * 0.5, result =
   * clamp(center + (center - avgN) * amp).
   */
  function casSharpenColor(center, neighbors, sharpness) {
    var amount = clampRange(Number(sharpness) || 0, 0, 1);
    var out = [0, 0, 0];
    for (var ch = 0; ch < 3; ch++) {
      var n0 = neighbors[0][ch];
      var n1 = neighbors[1][ch];
      var n2 = neighbors[2][ch];
      var n3 = neighbors[3][ch];
      var avg = (n0 + n1 + n2 + n3) * 0.25;
      var lo = Math.min(n0, n1, n2, n3);
      var hi = Math.max(n0, n1, n2, n3);
      var weight = Math.sqrt(clamp01(lo / Math.max(hi, 1e-5)));
      var amp = amount * weight * 0.5;
      out[ch] = clamp01(center[ch] + (center[ch] - avg) * amp);
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* WebGl2VideoRenderer                                                 */
  /* ------------------------------------------------------------------ */

  /**
   * @param canvas  HTMLCanvasElement (or any object exposing
   *                getContext(type, attrs), width and height).
   * @param [options] { rotation, sharpness, hdrMode, brightness,
   *                    contrast, saturation, exposure }
   */
  function WebGl2VideoRenderer(canvas, options) {
    if (!canvas || typeof canvas.getContext !== "function") {
      throw new TypeError("WebGl2VideoRenderer requires a canvas with getContext()");
    }
    var opts = options || {};

    this.canvas = canvas;
    this._rotation = opts.rotation !== undefined ? normalizeRotation(opts.rotation) : 0;
    this._sharpness = clampRange(numOr(opts.sharpness, 0), 0, 1);
    this._hdrMode = opts.hdrMode !== undefined ? normalizeHdrMode(opts.hdrMode) : HdrMode.SDR;
    this._brightness = clampRange(numOr(opts.brightness, 0), -1, 1);
    this._contrast = clampRange(numOr(opts.contrast, 1), 0, 2);
    this._saturation = clampRange(numOr(opts.saturation, 1), 0, 2);
    this._exposure = clampRange(numOr(opts.exposure, 1), 0, 16);

    this._gl = null;
    this._ctx2d = null;
    this.backend = "none"; // "webgl2" | "canvas2d" | "none"
    this._program = null;
    this._vs = null;
    this._fs = null;
    this._vao = null;
    this._texture = null;
    this._uniforms = null;
    this._texelW = 1;
    this._texelH = 1;
    this._shaderError = null;

    this._destroyed = false;
    this._framesRendered = 0;
    this._renderMs = 0;
    this._renderMsTotal = 0;
    this._errors = 0;
    this._width = 0;
    this._height = 0;

    this._init();
  }

  WebGl2VideoRenderer.prototype._init = function () {
    var gl = null;
    try {
      gl = this.canvas.getContext("webgl2", {
        alpha: WEBGL2_CONTEXT_ATTRS.alpha,
        antialias: WEBGL2_CONTEXT_ATTRS.antialias,
        desynchronized: WEBGL2_CONTEXT_ATTRS.desynchronized,
        powerPreference: WEBGL2_CONTEXT_ATTRS.powerPreference,
      });
    } catch (err) {
      gl = null;
    }
    if (gl && this._initGl(gl)) {
      this.backend = "webgl2";
      return;
    }
    // Canvas2D fallback: headless/software environments must never fail.
    var ctx2d = null;
    try {
      ctx2d = this.canvas.getContext("2d", { alpha: false, desynchronized: true });
    } catch (err) {
      ctx2d = null;
    }
    if (ctx2d) {
      this._ctx2d = ctx2d;
      this.backend = "canvas2d";
    }
  };

  WebGl2VideoRenderer.prototype._initGl = function (gl) {
    try {
      var vs = this._compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
      if (!vs) return false;
      var fs = this._compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
      if (!fs) {
        gl.deleteShader(vs);
        return false;
      }
      var program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      var linked =
        typeof gl.getProgramParameter === "function"
          ? gl.getProgramParameter(program, gl.LINK_STATUS)
          : true;
      if (!linked) {
        this._shaderError =
          (typeof gl.getProgramInfoLog === "function" && gl.getProgramInfoLog(program)) ||
          "program link failed";
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        gl.deleteProgram(program);
        return false;
      }
      this._gl = gl;
      this._vs = vs;
      this._fs = fs;
      this._program = program;

      // Uniform locations.
      var names = [
        "u_rotation",
        "u_sharpness",
        "u_hdrMode",
        "u_brightness",
        "u_contrast",
        "u_saturation",
        "u_exposure",
        "u_texelSize",
        "u_texture",
      ];
      this._uniforms = {};
      for (var i = 0; i < names.length; i++) {
        this._uniforms[names[i]] =
          typeof gl.getUniformLocation === "function" ? gl.getUniformLocation(program, names[i]) : null;
      }

      // Texture: clamp + linear only (NPOT-safe, no mipmaps needed).
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (typeof gl.pixelStorei === "function" && gl.UNPACK_FLIP_Y_WEBGL !== undefined) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      }
      this._texture = tex;

      // Fullscreen quad: interleaved [x, y, u, v], 6 vertices.
      // UNPACK_FLIP_Y_WEBGL is false for zero-copy VideoFrame uploads, so
      // texture row 0 (top of image) sits at v=0 and row H-1 (bottom) at v=1;
      // map top NDC (+1) to v=0 and bottom NDC (-1) to v=1 so frames render
      // right-side up across all 0/90/180/270 degree rotations.
      var verts = new Float32Array([
        -1, -1, 0, 1,
         1, -1, 1, 1,
         1,  1, 1, 0,
        -1, -1, 0, 1,
         1,  1, 1, 0,
        -1,  1, 0, 0,
      ]);
      var vao = typeof gl.createVertexArray === "function" ? gl.createVertexArray() : null;
      if (vao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(vao);
      var buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
      var aPos = typeof gl.getAttribLocation === "function" ? gl.getAttribLocation(program, "a_pos") : 0;
      var aUv = typeof gl.getAttribLocation === "function" ? gl.getAttribLocation(program, "a_uv") : 1;
      if (aPos >= 0) {
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
      }
      if (aUv >= 0) {
        gl.enableVertexAttribArray(aUv);
        gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 16, 8);
      }
      this._vao = vao;
      this._buffer = buf;

      if (typeof gl.disable === "function" && gl.DEPTH_TEST !== undefined) gl.disable(gl.DEPTH_TEST);
      if (typeof gl.disable === "function" && gl.BLEND !== undefined) gl.disable(gl.BLEND);
      if (typeof gl.clearColor === "function") gl.clearColor(0, 0, 0, 1);
      this._applyViewport();
      this._uploadUniforms();
      if (vao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
      return true;
    } catch (err) {
      this._shaderError = String((err && err.message) || err);
      this._cleanupGlResources();
      this._gl = null;
      return false;
    }
  };

  WebGl2VideoRenderer.prototype._compileShader = function (gl, type, src) {
    var shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    var ok =
      typeof gl.getShaderParameter === "function" ? gl.getShaderParameter(shader, gl.COMPILE_STATUS) : true;
    if (!ok) {
      this._shaderError =
        (typeof gl.getShaderInfoLog === "function" && gl.getShaderInfoLog(shader)) ||
        "shader compilation failed";
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  };

  WebGl2VideoRenderer.prototype._cleanupGlResources = function () {
    var gl = this._gl;
    if (!gl) return;
    try {
      if (this._texture && gl.deleteTexture) gl.deleteTexture(this._texture);
      if (this._vao && gl.deleteVertexArray) gl.deleteVertexArray(this._vao);
      if (this._buffer && gl.deleteBuffer) gl.deleteBuffer(this._buffer);
      if (this._program && gl.deleteProgram) gl.deleteProgram(this._program);
      if (this._vs && gl.deleteShader) gl.deleteShader(this._vs);
      if (this._fs && gl.deleteShader) gl.deleteShader(this._fs);
    } catch (err) {
      /* best-effort cleanup */
    }
    this._texture = null;
    this._vao = null;
    this._buffer = null;
    this._program = null;
    this._vs = null;
    this._fs = null;
    this._uniforms = null;
  };

  WebGl2VideoRenderer.prototype._applyViewport = function () {
    var gl = this._gl;
    if (!gl || typeof gl.viewport !== "function") return;
    var w = this.canvas.width || 300;
    var h = this.canvas.height || 150;
    gl.viewport(0, 0, w, h);
  };

  WebGl2VideoRenderer.prototype._uploadUniforms = function () {
    var gl = this._gl;
    if (!gl || !this._program || !this._uniforms) return;
    gl.useProgram(this._program);
    var u = this._uniforms;
    if (u.u_hdrMode && gl.uniform1i) gl.uniform1i(u.u_hdrMode, this._hdrMode);
    if (u.u_rotation && gl.uniform1f) gl.uniform1f(u.u_rotation, this._rotation);
    if (u.u_sharpness && gl.uniform1f) gl.uniform1f(u.u_sharpness, this._sharpness);
    if (u.u_brightness && gl.uniform1f) gl.uniform1f(u.u_brightness, this._brightness);
    if (u.u_contrast && gl.uniform1f) gl.uniform1f(u.u_contrast, this._contrast);
    if (u.u_saturation && gl.uniform1f) gl.uniform1f(u.u_saturation, this._saturation);
    if (u.u_exposure && gl.uniform1f) gl.uniform1f(u.u_exposure, this._exposure);
    if (u.u_texelSize && gl.uniform2f) gl.uniform2f(u.u_texelSize, this._texelW, this._texelH);
  };

  /** Push current state to the GPU immediately (no-op on Canvas2D). */
  WebGl2VideoRenderer.prototype._pushUniforms = function () {
    if (this._destroyed || !this._gl) return;
    this._uploadUniforms();
  };

  WebGl2VideoRenderer.prototype._drawQuad = function () {
    var gl = this._gl;
    if (!gl) return;
    this._uploadUniforms();
    if (this._vao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(this._vao);
    if (typeof gl.clear === "function" && gl.COLOR_BUFFER_BIT !== undefined) gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    if (this._vao && typeof gl.bindVertexArray === "function") gl.bindVertexArray(null);
  };

  WebGl2VideoRenderer.prototype._drawCanvas2DVideoFrame = function (frame) {
    var ctx = this._ctx2d;
    var cw = this.canvas.width || 300;
    var ch = this.canvas.height || 150;
    var swapped = this._rotation === 90 || this._rotation === 270;
    var dw = swapped ? ch : cw;
    var dh = swapped ? cw : ch;
    ctx.save();
    ctx.translate(cw / 2, ch / 2);
    if (this._rotation !== 0) ctx.rotate((this._rotation * Math.PI) / 180);
    ctx.drawImage(frame, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  };

  /* ------------------------------ state ------------------------------ */

  WebGl2VideoRenderer.prototype.setRotation = function (degrees) {
    this._rotation = normalizeRotation(degrees);
    this._pushUniforms();
    return this._rotation;
  };

  WebGl2VideoRenderer.prototype.setSharpness = function (amount) {
    this._sharpness = clampRange(numOr(amount, 0), 0, 1);
    this._pushUniforms();
    return this._sharpness;
  };

  WebGl2VideoRenderer.prototype.setHdrMode = function (mode) {
    this._hdrMode = normalizeHdrMode(mode);
    this._pushUniforms();
    return this._hdrMode;
  };

  WebGl2VideoRenderer.prototype.setBrightness = function (value) {
    this._brightness = clampRange(numOr(value, 0), -1, 1);
    this._pushUniforms();
    return this._brightness;
  };

  WebGl2VideoRenderer.prototype.setContrast = function (value) {
    this._contrast = clampRange(numOr(value, 1), 0, 2);
    this._pushUniforms();
    return this._contrast;
  };

  WebGl2VideoRenderer.prototype.setSaturation = function (value) {
    this._saturation = clampRange(numOr(value, 1), 0, 2);
    this._pushUniforms();
    return this._saturation;
  };

  WebGl2VideoRenderer.prototype.setExposure = function (value) {
    this._exposure = clampRange(numOr(value, 1), 0, 16);
    this._pushUniforms();
    return this._exposure;
  };

  /** Batch setter; any subset of the keys may be present. */
  WebGl2VideoRenderer.prototype.setColorAdjustments = function (adj) {
    var a = adj || {};
    if (a.brightness !== undefined) this.setBrightness(a.brightness);
    if (a.contrast !== undefined) this.setContrast(a.contrast);
    if (a.saturation !== undefined) this.setSaturation(a.saturation);
    if (a.exposure !== undefined) this.setExposure(a.exposure);
    return this.getStats();
  };

  /* ------------------------------ drawing ---------------------------- */

  /**
   * Render a WebCodecs VideoFrame. Zero-copy on the WebGL2 path
   * (the frame itself is handed to texImage2D). Ownership stays with
   * the caller: this method never closes the frame.
   * Returns true when a frame was drawn.
   */
  WebGl2VideoRenderer.prototype.renderVideoFrame = function (frame) {
    if (this._destroyed || !frame || this.backend === "none") return false;
    var t0 = nowMs();
    var ok = false;
    try {
      if (this._gl) {
        var gl = this._gl;
        var w = frame.codedWidth || frame.displayWidth || frame.width || 0;
        var h = frame.codedHeight || frame.displayHeight || frame.height || 0;
        if (w > 0 && h > 0) {
          this._texelW = 1 / w;
          this._texelH = 1 / h;
        }
        gl.bindTexture(gl.TEXTURE_2D, this._texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        this._width = w;
        this._height = h;
        this._drawQuad();
        ok = true;
      } else if (this._ctx2d) {
        this._applyCanvas2DFilter();
        this._drawCanvas2DVideoFrame(frame);
        this._width = frame.codedWidth || frame.displayWidth || frame.width || this.canvas.width || 0;
        this._height = frame.codedHeight || frame.displayHeight || frame.height || this.canvas.height || 0;
        ok = true;
      }
    } catch (err) {
      this._errors++;
      // Last-resort 2D attempt when a GL upload throws mid-stream.
      if (this._ctx2d) {
        try {
          this._drawCanvas2DVideoFrame(frame);
          ok = true;
        } catch (err2) {
          ok = false;
        }
      }
    }
    this._renderMs = nowMs() - t0;
    if (ok) {
      this._framesRendered++;
      this._renderMsTotal += this._renderMs;
    }
    return ok;
  };

  /**
   * Render a tightly packed RGBA8 frame (TileDiff / raw capture).
   * `data` is a Uint8Array (or any byte array with >= w*h*4 entries);
   * a short buffer is a RangeError — silently padding would smear
   * stale pixels into the stream.
   */
  WebGl2VideoRenderer.prototype.renderRgba = function (data, width, height) {
    if (this._destroyed || this.backend === "none") return false;
    if (!data || typeof data.length !== "number") {
      throw new TypeError("renderRgba requires a Uint8Array-like RGBA buffer");
    }
    if (!(width > 0) || !(height > 0) || Math.floor(width) !== width || Math.floor(height) !== height) {
      throw new RangeError("renderRgba width/height must be positive integers, got: " + width + "x" + height);
    }
    var needed = width * height * 4;
    if (data.length < needed) {
      throw new RangeError(
        "renderRgba buffer too small: need >= " + needed + " bytes for " + width + "x" + height + ", got " + data.length
      );
    }
    var t0 = nowMs();
    var ok = false;
    try {
      if (this._gl) {
        var gl = this._gl;
        this._texelW = 1 / width;
        this._texelH = 1 / height;
        gl.bindTexture(gl.TEXTURE_2D, this._texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
        this._width = width;
        this._height = height;
        this._drawQuad();
        ok = true;
      } else if (this._ctx2d) {
        this._renderRgbaCanvas2D(data, width, height);
        this._width = width;
        this._height = height;
        ok = true;
      }
    } catch (err) {
      this._errors++;
      ok = false;
    }
    this._renderMs = nowMs() - t0;
    if (ok) {
      this._framesRendered++;
      this._renderMsTotal += this._renderMs;
    }
    return ok;
  };

  WebGl2VideoRenderer.prototype._renderRgbaCanvas2D = function (data, width, height) {
    var ctx = this._ctx2d;
    if (typeof ctx.createImageData === "function") {
      var img = ctx.createImageData(width, height);
      if (img && img.data && typeof img.data.set === "function") {
        img.data.set(data.subarray ? data.subarray(0, img.data.length) : data);
      }
      this._applyCanvas2DFilter();
      ctx.putImageData(img, 0, 0);
    } else {
      this._lastRgba = data;
    }
  };

  WebGl2VideoRenderer.prototype._applyCanvas2DFilter = function () {
    // Best-effort display-space hints on the fallback path; the full
    // CAS/HDR work only exists in GLSL. Never throws.
    try {
      var ctx = this._ctx2d;
      if (ctx && "filter" in ctx) {
        var parts = [];
        if (this._brightness !== 0) parts.push("brightness(" + (1 + this._brightness) + ")");
        if (this._contrast !== 1) parts.push("contrast(" + this._contrast + ")");
        if (this._saturation !== 1) parts.push("saturate(" + this._saturation + ")");
        ctx.filter = parts.length ? parts.join(" ") : "none";
      }
    } catch (err) {
      /* filter is optional polish */
    }
  };

  /** Resize the backing canvas (and GL viewport on the GPU path). */
  WebGl2VideoRenderer.prototype.resize = function (width, height) {
    if (!(width > 0) || !(height > 0)) {
      throw new RangeError("resize requires positive dimensions, got: " + width + "x" + height);
    }
    this.canvas.width = Math.floor(width);
    this.canvas.height = Math.floor(height);
    if (this._gl) this._applyViewport();
    return { width: this.canvas.width, height: this.canvas.height };
  };

  WebGl2VideoRenderer.prototype.clear = function () {
    if (this._destroyed) return false;
    try {
      if (this._gl) {
        var gl = this._gl;
        gl.clearColor(0, 0, 0, 1);
        if (typeof gl.clear === "function") gl.clear(gl.COLOR_BUFFER_BIT);
        return true;
      }
      if (this._ctx2d && typeof this._ctx2d.clearRect === "function") {
        this._ctx2d.clearRect(0, 0, this.canvas.width || 300, this.canvas.height || 150);
        return true;
      }
    } catch (err) {
      this._errors++;
    }
    return false;
  };

  WebGl2VideoRenderer.prototype.getStats = function () {
    return {
      backend: this.backend,
      available: this.backend !== "none" && !this._destroyed,
      destroyed: this._destroyed,
      framesRendered: this._framesRendered,
      renderMs: this._renderMs,
      avgRenderMs: this._framesRendered > 0 ? this._renderMsTotal / this._framesRendered : 0,
      errors: this._errors,
      rotation: this._rotation,
      sharpness: this._sharpness,
      hdrMode: this._hdrMode,
      hdrModeName: HDR_MODE_NAMES[this._hdrMode],
      brightness: this._brightness,
      contrast: this._contrast,
      saturation: this._saturation,
      exposure: this._exposure,
      width: this._width,
      height: this._height,
      shaderError: this._shaderError,
    };
  };

  /**
   * Free every GPU resource (texture, VAO, buffer, program, shaders)
   * and lose the GL context when supported. Idempotent; renders are
   * inert no-ops afterwards.
   */
  WebGl2VideoRenderer.prototype.destroy = function () {
    if (this._destroyed) return;
    this._destroyed = true;
    var gl = this._gl;
    if (gl) {
      this._cleanupGlResources();
      try {
        if (typeof gl.getExtension === "function") {
          var ext = gl.getExtension("WEBGL_lose_context");
          if (ext && typeof ext.loseContext === "function") ext.loseContext();
        }
      } catch (err) {
        /* context loss is best-effort */
      }
      this._gl = null;
      this.backend = "none";
    }
    if (this._ctx2d) {
      try {
        if (typeof this._ctx2d.clearRect === "function") {
          this._ctx2d.clearRect(0, 0, this.canvas.width || 300, this.canvas.height || 150);
        }
      } catch (err) {
        /* ignore */
      }
      this._ctx2d = null;
    }
  };

  /* ------------------------------------------------------------------ */
  /* Exports (UMD)                                                       */
  /* ------------------------------------------------------------------ */

  var api = {
    HdrMode: HdrMode,
    WEBGL2_CONTEXT_ATTRS: WEBGL2_CONTEXT_ATTRS,
    VERTEX_SHADER_SRC: VERTEX_SHADER_SRC,
    FRAGMENT_SHADER_SRC: FRAGMENT_SHADER_SRC,
    normalizeRotation: normalizeRotation,
    normalizeHdrMode: normalizeHdrMode,
    hdrModeName: hdrModeName,
    pqEotfToNits: pqEotfToNits,
    pqToLinear: pqToLinear,
    hlgToLinear: hlgToLinear,
    acesFilmic: acesFilmic,
    acesFilmicVec3: acesFilmicVec3,
    casSharpenColor: casSharpenColor,
    WebGl2VideoRenderer: WebGl2VideoRenderer,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.YoYoWebGl2V10 = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
