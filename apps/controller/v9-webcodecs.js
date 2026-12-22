/* YoYoRemote controller — v9 Zero-Build Browser HW WebCodecs Decoder
 * (H.264 / H.265-HEVC / AV1, 10-bit HDR & 4:4:4).
 *
 * Zero bundler — classic <script> UMD: exposes `window.YoYoWebCodecsV9`
 * and, when present, `module.exports` (CJS). No import/export syntax, so
 * the file parses cleanly as a classic script, under Node `vm`, and when
 * required from CommonJS. Do NOT add ESM syntax here.
 *
 * Built per .re/evidence/v9/02-hw-codecs-hdr.md §4.3:
 *   - Capability sweep via `VideoDecoder.isConfigSupported` with
 *     `hardwareAcceleration: "prefer-hardware"` over the exact codec
 *     strings UU-class clients negotiate (AV1 8/10-bit, HEVC Main/Main10,
 *     H.264 High / Constrained Baseline / High-4:4:4-Predictive). The
 *     structured report feeds `media.codec.offer` (see
 *     `buildCodecOfferEntries` / `codecOfferFromReport`).
 *   - `WebCodecsPipeline` manages one `VideoDecoder` across YRM1 frame
 *     types 4 (H.264), 9 (H.265) and 10 (AV1), enforces keyframe-first
 *     gating after every configure/reset, renders `VideoFrame`s to
 *     Canvas2D (`drawImage`) or a WebGL2 texture upload, and ALWAYS
 *     calls `frame.close()` (zero GPU-memory leaks).
 *   - HDR: `media.hdr.config` (transfer pq_hdr10/hlg/sdr + bt2020/bt709
 *     primaries) maps to WebCodecs `colorSpace`; PQ/HLG frames are
 *     tonemapped to SDR via CSS/ctx filter hints because browsers
 *     composite canvas output to SDR (never claim native HDR from a
 *     plain canvas/`drawImage`).
 *   - Recovery: decode errors, decoder error callbacks and sequence
 *     gaps emit `onNeedKeyframe` (PLI) — throttled to >=500 ms apart,
 *     mirroring the v8 RtxPacketRing PLI policy — and re-arm
 *     keyframe-first gating.
 *   - Live telemetry: `decodeMs`, `renderMs`, `decodedFrames`,
 *     `droppedFrames` (also via `getStats()`), sized for the v9
 *     `media.g2g.sample` decode/render legs.
 *
 * Graceful degradation: without WebCodecs every entry point is a safe
 * no-op (`available === false`), so headless/DOM-only hosts never throw.
 */
