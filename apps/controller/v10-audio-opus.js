/* YoYoRemote controller — v10 Zero-Build Browser Real Opus Audio
 * (WebCodecs AudioDecoder playback + low-latency jitter buffer, and
 * local microphone AudioEncoder capture).
 *
 * Zero bundler — classic UMD script: exposes `window.YoYoAudioOpusV10`
 * and, when present, `module.exports` (CJS). No ES module syntax, so the
 * file parses cleanly as a classic script under <script defer> in real
 * Chromium, under Node `vm`, and when required from CommonJS.
 *
 * Wire format (shared with @yoyoremote/protocol, YRM1 32-byte header):
 *   - AUDIO_OPUS (5): agent -> controller playback. Header width =
 *     channels, height = sampleRateHz, payload = one raw Opus packet.
 *   - AUDIO_MIC_OPUS (13): controller -> agent microphone. Same header
 *     convention; payload = one encoded packet (Opus, or PCM fallback
 *     bytes when no encoder/AudioData path exists in the host).
 *
 * OpusAudioPlayerV10:
 *   - Decodes raw Opus packets with a real browser `AudioDecoder`
 *     ({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 }),
 *     gated by `AudioDecoder.isConfigSupported` when probed via init().
 *   - Converts each output `AudioData` into an `AudioBuffer` via
 *     `copyTo` per plane, schedules gapless `AudioBufferSourceNode`
 *     playback through a master `GainNode`, and ALWAYS calls
 *     `audioData.close()` exactly once (zero leaks, even on errors).
 *   - Adaptive jitter buffer: nominal target 40 ms clamped to the
 *     20..80 ms band. The pre-roll delay grows by 10 ms on every
 *     underrun (capped at 80 ms); packets arriving while more than
 *     the max target is already scheduled are dropped at the input
 *     (and again at schedule time) so latency cannot drift unbounded.
 *   - Graceful fallback: without a usable AudioDecoder the player
 *     falls back to `AudioContext.decodeAudioData`; without either,
 *     every entry point is a safe no-op returning false.
 *
 * OpusMicCaptureV10:
 *   - `getUserMedia({ audio: { echoCancellation: true,
 *     noiseSuppression: true, autoGainControl: true,
 *     sampleRate: 48000 } })`, fed through a ScriptProcessorNode
 *     (the zero-build equivalent of a worklet: no extra module file
 *     to serve), accumulated into exact 20 ms (960-sample) mono
 *     frames, encoded with a real `AudioEncoder`
 *     ({ codec: "opus", sampleRate: 48000, numberOfChannels: 1,
 *     bitrate: 48000 }) when supported, otherwise PCM s16le fallback.
 *   - Each packet is wrapped in a byte-identical YRM1
 *     AUDIO_MIC_OPUS (13) frame and delivered via `onMicFrame`.
 *   - `start()` / `stop()` / `setMuted()` / `getStats()`.
 */
