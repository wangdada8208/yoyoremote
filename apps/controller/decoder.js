/* YoYoRemote controller — multi-codec high-performance frame decoder + E2EE.
 *
 * Supported media frame types (32-byte YRM1 big-endian header, version=1):
 *   1  VIDEO_RGBA       raw RGBA8888 keyframe
 *   2  VIDEO_TILE_DIFF  64x64 dirty-rect tiles: u16 tileCount, then tileCount x
 *                       [x:u16 y:u16 w:u16 h:u16 codec:u8(0=raw|1=deflate-raw)
 *                        dataLen:u32 bytes]
 *   3  VIDEO_JPEG       raw JPEG -> Blob + createImageBitmap
 *   9  VIDEO_H265       one H.265 NAL unit / access unit; w/h = dims (v8)
 *   10 VIDEO_AV1        one AV1 temporal unit (OBU sequence); w/h = dims (v8)
 *   11 CURSOR_SHAPE     [u32 shapeId][u16 hotX][u16 hotY][u8 fmt][u8 sysId][data] (v8)
 *   12 MEDIA_FEEDBACK   header width=kind(1=NACK,2=PLI,3=FIR,4=FEC), height=extra (v8)
 *   13 AUDIO_MIC_OPUS   header width=channels, height=sampleRateHz; payload=Opus (v8)
 *   6  FILE_CHUNK       [u32 offHi][u32 offLo][u16 flags][sha256?32B][data]
 *   7  E2EE_WRAPPED     [u8 ver=1][u16 ivLen][iv][u16 tagLen][tag][ciphertext]
 *                       AES-256-GCM over inner YRM1 frame, ECDH P-256 SPKI KDF
 *
 * Zero bundler — classic script exposing window.YoYoDecoder (also CJS export).
 */