(function (root) {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Constants                                                          */
  /* ------------------------------------------------------------------ */

  /** YRM1 frame types carrying one video access unit. */
  var FrameType = {
    VIDEO_H264: 4,
    VIDEO_H265: 9,
    VIDEO_AV1: 10,
  };

  /** YRM1 frame flag marking a keyframe access unit (bit 0). */
  var FrameFlags = {
    KEYFRAME: 1 << 0,
    LOW_LATENCY: 1 << 1,
  };

  var FRAME_TYPE_TO_CODEC = { 4: "h264", 9: "h265", 10: "av1" };
  var CODEC_TO_FRAME_TYPE = { h264: 4, h265: 9, av1: 10 };

  /** Fallback WebCodecs codec string when a caller names only the codec. */
  var DEFAULT_CODEC_STRING = {
    h264: "avc1.42E01E",
    h265: "hvc1.1.6.L120.90",
    av1: "av01.0.08M.08",
  };

  /**
   * The capability-sweep matrix (brief-fixed). `profile` is the human
   * label; `chroma`/`bitDepth` describe the coded format the string
   * selects. Note `avc1.F40032` is High 4:4:4 Predictive (profile_idc
   * 244) — the only 4:4:4 row; H.264 444/10-bit must never be fabricated
   * from a 4:2:0 string (evidence G2).
   */
  var WEBCODECS_PROBE_CANDIDATES = [
    { codecString: "av01.0.08M.08", codec: "av1", chroma: 420, bitDepth: 8, profile: "Main", label: "AV1 Main 8-bit 4:2:0" },
    { codecString: "av01.0.08M.10", codec: "av1", chroma: 420, bitDepth: 10, profile: "Main10", label: "AV1 Main 10-bit 4:2:0 (HDR10)" },
    { codecString: "hvc1.1.6.L120.90", codec: "h265", chroma: 420, bitDepth: 8, profile: "Main", label: "HEVC Main 8-bit 4:2:0" },
    { codecString: "hvc1.2.4.L123.B0", codec: "h265", chroma: 420, bitDepth: 10, profile: "Main10", label: "HEVC Main10 10-bit 4:2:0 (HDR10)" },
    { codecString: "avc1.640032", codec: "h264", chroma: 420, bitDepth: 8, profile: "High", label: "H.264 High 4:2:0" },
    { codecString: "avc1.42E01E", codec: "h264", chroma: 420, bitDepth: 8, profile: "Constrained Baseline", label: "H.264 Constrained Baseline 4:2:0" },
    { codecString: "avc1.F40032", codec: "h264", chroma: 444, bitDepth: 8, profile: "High 4:4:4 Predictive", label: "H.264 High 4:4:4 Predictive" },
  ];

  var PROBE_CODEC_STRINGS = WEBCODECS_PROBE_CANDIDATES.map(function (c) {
    return c.codecString;
  });

  /** CSS filter hint used to tonemap PQ/HLG frames down to SDR canvas. */
  var TONEMAP_CSS_FILTER = "brightness(0.85) contrast(1.05) saturate(1.10)";

  /** Minimum interval between PLI (onNeedKeyframe) emissions, ms. */
  var DEFAULT_PLI_MIN_INTERVAL_MS = 500;

  /** CSS class toggled on document.documentElement when Android SurfaceView renders behind WebView. */
  var NATIVE_SURFACE_CLASS = "yoyo-native-surface-active";

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                      */
  /* ------------------------------------------------------------------ */

  function lookupCtor(name) {
    try {
      if (typeof globalThis !== "undefined" && globalThis[name]) return globalThis[name];
    } catch (e) { /* non-browser sandbox */ }
    try {
      if (root && root[name]) return root[name];
    } catch (e) { /* detached root */ }
    return null;
  }

  function defaultNow() {
    if (typeof performance !== "undefined" && performance && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  function errMessage(err) {
    return String(err && err.message ? err.message : err);
  }

  function safeCall(fn, arg1, arg2) {
    if (typeof fn !== "function") return;
    try {
      fn(arg1, arg2);
    } catch (e) { /* consumer bugs must not break decoding */ }
  }

  /**
   * Detect Capacitor's native YoYoNativeMedia plugin at runtime.
   * Returns the plugin object when running inside the Android APK (or when
   * explicitly injected for tests), and null on desktop web with zero errors.
   */
  function detectCapacitorNativeMedia(explicitPlugin) {
    if (explicitPlugin && typeof explicitPlugin === "object") {
      if (typeof explicitPlugin.configure === "function" && typeof explicitPlugin.decodeFrame === "function") {
        return explicitPlugin;
      }
      return null;
    }
    try {
      var cap = lookupCtor("Capacitor");
      if (!cap || typeof cap !== "object") return null;
      if (typeof cap.isNativePlatform === "function" && !cap.isNativePlatform()) return null;
      var plugins = cap.Plugins;
      var plugin = plugins && plugins.YoYoNativeMedia ? plugins.YoYoNativeMedia : null;
      if (plugin && typeof plugin.configure === "function" && typeof plugin.decodeFrame === "function") {
        return plugin;
      }
    } catch (e) { /* non-Capacitor browser */ }
    return null;
  }

  var B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var B64_CODES = new Uint8Array(64);
  for (var _b64Idx = 0; _b64Idx < 64; _b64Idx++) {
    B64_CODES[_b64Idx] = B64_CHARS.charCodeAt(_b64Idx);
  }
  /** 3-byte-aligned chunk size for String.fromCharCode.apply + btoa (32766 = 10922 * 3). */
  var B64_BTOA_CHUNK_BYTES = 32766;
  /** 3-byte-aligned chunk size for pure-JS fallback (24576 bytes -> 32768 base64 chars). */
  var B64_PURE_CHUNK_BYTES = 24576;

  /** Fast chunked pure-JS Uint8Array -> base64 encoder (fallback when btoa is unavailable). */
  function uint8ToBase64PureJs(bytes) {
    var u8 = toUint8(bytes);
    if (!u8 || u8.length === 0) return "";
    var len = u8.length;
    var parts = [];
    for (var offset = 0; offset < len; offset += B64_PURE_CHUNK_BYTES) {
      var end = offset + B64_PURE_CHUNK_BYTES;
      if (end > len) end = len;
      var chunkLen = end - offset;
      var outLen = Math.ceil(chunkLen / 3) * 4;
      var codes = new Uint8Array(outLen);
      var o = 0;
      for (var i = offset; i < end; i += 3) {
        var b0 = u8[i];
        var has1 = i + 1 < end;
        var has2 = i + 2 < end;
        var b1 = has1 ? u8[i + 1] : 0;
        var b2 = has2 ? u8[i + 2] : 0;
        var triplet = (b0 << 16) | (b1 << 8) | b2;
        codes[o++] = B64_CODES[(triplet >> 18) & 0x3f];
        codes[o++] = B64_CODES[(triplet >> 12) & 0x3f];
        codes[o++] = has1 ? B64_CODES[(triplet >> 6) & 0x3f] : 61;
        codes[o++] = has2 ? B64_CODES[triplet & 0x3f] : 61;
      }
      parts.push(String.fromCharCode.apply(null, codes));
    }
    return parts.join("");
  }

  /**
   * Uint8Array -> base64 encoder: uses chunked String.fromCharCode + btoa
   * in browser/WebView environments, falling back to chunked pure-JS when
   * btoa is unavailable.
   */
  function uint8ToBase64(bytes) {
    var u8 = toUint8(bytes);
    if (!u8 || u8.length === 0) return "";
    var btoaFn = lookupCtor("btoa");
    if (typeof btoaFn === "function") {
      var len = u8.length;
      if (len <= B64_BTOA_CHUNK_BYTES) {
        return btoaFn(String.fromCharCode.apply(null, u8));
      }
      var parts = [];
      for (var i = 0; i < len; i += B64_BTOA_CHUNK_BYTES) {
        var end = i + B64_BTOA_CHUNK_BYTES;
        if (end > len) end = len;
        parts.push(btoaFn(String.fromCharCode.apply(null, u8.subarray(i, end))));
      }
      return parts.join("");
    }
    return uint8ToBase64PureJs(u8);
  }

  /** Codec family ("h264" | "h265" | "av1" | "vp9" | "vp8" | null) from a codec string. */
  function codecNameFromCodecString(codecString) {
    if (typeof codecString !== "string") return null;
    var s = codecString.toLowerCase();
    if (s.indexOf("avc1") === 0 || s.indexOf("avc3") === 0) return "h264";
    if (s.indexOf("hvc1") === 0 || s.indexOf("hev1") === 0) return "h265";
    if (s.indexOf("av01") === 0) return "av1";
    if (s.indexOf("vp09") === 0) return "vp9";
    if (s.indexOf("vp08") === 0) return "vp8";
    return null;
  }

  /**
   * Normalize a codec family name ("h264" | "h265" | "av1") from short names,
   * aliases ("hevc", "avc"), or RFC 6381 codec strings.
   */
  function normalizeCodecFamily(codec, codecString) {
    if (typeof codec === "string") {
      var low = codec.trim().toLowerCase();
      if (low === "h264" || low === "avc") return "h264";
      if (low === "h265" || low === "hevc") return "h265";
      if (low === "av1") return "av1";
      var fromCodec = codecNameFromCodecString(codec);
      if (fromCodec && Object.prototype.hasOwnProperty.call(DEFAULT_CODEC_STRING, fromCodec)) return fromCodec;
    }
    if (typeof codecString === "string") {
      var fromString = codecNameFromCodecString(codecString);
      if (fromString && Object.prototype.hasOwnProperty.call(DEFAULT_CODEC_STRING, fromString)) return fromString;
    }
    return null;
  }

  /**
   * Profile-aware RFC 6381 codec string resolver mapping codec family,
   * `bitDepthMinus8` (or `bitDepth`), and `chromaSampling` (or `chroma`)
   * to the matching WebCodecs codec string instead of always falling back
   * to 8-bit 4:2:0 defaults.
   *
   * Accepts either an options object `{ codec, codecString?, bitDepthMinus8?,
   * bitDepth?, chromaSampling?, chroma?, hdr? }` or `(codec, opts)`.
   */
  function resolveCodecStringForProfile(input, extraOpts) {
    var opts =
      typeof input === "string"
        ? Object.assign({ codec: input }, extraOpts || {})
        : (input && typeof input === "object" ? input : {});
    if (typeof opts.codecString === "string" && opts.codecString) return opts.codecString;
    if (typeof opts.codec === "string" && opts.codec.indexOf(".") !== -1) return opts.codec;

    var family = normalizeCodecFamily(opts.codec, opts.codecString);
    if (!family) return null;

    var rawChroma = opts.chromaSampling !== undefined ? opts.chromaSampling : opts.chroma;
    var chromaStr = rawChroma !== undefined && rawChroma !== null ? String(rawChroma).replace(/:/g, "").trim() : "420";
    var chroma = chromaStr === "444" ? "444" : chromaStr === "422" ? "422" : "420";

    var bitDepth = 8;
    if (typeof opts.bitDepthMinus8 === "number" && isFinite(opts.bitDepthMinus8)) {
      bitDepth = 8 + Math.max(0, Math.floor(opts.bitDepthMinus8));
    } else if (typeof opts.bitDepth === "number" && isFinite(opts.bitDepth)) {
      bitDepth = Math.max(8, Math.floor(opts.bitDepth));
    } else if (opts.hdr === true && (family === "h265" || family === "av1")) {
      bitDepth = 10;
    }

    if (family === "h264") {
      if (chroma === "444") return "avc1.F40032"; // High 4:4:4 Predictive (profile_idc 244)
      if (bitDepth >= 10) return "avc1.6E0032";   // High 10 (profile_idc 110)
      return DEFAULT_CODEC_STRING.h264;           // Constrained Baseline 8-bit 4:2:0
    }

    if (family === "h265") {
      if (chroma === "444") {
        // HEVC Format Range Extensions (RExt, profile_idc = 4, compat = 0x10, Level 4.1)
        return bitDepth >= 10 ? "hvc1.4.10.L123.9C" : "hvc1.4.10.L123.9E";
      }
      if (bitDepth >= 10) return "hvc1.2.4.L123.B0"; // HEVC Main 10 (10-bit 4:2:0)
      return DEFAULT_CODEC_STRING.h265;              // HEVC Main (8-bit 4:2:0)
    }

    if (family === "av1") {
      if (bitDepth >= 12) return "av01.2.08M.12"; // AV1 Professional 12-bit
      if (chroma === "444") {
        return bitDepth >= 10 ? "av01.1.08M.10" : "av01.1.08M.08"; // AV1 High 4:4:4
      }
      if (bitDepth >= 10) return "av01.0.08M.10"; // AV1 Main 10-bit 4:2:0
      return DEFAULT_CODEC_STRING.av1;            // AV1 Main 8-bit 4:2:0
    }

    return DEFAULT_CODEC_STRING[family] || null;
  }

  /** YRM1 frame type (4/9/10) for a codec name, or null when unsupported. */
  function frameTypeForCodec(codec) {
    return Object.prototype.hasOwnProperty.call(CODEC_TO_FRAME_TYPE, codec)
      ? CODEC_TO_FRAME_TYPE[codec]
      : null;
  }

  /** Codec name ("h264" | "h265" | "av1") for a YRM1 frame type, or null. */
  function codecForFrameType(type) {
    return Object.prototype.hasOwnProperty.call(FRAME_TYPE_TO_CODEC, type)
      ? FRAME_TYPE_TO_CODEC[type]
      : null;
  }

  function toUint8(bytes) {
    if (!bytes) return null;
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return null;
  }

  /**
   * Annex-B -> NAL unit views (3- or 4-byte start codes), no copy.
   * Mirrors decoder.js `splitAnnexB`.
   */
  function splitAnnexB(bytes) {
    var nals = [];
    var len = bytes.length;
    var i = 0;
    var start = -1;
    while (i + 2 < len) {
      var isThree = bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1;
      var isFour =
        !isThree && bytes[i] === 0 && bytes[i + 1] === 0 && i + 3 < len && bytes[i + 2] === 0 && bytes[i + 3] === 1;
      if (isThree || isFour) {
        if (start >= 0) nals.push(bytes.subarray(start, i));
        start = i + (isFour ? 4 : 3);
        i = start;
        continue;
      }
      i++;
    }
    if (start >= 0 && start < len) nals.push(bytes.subarray(start));
    return nals;
  }

  /**
   * Payload sniff: does this access unit carry a keyframe?
   *   h264 — IDR slice NAL (type 5)
   *   h265 — IDR_W_RADL (19) / IDR_NOLP (20) / CRA (21); type is bits 1..6
   *          of the first NAL header byte
   *   av1  — sequence-header OBU (type 1) present in the temporal unit
   * Used as a fallback when the YRM1 KEYFRAME flag is absent; never
   * overrides an explicit non-key flag the caller set deliberately on a
   * delta-classified frame type... callers combine flag-OR-sniff.
   */
  function isKeyFramePayload(codec, payload) {
    var bytes = toUint8(payload);
    if (!bytes || bytes.length === 0) return false;
    var i;
    if (codec === "h264") {
      var nals = splitAnnexB(bytes);
      for (i = 0; i < nals.length; i++) {
        if ((nals[i][0] & 0x1f) === 5) return true;
      }
      return false;
    }
    if (codec === "h265") {
      var units = splitAnnexB(bytes);
      for (i = 0; i < units.length; i++) {
        var t = (units[i][0] >> 1) & 0x3f;
        if (t === 19 || t === 20 || t === 21) return true;
      }
      return false;
    }
    if (codec === "av1") {
      var off = 0;
      while (off < bytes.length) {
        var header = bytes[off++];
        var obuType = (header >> 3) & 0x0f;
        if (obuType === 1) return true; // sequence header
        if ((header >> 2) & 0x1) off++; // extension header byte
        if (!((header >> 1) & 0x1)) break; // no size field: cannot walk further
        var size = 0;
        var shift = 0;
        var terminated = false;
        while (off < bytes.length && shift < 56) {
          var b = bytes[off++];
          size += (b & 0x7f) * Math.pow(2, shift);
          shift += 7;
          if (!(b & 0x80)) {
            terminated = true;
            break;
          }
        }
        if (!terminated) break;
        off += size;
      }
      return false;
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* HDR: media.hdr.config -> WebCodecs colorSpace + tonemap hints      */
  /* ------------------------------------------------------------------ */

  /**
   * Normalize a `media.hdr.config` payload
   *   { enabled, transfer: "sdr"|"pq_hdr10"|"hlg",
   *     colorPrimaries: "bt709"|"bt2020", maxCll?, maxFall?,
   *     tonemapFallback? }
   * into a WebCodecs `colorSpace` plus tonemap guidance. Browsers
   * composite Canvas2D/video output to SDR, so PQ/HLG content must be
   * tonemapped (CSS/ctx filter hint) unless the host negotiated SDR —
   * this helper never labels a plain canvas path as native HDR.
   *
   * Returns { enabled, transfer, primaries, isHdr, tonemap, cssFilter,
   *           colorSpace: {primaries, transfer, matrix, fullRange},
   *           maxCll, maxFall, reason }.
   */
  function describeHdr(input) {
    var cfg = input || {};
    var rawTransfer = typeof cfg.transfer === "string" ? cfg.transfer.toLowerCase() : "sdr";
    var transfer;
    var isHdr = false;
    if (rawTransfer === "pq_hdr10" || rawTransfer === "pq" || rawTransfer === "hdr10") {
      transfer = "pq";
      isHdr = true;
    } else if (rawTransfer === "hlg") {
      transfer = "hlg";
      isHdr = true;
    } else {
      transfer = "bt709";
    }
    var rawPrimaries =
      typeof cfg.colorPrimaries === "string"
        ? cfg.colorPrimaries.toLowerCase()
        : typeof cfg.primaries === "string"
          ? cfg.primaries.toLowerCase()
          : typeof cfg.colorEncoding === "string"
            ? cfg.colorEncoding.toLowerCase()
            : "bt709";
    var primaries = rawPrimaries.indexOf("bt2020") === 0 ? "bt2020" : "bt709";
    var fullRange = cfg.fullRange === true;
    if (primaries === "bt2020" && !isHdr) {
      // Wide-gamut primaries without an HDR transfer still arrive as
      // PQ-sourced BT.2020 in practice; keep the transfer honest but
      // do not invent HDR where the sender declared SDR.
      transfer = "bt709";
    }
    var enabled = cfg.enabled !== false && (isHdr || cfg.enabled === true);
    var tonemap = isHdr && cfg.tonemapFallback !== false;
    return {
      enabled: enabled,
      transfer: transfer,
      primaries: primaries,
      colorPrimaries: primaries,
      fullRange: fullRange,
      isHdr: isHdr,
      tonemap: tonemap,
      cssFilter: tonemap ? TONEMAP_CSS_FILTER : "",
      colorSpace: {
        primaries: primaries,
        transfer: transfer,
        matrix: primaries === "bt2020" ? "bt2020-ncl" : "bt709",
        fullRange: fullRange,
      },
      maxCll: typeof cfg.maxCll === "number" ? cfg.maxCll : null,
      maxFall: typeof cfg.maxFall === "number" ? cfg.maxFall : null,
      reason: !isHdr
        ? (cfg.enabled === false ? "hdr-disabled" : "sdr")
        : tonemap
          ? "hdr-tonemap-to-sdr"
          : "hdr-no-tonemap-fallback",
    };
  }

  /** WebCodecs `colorSpace` for a `media.hdr.config` payload. */
  function colorSpaceForHdrConfig(input) {
    return describeHdr(input).colorSpace;
  }

  /* ------------------------------------------------------------------ */
  /* Capability probe (feeds media.codec.offer)                         */
  /* ------------------------------------------------------------------ */

  /**
   * Sweep `VideoDecoderCtor.isConfigSupported` for every candidate in
   * WEBCODECS_PROBE_CANDIDATES using
   * `{ hardwareAcceleration: "prefer-hardware", codedWidth, codedHeight }`
   * (plus `colorSpace` when supplied via opts). Sequential awaits keep
   * ordering deterministic; a throwing/rejecting probe marks only that
   * row unsupported.
   *
   * @param {Function} [VideoDecoderCtor] constructor (or object exposing
   *   static `isConfigSupported`). `undefined` -> global `VideoDecoder`;
   *   explicit `null` -> treated as absent.
   * @param {Object} [opts] { width=1920, height=1080,
   *   hardwareAcceleration="prefer-hardware", colorSpace?,
   *   candidates?=WEBCODECS_PROBE_CANDIDATES }
   * @returns {Promise<Object>} capability report:
   *   { available, checkedAt, width, height, hardwareAcceleration,
   *     codecs: [{codecString, codec, chroma, bitDepth, profile, label,
   *               supported, hardwareAcceleration?, error?}],
   *     codecStrings: [supported strings in sweep order],
   *     supportedByCodec: {av1:[...], h265:[...], h264:[...]},
   *     offerCodecs: [{codec, profile}] best-per-codec for
   *       media.codec.offer, prefer: "av1"|"h265"|"h264"|null }
   */
  async function probeWebCodecsSupport(VideoDecoderCtor, opts) {
    var options = opts || {};
    var width = options.width > 0 ? Math.floor(options.width) : 1920;
    var height = options.height > 0 ? Math.floor(options.height) : 1080;
    var hw = typeof options.hardwareAcceleration === "string" ? options.hardwareAcceleration : "prefer-hardware";
    var candidates = Array.isArray(options.candidates) && options.candidates.length > 0
      ? options.candidates
      : WEBCODECS_PROBE_CANDIDATES;
    var Ctor = VideoDecoderCtor === undefined ? lookupCtor("VideoDecoder") : VideoDecoderCtor;
    var hasIsConfigSupported = !!Ctor && typeof Ctor.isConfigSupported === "function";

    var codecs = [];
    for (var i = 0; i < candidates.length; i++) {
      var cand = candidates[i];
      var entry = {
        codecString: cand.codecString,
        codec: cand.codec || codecNameFromCodecString(cand.codecString),
        chroma: typeof cand.chroma === "number" ? cand.chroma : 420,
        bitDepth: typeof cand.bitDepth === "number" ? cand.bitDepth : 8,
        profile: cand.profile || cand.codecString,
        label: cand.label || cand.codecString,
        supported: false,
      };
      if (hasIsConfigSupported) {
        var cfg = {
          codec: cand.codecString,
          codedWidth: width,
          codedHeight: height,
          hardwareAcceleration: hw,
        };
        if (options.colorSpace) cfg.colorSpace = options.colorSpace;
        try {
          var result = await Ctor.isConfigSupported(cfg);
          if (typeof result === "boolean") {
            entry.supported = result;
          } else if (result && typeof result === "object") {
            entry.supported = result.supported === true;
            var rc = result.config;
            if (rc && typeof rc.hardwareAcceleration === "string") {
              entry.hardwareAcceleration = rc.hardwareAcceleration;
            }
          }
          if (entry.supported && !entry.hardwareAcceleration) entry.hardwareAcceleration = hw;
        } catch (err) {
          entry.supported = false;
          entry.error = errMessage(err);
        }
      }
      codecs.push(entry);
    }

    var codecStrings = [];
    var supportedByCodec = { av1: [], h265: [], h264: [] };
    var offerCodecs = [];
    var seenCodec = {};
    for (var j = 0; j < codecs.length; j++) {
      var e = codecs[j];
      if (!e.supported) continue;
      codecStrings.push(e.codecString);
      if (!Object.prototype.hasOwnProperty.call(supportedByCodec, e.codec)) supportedByCodec[e.codec] = [];
      supportedByCodec[e.codec].push(e.codecString);
      if (!seenCodec[e.codec]) {
        seenCodec[e.codec] = true;
        offerCodecs.push({ codec: e.codec, profile: e.codecString });
      }
    }
    var prefer = null;
    var prefOrder = ["av1", "h265", "h264"];
    for (var k = 0; k < prefOrder.length; k++) {
      if (seenCodec[prefOrder[k]]) {
        prefer = prefOrder[k];
        break;
      }
    }

    return {
      available: hasIsConfigSupported,
      checkedAt: Date.now(),
      width: width,
      height: height,
      hardwareAcceleration: hw,
      codecs: codecs,
      codecStrings: codecStrings,
      supportedByCodec: supportedByCodec,
      offerCodecs: offerCodecs,
      prefer: prefer,
      error: hasIsConfigSupported ? null : "VideoDecoder.isConfigSupported unavailable",
    };
  }

  /**
   * `media.codec.offer` codec entries ({codec, profile}) from a probe
   * report — supported rows only, best (first swept) string per codec.
   * Empty array when WebCodecs is unavailable or nothing is supported.
   */
  function buildCodecOfferEntries(report) {
    if (!report || !Array.isArray(report.offerCodecs)) return [];
    var out = [];
    for (var i = 0; i < report.offerCodecs.length; i++) {
      var e = report.offerCodecs[i];
      if (e && typeof e.codec === "string" && typeof e.profile === "string") {
        out.push({ codec: e.codec, profile: e.profile });
      }
    }
    return out;
  }

  /**
   * Full `media.codec.offer` control message skeleton from a report:
   * { v:1, type:"media.codec.offer", roomId, codecs, prefer?, fec:false }.
   * Additive to the v8 shape; callers must not send when `codecs` is empty.
   */
  function codecOfferFromReport(report, roomId) {
    var entries = buildCodecOfferEntries(report);
    var msg = {
      v: 1,
      type: "media.codec.offer",
      roomId: typeof roomId === "string" ? roomId : "",
      codecs: entries,
      fec: false,
    };
    if (report && typeof report.prefer === "string" && entries.some(function (e) { return e.codec === report.prefer; })) {
      msg.prefer = report.prefer;
    }
    return msg;
  }

  /* ------------------------------------------------------------------ */
  /* WebCodecsPipeline                                                  */
  /* ------------------------------------------------------------------ */

  /**
   * Hardware-decoder pipeline for one video stream.
   *
   * opts:
   *   canvas          HTMLCanvasElement (or mock) to draw into; sized to
   *                   the decoded frame when the canvas has no size.
   *   ctx             Canvas2D context override (else canvas.getContext).
   *   gl              WebGL2 context override: when supplied, frames are
   *                   uploaded via texImage2D (zero-copy VideoFrame path)
   *                   instead of Canvas2D drawImage.
   *   onNeedKeyframe  fn(reason, {seq, codec, error?}) — emit PLI/FIR.
   *   onFrame         fn({decodedFrames, decodeMs, renderMs, width, height})
   *   onError         fn(error, stage)
   *   onStatus        fn(statusString)
   *   onGlFrame       fn(frame) called before frame.close() on gl path.
   *   VideoDecoder / EncodedVideoChunk   ctor overrides (tests/headless);
   *                   explicit null forces unavailable.
   *   hardwareAcceleration  default "prefer-hardware"
   *   codec/codecString/width/height     pending config for lazy
   *                   auto-configure on first keyframe.
   *   config          full configure() argument, applied immediately.
   *   hdr             media.hdr.config payload, applied immediately.
   *   pliMinIntervalMs / now   PLI throttle + clock injection (tests).
   *
   * Lifecycle: configure() -> feed keyframe-first decode() stream ->
   * reset() (re-arms keyframe gating) -> destroy().
   */
  function WebCodecsPipeline(opts) {
    var options = opts || {};
    this._canvas = options.canvas || null;
    this._document = options.document || null;
    this._ctx = options.ctx || null;
    if (!this._ctx && this._canvas && typeof this._canvas.getContext === "function") {
      try {
        this._ctx = this._canvas.getContext("2d", { alpha: false });
      } catch (e) {
        this._ctx = null;
      }
    }
    this._gl = options.gl || null;
    this.onNeedKeyframe = typeof options.onNeedKeyframe === "function" ? options.onNeedKeyframe : null;
    this.onFrame = typeof options.onFrame === "function" ? options.onFrame : null;
    this.onError = typeof options.onError === "function" ? options.onError : null;
    this.onStatus = typeof options.onStatus === "function" ? options.onStatus : null;
    this.onGlFrame = typeof options.onGlFrame === "function" ? options.onGlFrame : null;

    this._VideoDecoderCtor =
      "VideoDecoder" in options ? options.VideoDecoder : lookupCtor("VideoDecoder");
    this._EncodedVideoChunkCtor =
      "EncodedVideoChunk" in options ? options.EncodedVideoChunk : lookupCtor("EncodedVideoChunk");
    this._nativeMedia =
      "nativeMedia" in options
        ? (options.nativeMedia ? detectCapacitorNativeMedia(options.nativeMedia) : null)
        : detectCapacitorNativeMedia(null);
    this._nativeConfigured = false;
    this._nativeListeners = [];
    this._hardwareAcceleration =
      typeof options.hardwareAcceleration === "string" ? options.hardwareAcceleration : "prefer-hardware";
    this._now = typeof options.now === "function" ? options.now : defaultNow;
    this._pliMinIntervalMs =
      typeof options.pliMinIntervalMs === "number" && options.pliMinIntervalMs >= 0
        ? options.pliMinIntervalMs
        : DEFAULT_PLI_MIN_INTERVAL_MS;
    this._lastPliAt = null;

    this._decoder = null;
    this._destroyed = false;
    this._config = null; // last applied decoder config (normalized)
    this._pendingConfig = null; // lazy config from opts
    this._codec = null; // "h264" | "h265" | "av1"
    this._codecString = null;
    this._width = 0;
    this._height = 0;
    this._awaitingKeyframe = true;
    this._lastSeq = -1;
    this._submitTimes = [];
    this._hdrInfo = null;

    // Live telemetry (brief-named fields, mirrored by getStats()).
    this.decodeMs = 0;
    this.renderMs = 0;
    this.decodedFrames = 0;
    this.droppedFrames = 0;
    this.enqueuedFrames = 0;
    this.pliRequests = 0;
    this.decodeErrors = 0;
    this.renderErrors = 0;

    if (options.codec || options.codecString || options.width || options.height) {
      this._pendingConfig = {
        codec: options.codec,
        codecString: options.codecString,
        bitDepthMinus8: options.bitDepthMinus8,
        bitDepth: options.bitDepth,
        chromaSampling: options.chromaSampling,
        chroma: options.chroma,
        hdr: options.hdr,
        width: options.width,
        height: options.height,
      };
      this._codec = this._resolveCodecName(options.codec, options.codecString);
      this._codecString = this._resolveCodecString(options.codec, options.codecString, options);
      this._width = options.width || 0;
      this._height = options.height || 0;
    }
    if (options.hdr) this.setHdrConfig(options.hdr);
    if (this._nativeMedia) this._attachNativeListeners();
    if (options.config) this.configure(options.config);
  }

  Object.defineProperty(WebCodecsPipeline.prototype, "usingNativeMedia", {
    enumerable: true,
    get: function () {
      return !!this._nativeMedia && !this._destroyed;
    },
  });
  Object.defineProperty(WebCodecsPipeline.prototype, "available", {
    enumerable: true,
    get: function () {
      return (!!this._nativeMedia || !!this._VideoDecoderCtor) && !this._destroyed;
    },
  });
  Object.defineProperty(WebCodecsPipeline.prototype, "awaitingKeyframe", {
    enumerable: true,
    get: function () {
      return this._awaitingKeyframe;
    },
  });
  Object.defineProperty(WebCodecsPipeline.prototype, "configured", {
    enumerable: true,
    get: function () {
      return (this._nativeConfigured || !!this._decoder) && !!this._config;
    },
  });

  WebCodecsPipeline.prototype._attachNativeListeners = function () {
    var plugin = this._nativeMedia;
    if (!plugin || typeof plugin.addListener !== "function") return;
    var self = this;
    try {
      var h1 = plugin.addListener("needKeyframe", function (ev) {
        if (self._destroyed) return;
        self._awaitingKeyframe = true;
        self._requestKeyframe(
          (ev && ev.reason) || "native-need-keyframe",
          { codec: (ev && ev.codec) || self._codec }
        );
      });
      if (h1) this._nativeListeners.push(h1);
    } catch (e) { /* listener optional */ }
    try {
      var h2 = plugin.addListener("decodeError", function (ev) {
        if (self._destroyed) return;
        self.decodeErrors++;
        self._awaitingKeyframe = true;
        var msg = ev && ev.message ? ev.message : "native-decode-error";
        self._emitError(new Error(msg), "native-decoder");
        self._requestKeyframe("decoder-error", { codec: self._codec, error: msg });
      });
      if (h2) this._nativeListeners.push(h2);
    } catch (e) { /* listener optional */ }
  };

  WebCodecsPipeline.prototype._detachNativeListeners = function () {
    var list = this._nativeListeners;
    this._nativeListeners = [];
    for (var i = 0; i < list.length; i++) {
      var h = list[i];
      if (!h) continue;
      try {
        if (typeof h.remove === "function") {
          h.remove();
        } else if (typeof h.then === "function") {
          h.then(function (resolved) {
            if (resolved && typeof resolved.remove === "function") resolved.remove();
          }, function () {});
        }
      } catch (e) { /* ignore teardown error */ }
    }
  };

  WebCodecsPipeline.prototype._setNativeSurfaceActive = function (active) {
    var doc = this._document;
    if (!doc) {
      try {
        if (typeof document !== "undefined" && document) doc = document;
      } catch (e) { /* non-DOM host */ }
    }
    var el = doc && doc.documentElement ? doc.documentElement : null;
    if (!el || !el.classList) return;
    try {
      if (active) {
        el.classList.add(NATIVE_SURFACE_CLASS);
      } else {
        el.classList.remove(NATIVE_SURFACE_CLASS);
      }
    } catch (e) { /* read-only classList in unusual hosts */ }
  };

  /* -- codec/config resolution --------------------------------------- */

  WebCodecsPipeline.prototype._resolveCodecName = function (codec, codecString) {
    if (typeof codec === "string" && Object.prototype.hasOwnProperty.call(DEFAULT_CODEC_STRING, codec)) {
      return codec;
    }
    if (typeof codecString === "string") {
      var fromString = codecNameFromCodecString(codecString);
      if (fromString) return fromString;
    }
    if (typeof codec === "string") {
      var fromCodec = codecNameFromCodecString(codec);
      if (fromCodec) return fromCodec;
    }
    return null;
  };

  WebCodecsPipeline.prototype._resolveCodecString = function (codec, codecString, profileOpts) {
    if (typeof codecString === "string" && codecString) return codecString;
    if (typeof codec === "string" && codec.indexOf(".") !== -1) return codec; // raw codec string passed as `codec`
    var name = this._resolveCodecName(codec, codecString);
    if (!name) return null;
    if (profileOpts && typeof profileOpts === "object") {
      return resolveCodecStringForProfile({
        codec: name,
        codecString: codecString,
        bitDepthMinus8: profileOpts.bitDepthMinus8,
        bitDepth: profileOpts.bitDepth,
        chromaSampling: profileOpts.chromaSampling,
        chroma: profileOpts.chroma,
        hdr: profileOpts.hdr,
      });
    }
    return DEFAULT_CODEC_STRING[name];
  };

  WebCodecsPipeline.prototype._emitStatus = function (status) {
    safeCall(this.onStatus, status);
  };

  WebCodecsPipeline.prototype._emitError = function (err, stage) {
    safeCall(this.onError, err, stage);
  };

  /**
   * Emit PLI (onNeedKeyframe), throttled to pliMinIntervalMs. Returns
   * true when a request was actually emitted.
   */
  WebCodecsPipeline.prototype._requestKeyframe = function (reason, info) {
    var nowMs = this._now();
    if (this._lastPliAt !== null && nowMs - this._lastPliAt < this._pliMinIntervalMs) return false;
    this._lastPliAt = nowMs;
    this.pliRequests++;
    if (this.onNeedKeyframe) {
      try {
        this.onNeedKeyframe(reason, info || {});
      } catch (e) { /* consumer bugs must not break decoding */ }
    }
    return true;
  };

  /* -- HDR ------------------------------------------------------------ */

  /**
   * Apply a `media.hdr.config` payload: derives the WebCodecs
   * colorSpace used by subsequent configure() calls and applies/clears
   * the SDR tonemap CSS/ctx filter hints on the canvas right away.
   * Returns the describeHdr() info object.
   */
  WebCodecsPipeline.prototype.setHdrConfig = function (hdrConfig) {
    this._hdrInfo = describeHdr(hdrConfig);
    this._applyTonemapHints();
    return this._hdrInfo;
  };

  /** Alias kept for decoder.js-style call sites. */
  WebCodecsPipeline.prototype.applyHdrConfig = WebCodecsPipeline.prototype.setHdrConfig;

  /** Current HDR/tonemap state: {active, cssFilter, colorSpace, ...}. */
  WebCodecsPipeline.prototype.getTonemapHints = function () {
    if (!this._hdrInfo) {
      return {
        active: false,
        cssFilter: "",
        colorSpace: null,
        transfer: "bt709",
        primaries: "bt709",
        reason: "unconfigured",
      };
    }
    var h = this._hdrInfo;
    return {
      active: h.tonemap,
      cssFilter: h.cssFilter,
      colorSpace: h.colorSpace,
      transfer: h.transfer,
      primaries: h.primaries,
      isHdr: h.isHdr,
      reason: h.reason,
    };
  };

  WebCodecsPipeline.prototype._applyTonemapHints = function () {
    var css = this._hdrInfo && this._hdrInfo.tonemap ? this._hdrInfo.cssFilter : "";
    try {
      if (this._canvas && this._canvas.style) this._canvas.style.filter = css;
    } catch (e) { /* read-only style in some hosts */ }
    try {
      if (this._ctx && "filter" in this._ctx) this._ctx.filter = css || "none";
    } catch (e) { /* ctx.filter unsupported */ }
  };

  /* -- decoder lifecycle ---------------------------------------------- */

  WebCodecsPipeline.prototype._ensureDecoder = function () {
    if (this._decoder || this._destroyed) return this._decoder;
    if (!this._VideoDecoderCtor) return null;
    var self = this;
    try {
      this._decoder = new this._VideoDecoderCtor({
        output: function (frame) {
          self._handleOutput(frame);
        },
        error: function (err) {
          self._handleDecoderError(err);
        },
      });
    } catch (e) {
      this._emitError(e, "construct");
      this._decoder = null;
    }
    return this._decoder;
  };

  WebCodecsPipeline.prototype._buildDecoderConfig = function (normalized) {
    var cfg = {
      codec: normalized.codecString,
      hardwareAcceleration: normalized.hardwareAcceleration || this._hardwareAcceleration,
      optimizeForLatency: normalized.optimizeForLatency !== false,
    };
    if (normalized.width > 0) cfg.codedWidth = normalized.width;
    if (normalized.height > 0) cfg.codedHeight = normalized.height;
    var colorSpace = normalized.colorSpace || (this._hdrInfo ? this._hdrInfo.colorSpace : null);
    if (colorSpace) cfg.colorSpace = colorSpace;
    if (normalized.description) cfg.description = normalized.description;
    return cfg;
  };

  /**
   * Configure (or reconfigure) the decoder for
   * cfg { codec (name or string) | codecString, width, height,
   *       colorSpace?, description?, hardwareAcceleration?,
   *       optimizeForLatency? }.
   * Re-arms keyframe-first gating. Returns true when applied; false
   * when WebCodecs is unavailable/destroyed or configure() threw
   * (a PLI is emitted on configure failure).
   */
  WebCodecsPipeline.prototype.configure = function (cfg) {
    if (this._destroyed) return false;
    var input = cfg || this._pendingConfig || this._config || {};
    var codecString = this._resolveCodecString(input.codec, input.codecString, input);
    if (!codecString) {
      this._emitError(new Error("v9-webcodecs: no codec/codecString configured"), "configure");
      return false;
    }
    var normalized = {
      codec: this._resolveCodecName(input.codec, input.codecString) || codecNameFromCodecString(codecString),
      codecString: codecString,
      width: input.width || input.codedWidth || 0,
      height: input.height || input.codedHeight || 0,
      colorSpace: input.colorSpace || null,
      description: input.description || null,
      hardwareAcceleration: input.hardwareAcceleration || this._hardwareAcceleration,
      optimizeForLatency: input.optimizeForLatency,
    };
    this._pendingConfig = normalized;

    if (this._nativeMedia) {
      var self = this;
      try {
        var nativeRes = this._nativeMedia.configure({
          codec: normalized.codec,
          frameType: frameTypeForCodec(normalized.codec),
          codecString: codecString,
          width: normalized.width || 1920,
          height: normalized.height || 1080,
          lowLatency: normalized.optimizeForLatency !== false,
          hdr: !!(this._hdrInfo && this._hdrInfo.isHdr),
        });
        if (nativeRes && typeof nativeRes.then === "function") {
          nativeRes.then(undefined, function (err) {
            if (self._destroyed) return;
            self._nativeConfigured = false;
            self._setNativeSurfaceActive(false);
            self.decodeErrors++;
            self._awaitingKeyframe = true;
            self._emitError(err, "native-configure");
            self._requestKeyframe("configure-error", { codec: normalized.codec, error: errMessage(err) });
          });
        }
        this._nativeConfigured = true;
        this._setNativeSurfaceActive(true);
        this._config = normalized;
        this._codec = normalized.codec;
        this._codecString = codecString;
        this._width = normalized.width;
        this._height = normalized.height;
        this._awaitingKeyframe = true;
        this._lastSeq = -1;
        this._applyTonemapHints();
        this._emitStatus("ready");
        return true;
      } catch (err) {
        this._nativeConfigured = false;
        this._setNativeSurfaceActive(false);
        this.decodeErrors++;
        this._emitError(err, "native-configure");
        if (!this._VideoDecoderCtor) {
          this._requestKeyframe("configure-error", { codec: normalized.codec, error: errMessage(err) });
          return false;
        }
        /* fall through to browser WebCodecs if available */
      }
    }

    this._setNativeSurfaceActive(false);

    if (!this._VideoDecoderCtor) {
      this._config = normalized;
      this._codec = normalized.codec;
      this._codecString = codecString;
      this._width = normalized.width;
      this._height = normalized.height;
      this._applyTonemapHints();
      return false;
    }
    var decoder = this._ensureDecoder();
    if (!decoder) return false;
    try {
      decoder.configure(this._buildDecoderConfig(normalized));
    } catch (err) {
      this._config = normalized;
      this._codec = normalized.codec;
      this._codecString = codecString;
      this._width = normalized.width;
      this._height = normalized.height;
      this._awaitingKeyframe = true;
      this.decodeErrors++;
      this._emitError(err, "configure");
      this._requestKeyframe("configure-error", { codec: normalized.codec, error: errMessage(err) });
      return false;
    }
    this._config = normalized;
    this._codec = normalized.codec;
    this._codecString = codecString;
    this._width = normalized.width;
    this._height = normalized.height;
    this._awaitingKeyframe = true;
    this._lastSeq = -1;
    this._applyTonemapHints();
    this._emitStatus("ready");
    return true;
  };

  /**
   * Async `isConfigSupported` check for a would-be config (merges the
   * pending/last config). Resolves false when unavailable/unsupported.
   */
  WebCodecsPipeline.prototype.isConfigSupported = async function (cfg) {
    var Ctor = this._VideoDecoderCtor;
    if (!Ctor || typeof Ctor.isConfigSupported !== "function") return false;
    var input = cfg || this._pendingConfig || this._config || {};
    var codecString = this._resolveCodecString(input.codec, input.codecString, input);
    if (!codecString) return false;
    var probeCfg = {
      codec: codecString,
      hardwareAcceleration: input.hardwareAcceleration || this._hardwareAcceleration,
    };
    var w = input.width || input.codedWidth || this._width;
    var h = input.height || input.codedHeight || this._height;
    if (w > 0) probeCfg.codedWidth = w;
    if (h > 0) probeCfg.codedHeight = h;
    var cs = input.colorSpace || (this._hdrInfo ? this._hdrInfo.colorSpace : null);
    if (cs) probeCfg.colorSpace = cs;
    try {
      var result = await Ctor.isConfigSupported(probeCfg);
      if (typeof result === "boolean") return result;
      return !!(result && result.supported === true);
    } catch (e) {
      return false;
    }
  };

  /* -- decode path ----------------------------------------------------- */

  WebCodecsPipeline.prototype._normalizeFrame = function (frame) {
    var payload = frame.payload || frame.data || frame.bytes || null;
    var codec =
      codecForFrameType(frame.type) ||
      (typeof frame.codec === "string" &&
      Object.prototype.hasOwnProperty.call(DEFAULT_CODEC_STRING, frame.codec)
        ? frame.codec
        : null) ||
      codecNameFromCodecString(frame.codecString) ||
      this._codec;
    var isKey =
      frame.keyframe === true ||
      frame.type === "key" ||
      !!(frame.flags & FrameFlags.KEYFRAME) ||
      isKeyFramePayload(codec, payload);
    var timestampUs;
    if (typeof frame.timestampMs === "number") timestampUs = Math.round(frame.timestampMs * 1000);
    else if (typeof frame.timestamp === "number") timestampUs = frame.timestamp;
    else timestampUs = 0;
    return {
      payload: payload,
      codec: codec,
      isKey: isKey,
      timestampUs: timestampUs,
      seq: typeof frame.seq === "number" ? frame.seq : null,
      width: frame.width || 0,
      height: frame.height || 0,
    };
  };

  /**
   * Feed one access unit. `frame` is a decoded YRM1 header object
   * ({type, flags, seq, timestampMs, width, height, payload}) — the
   * shape decoder.js produces — or a lenient {codec, keyframe, data,
   * seq, timestampMs} object. Returns true when the chunk was queued
   * for decode; false when dropped (keyframe gating, sequence gap,
   * duplicate seq, decode error, unavailable/destroyed).
   */
  WebCodecsPipeline.prototype.decode = function (frame) {
    if (this._destroyed || !frame) return false;
    var norm = this._normalizeFrame(frame);
    var payload = toUint8(norm.payload);
    if (!payload || payload.byteLength === 0) {
      this.droppedFrames++;
      return false;
    }

    // Lazy auto-configure from constructor opts on the first keyframe.
    if (!this._decoder && !this._nativeConfigured && !this._config && this._pendingConfig && norm.isKey) {
      this.configure(this._pendingConfig);
    }
    if ((!this._decoder && !this._nativeConfigured) || !this._config) {
      this.droppedFrames++;
      if (this._awaitingKeyframe && !norm.isKey) {
        this._requestKeyframe("awaiting-keyframe", { seq: norm.seq, codec: norm.codec });
      }
      return false;
    }

    // A frame of a different codec family than configured must re-key
    // through configure(); never feed cross-codec chunks.
    if (norm.codec && this._codec && norm.codec !== this._codec && !norm.isKey) {
      this.droppedFrames++;
      this._requestKeyframe("awaiting-keyframe", { seq: norm.seq, codec: norm.codec });
      return false;
    }

    // Sequence gap / duplicate handling (u32 wrap aware). A gap means
    // reference frames are missing: drop until the next keyframe and
    // ask the host for one (PLI). A keyframe at the gap seq heals.
    if (norm.seq !== null && this._lastSeq >= 0) {
      var diff = (norm.seq - (this._lastSeq >>> 0)) >>> 0;
      if (diff === 0) {
        this.droppedFrames++;
        return false;
      }
      if (diff > 1 && diff < 0x80000000) {
        this._lastSeq = norm.seq >>> 0;
        if (!norm.isKey) {
          this._awaitingKeyframe = true;
          this.droppedFrames++;
          this._requestKeyframe("seq-gap", { seq: norm.seq, codec: norm.codec });
          return false;
        }
      } else {
        this._lastSeq = norm.seq >>> 0;
      }
    } else if (norm.seq !== null) {
      this._lastSeq = norm.seq >>> 0;
    }

    // Keyframe-first gating after configure/reset/error.
    if (this._awaitingKeyframe && !norm.isKey) {
      this.droppedFrames++;
      this._requestKeyframe("awaiting-keyframe", { seq: norm.seq, codec: norm.codec });
      return false;
    }

    if (this._nativeMedia && this._nativeConfigured) {
      var submitAt = this._now();
      var frameCodec = norm.codec || this._codec;
      var self = this;
      try {
        var b64 = uint8ToBase64(payload);
        var res = this._nativeMedia.decodeFrame({
          data: b64,
          frameType: frameTypeForCodec(frameCodec),
          codec: frameCodec,
          keyframe: norm.isKey,
          timestampUs: norm.timestampUs,
          seq: norm.seq,
          width: norm.width || this._width,
          height: norm.height || this._height,
        });
        this.enqueuedFrames++;
        if (norm.isKey) this._awaitingKeyframe = false;
        if (res && typeof res.then === "function") {
          res.then(
            function (info) {
              if (self._destroyed) return;
              if (info && info.queued === false) {
                self.droppedFrames++;
                return;
              }
              self.decodedFrames++;
              self.decodeMs = info && typeof info.decodeMs === "number"
                ? info.decodeMs
                : Math.max(0, self._now() - submitAt);
              self.renderMs = 0;
              safeCall(self.onFrame, {
                decodedFrames: self.decodedFrames,
                decodeMs: self.decodeMs,
                renderMs: 0,
                width: norm.width || self._width,
                height: norm.height || self._height,
              });
            },
            function (err) {
              if (self._destroyed) return;
              self.droppedFrames++;
              self.decodeErrors++;
              self._awaitingKeyframe = true;
              self._emitError(err, "native-decode");
              self._requestKeyframe("decode-error", { seq: norm.seq, codec: frameCodec, error: errMessage(err) });
            }
          );
        } else {
          this.decodedFrames++;
          this.decodeMs = Math.max(0, this._now() - submitAt);
          safeCall(this.onFrame, {
            decodedFrames: this.decodedFrames,
            decodeMs: this.decodeMs,
            renderMs: 0,
            width: norm.width || this._width,
            height: norm.height || this._height,
          });
        }
        return true;
      } catch (err) {
        this.droppedFrames++;
        this.decodeErrors++;
        this._awaitingKeyframe = true;
        this._emitError(err, "native-decode");
        this._requestKeyframe("decode-error", { seq: norm.seq, codec: frameCodec, error: errMessage(err) });
        return false;
      }
    }

    if (!this._EncodedVideoChunkCtor) {
      this.droppedFrames++;
      this.decodeErrors++;
      this._requestKeyframe("decode-error", { seq: norm.seq, codec: norm.codec, error: "EncodedVideoChunk unavailable" });
      return false;
    }

    var chunk;
    try {
      chunk = new this._EncodedVideoChunkCtor({
        type: norm.isKey ? "key" : "delta",
        timestamp: norm.timestampUs,
        data: payload,
      });
    } catch (err) {
      this.droppedFrames++;
      this.decodeErrors++;
      this._emitError(err, "chunk");
      this._requestKeyframe("decode-error", { seq: norm.seq, codec: norm.codec, error: errMessage(err) });
      return false;
    }

    this._submitTimes.push(this._now());
    try {
      this._decoder.decode(chunk);
    } catch (err) {
      this._submitTimes.pop();
      this.droppedFrames++;
      this.decodeErrors++;
      this._awaitingKeyframe = true;
      this._emitError(err, "decode");
      this._requestKeyframe("decode-error", { seq: norm.seq, codec: norm.codec, error: errMessage(err) });
      return false;
    }
    this.enqueuedFrames++;
    if (norm.isKey) this._awaitingKeyframe = false;
    return true;
  };

  /* -- output / rendering ---------------------------------------------- */

  WebCodecsPipeline.prototype._handleOutput = function (frame) {
    var t0 = this._now();
    var submitted = this._submitTimes.length > 0 ? this._submitTimes.shift() : null;
    if (submitted !== null) this.decodeMs = Math.max(0, t0 - submitted);
    this.decodedFrames++;
    var width = frame && (frame.displayWidth || frame.width || frame.codedWidth) ? frame.displayWidth || frame.width || frame.codedWidth : 0;
    var height = frame && (frame.displayHeight || frame.height || frame.codedHeight) ? frame.displayHeight || frame.height || frame.codedHeight : 0;
    try {
      this._render(frame, width, height);
    } catch (err) {
      this.renderErrors++;
      this._emitError(err, "render");
    }
    this.renderMs = Math.max(0, this._now() - t0);
    // ALWAYS release the VideoFrame, even when rendering threw — this
    // is the zero-GPU-leak invariant.
    try {
      if (frame && typeof frame.close === "function") frame.close();
    } catch (e) { /* double-close in odd hosts */ }
    safeCall(this.onFrame, {
      decodedFrames: this.decodedFrames,
      decodeMs: this.decodeMs,
      renderMs: this.renderMs,
      width: width,
      height: height,
    });
  };

  WebCodecsPipeline.prototype._render = function (frame, width, height) {
    if (!frame) return;
    if (this._gl) {
      // Zero-copy WebGL2 path with caller-supplied GL context: upload the
      // VideoFrame to a texture; the host draws its quad before close().
      var gl = this._gl;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      safeCall(this.onGlFrame, frame);
      return;
    }
    if (typeof this.onGlFrame === "function") {
      // External WebGL2 renderer path (e.g. v10 WebGl2VideoRenderer): renderer
      // owns its own GL context and performs the single zero-copy upload.
      // Return false from onGlFrame to fall back to Canvas2D drawImage.
      // Errors propagate to _handleOutput so renderErrors increments while
      // VideoFrame.close() still runs unconditionally.
      var handled = this.onGlFrame(frame);
      if (handled !== false) return;
    }
    var ctx = this._ctx;
    if (!ctx || typeof ctx.drawImage !== "function") return;
    if (this._canvas && width > 0 && height > 0) {
      if (this._canvas.width !== width) this._canvas.width = width;
      if (this._canvas.height !== height) this._canvas.height = height;
    }
    ctx.drawImage(frame, 0, 0);
  };

  WebCodecsPipeline.prototype._handleDecoderError = function (err) {
    this.decodeErrors++;
    this._awaitingKeyframe = true;
    this._emitError(err, "decoder");
    this._emitStatus("error");
    this._requestKeyframe("decoder-error", { codec: this._codec, error: errMessage(err) });
    // A faulted VideoDecoder must be reset + reconfigured before reuse
    // (spec: error callback leaves the decoder unusable).
    if (this._decoder && this._config && !this._destroyed) {
      try {
        this._decoder.reset();
      } catch (e) { /* already faulted */ }
      try {
        this._decoder.configure(this._buildDecoderConfig(this._config));
      } catch (e) { /* stay awaiting a fresh configure() */ }
    }
  };

  /* -- reset / flush / destroy / stats --------------------------------- */

  /**
   * Reset the decoder: clears the decode queue, re-applies the last
   * config and re-arms keyframe-first gating. Safe no-op when
   * unconfigured/unavailable.
   */
  WebCodecsPipeline.prototype.reset = function () {
    this._awaitingKeyframe = true;
    this._lastSeq = -1;
    this._submitTimes.length = 0;
    if (this._nativeMedia && typeof this._nativeMedia.reset === "function") {
      try {
        this._nativeMedia.reset();
      } catch (e) { /* native plugin already released */ }
    }
    if (!this._decoder) return;
    try {
      this._decoder.reset();
    } catch (e) { /* decoder already closed */ }
    if (this._config) {
      try {
        this._decoder.configure(this._buildDecoderConfig(this._config));
      } catch (e) {
        this._emitError(e, "reset");
      }
    }
  };

  /** Flush pending chunks; resolves immediately when unsupported. */
  WebCodecsPipeline.prototype.flush = function () {
    if (!this._decoder || typeof this._decoder.flush !== "function") return Promise.resolve(true);
    try {
      return Promise.resolve(this._decoder.flush()).then(
        function () { return true; },
        function () { return false; }
      );
    } catch (e) {
      return Promise.resolve(false);
    }
  };

  /** Release the decoder; further decode() calls return false. */
  WebCodecsPipeline.prototype.destroy = function () {
    if (this._destroyed) return;
    this._destroyed = true;
    this._submitTimes.length = 0;
    this._nativeConfigured = false;
    this._setNativeSurfaceActive(false);
    this._detachNativeListeners();
    if (this._nativeMedia && typeof this._nativeMedia.destroy === "function") {
      try {
        this._nativeMedia.destroy();
      } catch (e) { /* native plugin already released */ }
    }
    if (this._decoder) {
      try {
        this._decoder.close();
      } catch (e) { /* already closed */ }
      this._decoder = null;
    }
  };

  WebCodecsPipeline.prototype.close = WebCodecsPipeline.prototype.destroy;

  /** Live telemetry snapshot (decode/render legs for media.g2g.sample). */
  WebCodecsPipeline.prototype.getStats = function () {
    return {
      decodeMs: this.decodeMs,
      renderMs: this.renderMs,
      decodedFrames: this.decodedFrames,
      droppedFrames: this.droppedFrames,
      enqueuedFrames: this.enqueuedFrames,
      pliRequests: this.pliRequests,
      decodeErrors: this.decodeErrors,
      renderErrors: this.renderErrors,
      codec: this._codec,
      codecString: this._codecString,
      width: this._width,
      height: this._height,
      awaitingKeyframe: this._awaitingKeyframe,
      configured: this.configured,
      available: this.available,
      usingNativeMedia: this.usingNativeMedia,
      lastSeq: this._lastSeq,
      hdr: this._hdrInfo
        ? {
            isHdr: this._hdrInfo.isHdr,
            tonemap: this._hdrInfo.tonemap,
            transfer: this._hdrInfo.transfer,
            primaries: this._hdrInfo.primaries,
          }
        : null,
    };
  };

  /* ------------------------------------------------------------------ */
  /* Exports (UMD)                                                      */
  /* ------------------------------------------------------------------ */

  var api = {
    FrameType: FrameType,
    FrameFlags: FrameFlags,
    FRAME_TYPE_TO_CODEC: FRAME_TYPE_TO_CODEC,
    CODEC_TO_FRAME_TYPE: CODEC_TO_FRAME_TYPE,
    DEFAULT_CODEC_STRING: DEFAULT_CODEC_STRING,
    WEBCODECS_PROBE_CANDIDATES: WEBCODECS_PROBE_CANDIDATES,
    PROBE_CODEC_STRINGS: PROBE_CODEC_STRINGS,
    TONEMAP_CSS_FILTER: TONEMAP_CSS_FILTER,
    DEFAULT_PLI_MIN_INTERVAL_MS: DEFAULT_PLI_MIN_INTERVAL_MS,
    NATIVE_SURFACE_CLASS: NATIVE_SURFACE_CLASS,
    codecNameFromCodecString: codecNameFromCodecString,
    resolveCodecStringForProfile: resolveCodecStringForProfile,
    codecForFrameType: codecForFrameType,
    frameTypeForCodec: frameTypeForCodec,
    splitAnnexB: splitAnnexB,
    isKeyFramePayload: isKeyFramePayload,
    describeHdr: describeHdr,
    colorSpaceForHdrConfig: colorSpaceForHdrConfig,
    probeWebCodecsSupport: probeWebCodecsSupport,
    buildCodecOfferEntries: buildCodecOfferEntries,
    codecOfferFromReport: codecOfferFromReport,
    detectCapacitorNativeMedia: detectCapacitorNativeMedia,
    uint8ToBase64: uint8ToBase64,
    uint8ToBase64PureJs: uint8ToBase64PureJs,
    WebCodecsPipeline: WebCodecsPipeline,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.YoYoWebCodecsV9 = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