(function (root) {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Constants                                                          */
  /* ------------------------------------------------------------------ */

  var FRAME_MAGIC = 0x59524d31; // "YRM1"
  var HEADER_SIZE = 32;
  var PROTOCOL_VERSION = 1;

  var FrameType = {
    AUDIO_OPUS: 5,
    AUDIO_MIC_OPUS: 13,
  };

  var FrameFlags = {
    KEYFRAME: 1 << 0,
    LOW_LATENCY: 1 << 1,
    COMPRESSED: 1 << 2,
    ENCRYPTED: 1 << 3,
  };

  var DEFAULT_SAMPLE_RATE = 48000;
  var PLAYER_CHANNELS = 2;
  var MIC_CHANNELS = 1;
  var MIC_BITRATE = 48000;
  var FRAME_DURATION_MS = 20;

  var JITTER_MIN_MS = 20;
  var JITTER_MAX_MS = 80;
  var JITTER_DEFAULT_TARGET_MS = 40;
  var JITTER_UNDERRUN_STEP_MS = 10;

  var MIC_AUDIO_CONSTRAINTS = {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      sampleRate: 48000,
    },
  };

  var OPUS_CODEC = "opus";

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

  /** Constructor override resolution: an own property wins (even null). */
  function resolveCtor(options, names) {
    var i;
    for (i = 0; i < names.length; i++) {
      if (options && names[i] in options) return options[names[i]] || null;
    }
    for (i = 0; i < names.length; i++) {
      var found = lookupCtor(names[i]);
      if (found) return found;
    }
    return null;
  }

  function errMessage(err) {
    return String(err && err.message ? err.message : err);
  }

  function safeCall(fn, arg1, arg2) {
    if (typeof fn !== "function") return;
    try {
      fn(arg1, arg2);
    } catch (e) { /* consumer bugs must not break the pipeline */ }
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function toUint8(bytes) {
    if (!bytes) return null;
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    if (ArrayBuffer.isView(bytes)) {
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    return null;
  }

  /** FNV-1a 32-bit hash — identical to protocol roomIdHash(). */
  function roomIdHash(roomId) {
    var str = typeof roomId === "string" ? roomId : String(roomId == null ? "" : roomId);
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  /* ------------------------------------------------------------------ */
  /* YRM1 wire codec (byte-identical to @yoyoremote/protocol frame.ts) */
  /* ------------------------------------------------------------------ */

  /**
   * Encode one YRM1 frame: 32-byte big-endian header + payload.
   * input: { type, payload|opusPacket, seq, timestampMs, roomId,
   *          roomIdHash?, width|channels, height|sampleRateHz, flags? }
   */
  function encodeYrm1Frame(input) {
    var cfg = input || {};
    var payload = toUint8(cfg.payload || cfg.opusPacket || cfg.data) || new Uint8Array(0);
    var width = cfg.width != null ? cfg.width : cfg.channels || 0;
    var height = cfg.height != null ? cfg.height : cfg.sampleRateHz || 0;
    var out = new Uint8Array(HEADER_SIZE + payload.length);
    var view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    view.setUint32(0, FRAME_MAGIC, false);
    view.setUint8(4, PROTOCOL_VERSION);
    view.setUint8(5, cfg.type || 0);
    view.setUint16(6, (cfg.flags || 0) & 0xffff, false);
    view.setUint32(8, (cfg.seq || 0) >>> 0, false);
    view.setUint32(12, (cfg.timestampMs || 0) >>> 0, false);
    var hash = typeof cfg.roomIdHash === "number" ? cfg.roomIdHash >>> 0 : roomIdHash(cfg.roomId || "");
    view.setUint32(16, hash, false);
    view.setUint32(20, width >>> 0, false);
    view.setUint32(24, height >>> 0, false);
    view.setUint32(28, payload.length >>> 0, false);
    out.set(payload, HEADER_SIZE);
    return out;
  }

  /**
   * Parse one YRM1 frame. Returns null on bad magic/version/truncation.
   * Payload is a zero-copy view; width/height double as
   * channels/sampleRateHz for the audio frame types.
   */
  function decodeYrm1Frame(buf) {
    var u8 = toUint8(buf);
    if (!u8 || u8.length < HEADER_SIZE) return null;
    var view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (view.getUint32(0, false) !== FRAME_MAGIC) return null;
    if (view.getUint8(4) !== PROTOCOL_VERSION) return null;
    var payloadLen = view.getUint32(28, false);
    if (u8.length < HEADER_SIZE + payloadLen) return null;
    var width = view.getUint32(20, false);
    var height = view.getUint32(24, false);
    return {
      version: PROTOCOL_VERSION,
      type: view.getUint8(5),
      flags: view.getUint16(6, false),
      seq: view.getUint32(8, false),
      timestampMs: view.getUint32(12, false),
      roomIdHash: view.getUint32(16, false),
      width: width,
      height: height,
      channels: width,
      sampleRateHz: height,
      payloadLen: payloadLen,
      payloadOffset: HEADER_SIZE,
      payload: u8.subarray(HEADER_SIZE, HEADER_SIZE + payloadLen),
    };
  }

  /** Async isConfigSupported probe; accepts boolean or {supported}. */
  function probeConfigSupported(Ctor, config) {
    if (!Ctor || typeof Ctor.isConfigSupported !== "function") {
      return Promise.resolve(false);
    }
    var result;
    try {
      result = Ctor.isConfigSupported(config);
    } catch (e) {
      return Promise.resolve(false);
    }
    return Promise.resolve(result).then(
      function (r) {
        if (typeof r === "boolean") return r;
        return !!(r && r.supported === true);
      },
      function () {
        return false;
      }
    );
  }

  function looksLikeYrm1(u8) {
    return (
      !!u8 &&
      u8.length >= 4 &&
      u8[0] === 0x59 && // Y
      u8[1] === 0x52 && // R
      u8[2] === 0x4d && // M
      u8[3] === 0x31 // 1
    );
  }

  /* ------------------------------------------------------------------ */
  /* OpusAudioPlayerV10                                                 */
  /* ------------------------------------------------------------------ */

  function normalizePacketInput(input, defaults) {
    if (!input) return null;
    // Raw packet bytes: YRM1 wire frame or bare Opus packet.
    var u8 = toUint8(input);
    if (u8) {
      if (looksLikeYrm1(u8)) {
        var frame = decodeYrm1Frame(u8);
        if (!frame || frame.type !== FrameType.AUDIO_OPUS) return null;
        if (!frame.payload || frame.payload.length === 0) return null;
        return {
          packet: frame.payload,
          seq: frame.seq,
          timestampMs: frame.timestampMs,
          channels: frame.width || defaults.channels,
          sampleRateHz: frame.height || defaults.sampleRate,
        };
      }
      if (u8.length === 0) return null;
      return {
        packet: u8,
        seq: null,
        timestampMs: null,
        channels: defaults.channels,
        sampleRateHz: defaults.sampleRate,
      };
    }
    // Decoded-frame object: {type?, payload|opusPacket|data, seq, ...}
    if (typeof input === "object") {
      if (typeof input.type === "number" && input.type !== FrameType.AUDIO_OPUS) return null;
      var raw = input.payload || input.opusPacket || input.data || input.packet;
      var bytes = toUint8(raw);
      if (!bytes || bytes.length === 0) return null;
      return {
        packet: bytes,
        seq: typeof input.seq === "number" ? input.seq : null,
        timestampMs: typeof input.timestampMs === "number" ? input.timestampMs : null,
        channels: input.channels || input.width || defaults.channels,
        sampleRateHz: input.sampleRateHz || input.height || defaults.sampleRate,
      };
    }
    return null;
  }

  /**
   * Low-latency Opus playback for one remote-audio stream.
   *
   * opts:
   *   roomId            opaque room id (diagnostics only)
   *   AudioContext      ctor override (explicit null forces absent)
   *   audioContext|ctx  ready AudioContext instance override
   *   AudioDecoder      ctor override (explicit null forces absent)
   *   EncodedAudioChunk ctor override (explicit null forces absent)
   *   sampleRate        default 48000
   *   channels          default 2
   *   volume            default 1 (clamped 0..1)
   *   muted             default false
   *   jitterTargetMs    pre-roll target, clamped 20..80 (default 40)
   *   jitterMinMs / jitterMaxMs   band edges (defaults 20 / 80)
   *   onError(err, stage), onStatus(status), onDecoded(info)|onPacket
   */
  function OpusAudioPlayerV10(opts) {
    var options = opts || {};
    this._roomId = typeof options.roomId === "string" ? options.roomId : "";
    this._sampleRate = options.sampleRate > 0 ? Math.floor(options.sampleRate) : DEFAULT_SAMPLE_RATE;
    this._channels = options.channels > 0 ? Math.floor(options.channels) : PLAYER_CHANNELS;

    this._jitterMinMs =
      typeof options.jitterMinMs === "number" && options.jitterMinMs > 0
        ? clamp(Math.round(options.jitterMinMs), 1, JITTER_MAX_MS)
        : JITTER_MIN_MS;
    this._jitterMaxMs =
      typeof options.jitterMaxMs === "number" && options.jitterMaxMs > 0
        ? clamp(Math.round(options.jitterMaxMs), this._jitterMinMs, 1000)
        : JITTER_MAX_MS;
    var target0 =
      typeof options.jitterTargetMs === "number"
        ? options.jitterTargetMs
        : typeof options.targetJitterMs === "number"
          ? options.targetJitterMs
          : JITTER_DEFAULT_TARGET_MS;
    this._jitterTargetMs = clamp(Math.round(target0) || JITTER_DEFAULT_TARGET_MS, this._jitterMinMs, this._jitterMaxMs);

    this.volume = clamp(typeof options.volume === "number" ? options.volume : 1, 0, 1);
    this.muted = !!options.muted;

    this.onError = typeof options.onError === "function" ? options.onError : null;
    this.onStatus = typeof options.onStatus === "function" ? options.onStatus : null;
    this.onDecoded =
      typeof options.onDecoded === "function"
        ? options.onDecoded
        : typeof options.onPacket === "function"
          ? options.onPacket
          : null;

    this._AudioContextCtor = resolveCtor(options, ["AudioContext", "webkitAudioContext"]);
    this._injectedCtx = options.audioContext || options.ctx || null;
    this._AudioDecoderCtor = resolveCtor(options, ["AudioDecoder"]);
    this._EncodedAudioChunkCtor = resolveCtor(options, ["EncodedAudioChunk"]);

    this._ctx = null;
    this._gain = null;
    this._ownsContext = false;
    this._decoder = null;
    this._decoderSupported = null; // null = unprobed, true/false = probed
    this._destroyed = false;

    this._nextPlayTime = 0; // AudioContext timeline, seconds
    this._chunkTimestampUs = 0;
    this._activeSources = [];
    this._lastSeq = -1;

    // Live telemetry (mirrored by getStats()).
    this.packetsReceived = 0;
    this.decodedFrames = 0;
    this.scheduledFrames = 0;
    this.droppedFrames = 0;
    this.excessDroppedFrames = 0;
    this.invalidFrames = 0;
    this.decodeErrors = 0;
    this.renderErrors = 0;
    this.underruns = 0;
    this.seqGaps = 0;
  }

  Object.defineProperty(OpusAudioPlayerV10.prototype, "available", {
    enumerable: true,
    get: function () {
      return !this._destroyed && (!!this._AudioDecoderCtor || !!this._AudioContextCtor || !!this._injectedCtx);
    },
  });
  Object.defineProperty(OpusAudioPlayerV10.prototype, "decoderAvailable", {
    enumerable: true,
    get: function () {
      return !!this._AudioDecoderCtor && this._decoderSupported !== false && !this._destroyed;
    },
  });
  Object.defineProperty(OpusAudioPlayerV10.prototype, "audioContextAvailable", {
    enumerable: true,
    get: function () {
      return !!this._AudioContextCtor || !!this._injectedCtx;
    },
  });
  Object.defineProperty(OpusAudioPlayerV10.prototype, "bufferedMs", {
    enumerable: true,
    get: function () {
      return this._bufferedMs();
    },
  });

  OpusAudioPlayerV10.prototype._emitError = function (err, stage) {
    safeCall(this.onError, err, stage);
  };
  OpusAudioPlayerV10.prototype._emitStatus = function (status) {
    safeCall(this.onStatus, status);
  };

  OpusAudioPlayerV10.prototype._nowSec = function () {
    if (this._ctx && typeof this._ctx.currentTime === "number") return this._ctx.currentTime;
    return 0;
  };

  OpusAudioPlayerV10.prototype._bufferedMs = function () {
    if (!this._nextPlayTime) return 0;
    var ahead = (this._nextPlayTime - this._nowSec()) * 1000;
    return ahead > 0 ? ahead : 0;
  };

  OpusAudioPlayerV10.prototype._ensureContext = function () {
    if (this._ctx || this._destroyed) return this._ctx;
    var ctx = this._injectedCtx;
    var owns = false;
    if (!ctx) {
      var Ctor = this._AudioContextCtor;
      if (!Ctor) return null;
      try {
        ctx = new Ctor({ sampleRate: this._sampleRate, latencyHint: "interactive" });
      } catch (e) {
        try {
          ctx = new Ctor();
        } catch (e2) {
          ctx = null;
        }
      }
      owns = true;
    }
    if (!ctx) return null;
    var gain = null;
    try {
      gain = ctx.createGain();
      if (gain && gain.gain) gain.gain.value = this.muted ? 0 : this.volume;
      if (gain && ctx.destination && typeof gain.connect === "function") gain.connect(ctx.destination);
    } catch (e) {
      gain = null;
    }
    this._ctx = ctx;
    this._gain = gain;
    this._ownsContext = owns;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      try {
        var p = ctx.resume();
        if (p && typeof p.catch === "function") p.catch(function () {});
      } catch (e) { /* resume attempted again by start() */ }
    }
    return ctx;
  };

  OpusAudioPlayerV10.prototype._decoderConfig = function () {
    return {
      codec: OPUS_CODEC,
      sampleRate: this._sampleRate,
      numberOfChannels: this._channels,
    };
  };

  OpusAudioPlayerV10.prototype._ensureDecoder = function () {
    if (this._decoder || this._destroyed) return this._decoder;
    var Ctor = this._AudioDecoderCtor;
    if (!Ctor || this._decoderSupported === false) return null;
    var self = this;
    var decoder = null;
    try {
      decoder = new Ctor({
        output: function (audioData) {
          self._handleAudioData(audioData);
        },
        error: function (err) {
          self._handleDecoderError(err);
        },
      });
    } catch (e) {
      this._emitError(e, "construct");
      return null;
    }
    try {
      decoder.configure(this._decoderConfig());
    } catch (e) {
      this._decoderSupported = false;
      this._emitError(e, "configure");
      try {
        if (decoder && typeof decoder.close === "function") decoder.close();
      } catch (e2) { /* already broken */ }
      return null;
    }
    this._decoder = decoder;
    if (this._decoderSupported === null) this._decoderSupported = true;
    return decoder;
  };

  /**
   * Probe `AudioDecoder.isConfigSupported` for the exact Opus config,
   * then bring up context + decoder (or the decodeAudioData fallback).
   * Resolves true when a usable playback path exists.
   */
  OpusAudioPlayerV10.prototype.init = async function () {
    if (this._destroyed) return false;
    var Ctor = this._AudioDecoderCtor;
    if (Ctor && typeof Ctor.isConfigSupported === "function") {
      this._decoderSupported = await probeConfigSupported(Ctor, this._decoderConfig());
    } else if (Ctor) {
      this._decoderSupported = null;
    }
    var ctx = this._ensureContext();
    if (ctx && ctx.state === "suspended" && typeof ctx.resume === "function") {
      try {
        await ctx.resume();
      } catch (e) { /* playback still attempts on first packet */ }
    }
    if (this._decoderSupported !== false) this._ensureDecoder();
    return this.available && (!!this._decoder || !!this._fallbackUsable());
  };

  /** Alias for init(); also resumes a suspended AudioContext. */
  OpusAudioPlayerV10.prototype.start = function () {
    return this.init();
  };

  OpusAudioPlayerV10.prototype.resume = async function () {
    var ctx = this._ensureContext();
    if (!ctx) return false;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      try {
        await ctx.resume();
      } catch (e) {
        this._emitError(e, "resume");
        return false;
      }
    }
    return true;
  };

  OpusAudioPlayerV10.prototype._fallbackUsable = function () {
    return !!(this._ctx && typeof this._ctx.decodeAudioData === "function");
  };

  /** Async support probe for a would-be config; false when absent. */
  OpusAudioPlayerV10.prototype.isConfigSupported = async function (cfg) {
    var Ctor = this._AudioDecoderCtor;
    if (!Ctor) return false;
    var config = cfg
      ? {
          codec: cfg.codec || OPUS_CODEC,
          sampleRate: cfg.sampleRate || this._sampleRate,
          numberOfChannels: cfg.numberOfChannels || cfg.channels || this._channels,
        }
      : this._decoderConfig();
    return probeConfigSupported(Ctor, config);
  };

  OpusAudioPlayerV10.prototype._countDrop = function (kind) {
    this.droppedFrames++;
    if (kind === "excess") this.excessDroppedFrames++;
    if (kind === "invalid") this.invalidFrames++;
  };

  /**
   * Queue one Opus packet for decode + gapless playback. Accepts a raw
   * Uint8Array/ArrayBuffer packet, a full YRM1 AUDIO_OPUS wire frame,
   * or a decoded-frame object ({type, payload, seq, ...}).
   * Returns true when the packet was accepted into the pipeline.
   */
  OpusAudioPlayerV10.prototype.play = function (input) {
    if (this._destroyed) return false;
    var norm = normalizePacketInput(input, { channels: this._channels, sampleRate: this._sampleRate });
    if (!norm) {
      this._countDrop("invalid");
      return false;
    }
    this.packetsReceived++;
    if (norm.seq !== null && norm.seq !== undefined) {
      if (this._lastSeq >= 0 && norm.seq !== this._lastSeq + 1) this.seqGaps++;
      this._lastSeq = norm.seq;
    }

    var ctx = this._ensureContext();

    // Input-side jitter gate: already scheduled past the max target ->
    // drop the newest packet instead of growing latency without bound.
    if (ctx && this._nextPlayTime > 0) {
      var buffered = this._bufferedMs();
      if (buffered >= this._jitterMaxMs) {
        this._countDrop("excess");
        return false;
      }
    }

    var decoder = this._decoderSupported === false ? null : this._ensureDecoder();
    if (decoder && this._EncodedAudioChunkCtor) {
      var chunk = null;
      try {
        chunk = new this._EncodedAudioChunkCtor({
          type: "key",
          timestamp: this._chunkTimestampUs,
          data: norm.packet,
        });
      } catch (e) {
        this.decodeErrors++;
        this._emitError(e, "chunk");
        this._countDrop("excess");
        return false;
      }
      this._chunkTimestampUs += FRAME_DURATION_MS * 1000;
      try {
        decoder.decode(chunk);
        return true;
      } catch (e) {
        this.decodeErrors++;
        this._emitError(e, "decode");
        this._countDrop("excess");
        return false;
      }
    }

    // Fallback: AudioContext.decodeAudioData (legacy callback or promise).
    if (ctx && typeof ctx.decodeAudioData === "function") {
      var self = this;
      var copy = norm.packet.slice();
      var ab = copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
      var settled = false;
      try {
        var result = ctx.decodeAudioData(
          ab,
          function (buffer) {
            if (settled) return;
            settled = true;
            if (buffer) self._scheduleBuffer(buffer);
          },
          function (err) {
            if (settled) return;
            settled = true;
            self.decodeErrors++;
            self._emitError(err, "decodeAudioData");
          }
        );
        if (result && typeof result.then === "function") {
          result.then(
            function (buffer) {
              if (settled) return;
              settled = true;
              if (buffer) self._scheduleBuffer(buffer);
            },
            function (err) {
              if (settled) return;
              settled = true;
              self.decodeErrors++;
              self._emitError(err, "decodeAudioData");
            }
          );
        }
      } catch (e) {
        this.decodeErrors++;
        this._emitError(e, "decodeAudioData");
        this._countDrop("excess");
        return false;
      }
      return true;
    }

    this._countDrop("excess");
    return false;
  };

  // Friendly aliases (decoder.js-style call sites).
  OpusAudioPlayerV10.prototype.enqueue = OpusAudioPlayerV10.prototype.play;
  OpusAudioPlayerV10.prototype.push = OpusAudioPlayerV10.prototype.play;
  OpusAudioPlayerV10.prototype.feed = OpusAudioPlayerV10.prototype.play;
  OpusAudioPlayerV10.prototype.decode = OpusAudioPlayerV10.prototype.play;

  OpusAudioPlayerV10.prototype._handleDecoderError = function (err) {
    this.decodeErrors++;
    this._emitError(err, "decoder");
    // Best-effort recovery: reset + reconfigure the same decoder.
    if (this._decoder && !this._destroyed) {
      try {
        if (typeof this._decoder.reset === "function") this._decoder.reset();
        if (typeof this._decoder.configure === "function") {
          this._decoder.configure(this._decoderConfig());
        }
      } catch (e) {
        this._decoderSupported = false;
        try {
          if (typeof this._decoder.close === "function") this._decoder.close();
        } catch (e2) { /* already closed */ }
        this._decoder = null;
      }
    }
    this._emitStatus("decoder-error");
  };

  /** AudioData -> AudioBuffer (per-plane copyTo), then schedule. */
  OpusAudioPlayerV10.prototype._handleAudioData = function (audioData) {
    if (!audioData) return;
    this.decodedFrames++;
    try {
      var buffer = this._audioDataToBuffer(audioData);
      if (buffer) {
        this._scheduleBuffer(buffer);
      } else {
        this.renderErrors++;
      }
    } catch (e) {
      this.renderErrors++;
      this._emitError(e, "render");
    } finally {
      // Zero-leak invariant: every produced AudioData is closed once.
      try {
        if (typeof audioData.close === "function") audioData.close();
      } catch (e) { /* double close is harmless in browsers */ }
    }
    safeCall(
      this.onDecoded,
      {
        decodedFrames: this.decodedFrames,
        scheduledFrames: this.scheduledFrames,
        droppedFrames: this.droppedFrames,
        bufferedMs: this._bufferedMs(),
      },
      null
    );
  };

  OpusAudioPlayerV10.prototype._audioDataToBuffer = function (audioData) {
    var ctx = this._ctx;
    if (!ctx || typeof ctx.createBuffer !== "function") return null;
    var sampleRate = audioData.sampleRate || this._sampleRate;
    var channels = audioData.numberOfChannels || this._channels;
    var frames = audioData.numberOfFrames || 0;
    if (!(frames > 0) || !(channels > 0)) return null;
    var buffer = ctx.createBuffer(channels, frames, sampleRate);
    if (!buffer || typeof buffer.getChannelData !== "function") return null;
    for (var ch = 0; ch < channels; ch++) {
      var dest = buffer.getChannelData(ch);
      if (!dest) continue;
      if (typeof audioData.copyTo === "function") {
        try {
          audioData.copyTo(dest, { planeIndex: ch });
        } catch (e) {
          // Chrome 152 requires the 2nd options argument (a bare
          // copyTo(dest) throws "2 arguments required"). Interleaved
          // formats also need an explicit format hint in some hosts, so
          // retry with { planeIndex, format } — and if that fails too,
          // leave the plane silent instead of throwing a render error
          // for every frame.
          try {
            var copyOpts = { planeIndex: ch };
            if (audioData.format) copyOpts.format = audioData.format;
            audioData.copyTo(dest, copyOpts);
          } catch (e2) { /* silent plane; never throw out of the render path */ }
        }
      }
    }
    return buffer;
  };

  /**
   * Gapless scheduling with the adaptive jitter buffer. Returns true
   * when the buffer was scheduled, false when dropped as excess.
   */
  OpusAudioPlayerV10.prototype._scheduleBuffer = function (buffer) {
    if (this._destroyed || !buffer) return false;
    var ctx = this._ensureContext();
    if (!ctx || typeof ctx.createBufferSource !== "function") {
      this.renderErrors++;
      return false;
    }
    var now = this._nowSec();
    var buffered = this._bufferedMs();
    // Schedule-side backstop (async decoder output can bunch up).
    if (this._nextPlayTime > 0 && buffered > this._jitterMaxMs) {
      this._countDrop("excess");
      return false;
    }
    var duration =
      typeof buffer.duration === "number" && buffer.duration > 0
        ? buffer.duration
        : buffer.length && buffer.sampleRate
          ? buffer.length / buffer.sampleRate
          : FRAME_DURATION_MS / 1000;
    var startTime;
    if (!this._nextPlayTime || this._nextPlayTime <= now) {
      if (this._nextPlayTime > 0 && this.scheduledFrames > 0) {
        // Underrun: the timeline starved — grow pre-roll (adaptive).
        this.underruns++;
        this._jitterTargetMs = clamp(
          this._jitterTargetMs + JITTER_UNDERRUN_STEP_MS,
          this._jitterMinMs,
          this._jitterMaxMs
        );
      }
      startTime = now + this._jitterTargetMs / 1000;
    } else {
      startTime = this._nextPlayTime;
    }
    var src = null;
    try {
      src = ctx.createBufferSource();
      src.buffer = buffer;
      if (this._gain && typeof src.connect === "function") {
        src.connect(this._gain);
      } else if (ctx.destination && typeof src.connect === "function") {
        src.connect(ctx.destination);
      }
      src.start(startTime);
    } catch (e) {
      this.renderErrors++;
      this._emitError(e, "schedule");
      return false;
    }
    var self = this;
    this._activeSources.push(src);
    try {
      src.onended = function () {
        var idx = self._activeSources.indexOf(src);
        if (idx >= 0) self._activeSources.splice(idx, 1);
      };
    } catch (e) { /* read-only onended in exotic hosts */ }
    this._nextPlayTime = startTime + duration;
    this.scheduledFrames++;
    return true;
  };

  OpusAudioPlayerV10.prototype._applyGain = function () {
    if (this._gain && this._gain.gain) {
      try {
        this._gain.gain.value = this.muted ? 0 : this.volume;
      } catch (e) { /* detached node */ }
    }
  };

  /** Master volume, clamped 0..1. Applied immediately when ready. */
  OpusAudioPlayerV10.prototype.setVolume = function (next) {
    var v = typeof next === "number" && isFinite(next) ? next : 0;
    this.volume = clamp(v, 0, 1);
    this._applyGain();
  };
  OpusAudioPlayerV10.prototype.setGain = OpusAudioPlayerV10.prototype.setVolume;

  OpusAudioPlayerV10.prototype.setMuted = function (next) {
    this.muted = !!next;
    this._applyGain();
  };
  OpusAudioPlayerV10.prototype.setMute = OpusAudioPlayerV10.prototype.setMuted;

  /** Stop currently scheduled sources and reset the play timeline. */
  OpusAudioPlayerV10.prototype.stop = function () {
    var sources = this._activeSources.slice();
    this._activeSources.length = 0;
    for (var i = 0; i < sources.length; i++) {
      try {
        if (typeof sources[i].stop === "function") sources[i].stop();
      } catch (e) { /* already ended */ }
      try {
        if (typeof sources[i].disconnect === "function") sources[i].disconnect();
      } catch (e) { /* detached */ }
    }
    this._nextPlayTime = 0;
  };

  /** Flush pending decoder output; resolves true when unsupported. */
  OpusAudioPlayerV10.prototype.flush = function () {
    if (!this._decoder || typeof this._decoder.flush !== "function") {
      return Promise.resolve(true);
    }
    try {
      return Promise.resolve(this._decoder.flush()).then(
        function () {
          return true;
        },
        function () {
          return false;
        }
      );
    } catch (e) {
      return Promise.resolve(false);
    }
  };

  /** Release decoder (+ owned AudioContext); further play() is false. */
  OpusAudioPlayerV10.prototype.destroy = function () {
    if (this._destroyed) return;
    this._destroyed = true;
    this.stop();
    if (this._decoder) {
      try {
        if (typeof this._decoder.close === "function") this._decoder.close();
      } catch (e) { /* already closed */ }
      this._decoder = null;
    }
    if (this._gain) {
      try {
        if (typeof this._gain.disconnect === "function") this._gain.disconnect();
      } catch (e) { /* detached */ }
      this._gain = null;
    }
    if (this._ctx && this._ownsContext) {
      try {
        if (typeof this._ctx.close === "function") this._ctx.close();
      } catch (e) { /* already closed */ }
    }
    if (this._ctx && !this._ownsContext) this._ctx = null;
    this._nextPlayTime = 0;
    this._emitStatus("destroyed");
  };
  OpusAudioPlayerV10.prototype.close = OpusAudioPlayerV10.prototype.destroy;
  OpusAudioPlayerV10.prototype.dispose = OpusAudioPlayerV10.prototype.destroy;

  /** Live telemetry snapshot. */
  OpusAudioPlayerV10.prototype.getStats = function () {
    var buffered = this._bufferedMs();
    return {
      available: this.available,
      ready: !!this._decoder || this._fallbackUsable(),
      decoderAvailable: !!this._AudioDecoderCtor,
      decoderSupported: this._decoderSupported,
      audioContextAvailable: this.audioContextAvailable,
      usingFallback: !this._decoder && this._fallbackUsable(),
      backend: this._decoder ? "webcodecs-audiodecoder" : this._fallbackUsable() ? "decodeAudioData" : "none",
      codec: OPUS_CODEC,
      sampleRate: this._sampleRate,
      channels: this._channels,
      roomId: this._roomId,
      volume: this.volume,
      muted: this.muted,
      effectiveGain: this.muted ? 0 : this.volume,
      packetsReceived: this.packetsReceived,
      decodedFrames: this.decodedFrames,
      framesDecoded: this.decodedFrames,
      scheduledFrames: this.scheduledFrames,
      packetsPlayed: this.scheduledFrames,
      framesScheduled: this.scheduledFrames,
      droppedFrames: this.droppedFrames,
      droppedPackets: this.droppedFrames,
      excessDroppedFrames: this.excessDroppedFrames,
      invalidFrames: this.invalidFrames,
      decodeErrors: this.decodeErrors,
      renderErrors: this.renderErrors,
      playbackErrors: this.renderErrors,
      underruns: this.underruns,
      seqGaps: this.seqGaps,
      lastSeq: this._lastSeq,
      jitterTargetMs: this._jitterTargetMs,
      jitterMinMs: this._jitterMinMs,
      jitterMaxMs: this._jitterMaxMs,
      bufferedMs: buffered,
      queuedMs: buffered,
      pendingFrames: this._activeSources.length,
      nextPlayTime: this._nextPlayTime,
      destroyed: this._destroyed,
    };
  };

  /* ------------------------------------------------------------------ */
  /* OpusMicCaptureV10                                                  */
  /* ------------------------------------------------------------------ */

  function floatToS16le(samples) {
    var out = new Uint8Array(samples.length * 2);
    var view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (var i = 0; i < samples.length; i++) {
      var v = clamp(samples[i] || 0, -1, 1);
      var s = Math.round(v * 32767);
      view.setInt16(i * 2, s, true);
    }
    return out;
  }

  /** Mix all input channels down to mono Float32 samples. */
  function mixdownMono(inputBuffer) {
    if (!inputBuffer) return new Float32Array(0);
    var channels = inputBuffer.numberOfChannels || 1;
    var len =
      typeof inputBuffer.length === "number"
        ? inputBuffer.length
        : inputBuffer.getChannelData && inputBuffer.getChannelData(0)
          ? inputBuffer.getChannelData(0).length
          : 0;
    var out = new Float32Array(len);
    if (!(len > 0) || typeof inputBuffer.getChannelData !== "function") return out;
    var scale = 1 / Math.max(1, channels);
    for (var ch = 0; ch < channels; ch++) {
      var data = null;
      try {
        data = inputBuffer.getChannelData(ch);
      } catch (e) {
        data = null;
      }
      if (!data) continue;
      var n = Math.min(len, data.length);
      for (var i = 0; i < n; i++) out[i] += (data[i] || 0) * scale;
    }
    return out;
  }

  /**
   * Local microphone capture -> Opus (or PCM fallback) YRM1 frames.
   *
   * opts:
   *   roomId          room id hashed into every outgoing frame header
   *   onMicFrame(u8)  delivery callback for each AUDIO_MIC_OPUS frame
   *                   (aliases: onFrame, onPacket)
   *   onError(err, stage), onStatus(status)
   *   navigator       navigator override (explicit null forces absent)
   *   mediaDevices    mediaDevices override
   *   AudioContext    ctor override; audioContext|ctx instance override
   *   AudioEncoder    ctor override (explicit null forces PCM fallback)
   *   AudioData       ctor override (explicit null forces PCM fallback)
   *   sampleRate      default 48000
   *   channels        default 1 (wire channels for the mic frames)
   *   bitrate         default 48000
   *   frameDurationMs default 20 (960 samples at 48 kHz)
   *   muted           initial mute state (default false)
   */
  function OpusMicCaptureV10(opts) {
    var options = opts || {};
    this._roomId = typeof options.roomId === "string" ? options.roomId : "";
    this._sampleRate = options.sampleRate > 0 ? Math.floor(options.sampleRate) : DEFAULT_SAMPLE_RATE;
    this._channels = options.channels > 0 ? Math.floor(options.channels) : MIC_CHANNELS;
    this._bitrate = options.bitrate > 0 ? Math.floor(options.bitrate) : MIC_BITRATE;
    this._frameDurationMs =
      typeof options.frameDurationMs === "number" && options.frameDurationMs > 0
        ? options.frameDurationMs
        : FRAME_DURATION_MS;
    this._frameSamples = Math.max(1, Math.round((this._sampleRate * this._frameDurationMs) / 1000));

    this.onMicFrame =
      typeof options.onMicFrame === "function"
        ? options.onMicFrame
        : typeof options.onFrame === "function"
          ? options.onFrame
          : typeof options.onPacket === "function"
            ? options.onPacket
            : null;
    this.onError = typeof options.onError === "function" ? options.onError : null;
    this.onStatus = typeof options.onStatus === "function" ? options.onStatus : null;

    if ("navigator" in options) {
      this._navigator = options.navigator || null;
    } else if ("mediaDevices" in options) {
      this._navigator = options.mediaDevices ? { mediaDevices: options.mediaDevices } : null;
    } else {
      var nav = null;
      try {
        nav = typeof navigator !== "undefined" ? navigator : null;
      } catch (e) {
        nav = null;
      }
      this._navigator = nav || lookupCtor("navigator");
    }

    this._AudioContextCtor = resolveCtor(options, ["AudioContext", "webkitAudioContext"]);
    this._injectedCtx = options.audioContext || options.ctx || null;
    this._AudioEncoderCtor =
      "AudioEncoder" in options ? options.AudioEncoder || null : lookupCtor("AudioEncoder");
    this._AudioDataCtor = "AudioData" in options ? options.AudioData || null : lookupCtor("AudioData");

    this.muted = !!options.muted;
    this._running = false;
    this._stopped = true;
    this._ctx = null;
    this._ownsContext = false;
    this._stream = null;
    this._source = null;
    this._processor = null;
    this._zeroGain = null;
    this._encoder = null;
    this._encoderBroken = false;
    this._encoding = "none"; // "opus" | "pcm-fallback" | "none"
    this._pending = [];
    this._seq = 0;
    this._timestampUs = 0;

    // Live telemetry (mirrored by getStats()).
    this.framesCaptured = 0;
    this.framesSent = 0;
    this.encodedFrames = 0;
    this.bytesSent = 0;
    this.suppressedFrames = 0;
    this.encodeErrors = 0;
  }

  Object.defineProperty(OpusMicCaptureV10.prototype, "available", {
    enumerable: true,
    get: function () {
      return !!(
        this._navigator &&
        this._navigator.mediaDevices &&
        typeof this._navigator.mediaDevices.getUserMedia === "function"
      );
    },
  });
  Object.defineProperty(OpusMicCaptureV10.prototype, "running", {
    enumerable: true,
    get: function () {
      return this._running;
    },
  });

  OpusMicCaptureV10.prototype._emitError = function (err, stage) {
    safeCall(this.onError, err, stage);
  };
  OpusMicCaptureV10.prototype._emitStatus = function (status) {
    safeCall(this.onStatus, status);
  };

  OpusMicCaptureV10.prototype._encoderConfig = function () {
    return {
      codec: OPUS_CODEC,
      sampleRate: this._sampleRate,
      numberOfChannels: this._channels,
      bitrate: this._bitrate,
    };
  };

  /** Async support probe for a would-be encoder config. */
  OpusMicCaptureV10.prototype.isConfigSupported = async function (cfg) {
    var Ctor = this._AudioEncoderCtor;
    if (!Ctor) return false;
    var config = cfg
      ? {
          codec: cfg.codec || OPUS_CODEC,
          sampleRate: cfg.sampleRate || this._sampleRate,
          numberOfChannels: cfg.numberOfChannels || cfg.channels || this._channels,
          bitrate: cfg.bitrate || this._bitrate,
        }
      : this._encoderConfig();
    return probeConfigSupported(Ctor, config);
  };

  OpusMicCaptureV10.prototype._ensureContext = function () {
    if (this._ctx) return this._ctx;
    var ctx = this._injectedCtx;
    var owns = false;
    if (!ctx) {
      var Ctor = this._AudioContextCtor;
      if (!Ctor) return null;
      try {
        ctx = new Ctor({ sampleRate: this._sampleRate, latencyHint: "interactive" });
      } catch (e) {
        try {
          ctx = new Ctor({ sampleRate: this._sampleRate });
        } catch (e2) {
          try {
            ctx = new Ctor();
          } catch (e3) {
            ctx = null;
          }
        }
      }
      owns = true;
    }
    if (!ctx) return null;
    this._ctx = ctx;
    this._ownsContext = owns;
    return ctx;
  };

  OpusMicCaptureV10.prototype._setupEncoder = async function () {
    var Ctor = this._AudioEncoderCtor;
    this._encoder = null;
    this._encoderBroken = false;
    if (!Ctor || !this._AudioDataCtor) {
      this._encoding = "pcm-fallback";
      return false;
    }
    var supported = true;
    if (typeof Ctor.isConfigSupported === "function") {
      supported = await probeConfigSupported(Ctor, this._encoderConfig());
    }
    if (!supported) {
      this._encoding = "pcm-fallback";
      return false;
    }
    var self = this;
    var encoder = null;
    try {
      encoder = new Ctor({
        output: function (chunk) {
          self._handleEncodedChunk(chunk);
        },
        error: function (err) {
          self._handleEncoderError(err);
        },
      });
      encoder.configure(this._encoderConfig());
    } catch (e) {
      this._emitError(e, "encoder-configure");
      try {
        if (encoder && typeof encoder.close === "function") encoder.close();
      } catch (e2) { /* broken encoder */ }
      this._encoding = "pcm-fallback";
      return false;
    }
    this._encoder = encoder;
    this._encoding = "opus";
    return true;
  };

  /**
   * Acquire the microphone and start streaming encoded frames.
   * Resolves true when capture is running (Opus or PCM fallback).
   */
  OpusMicCaptureV10.prototype.start = async function () {
    if (this._running) return true;
    if (!this.available) {
      this._emitError(new Error("v10-audio-opus: getUserMedia unavailable"), "getUserMedia");
      return false;
    }
    var stream = null;
    try {
      stream = await this._navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          sampleRate: this._sampleRate,
        },
      });
    } catch (e) {
      this._emitError(e, "getUserMedia");
      return false;
    }
    if (!stream) {
      this._emitError(new Error("v10-audio-opus: getUserMedia returned no stream"), "getUserMedia");
      return false;
    }
    this._stream = stream;

    var ctx = this._ensureContext();
    if (!ctx || typeof ctx.createMediaStreamSource !== "function") {
      this._emitError(new Error("v10-audio-opus: AudioContext unavailable"), "audio-context");
      this._stopTracks();
      this._stream = null;
      return false;
    }

    await this._setupEncoder();

    var self = this;
    try {
      this._source = ctx.createMediaStreamSource(stream);
      if (typeof ctx.createScriptProcessor !== "function") {
        throw new Error("v10-audio-opus: createScriptProcessor unavailable");
      }
      this._processor = ctx.createScriptProcessor(4096, this._channels, this._channels);
      this._processor.onaudioprocess = function (event) {
        self._handleAudioProcess(event);
      };
      this._zeroGain = typeof ctx.createGain === "function" ? ctx.createGain() : null;
      if (this._zeroGain && this._zeroGain.gain) this._zeroGain.gain.value = 0;
      this._source.connect(this._processor);
      if (this._zeroGain && typeof this._processor.connect === "function") {
        this._processor.connect(this._zeroGain);
        if (ctx.destination && typeof this._zeroGain.connect === "function") {
          this._zeroGain.connect(ctx.destination);
        }
      } else if (ctx.destination && typeof this._processor.connect === "function") {
        this._processor.connect(ctx.destination);
      }
    } catch (e) {
      this._emitError(e, "audio-graph");
      this._teardownGraph(false);
      this._stopTracks();
      this._stream = null;
      return false;
    }

    this._running = true;
    this._stopped = false;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      try {
        var p = ctx.resume();
        if (p && typeof p.catch === "function") p.catch(function () {});
      } catch (e) { /* gesture-bound hosts resume on next gesture */ }
    }
    this._emitStatus("running");
    return true;
  };

  OpusMicCaptureV10.prototype._stopTracks = function () {
    if (!this._stream) return;
    var tracks = [];
    try {
      if (typeof this._stream.getTracks === "function") tracks = this._stream.getTracks() || [];
      else if (typeof this._stream.getAudioTracks === "function") tracks = this._stream.getAudioTracks() || [];
    } catch (e) {
      tracks = [];
    }
    for (var i = 0; i < tracks.length; i++) {
      try {
        if (tracks[i] && typeof tracks[i].stop === "function") tracks[i].stop();
      } catch (e) { /* already stopped */ }
    }
  };

  OpusMicCaptureV10.prototype._teardownGraph = function (closeContext) {
    if (this._processor) {
      try {
        this._processor.onaudioprocess = null;
      } catch (e) { /* read-only in exotic hosts */ }
      try {
        if (typeof this._processor.disconnect === "function") this._processor.disconnect();
      } catch (e) { /* detached */ }
      this._processor = null;
    }
    if (this._source) {
      try {
        if (typeof this._source.disconnect === "function") this._source.disconnect();
      } catch (e) { /* detached */ }
      this._source = null;
    }
    if (this._zeroGain) {
      try {
        if (typeof this._zeroGain.disconnect === "function") this._zeroGain.disconnect();
      } catch (e) { /* detached */ }
      this._zeroGain = null;
    }
    if (this._encoder) {
      try {
        if (typeof this._encoder.flush === "function") {
          var fp = this._encoder.flush();
          if (fp && typeof fp.catch === "function") fp.catch(function () {});
        }
      } catch (e) { /* flush raced close */ }
      try {
        if (typeof this._encoder.close === "function") this._encoder.close();
      } catch (e) { /* already closed */ }
      this._encoder = null;
    }
    if (closeContext && this._ctx && this._ownsContext) {
      try {
        if (typeof this._ctx.close === "function") this._ctx.close();
      } catch (e) { /* already closed */ }
      this._ctx = null;
    }
  };

  /** Stop capture: disconnect graph, stop tracks, close encoder. */
  OpusMicCaptureV10.prototype.stop = function () {
    this._running = false;
    this._stopped = true;
    this._pending.length = 0;
    this._teardownGraph(true);
    this._stopTracks();
    this._stream = null;
    this._encoding = "none";
    this._emitStatus("stopped");
  };
  OpusMicCaptureV10.prototype.destroy = OpusMicCaptureV10.prototype.stop;
  OpusMicCaptureV10.prototype.close = OpusMicCaptureV10.prototype.stop;

  OpusMicCaptureV10.prototype.setMuted = function (next) {
    this.muted = !!next;
  };
  OpusMicCaptureV10.prototype.setMute = OpusMicCaptureV10.prototype.setMuted;

  OpusMicCaptureV10.prototype._handleEncoderError = function (err) {
    this.encodeErrors++;
    this._emitError(err, "encoder");
    // Fall back to PCM for subsequent frames rather than going silent.
    this._encoderBroken = true;
    this._encoding = "pcm-fallback";
    if (this._encoder) {
      try {
        if (typeof this._encoder.close === "function") this._encoder.close();
      } catch (e) { /* already closed */ }
      this._encoder = null;
    }
  };

  OpusMicCaptureV10.prototype._handleAudioProcess = function (event) {
    if (!this._running || !event || !event.inputBuffer) return;
    if (this.muted) {
      this.suppressedFrames++;
      return;
    }
    var samples = mixdownMono(event.inputBuffer);
    for (var i = 0; i < samples.length; i++) this._pending.push(samples[i]);
    while (this._pending.length >= this._frameSamples) {
      var frame = this._pending.splice(0, this._frameSamples);
      this._processFrame(new Float32Array(frame));
    }
  };

  OpusMicCaptureV10.prototype._processFrame = function (samples) {
    this.framesCaptured++;
    if (this.muted) {
      this.suppressedFrames++;
      return;
    }
    var useEncoder =
      this._encoding === "opus" && !!this._encoder && !this._encoderBroken && !!this._AudioDataCtor;
    if (useEncoder) {
      var audioData = null;
      var encoded = false;
      try {
        var f32 = new Float32Array(samples);
        var bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
        audioData = new this._AudioDataCtor({
          format: "f32-planar",
          sampleRate: this._sampleRate,
          numberOfFrames: samples.length,
          numberOfChannels: this._channels,
          timestamp: this._timestampUs,
          data: bytes,
        });
        this._timestampUs += this._frameDurationMs * 1000;
        this._encoder.encode(audioData);
        encoded = true;
      } catch (e) {
        this.encodeErrors++;
        this._emitError(e, "encode");
        this._encoderBroken = true;
        this._encoding = "pcm-fallback";
        if (this._encoder) {
          try {
            if (typeof this._encoder.close === "function") this._encoder.close();
          } catch (e2) { /* already closed */ }
          this._encoder = null;
        }
      } finally {
        // The caller owns AudioData lifetime even after encode().
        if (audioData) {
          try {
            if (typeof audioData.close === "function") audioData.close();
          } catch (e) { /* double close is harmless */ }
        }
      }
      if (encoded) return; // output callback emits the wrapped frame
    }
    this._emitPacket(floatToS16le(samples));
  };

  OpusMicCaptureV10.prototype._handleEncodedChunk = function (chunk) {
    if (!chunk) return;
    try {
      var bytes = null;
      if (typeof chunk.copyTo === "function" && typeof chunk.byteLength === "number") {
        bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
      } else {
        bytes = toUint8(chunk.data || chunk);
      }
      if (bytes && bytes.length > 0) {
        this.encodedFrames++;
        this._emitPacket(bytes);
      }
    } catch (e) {
      this.encodeErrors++;
      this._emitError(e, "encoder-output");
    } finally {
      try {
        if (typeof chunk.close === "function") chunk.close();
      } catch (e) { /* double close is harmless */ }
    }
  };

  OpusMicCaptureV10.prototype._emitPacket = function (payload) {
    if (!this._running) return false;
    if (this.muted) {
      this.suppressedFrames++;
      return false;
    }
    var bytes = toUint8(payload);
    if (!bytes || bytes.length === 0) return false;
    var frame = encodeYrm1Frame({
      type: FrameType.AUDIO_MIC_OPUS,
      payload: bytes,
      seq: this._seq,
      timestampMs: this._seq * this._frameDurationMs,
      roomId: this._roomId,
      width: this._channels,
      height: this._sampleRate,
    });
    this._seq++;
    this.framesSent++;
    this.bytesSent += frame.length;
    safeCall(this.onMicFrame, frame, null);
    return true;
  };

  /** Live telemetry snapshot. */
  OpusMicCaptureV10.prototype.getStats = function () {
    return {
      available: this.available,
      running: this._running,
      started: this._running,
      muted: this.muted,
      encoding: this._encoding,
      codec: this._encoding === "opus" ? OPUS_CODEC : this._encoding,
      sampleRate: this._sampleRate,
      channels: this._channels,
      bitrate: this._bitrate,
      frameDurationMs: this._frameDurationMs,
      frameSamples: this._frameSamples,
      roomId: this._roomId,
      roomIdHash: roomIdHash(this._roomId),
      framesCaptured: this.framesCaptured,
      framesEncoded: this.encodedFrames,
      encodedFrames: this.encodedFrames,
      framesSent: this.framesSent,
      packetsSent: this.framesSent,
      bytesSent: this.bytesSent,
      suppressedFrames: this.suppressedFrames,
      framesSuppressed: this.suppressedFrames,
      encodeErrors: this.encodeErrors,
      nextSeq: this._seq,
      seq: this._seq,
      hasStream: !!this._stream,
      encoderReady: !!this._encoder,
    };
  };

  /* ------------------------------------------------------------------ */
  /* Exports (UMD)                                                      */
  /* ------------------------------------------------------------------ */

  var api = {
    FrameType: FrameType,
    FrameFlags: FrameFlags,
    FRAME_MAGIC: FRAME_MAGIC,
    HEADER_SIZE: HEADER_SIZE,
    PROTOCOL_VERSION: PROTOCOL_VERSION,
    OPUS_CODEC: OPUS_CODEC,
    DEFAULT_SAMPLE_RATE: DEFAULT_SAMPLE_RATE,
    PLAYER_CHANNELS: PLAYER_CHANNELS,
    MIC_CHANNELS: MIC_CHANNELS,
    MIC_BITRATE: MIC_BITRATE,
    FRAME_DURATION_MS: FRAME_DURATION_MS,
    JITTER_MIN_MS: JITTER_MIN_MS,
    JITTER_MAX_MS: JITTER_MAX_MS,
    JITTER_DEFAULT_TARGET_MS: JITTER_DEFAULT_TARGET_MS,
    MIC_AUDIO_CONSTRAINTS: MIC_AUDIO_CONSTRAINTS,
    roomIdHash: roomIdHash,
    encodeYrm1Frame: encodeYrm1Frame,
    encodeMediaFrame: encodeYrm1Frame,
    decodeYrm1Frame: decodeYrm1Frame,
    parseYrm1Frame: decodeYrm1Frame,
    decodeHeader: decodeYrm1Frame,
    floatToS16le: floatToS16le,
    OpusAudioPlayerV10: OpusAudioPlayerV10,
    OpusMicCaptureV10: OpusMicCaptureV10,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.YoYoAudioOpusV10 = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