(function (root) {
  "use strict";

  var FrameType = {
    VIDEO_RGBA: 1,
    VIDEO_TILE_DIFF: 2,
    VIDEO_JPEG: 3,
    VIDEO_H264: 4,
    AUDIO_OPUS: 5,
    FILE_CHUNK: 6,
    E2EE_WRAPPED: 7,
    TUNNEL_DATA: 8,
    VIDEO_H265: 9,
    VIDEO_AV1: 10,
    CURSOR_SHAPE: 11,
    MEDIA_FEEDBACK: 12,
    AUDIO_MIC_OPUS: 13,
  };

  /** CURSOR_SHAPE payload format byte (payload offset 8). Matches protocol. */
  var CursorFormat = {
    RGBA: 0,
    DEFLATE_RGBA: 1,
    HIDDEN: 2,
    SYSTEM: 3,
  };

  /** MEDIA_FEEDBACK sub-types (header width = kind, height = extra). */
  var MediaFeedbackKind = {
    NACK: 1,
    PLI: 2,
    FIR: 3,
    FEC_REPAIR: 4,
  };

  /** CURSOR_SHAPE prefix: [u32 shapeId][u16 hotX][u16 hotY][u8 format][u8 systemCursorId]. */
  var CURSOR_SHAPE_PREFIX_LEN = 10;
  var MEDIA_FEEDBACK_NACK_MAX = 1024;

  var FrameFlags = {
    KEYFRAME: 1 << 0,
    LOW_LATENCY: 1 << 1,
    COMPRESSED: 1 << 2,
    ENCRYPTED: 1 << 3,
    DROPPABLE: 1 << 4,
  };

  function isDroppableVideoFrameType(type) {
    return (
      type === FrameType.VIDEO_RGBA ||
      type === FrameType.VIDEO_TILE_DIFF ||
      type === FrameType.VIDEO_JPEG ||
      type === FrameType.VIDEO_H264 ||
      type === FrameType.VIDEO_H265 ||
      type === FrameType.VIDEO_AV1
    );
  }

  /** TUNNEL_DATA payload flags. */
  var TunnelFlags = {
    FIN: 1 << 0,
  };

  var HEADER_SIZE = 32;
  var FILE_CHUNK_FLAG_LAST = 1 << 0;
  var FILE_CHUNK_FLAG_SHA256 = 1 << 1;
  /** TUNNEL_DATA payload header: seq(u32) + flags(u8) = 5 bytes; tunnelIdHash is in header.width. */
  var TUNNEL_HEADER_SIZE = 5;

  /** Feature probe: real WebCodecs VideoDecoder path (false in happy-dom etc). */
  function lookupCtor(name) {
    try {
      if (typeof globalThis !== "undefined" && globalThis[name]) return globalThis[name];
    } catch (e) { /* non-browser sandbox */ }
    return null;
  }

  var WEB_CODECS_AVAILABLE = !!(lookupCtor("VideoDecoder") && lookupCtor("EncodedVideoChunk"));

  function decodeHeader(buf) {
    if (!buf || buf.byteLength < HEADER_SIZE) return null;
    var u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (view.getUint32(0, false) !== 0x59524d31) return null;
    if (view.getUint8(4) !== 1) return null;
    var payloadLen = view.getUint32(28, false);
    if (u8.byteLength < HEADER_SIZE + payloadLen) return null;
    return {
      version: 1,
      type: view.getUint8(5),
      flags: view.getUint16(6, false),
      seq: view.getUint32(8, false),
      timestampMs: view.getUint32(12, false),
      roomIdHash: view.getUint32(16, false),
      width: view.getUint32(20, false),
      height: view.getUint32(24, false),
      payloadLen: payloadLen,
      payload: u8.subarray(HEADER_SIZE, HEADER_SIZE + payloadLen),
    };
  }

  function decodeFileChunk(frame) {
    var p = frame.payload;
    if (!p || p.byteLength < 10) return null;
    var view = new DataView(p.buffer, p.byteOffset, p.byteLength);
    var offHi = view.getUint32(0, false);
    var offLo = view.getUint32(4, false);
    var flags = view.getUint16(8, false);
    var off = 10;
    var sha256 = null;
    if ((flags & FILE_CHUNK_FLAG_SHA256) !== 0) {
      if (p.byteLength < off + 32) return null;
      sha256 = p.subarray(off, off + 32);
      off += 32;
    }
    return {
      transferIdHash: frame.width,
      chunkSizeMax: frame.height,
      offset: offHi * 0x100000000 + offLo,
      flags: flags,
      last: (flags & FILE_CHUNK_FLAG_LAST) !== 0,
      sha256: sha256,
      data: p.subarray(off),
    };
  }

  /**
   * Decode a TUNNEL_DATA frame (type 8) into `{ tunnelIdHash, seq, fin, data }`.
   *
   * Wire layout (frozen YRP v3): header.width = tunnelIdHash;
   * payload = [u32be seq][u8 flags(bit0=FIN)][bytes].
   * `data` is a zero-copy view over the frame payload.
   */
  function decodeTunnelChunk(frame) {
    var p = frame && frame.payload;
    if (!p || p.byteLength < TUNNEL_HEADER_SIZE) return null;
    var view = new DataView(p.buffer, p.byteOffset, p.byteLength);
    var flags = view.getUint8(4);
    return {
      tunnelIdHash: frame.width >>> 0,
      seq: view.getUint32(0, false),
      flags: flags,
      fin: (flags & TunnelFlags.FIN) !== 0,
      data: p.subarray(TUNNEL_HEADER_SIZE),
    };
  }

  /**
   * Decode a CURSOR_SHAPE frame (type 11). Returns
   * `{ width, height, shapeId, hotX, hotY, format, formatName, systemCursorId, data }`
   * (`data` is a zero-copy view over the pixel bytes), or null when the frame
   * is not CURSOR_SHAPE or its payload is truncated/malformed (bad format
   * byte, RGBA length mismatch, or trailing bytes on HIDDEN/SYSTEM).
   * DEFLATE_RGBA bytes are passed through un-inflated for the consumer.
   */
  function decodeCursorShape(frame) {
    if (!frame || frame.type !== FrameType.CURSOR_SHAPE) return null;
    var p = frame.payload;
    if (!p || p.byteLength < CURSOR_SHAPE_PREFIX_LEN) return null;
    var view = new DataView(p.buffer, p.byteOffset, p.byteLength);
    var format = view.getUint8(8);
    if (
      format !== CursorFormat.RGBA &&
      format !== CursorFormat.DEFLATE_RGBA &&
      format !== CursorFormat.HIDDEN &&
      format !== CursorFormat.SYSTEM
    ) {
      return null;
    }
    var data = p.subarray(CURSOR_SHAPE_PREFIX_LEN);
    var w = frame.width;
    var h = frame.height;
    if (format === CursorFormat.RGBA) {
      if (w < 1 || h < 1 || data.byteLength !== w * h * 4) return null;
    } else if (format === CursorFormat.DEFLATE_RGBA) {
      if (w < 1 || h < 1 || data.byteLength === 0) return null;
    } else if (data.byteLength !== 0) {
      return null; // HIDDEN / SYSTEM carry no pixel bytes.
    }
    return {
      width: w,
      height: h,
      shapeId: view.getUint32(0, false),
      hotX: view.getUint16(4, false),
      hotY: view.getUint16(6, false),
      format: format,
      formatName:
        format === CursorFormat.RGBA
          ? "rgba"
          : format === CursorFormat.DEFLATE_RGBA
            ? "deflate-rgba"
            : format === CursorFormat.HIDDEN
              ? "hidden"
              : "system",
      systemCursorId: view.getUint8(9),
      data: data,
    };
  }

  /**
   * Decode a MEDIA_FEEDBACK frame (type 12). Header width = kind, height =
   * extra. Returns `{ kind, extra, seqs? | baseSeq?, groupSize?, repairIdx?,
   * parity? }`, or null when malformed (unknown kind, NACK count/length
   * mismatch, non-empty PLI/FIR payload, or short FEC_REPAIR payload).
   */
  function decodeMediaFeedback(frame) {
    if (!frame || frame.type !== FrameType.MEDIA_FEEDBACK) return null;
    var kind = frame.width;
    var extra = frame.height;
    var p = frame.payload;
    if (!p) return null;
    switch (kind) {
      case MediaFeedbackKind.NACK: {
        if (p.byteLength < 2) return null;
        var nv = new DataView(p.buffer, p.byteOffset, p.byteLength);
        var count = nv.getUint16(0, false);
        if (count < 1 || count > MEDIA_FEEDBACK_NACK_MAX) return null;
        if (p.byteLength !== 2 + count * 4) return null;
        var seqs = [];
        for (var i = 0; i < count; i++) seqs.push(nv.getUint32(2 + i * 4, false));
        return { kind: kind, extra: extra, seqs: seqs };
      }
      case MediaFeedbackKind.PLI:
      case MediaFeedbackKind.FIR:
        if (p.byteLength !== 0) return null;
        return { kind: kind, extra: extra };
      case MediaFeedbackKind.FEC_REPAIR: {
        if (p.byteLength < 9) return null;
        var fv = new DataView(p.buffer, p.byteOffset, p.byteLength);
        var groupSize = fv.getUint16(4, false);
        if (groupSize < 1) return null;
        return {
          kind: kind,
          extra: extra,
          baseSeq: fv.getUint32(0, false),
          groupSize: groupSize,
          repairIdx: fv.getUint16(6, false),
          parity: p.subarray(8),
        };
      }
      default:
        return null;
    }
  }

  /**
   * Decode an XorFecEngine parity blob (`[u32be maxLen][u32be len0..lenK-1][parity]`)
   * from a decoded `MEDIA_FEEDBACK` `FEC_REPAIR` object. Returns null if malformed.
   */
  function decodeFecRepairBlob(fb) {
    if (!fb || fb.kind !== MediaFeedbackKind.FEC_REPAIR || !fb.parity) return null;
    var blob = fb.parity;
    var groupSize = fb.groupSize >>> 0;
    if (groupSize < 1 || groupSize > 65535) return null;
    var headerLen = 4 + groupSize * 4;
    if (blob.byteLength < headerLen) return null;
    var view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    var maxLen = view.getUint32(0, false);
    if (maxLen === 0 || blob.byteLength - headerLen !== maxLen) return null;
    var lengths = [];
    for (var i = 0; i < groupSize; i++) {
      lengths.push(view.getUint32(4 + i * 4, false));
    }
    return {
      baseSeq: fb.baseSeq >>> 0,
      groupSize: groupSize,
      repairIdx: (fb.repairIdx || 0) >>> 0,
      stride: fb.extra && fb.extra > 1 ? (fb.extra >>> 0) : 1,
      maxLen: maxLen,
      lengths: lengths,
      parity: blob.subarray(headerLen, headerLen + maxLen),
    };
  }

  /**
   * Decode an AUDIO_MIC_OPUS frame (type 13, controller->agent mic audio).
   * Header width = channels, height = sampleRateHz, payload = one Opus
   * packet. Returns `{ channels, sampleRateHz, opusPacket }` or null.
   */
  function decodeMicOpus(frame) {
    if (!frame || frame.type !== FrameType.AUDIO_MIC_OPUS) return null;
    return {
      channels: frame.width,
      sampleRateHz: frame.height,
      opusPacket: frame.payload,
    };
  }

  /**
   * Annex-B -> NAL unit boundaries (3- or 4-byte start codes). Views, no copy.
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

  /** NAL unit type = low 5 bits of the NAL header (first byte). */
  function nalType(nal) {
    return nal.length ? nal[0] & 0x1f : -1;
  }

  /** SPS (7) / PPS (8) units in an access unit, used for decoderConfig. */
  function extractParamSets(bytes) {
    var sets = [];
    var nals = splitAnnexB(bytes);
    for (var i = 0; i < nals.length; i++) {
      var t = nalType(nals[i]);
      if (t === 7 || t === 8) sets.push(nals[i]);
    }
    return sets;
  }

  /** True when the access unit carries an IDR slice (type 5). */
  function hasIdr(bytes) {
    var nals = splitAnnexB(bytes);
    for (var i = 0; i < nals.length; i++) {
      if (nalType(nals[i]) === 5) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // H.264 WebCodecs decoder front-end
  //
  // Degrades gracefully: without WebCodecs the handle reports
  // `available === false` and every method is a safe no-op, so callers need no
  // feature checks of their own (e.g. happy-dom test runs).
  // ---------------------------------------------------------------------------

  function createH264Decoder(opts) {
    opts = opts || {};
    if (!WEB_CODECS_AVAILABLE) {
      return {
        available: false,
        decode: function () { return false; },
        reset: function () {},
        destroy: function () {},
      };
    }

    var canvas = opts.canvas || null;
    var ctx = canvas && canvas.getContext ? canvas.getContext("2d", { alpha: false }) : null;
    var onFrame = typeof opts.onFrame === "function" ? opts.onFrame : null;
    var onStatus = typeof opts.onStatus === "function" ? opts.onStatus : null;
    var decoder = null;
    var destroyed = false;
    var configuredWidth = 0;
    var configuredHeight = 0;

    function emit(status) {
      if (!onStatus) return;
      try { onStatus(status); } catch (e) { /* consumer bugs must not break decoding */ }
    }

    function configure(d, w, h) {
      var cfg = { codec: "avc1.42E01E" };
      if (w > 0 && h > 0) {
        cfg.codedWidth = w;
        cfg.codedHeight = h;
      }
      d.configure(cfg);
      configuredWidth = w;
      configuredHeight = h;
    }

    function ensure(w, h) {
      if (decoder || destroyed) return decoder;
      try {
        decoder = new VideoDecoder({
          output: function (frame) {
            try {
              if (ctx && frame && typeof ctx.drawImage === "function") ctx.drawImage(frame, 0, 0);
            } catch (e) { /* renderer gone mid-frame */ }
            try { if (frame && frame.close) frame.close(); } catch (e) {}
            if (onFrame) { try { onFrame(); } catch (e) {} }
          },
          error: function (err) {
            emit("error");
            try { if (decoder) decoder.reset(); } catch (e) {}
            decoder = null;
            if (err) emit(String(err && err.message ? err.message : err));
          },
        });
        configure(decoder, w, h);
        emit("ready");
      } catch (e) {
        // A description-free config is the last resort before giving up.
        try {
          if (!decoder) decoder = new VideoDecoder({ output: function () {}, error: function () {} });
          configure(decoder, 0, 0);
        } catch (e2) {
          emit("unsupported");
          decoder = null;
        }
      }
      return decoder;
    }

    return {
      get available() { return true; },

      /** Feed one Annex-B access unit; true when the chunk was queued. */
      decode: function (frame) {
        if (destroyed || !frame || !frame.payload || !frame.payload.byteLength) return false;
        var key = !!(frame.flags & FrameFlags.KEYFRAME) || hasIdr(frame.payload);
        var w = frame.width || configuredWidth;
        var h = frame.height || configuredHeight;
        var d = key ? ensure(w, h) : decoder;
        if (!d) return false;
        try {
          d.decode(
            new EncodedVideoChunk({
              type: key ? "key" : "delta",
              timestamp: (frame.timestampMs != null ? frame.timestampMs : 0) * 1000,
              data: frame.payload,
            }),
          );
          return true;
        } catch (e) {
          emit("decode-error");
          return false;
        }
      },

      reset: function () {
        if (!decoder) return;
        try { decoder.reset(); } catch (e) {}
      },

      destroy: function () {
        destroyed = true;
        if (!decoder) return;
        try { decoder.close(); } catch (e) {}
        decoder = null;
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Web Audio API playback (Opus payloads) with mute / volume control
  // ---------------------------------------------------------------------------


  var AUDIO_CONTEXT_AVAILABLE = !!(lookupCtor("AudioContext") || lookupCtor("webkitAudioContext"));

  function createAudioPlayer(opts) {
    opts = opts || {};
    var Ctor = lookupCtor("AudioContext") || lookupCtor("webkitAudioContext");
    var supported = !!Ctor;
    var ctx = null;
    var gain = null;
    var muted = false;
    var volume = 1;
    var onPacket = typeof opts.onPacket === "function" ? opts.onPacket : null;

    function ensureCtx() {
      if (ctx || !supported) return ctx;
      try {
        ctx = new Ctor();
        gain = ctx.createGain();
        gain.gain.value = muted ? 0 : volume;
        gain.connect(ctx.destination);
      } catch (e) {
        ctx = null;
        gain = null;
        supported = false;
      }
      return ctx;
    }

    return {
      get supported() { return supported; },
      get muted() { return muted; },
      get volume() { return volume; },

      /** Queue one Opus packet for decode + playback. True when accepted. */
      play: function (payload) {
        if (!supported || muted || !payload) return false;
        var c = ensureCtx();
        if (!c || typeof c.decodeAudioData !== "function") return false;
        try {
          var u8 = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
          var ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
          c.decodeAudioData(
            ab,
            function (buffer) {
              try {
                var src = c.createBufferSource();
                src.buffer = buffer;
                src.connect(gain);
                src.start();
              } catch (e) { /* playback errors are non-fatal */ }
              if (onPacket) { try { onPacket(buffer); } catch (e) {} }
            },
            function () {},
          );
          return true;
        } catch (e) {
          return false;
        }
      },

      setMuted: function (next) {
        muted = !!next;
        if (gain) gain.gain.value = muted ? 0 : volume;
      },

      setVolume: function (next) {
        volume = Math.max(0, Math.min(1, Number(next) || 0));
        if (gain && !muted) gain.gain.value = volume;
      },

      close: function () {
        if (!ctx) return;
        try { ctx.close(); } catch (e) {}
        ctx = null;
        gain = null;
      },
    };
  }

  // ---------------------------------------------------------------------------
  // E2EE session (ECDH P-256 SPKI + SHA-256 KDF + AES-256-GCM)
  // Matches packages/agent/src/e2ee.ts byte-for-byte.
  // ---------------------------------------------------------------------------

  var cryptoObj = typeof crypto !== "undefined" ? crypto : null;
  var subtle = cryptoObj && cryptoObj.subtle ? cryptoObj.subtle : null;

  function b64enc(buf) {
    var bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function b64dec(str) {
    var s = atob(str);
    var bytes = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes;
  }

  function hexToBytes(hex) {
    var s = typeof hex === "string" ? hex : "";
    if (/^[0-9a-fA-F]*$/.test(s) && s.length % 2 === 0) {
      var out = new Uint8Array(s.length / 2);
      for (var i = 0; i < out.length; i++) {
        out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
      }
      return out;
    }
    return new TextEncoder().encode(s);
  }

  function bytesToHex(bytes) {
    var arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var out = "";
    for (var i = 0; i < arr.length; i++) {
      var h = arr[i].toString(16);
      out += h.length === 1 ? "0" + h : h;
    }
    return out;
  }

  function compareBytes(a, b) {
    var len = Math.min(a.length, b.length);
    for (var i = 0; i < len; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return a.length - b.length;
  }

  function E2eeSession() {
    this.keyPair = null;
    this.aesKey = null;
    this.prevKey = null;
    this.kek = null;
    this.roomKeyBytes = null;
    this.roomId = "";
    this.sharedSecret = null;
    this.localPubDer = null;
    this.peerPubDer = null;
    this.peerPublicKeyBase64 = null;
    this.epoch = 0;
    this.ready = false;
    this.publicKeyBase64 = null;
    this.sessionId = "e2ee-" + Date.now().toString(36);
  }

  function unwrapRoomKeyWithKek(kek, roomId, wrapped) {
    if (
      !kek ||
      !subtle ||
      !wrapped ||
      typeof wrapped.iv !== "string" ||
      typeof wrapped.tag !== "string" ||
      typeof wrapped.ciphertext !== "string"
    ) {
      return Promise.resolve(null);
    }
    var epoch = typeof wrapped.epoch === "number" && Number.isInteger(wrapped.epoch) ? wrapped.epoch : 0;
    var iv = b64dec(wrapped.iv);
    var tag = b64dec(wrapped.tag);
    var ct = b64dec(wrapped.ciphertext);
    var ctWithTag = new Uint8Array(ct.length + tag.length);
    ctWithTag.set(ct, 0);
    ctWithTag.set(tag, ct.length);
    var aad = new TextEncoder().encode("yoyoremote-room-key:v1:" + (roomId || "") + ":" + epoch);
    return subtle
      .decrypt({ name: "AES-GCM", iv: iv, additionalData: aad, tagLength: tag.length * 8 }, kek, ctWithTag)
      .then(function (plainBuf) {
        var raw = new Uint8Array(plainBuf);
        return raw.byteLength === 32 ? raw : null;
      })
      .catch(function () {
        return null;
      });
  }

  E2eeSession.prototype.init = function () {
    if (!subtle) return Promise.resolve(null);
    var self = this;
    return subtle
      .generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
      .then(function (kp) {
        self.keyPair = kp;
        return subtle.exportKey("spki", kp.publicKey);
      })
      .then(function (spki) {
        self.localPubDer = new Uint8Array(spki);
        self.publicKeyBase64 = b64enc(self.localPubDer);
        return { pubKey: self.publicKeyBase64, sessionId: self.sessionId };
      })
      .catch(function () {
        return null;
      });
  };

  E2eeSession.prototype.onAck = function (ack) {
    if (!ack || !ack.pubKey || !subtle || !this.keyPair) return Promise.resolve(false);
    var self = this;
    var spkiBytes = b64dec(ack.pubKey);
    self.peerPubDer = spkiBytes;
    self.peerPublicKeyBase64 = ack.pubKey;
    if (typeof ack.roomId === "string" && ack.roomId) self.roomId = ack.roomId;
    var encoder = new TextEncoder();
    return subtle
      .importKey("spki", spkiBytes, { name: "ECDH", namedCurve: "P-256" }, false, [])
      .then(function (peerPub) {
        return subtle.deriveBits({ name: "ECDH", public: peerPub }, self.keyPair.privateKey, 256);
      })
      .then(function (bits) {
        var secret = new Uint8Array(bits);
        self.sharedSecret = secret;
        var kdfInfo = encoder.encode("yoyoremote-e2ee-v1");
        var combinedKdf = new Uint8Array(secret.length + kdfInfo.length);
        combinedKdf.set(secret, 0);
        combinedKdf.set(kdfInfo, secret.length);

        var kekInfo = encoder.encode("yoyoremote-e2ee-kek-v1");
        var combinedKek = new Uint8Array(secret.length + kekInfo.length);
        combinedKek.set(secret, 0);
        combinedKek.set(kekInfo, secret.length);

        return Promise.all([
          subtle.digest("SHA-256", combinedKdf),
          subtle.digest("SHA-256", combinedKek),
        ]);
      })
      .then(function (digests) {
        var pairwiseKeyBytes = digests[0];
        var kekBytes = digests[1];
        return subtle
          .importKey("raw", kekBytes, { name: "AES-GCM" }, false, ["decrypt", "encrypt"])
          .then(function (kekKey) {
            self.kek = kekKey;
            if (ack.wrappedRoomKey) {
              var roomEpoch =
                typeof ack.wrappedRoomKey.epoch === "number" && Number.isInteger(ack.wrappedRoomKey.epoch)
                  ? ack.wrappedRoomKey.epoch
                  : typeof ack.roomKeyEpoch === "number" && Number.isInteger(ack.roomKeyEpoch)
                    ? ack.roomKeyEpoch
                    : 0;
              return unwrapRoomKeyWithKek(kekKey, self.roomId, ack.wrappedRoomKey).then(function (rawRoomKey) {
                if (!rawRoomKey) return false;
                return subtle
                  .importKey("raw", rawRoomKey, { name: "AES-GCM" }, false, ["decrypt", "encrypt"])
                  .then(function (aesKey) {
                    self.aesKey = aesKey;
                    self.roomKeyBytes = rawRoomKey;
                    self.prevKey = null;
                    self.epoch = roomEpoch;
                    self.ready = true;
                    return true;
                  });
              });
            }
            // Legacy pairwise single-viewer backward compatibility.
            return subtle
              .importKey("raw", pairwiseKeyBytes, { name: "AES-GCM" }, false, ["decrypt", "encrypt"])
              .then(function (aesKey) {
                self.aesKey = aesKey;
                self.roomKeyBytes = null;
                self.prevKey = null;
                self.epoch = 0;
                self.ready = true;
                return true;
              });
          });
      })
      .catch(function () {
        return false;
      });
  };

  /**
   * Apply a unicast `e2ee.room_key` rotation update wrapped under this member's KEK.
   * Retains `prevKey` for 1-epoch grace decryption of in-flight frames.
   */
  E2eeSession.prototype.applyRoomKeyUpdate = function (msg) {
    if (!this.ready || !this.kek || !subtle || !msg || !msg.wrappedRoomKey) {
      return Promise.resolve(false);
    }
    var wrapped = msg.wrappedRoomKey;
    var epoch =
      typeof wrapped.epoch === "number" && Number.isInteger(wrapped.epoch)
        ? wrapped.epoch
        : typeof msg.roomKeyEpoch === "number" && Number.isInteger(msg.roomKeyEpoch)
          ? msg.roomKeyEpoch
          : -1;
    if (epoch <= this.epoch) {
      return Promise.resolve(false);
    }
    var self = this;
    var roomId = typeof msg.roomId === "string" && msg.roomId ? msg.roomId : self.roomId;
    return unwrapRoomKeyWithKek(self.kek, roomId, wrapped)
      .then(function (rawRoomKey) {
        if (!rawRoomKey) return false;
        return subtle
          .importKey("raw", rawRoomKey, { name: "AES-GCM" }, false, ["decrypt", "encrypt"])
          .then(function (nextKey) {
            if (epoch <= self.epoch) return false;
            self.prevKey = self.aesKey;
            self.aesKey = nextKey;
            self.roomKeyBytes = rawRoomKey;
            self.epoch = epoch;
            return true;
          });
      })
      .catch(function () {
        return false;
      });
  };

  /**
   * Deterministically ratchet the active AES-256-GCM traffic key to `epoch` via HKDF-SHA256.
   * Mirrors `packages/agent/src/e2ee.ts` byte-for-byte, keeping `prevKey` for 1-epoch grace.
   */
  E2eeSession.prototype.rekey = function (epoch, saltHex, hkdfInfo) {
    if (!this.ready || !this.sharedSecret || !subtle) {
      return Promise.reject(new Error("E2EE session not ready"));
    }
    if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch <= this.epoch) {
      return Promise.reject(new Error("stale epoch " + epoch + " (current " + this.epoch + ")"));
    }
    var self = this;
    var salt = hexToBytes(saltHex);
    var label = typeof hkdfInfo === "string" && hkdfInfo.length > 0 ? hkdfInfo : "yoyoremote-e2ee-rekey";
    var encoder = new TextEncoder();
    var info = encoder.encode(label + ":epoch=" + epoch);
    var confirmInfo = encoder.encode(label + ":epoch=" + epoch + ":confirm");
    var ikm = self.roomKeyBytes || self.sharedSecret;
    var isRoomMode = !!self.roomKeyBytes;
    return subtle
      .importKey("raw", ikm, "HKDF", false, ["deriveKey", "deriveBits"])
      .then(function (baseKey) {
        return Promise.all([
          subtle.deriveBits(
            { name: "HKDF", hash: "SHA-256", salt: salt, info: info },
            baseKey,
            256
          ),
          subtle.deriveBits(
            { name: "HKDF", hash: "SHA-256", salt: salt, info: confirmInfo },
            baseKey,
            128
          ),
        ]);
      })
      .then(function (results) {
        var nextKeyBytes = new Uint8Array(results[0]);
        var confirmBits = results[1];
        return subtle
          .importKey("raw", nextKeyBytes, { name: "AES-GCM" }, false, ["decrypt", "encrypt"])
          .then(function (nextKey) {
            self.prevKey = self.aesKey;
            self.aesKey = nextKey;
            if (isRoomMode) self.roomKeyBytes = nextKeyBytes;
            self.epoch = epoch;
            return {
              epoch: self.epoch,
              confirmTagHex: bytesToHex(new Uint8Array(confirmBits)),
            };
          });
      });
  };

  /**
   * Compute Short Authentication String (SAS) safety code and 4-group hex fingerprint:
   *   SHA-256(sharedSecret || sorted(pubKeyA, pubKeyB) || "yoyoremote-sas-v1")
   * Mirrors `packages/agent/src/e2ee.ts` byte-for-byte.
   */
  E2eeSession.prototype.computeSasFingerprint = function () {
    if (!this.ready || !this.sharedSecret || !this.localPubDer || !this.peerPubDer || !subtle) {
      return Promise.resolve(null);
    }
    var firstPub = compareBytes(this.localPubDer, this.peerPubDer) <= 0 ? this.localPubDer : this.peerPubDer;
    var secondPub = firstPub === this.localPubDer ? this.peerPubDer : this.localPubDer;
    var sasInfo = new TextEncoder().encode("yoyoremote-sas-v1");
    var combined = new Uint8Array(
      this.sharedSecret.length + firstPub.length + secondPub.length + sasInfo.length
    );
    var off = 0;
    combined.set(this.sharedSecret, off);
    off += this.sharedSecret.length;
    combined.set(firstPub, off);
    off += firstPub.length;
    combined.set(secondPub, off);
    off += secondPub.length;
    combined.set(sasInfo, off);
    return subtle.digest("SHA-256", combined).then(function (buf) {
      var bytes = new Uint8Array(buf);
      var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      var num = dv.getUint32(0, false) % 1000000;
      var code = String(num);
      while (code.length < 6) code = "0" + code;
      var h = bytesToHex(bytes.subarray(0, 8));
      var hex = h.slice(0, 4) + "-" + h.slice(4, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16);
      return { code: code, hex: hex };
    });
  };

  /**
   * Wrap an inner YRM1 frame into an E2EE_WRAPPED YRM1 frame (cleartext 32B routing header).
   * Payload format matches `encodeE2eeWrappedPayload` in packages/protocol/src/frame.ts:
   *   [u8 ver=1][u16be ivLen][iv (12B)][u16be tagLen=16][tag (16B)][ciphertext]
   */
  E2eeSession.prototype.wrap = function (innerFrame, meta) {
    if (
      !this.ready ||
      !this.aesKey ||
      !subtle ||
      !cryptoObj ||
      typeof cryptoObj.getRandomValues !== "function" ||
      !innerFrame
    ) {
      return Promise.resolve(null);
    }
    var innerU8 =
      innerFrame instanceof Uint8Array
        ? innerFrame
        : ArrayBuffer.isView(innerFrame)
          ? new Uint8Array(innerFrame.buffer, innerFrame.byteOffset, innerFrame.byteLength)
          : new Uint8Array(innerFrame);
    if (innerU8.byteLength < HEADER_SIZE) return Promise.resolve(null);
    var innerHdr = decodeHeader(innerU8);
    var m = meta || {};
    var seq = typeof m.seq === "number" ? m.seq : (innerHdr ? innerHdr.seq : 0);
    var timestampMs =
      typeof m.timestampMs === "number"
        ? m.timestampMs
        : innerHdr
          ? innerHdr.timestampMs
          : (Date.now() >>> 0);
    var roomIdHash =
      typeof m.roomIdHash === "number" ? m.roomIdHash : (innerHdr ? innerHdr.roomIdHash : 0);
    var width = typeof m.width === "number" ? m.width : (innerHdr ? innerHdr.width : 0);
    var height = typeof m.height === "number" ? m.height : (innerHdr ? innerHdr.height : 0);
    var isKeyframe = false;
    if (typeof m.keyframe === "boolean") {
      isKeyframe = m.keyframe;
    } else if (innerHdr && (innerHdr.flags & FrameFlags.KEYFRAME) !== 0) {
      isKeyframe = true;
    }
    var flags = FrameFlags.ENCRYPTED;
    if (isKeyframe) flags |= FrameFlags.KEYFRAME;
    if (typeof m.lowLatency === "boolean") {
      if (m.lowLatency) flags |= FrameFlags.LOW_LATENCY;
    } else if (innerHdr && (innerHdr.flags & FrameFlags.LOW_LATENCY) !== 0) {
      flags |= FrameFlags.LOW_LATENCY;
    }
    var isDroppable = false;
    if (typeof m.droppable === "boolean") {
      isDroppable = m.droppable && !isKeyframe;
    } else if (innerHdr && !isKeyframe && isDroppableVideoFrameType(innerHdr.type)) {
      isDroppable = true;
    }
    if (isDroppable) flags |= FrameFlags.DROPPABLE;

    var iv = new Uint8Array(12);
    cryptoObj.getRandomValues(iv);
    var tagLen = 16;
    return subtle
      .encrypt({ name: "AES-GCM", iv: iv, tagLength: tagLen * 8 }, this.aesKey, innerU8)
      .then(function (encryptedBuf) {
        var ctWithTag = new Uint8Array(encryptedBuf);
        if (ctWithTag.byteLength < tagLen) return null;
        var ctLen = ctWithTag.byteLength - tagLen;
        var ct = ctWithTag.subarray(0, ctLen);
        var tag = ctWithTag.subarray(ctLen);
        var payloadLen = 1 + 2 + iv.length + 2 + tagLen + ctLen;
        var out = new Uint8Array(HEADER_SIZE + payloadLen);
        var dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
        // 32-byte cleartext YRM1 outer routing header
        dv.setUint32(0, 0x59524d31, false);
        dv.setUint8(4, 1);
        dv.setUint8(5, FrameType.E2EE_WRAPPED);
        dv.setUint16(6, flags, false);
        dv.setUint32(8, seq >>> 0, false);
        dv.setUint32(12, timestampMs >>> 0, false);
        dv.setUint32(16, roomIdHash >>> 0, false);
        dv.setUint32(20, width >>> 0, false);
        dv.setUint32(24, height >>> 0, false);
        dv.setUint32(28, payloadLen >>> 0, false);
        // E2EE_WRAPPED payload: [u8 ver=1][u16 ivLen][iv][u16 tagLen][tag][ciphertext]
        var off = HEADER_SIZE;
        dv.setUint8(off, 1);
        off += 1;
        dv.setUint16(off, iv.length, false);
        off += 2;
        out.set(iv, off);
        off += iv.length;
        dv.setUint16(off, tagLen, false);
        off += 2;
        out.set(tag, off);
        off += tagLen;
        out.set(ct, off);
        return out;
      })
      .catch(function () {
        return null;
      });
  };

  /** Unwrap E2EE_WRAPPED payload: [ver=1][u16 ivLen][iv][u16 tagLen][tag][ciphertext]. */
  E2eeSession.prototype.unwrap = function (payload) {
    if (!this.ready || !subtle || !payload || payload.byteLength < 6) {
      return Promise.resolve(null);
    }
    var view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    if (view.getUint8(0) !== 1) return Promise.resolve(null);
    var off = 1;
    var ivLen = view.getUint16(off, false);
    off += 2;
    if (payload.byteLength < off + ivLen + 2) return Promise.resolve(null);
    var iv = payload.subarray(off, off + ivLen);
    off += ivLen;
    var tagLen = view.getUint16(off, false);
    off += 2;
    if (payload.byteLength < off + tagLen) return Promise.resolve(null);
    var tag = payload.subarray(off, off + tagLen);
    off += tagLen;
    var ct = payload.subarray(off);
    // Web Crypto AES-GCM expects ciphertext || tag concatenated.
    var ctWithTag = new Uint8Array(ct.length + tag.length);
    ctWithTag.set(ct, 0);
    ctWithTag.set(tag, ct.length);
    var self = this;
    var algo = { name: "AES-GCM", iv: iv, tagLength: tagLen * 8 };
    return subtle
      .decrypt(algo, this.aesKey, ctWithTag)
      .then(function (plain) {
        return new Uint8Array(plain);
      })
      .catch(function () {
        if (!self.prevKey) return null;
        return subtle
          .decrypt(algo, self.prevKey, ctWithTag)
          .then(function (plain) {
            return new Uint8Array(plain);
          })
          .catch(function () {
            return null;
          });
      });
  };

  // ---------------------------------------------------------------------------
  // FrameDecoder
  // ---------------------------------------------------------------------------

  function FrameDecoder(opts) {
    opts = opts || {};
    this.canvas = opts.canvas || null;
    this.ctx = this.canvas && this.canvas.getContext ? this.canvas.getContext("2d", { alpha: false }) : null;
    this.onDecoded = typeof opts.onDecoded === "function" ? opts.onDecoded : null;
    this.onFileChunk = typeof opts.onFileChunk === "function" ? opts.onFileChunk : null;
    this.onTunnelChunk = typeof opts.onTunnelChunk === "function" ? opts.onTunnelChunk : null;
    this.onAudioPacket = typeof opts.onAudioPacket === "function" ? opts.onAudioPacket : null;
    // v8 optional planes: hardware cursor shapes, media feedback (NACK/PLI/
    // FIR/FEC), and H.265/AV1 codec frames. All are invoked defensively —
    // a throwing consumer callback must never break frame decoding.
    this.onCursorShape = typeof opts.onCursorShape === "function" ? opts.onCursorShape : null;
    this.onMediaFeedback = typeof opts.onMediaFeedback === "function" ? opts.onMediaFeedback : null;
    this.onVideoCodecFrame = typeof opts.onVideoCodecFrame === "function" ? opts.onVideoCodecFrame : null;
    this.onMicOpus = typeof opts.onMicOpus === "function" ? opts.onMicOpus : null;
    // v10: optional Opus playback via YoYoAudioOpusV10.OpusAudioPlayerV10
    // (real WebCodecs AudioDecoder + jitter buffer when present; the
    // legacy decodeAudioData player below stays as the fallback). Hosts
    // inject a player instance or let the decoder construct one lazily.
    this.onAudioOpus = typeof opts.onAudioOpus === "function" ? opts.onAudioOpus : null;
    this.onNackNeeded = typeof opts.onNackNeeded === "function" ? opts.onNackNeeded : null;
    this.onPliNeeded = typeof opts.onPliNeeded === "function" ? opts.onPliNeeded : null;
    this._opusPlayer = opts.opusPlayer || null;
    this._opusPlayerTried = !!this._opusPlayer;
    this.e2ee = opts.e2ee || null;

    // Real WebCodecs H.264 decode path; safe no-op when unavailable.
    this._h264 = createH264Decoder({
      canvas: this.canvas,
      onFrame: null,
      onStatus: opts.onH264Status,
    });
    this.h264Available = this._h264.available;

    // Web Audio Opus playback; safe no-op when unavailable.
    this._audio = createAudioPlayer({ onPacket: this.onAudioPacket });
    this.audioSupported = this._audio.supported;

    this.width = 0;
    this.height = 0;
    this.frames = 0;
    this.bytes = 0;
    this.lastDecodeMs = 0;
    this.lastCodec = "RGBA";
    this._lastSeq = -1;
    this._dsSupported = typeof DecompressionStream === "function";

    // Sequence gap tracking, rolling loss telemetry, NACK/PLI throttling, and
    // raw wire-frame ring buffer for FEC_REPAIR reconstruction (E2EE-safe).
    this._highestSeq = -1;
    this._missingSeqs = new Map();
    this._intervalReceived = 0;
    this._intervalLost = 0;
    this._totalReceived = 0;
    this._totalLost = 0;
    this.fecRecovered = 0;
    this._nackMinIntervalMs = typeof opts.nackMinIntervalMs === "number" ? opts.nackMinIntervalMs : 100;
    this._pliMinIntervalMs = typeof opts.pliMinIntervalMs === "number" ? opts.pliMinIntervalMs : 600;
    this._maxRecoveryWindow = typeof opts.maxRecoveryWindow === "number" ? opts.maxRecoveryWindow : 32;
    this._maxWireBuffer = typeof opts.maxWireBuffer === "number" ? opts.maxWireBuffer : 128;
    this._lastNackAt = 0;
    this._lastPliAt = 0;
    this._wireFrameBuffer = new Map();
    this._pendingRepairs = [];
  }

  FrameDecoder.prototype.reset = function (width, height) {
    if (!width || !height) return;
    this.width = width;
    this.height = height;
    if (this.canvas) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  };

  FrameDecoder.prototype._isVideoFrameType = function (type) {
    return (
      type === FrameType.VIDEO_RGBA ||
      type === FrameType.VIDEO_TILE_DIFF ||
      type === FrameType.VIDEO_JPEG ||
      type === FrameType.VIDEO_H264 ||
      type === FrameType.VIDEO_H265 ||
      type === FrameType.VIDEO_AV1
    );
  };

  /**
   * Shared frame dispatcher used for both cleartext frames and decrypted
   * E2EE_WRAPPED inner frames. Rejects nested E2EE_WRAPPED payloads.
   */
  FrameDecoder.prototype._dispatchFrame = function (frame, wireBytes, wasEncrypted) {
    if (!frame || frame.type === FrameType.E2EE_WRAPPED) return null;

    if (frame.type === FrameType.FILE_CHUNK) {
      var chunk = decodeFileChunk(frame);
      if (chunk && this.onFileChunk) this.onFileChunk(chunk);
      return frame;
    }

    if (frame.type === FrameType.TUNNEL_DATA) {
      var tunnel = decodeTunnelChunk(frame);
      if (tunnel && this.onTunnelChunk) this.onTunnelChunk(tunnel);
      return frame;
    }

    if (frame.type === FrameType.AUDIO_OPUS) {
      var played = false;
      if (this.onAudioOpus) {
        try { this.onAudioOpus(frame); } catch (e) { /* consumer bugs must not break decoding */ }
      }
      var player = this._ensureOpusPlayer();
      if (player) {
        try { played = player.play(frame) !== false; } catch (e) { played = false; }
      }
      if (!played && this._audio && this._audio.supported) this._audio.play(frame.payload);
      return frame;
    }

    // --- v8 binary planes (types 9-13). Malformed frames are dropped
    // silently (never throw); well-formed ones fan out to optional
    // callbacks. AUDIO_MIC_OPUS is controller->agent traffic: surfaced
    // only via onMicOpus, never played back as remote audio. ---
    if (frame.type === FrameType.CURSOR_SHAPE) {
      var cursor = decodeCursorShape(frame);
      if (cursor && this.onCursorShape) {
        try {
          this.onCursorShape(cursor);
        } catch (e) { /* consumer bugs must not break decoding */ }
      }
      return frame;
    }

    if (frame.type === FrameType.MEDIA_FEEDBACK) {
      var feedback = decodeMediaFeedback(frame);
      if (feedback && this.onMediaFeedback) {
        try {
          this.onMediaFeedback(feedback);
        } catch (e) { /* consumer bugs must not break decoding */ }
      }
      return frame;
    }

    if (frame.type === FrameType.AUDIO_MIC_OPUS) {
      var mic = decodeMicOpus(frame);
      if (mic && this.onMicOpus) {
        try {
          this.onMicOpus(mic);
        } catch (e) { /* consumer bugs must not break decoding */ }
      }
      return frame;
    }

    if (frame.type === FrameType.VIDEO_H264 || frame.type === FrameType.VIDEO_H265 || frame.type === FrameType.VIDEO_AV1) {
      if (wasEncrypted) {
        return this._decodeVideo(frame, wireBytes, true);
      }
      if (this._dispatchVideoCodecFrame(frame, false)) {
        this.bytes += wireBytes;
        return frame;
      }
      if (frame.type === FrameType.VIDEO_H264) {
        // Fallback to legacy _decodeH264 when WebCodecsPipeline is absent/inactive.
        return this._decodeVideo(frame, wireBytes, false, true);
      }
      this.lastCodec = frame.type === FrameType.VIDEO_H265 ? "H.265" : "AV1";
      this.frames++;
      return frame;
    }

    return this._decodeVideo(frame, wireBytes, wasEncrypted);
  };

  FrameDecoder.prototype.feed = function (buf) {
    var frame = decodeHeader(buf);
    if (!frame) return null;

    if (frame.type === FrameType.E2EE_WRAPPED) {
      if (!this.e2ee || !this.e2ee.ready) return null;
      var self = this;
      var u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      var wireCopy = new Uint8Array(u8.byteLength);
      wireCopy.set(u8);
      var wireLen = u8.byteLength;
      var outerSeq = frame.seq;
      this.e2ee.unwrap(frame.payload).then(function (inner) {
        if (!inner) return;
        var innerFrame = decodeHeader(inner);
        if (!innerFrame || innerFrame.type === FrameType.E2EE_WRAPPED) return;
        // Only track video frames in video sequence-gap/FEC ring so non-video
        // channels (FILE_CHUNK, TUNNEL_DATA, AUDIO_OPUS, CURSOR_SHAPE, etc.)
        // never trigger false NACK or PLI video recovery requests.
        if (self._isVideoFrameType(innerFrame.type)) {
          self._trackVideoWireFrame(outerSeq, wireCopy);
        }
        self._dispatchFrame(innerFrame, wireLen, true);
      });
      return frame;
    }

    if (this._isVideoFrameType(frame.type)) {
      this._trackVideoWireFrame(frame.seq, buf);
    }
    return this._dispatchFrame(frame, buf.byteLength, false);
  };

  FrameDecoder.prototype._storeWireFrame = function (seq, buf) {
    if (!buf || seq === undefined || seq === null) return;
    var u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var copy = new Uint8Array(u8.byteLength);
    copy.set(u8);
    if (this._wireFrameBuffer.has(seq)) this._wireFrameBuffer.delete(seq);
    this._wireFrameBuffer.set(seq, copy);
    while (this._wireFrameBuffer.size > this._maxWireBuffer) {
      var oldest = this._wireFrameBuffer.keys().next().value;
      this._wireFrameBuffer.delete(oldest);
    }
  };

  FrameDecoder.prototype._trackVideoWireFrame = function (seq, buf) {
    var tNow = Date.now();
    this._storeWireFrame(seq, buf);

    // Stream restart / wrap (e.g. new session starting back at low seq)
    if (this._highestSeq >= 0 && seq !== 0 && seq + 1000 < this._highestSeq) {
      this._highestSeq = seq;
      this._missingSeqs.clear();
      this._intervalReceived++;
      this._totalReceived++;
      this._tryPendingRepairs();
      return;
    }

    if (this._highestSeq < 0) {
      this._highestSeq = seq;
      this._intervalReceived++;
      this._totalReceived++;
      this._tryPendingRepairs();
      return;
    }

    // Legacy tests sending repeated seq === 0 frames should not look like gaps.
    if (seq === 0 && this._highestSeq === 0) {
      this._intervalReceived++;
      this._totalReceived++;
      return;
    }

    if (seq > this._highestSeq) {
      var gap = seq - this._highestSeq - 1;
      this._intervalReceived++;
      this._totalReceived++;
      if (gap > 0) {
        this._intervalLost += gap;
        this._totalLost += gap;
        if (gap > this._maxRecoveryWindow) {
          this._missingSeqs.clear();
          this._highestSeq = seq;
          if (this.onPliNeeded && (tNow - this._lastPliAt >= this._pliMinIntervalMs)) {
            this._lastPliAt = tNow;
            try {
              this.onPliNeeded({ gap: gap, highestSeq: seq - gap - 1, seq: seq });
            } catch (e) { /* consumer bugs must not break decoding */ }
          }
        } else {
          for (var s = this._highestSeq + 1; s < seq; s++) {
            if (!this._wireFrameBuffer.has(s)) {
              this._missingSeqs.set(s, { firstSeenAt: tNow, lastNackAt: 0, nackCount: 0 });
            }
          }
          this._highestSeq = seq;
          this._emitThrottledNack(tNow);
        }
      } else {
        this._highestSeq = seq;
      }
    } else if (this._missingSeqs.has(seq)) {
      this._missingSeqs.delete(seq);
      this._intervalReceived++;
      this._totalReceived++;
    } else {
      // Duplicate or older out-of-order frame already accounted for.
    }

    // Prune stale missing entries beyond the recovery window.
    if (this._missingSeqs.size > 0) {
      var cutoffSeq = this._highestSeq - Math.max(this._maxRecoveryWindow * 2, 64);
      var stale = [];
      this._missingSeqs.forEach(function (entry, mSeq) {
        if (mSeq < cutoffSeq || (tNow - entry.firstSeenAt) > 2000) stale.push(mSeq);
      });
      for (var i = 0; i < stale.length; i++) this._missingSeqs.delete(stale[i]);
    }

    this._tryPendingRepairs();
  };

  FrameDecoder.prototype._emitThrottledNack = function (tNow) {
    if (!this.onNackNeeded || this._missingSeqs.size === 0) return;
    if (tNow - this._lastNackAt < this._nackMinIntervalMs) return;
    var toRequest = [];
    var minRetryMs = this._nackMinIntervalMs;
    this._missingSeqs.forEach(function (entry, mSeq) {
      if (entry.nackCount < 4 && (entry.lastNackAt === 0 || (tNow - entry.lastNackAt) >= minRetryMs)) {
        toRequest.push(mSeq);
      }
    });
    if (toRequest.length === 0) return;
    toRequest.sort(function (a, b) { return a - b; });
    if (toRequest.length > 64) toRequest = toRequest.slice(0, 64);
    this._lastNackAt = tNow;
    for (var i = 0; i < toRequest.length; i++) {
      var e = this._missingSeqs.get(toRequest[i]);
      if (e) {
        e.lastNackAt = tNow;
        e.nackCount++;
      }
    }
    try {
      this.onNackNeeded(toRequest);
    } catch (err) { /* consumer bugs must not break decoding */ }
  };

  FrameDecoder.prototype.getLossStats = function (reset) {
    var received = this._intervalReceived;
    var lost = this._intervalLost;
    var total = received + lost;
    var lossRate = total > 0 ? Math.min(1, Math.max(0, lost / total)) : 0;
    if (reset) {
      this._intervalReceived = 0;
      this._intervalLost = 0;
    }
    return {
      lossRate: lossRate,
      lostPackets: lost,
      receivedPackets: received,
      totalPackets: total,
      fecRecovered: this.fecRecovered,
      pendingMissing: this._missingSeqs.size,
    };
  };

  FrameDecoder.prototype.consumeLossStats = function () {
    return this.getLossStats(true);
  };

  FrameDecoder.prototype._reinjectRecoveredWireFrame = function (recoveredBuf) {
    var recFrame = decodeHeader(recoveredBuf);
    if (!recFrame) return false;
    if (recFrame.type === FrameType.E2EE_WRAPPED) {
      if (!this.e2ee || !this.e2ee.ready) return false;
      var self = this;
      var wireLen = recoveredBuf.byteLength;
      this.e2ee.unwrap(recFrame.payload).then(function (inner) {
        if (!inner) return;
        var innerFrame = decodeHeader(inner);
        if (!innerFrame || innerFrame.type === FrameType.E2EE_WRAPPED) return;
        self._dispatchFrame(innerFrame, wireLen, true);
      });
      return true;
    }
    return this._dispatchFrame(recFrame, recoveredBuf.byteLength, false) !== null;
  };

  FrameDecoder.prototype._attemptRepair = function (parsed) {
    if (!parsed || parsed.repairIdx !== 0) return null;
    var missing = [];
    for (var i = 0; i < parsed.groupSize; i++) {
      var seq = (parsed.baseSeq + i * parsed.stride) >>> 0;
      if (!this._wireFrameBuffer.has(seq)) missing.push({ idx: i, seq: seq });
    }
    if (missing.length !== 1) return null;
    var target = missing[0];
    var exactLen = parsed.lengths[target.idx];
    if (!exactLen || exactLen > parsed.maxLen) return null;

    var recovered = new Uint8Array(parsed.maxLen);
    recovered.set(parsed.parity);
    for (var j = 0; j < parsed.groupSize; j++) {
      if (j === target.idx) continue;
      var memberSeq = (parsed.baseSeq + j * parsed.stride) >>> 0;
      var memberBuf = this._wireFrameBuffer.get(memberSeq);
      if (!memberBuf) return null;
      var len = Math.min(recovered.length, memberBuf.length);
      for (var k = 0; k < len; k++) {
        recovered[k] ^= memberBuf[k];
      }
    }
    var payload = recovered.subarray(0, exactLen);
    this._storeWireFrame(target.seq, payload);
    this._missingSeqs.delete(target.seq);
    this.fecRecovered++;
    this._reinjectRecoveredWireFrame(payload);
    return { seq: target.seq, payload: payload };
  };

  FrameDecoder.prototype._tryPendingRepairs = function () {
    if (!this._pendingRepairs || this._pendingRepairs.length === 0) return;
    var remaining = [];
    for (var i = 0; i < this._pendingRepairs.length; i++) {
      var p = this._pendingRepairs[i];
      var missingCount = 0;
      for (var j = 0; j < p.groupSize; j++) {
        var seq = (p.baseSeq + j * p.stride) >>> 0;
        if (!this._wireFrameBuffer.has(seq)) missingCount++;
      }
      if (missingCount === 0) continue;
      if (missingCount === 1) {
        this._attemptRepair(p);
        continue;
      }
      remaining.push(p);
    }
    this._pendingRepairs = remaining;
  };

  FrameDecoder.prototype.recoverFromFecRepair = function (fb) {
    var parsed = decodeFecRepairBlob(fb);
    if (!parsed || parsed.repairIdx !== 0) return null;
    var result = this._attemptRepair(parsed);
    if (result) return result;
    // Buffer repair briefly in case the final member of the group arrives right after.
    var missingCount = 0;
    for (var i = 0; i < parsed.groupSize; i++) {
      var seq = (parsed.baseSeq + i * parsed.stride) >>> 0;
      if (!this._wireFrameBuffer.has(seq)) missingCount++;
    }
    if (missingCount > 1) {
      this._pendingRepairs.push(parsed);
      if (this._pendingRepairs.length > 32) this._pendingRepairs.shift();
    }
    return null;
  };

  /**
   * Dispatch a codec frame (H.264/H.265/AV1) to `onVideoCodecFrame` (v9
   * WebCodecsPipeline). Returns true when handled; returns false when no
   * callback is registered or the callback explicitly returns false (signalling
   * WebCodecsPipeline is absent/inactive so H.264 can fall back to _decodeH264).
   */
  FrameDecoder.prototype._dispatchVideoCodecFrame = function (frame, wasEncrypted) {
    if (!this.onVideoCodecFrame) return false;
    var baseLabel = frame.type === FrameType.VIDEO_H264
      ? "H.264"
      : frame.type === FrameType.VIDEO_H265
        ? "H.265"
        : "AV1";
    var codecLabel = wasEncrypted ? baseLabel + "·E2EE" : baseLabel;
    var handled = true;
    try {
      var res = this.onVideoCodecFrame({
        codec: codecLabel,
        type: frame.type,
        seq: frame.seq,
        width: frame.width,
        height: frame.height,
        keyframe: (frame.flags & FrameFlags.KEYFRAME) !== 0,
        payload: frame.payload,
      });
      if (res === false) handled = false;
    } catch (e) { /* consumer bugs must not break decoding */ }
    if (handled) {
      this.lastCodec = codecLabel;
      this.frames++;
    }
    return handled;
  };

  FrameDecoder.prototype._decodeVideo = function (frame, wireBytes, wasEncrypted, skipCodecDispatch) {
    if (!frame) return null;
    // Deduplicate frames during P2P <-> relay zero-drop handover.
    if (frame.seq === this._lastSeq && frame.seq !== 0) return null;
    this._lastSeq = frame.seq;
    this.bytes += wireBytes;

    var t0 = now();
    var handled = false;
    switch (frame.type) {
      case FrameType.VIDEO_RGBA:
        this.lastCodec = wasEncrypted ? "RGBA·E2EE" : "RGBA";
        handled = this._drawRgba(frame);
        break;
      case FrameType.VIDEO_TILE_DIFF:
        this.lastCodec = wasEncrypted ? "TILE-Z·E2EE" : "TILE-Z";
        handled = this._drawTileDiff(frame);
        break;
      case FrameType.VIDEO_JPEG:
        this.lastCodec = wasEncrypted ? "JPEG·E2EE" : "JPEG";
        handled = this._drawJpeg(frame);
        break;
      case FrameType.VIDEO_H264:
        if (!skipCodecDispatch && this._dispatchVideoCodecFrame(frame, wasEncrypted)) {
          handled = true;
          break;
        }
        // Legacy fallback when WebCodecsPipeline is absent/inactive.
        this.lastCodec = wasEncrypted
          ? "H.264·E2EE"
          : this._h264.available
            ? "H.264·HW"
            : "H.264";
        handled = this._decodeH264(frame);
        break;
      case FrameType.VIDEO_H265:
      case FrameType.VIDEO_AV1:
        if (!skipCodecDispatch && this._dispatchVideoCodecFrame(frame, wasEncrypted)) {
          handled = true;
          break;
        }
        this.lastCodec = frame.type === FrameType.VIDEO_H265 ? "H.265·E2EE" : "AV1·E2EE";
        this.frames++;
        handled = true;
        break;
      default:
        return null;
    }

    this.lastDecodeMs = now() - t0;
    if (handled && this.onDecoded) this.onDecoded(frame, this.lastDecodeMs, wireBytes, this.lastCodec);
    return frame;
  };

  FrameDecoder.prototype._resizeFor = function (w, h) {
    if (w && h && (this.width !== w || this.height !== h)) this.reset(w, h);
  };

  FrameDecoder.prototype._drawRgba = function (frame) {
    if (!this.ctx || frame.payloadLen < frame.width * frame.height * 4) return false;
    this._resizeFor(frame.width, frame.height);
    try {
      var copy = new Uint8ClampedArray(frame.payload.buffer, frame.payload.byteOffset, frame.width * frame.height * 4);
      var img = new ImageData(copy, frame.width, frame.height);
      this.ctx.putImageData(img, 0, 0);
    } catch (e) {
      return false;
    }
    this.frames++;
    return true;
  };

  FrameDecoder.prototype._drawTileDiff = function (frame) {
    var p = frame.payload;
    if (!p || p.byteLength < 2) return false;
    this._resizeFor(frame.width, frame.height);
    var view = new DataView(p.buffer, p.byteOffset, p.byteLength);
    var tileCount = view.getUint16(0, false);
    var off = 2;
    for (var i = 0; i < tileCount; i++) {
      if (p.byteLength < off + 13) break;
      var x = view.getUint16(off, false);
      var y = view.getUint16(off + 2, false);
      var w = view.getUint16(off + 4, false);
      var h = view.getUint16(off + 6, false);
      var codec = view.getUint8(off + 8);
      var dataLen = view.getUint32(off + 9, false);
      off += 13;
      if (p.byteLength < off + dataLen) break;
      var bytes = p.subarray(off, off + dataLen);
      off += dataLen;
      if (codec === 1) {
        this._inflateTile(x, y, w, h, bytes);
      } else {
        this._blitTile(x, y, w, h, bytes);
      }
    }
    this.frames++;
    return true;
  };

  FrameDecoder.prototype._blitTile = function (x, y, w, h, bytes) {
    if (!this.ctx || !w || !h) return;
    var expected = w * h * 4;
    if (bytes.byteLength !== expected) return;
    try {
      var clamped = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, expected);
      var img = new ImageData(clamped, w, h);
      this.ctx.putImageData(img, x, y);
    } catch (e) {}
  };

  FrameDecoder.prototype._inflateTile = function (x, y, w, h, bytes) {
    var self = this;
    if (!this._dsSupported) return;
    var tryFormat = function (fmt) {
      var ds = new DecompressionStream(fmt);
      var writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      return new Response(ds.readable).arrayBuffer();
    };
    tryFormat("deflate-raw")
      .catch(function () { return tryFormat("deflate"); })
      .then(function (ab) {
        self._blitTile(x, y, w, h, new Uint8Array(ab));
      })
      .catch(function () {});
  };

  /**
   * H.264 (Annex-B). Decoded through WebCodecs `VideoDecoder` when available;
   * otherwise a safe no-op that still advances the frame counter so metrics and
   * the codec badge stay live.
   */
  /** Lazily construct the v10 Opus player when the UMD global is present.
   * Never throws; returns null (legacy fallback) when unavailable — e.g.
   * happy-dom / Node vm contexts where v10-audio-opus.js was never loaded. */
  FrameDecoder.prototype._ensureOpusPlayer = function () {
    if (this._opusPlayer) return this._opusPlayer;
    if (this._opusPlayerTried) return null;
    this._opusPlayerTried = true;
    var api = null;
    try { api = (typeof window !== "undefined" ? window.YoYoAudioOpusV10 : null) || null; } catch (e) { api = null; }
    if (!api && typeof globalThis !== "undefined") {
      try { api = globalThis.YoYoAudioOpusV10 || null; } catch (e) { api = null; }
    }
    var Ctor = api && api.OpusAudioPlayerV10;
    if (typeof Ctor !== "function") return null;
    try {
      this._opusPlayer = new Ctor({ roomId: "" });
    } catch (e) {
      this._opusPlayer = null;
    }
    return this._opusPlayer;
  };

  FrameDecoder.prototype._decodeH264 = function (frame) {
    if (this._h264 && this._h264.available) {
      return this._h264.decode(frame);
    }
    this.frames++;
    return false;
  };

  /** Release decoder + audio resources; call when the stream ends. */
  FrameDecoder.prototype.dispose = function () {
    if (this._h264) this._h264.destroy();
    if (this._opusPlayer) {
      try { this._opusPlayer.destroy(); } catch (e) {}
      this._opusPlayer = null;
    }
    if (this._audio) this._audio.close();
    this._h264 = null;
    this._audio = null;
    this._fb = null;
    this._fbImg = null;
  };

  /** Mute/unmute remote audio without tearing down the context. */
  FrameDecoder.prototype.setAudioMuted = function (muted) {
    if (this._audio) this._audio.setMuted(muted);
  };

  /** Remote audio volume, 0..1. */
  FrameDecoder.prototype.setAudioVolume = function (volume) {
    if (this._audio) this._audio.setVolume(volume);
  };

  FrameDecoder.prototype._drawJpeg = function (frame) {
    var self = this;
    this._resizeFor(frame.width, frame.height);
    this.frames++;
    if (typeof createImageBitmap === "function" && typeof Blob === "function" && this.ctx) {
      var blob = new Blob([frame.payload], { type: "image/jpeg" });
      createImageBitmap(blob)
        .then(function (bmp) {
          try {
            self.ctx.drawImage(bmp, 0, 0, frame.width, frame.height);
            if (bmp.close) bmp.close();
          } catch (e) {}
        })
        .catch(function () {});
    }
    return true;
  };

  function now() {
    return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  }

  var api = {
    FrameType: FrameType,
    FrameFlags: FrameFlags,
    CursorFormat: CursorFormat,
    MediaFeedbackKind: MediaFeedbackKind,
    HEADER_SIZE: HEADER_SIZE,
    FILE_CHUNK_FLAG_LAST: FILE_CHUNK_FLAG_LAST,
    FILE_CHUNK_FLAG_SHA256: FILE_CHUNK_FLAG_SHA256,
    decodeHeader: decodeHeader,
    decodeFileChunk: decodeFileChunk,
    decodeTunnelChunk: decodeTunnelChunk,
    decodeCursorShape: decodeCursorShape,
    decodeMediaFeedback: decodeMediaFeedback,
    decodeFecRepairBlob: decodeFecRepairBlob,
    decodeMicOpus: decodeMicOpus,
    FrameDecoder: FrameDecoder,
    E2eeSession: E2eeSession,
    b64enc: b64enc,
    b64dec: b64dec,
    cryptoAvailable: !!subtle,
    webCodecsAvailable: WEB_CODECS_AVAILABLE,
    audioContextAvailable: AUDIO_CONTEXT_AVAILABLE,
    createH264Decoder: createH264Decoder,
    createAudioPlayer: createAudioPlayer,
    // v10 YC chunk framing constants (mirror v9-webrtc-client.js /
    // packages/agent/src/v10-real-webrtc.ts).
    YC_MAGIC: "YC",
    YC_HEADER_LEN: 8,
    YC_DIRECT_MAX: 16 * 1024,
    YC_CHUNK_PAYLOAD_MAX: 16 * 1024 - 8,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.YoYoDecoder = api;
})(typeof window !== "undefined" ? window : globalThis);
