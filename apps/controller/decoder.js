/* YoYoRemote controller — multi-codec high-performance frame decoder + E2EE.
 *
 * Supported media frame types (32-byte YRM1 big-endian header, version=1):
 *   1  VIDEO_RGBA       raw RGBA8888 keyframe
 *   2  VIDEO_TILE_DIFF  64x64 dirty-rect tiles: u16 tileCount, then tileCount x
 *                       [x:u16 y:u16 w:u16 h:u16 codec:u8(0=raw|1=deflate-raw)
 *                        dataLen:u32 bytes]
 *   3  VIDEO_JPEG       raw JPEG -> Blob + createImageBitmap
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
  };

  var FrameFlags = {
    KEYFRAME: 1 << 0,
    LOW_LATENCY: 1 << 1,
    COMPRESSED: 1 << 2,
    ENCRYPTED: 1 << 3,
  };

  var HEADER_SIZE = 32;
  var FILE_CHUNK_FLAG_LAST = 1 << 0;
  var FILE_CHUNK_FLAG_SHA256 = 1 << 1;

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

  // ---------------------------------------------------------------------------
  // E2EE session (ECDH P-256 SPKI + SHA-256 KDF + AES-256-GCM)
  // Matches packages/agent/src/e2ee.ts byte-for-byte.
  // ---------------------------------------------------------------------------

  var subtle = typeof crypto !== "undefined" && crypto.subtle ? crypto.subtle : null;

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

  function E2eeSession() {
    this.keyPair = null;
    this.aesKey = null;
    this.ready = false;
    this.publicKeyBase64 = null;
    this.sessionId = "e2ee-" + Date.now().toString(36);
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
        self.publicKeyBase64 = b64enc(spki);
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
    return subtle
      .importKey("spki", spkiBytes, { name: "ECDH", namedCurve: "P-256" }, false, [])
      .then(function (peerPub) {
        return subtle.deriveBits({ name: "ECDH", public: peerPub }, self.keyPair.privateKey, 256);
      })
      .then(function (bits) {
        var secret = new Uint8Array(bits);
        var info = new TextEncoder().encode("yoyoremote-e2ee-v1");
        var combined = new Uint8Array(secret.length + info.length);
        combined.set(secret, 0);
        combined.set(info, secret.length);
        return subtle.digest("SHA-256", combined);
      })
      .then(function (keyBytes) {
        return subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt", "encrypt"]);
      })
      .then(function (aesKey) {
        self.aesKey = aesKey;
        self.ready = true;
        return true;
      })
      .catch(function () {
        return false;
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
    return subtle
      .decrypt({ name: "AES-GCM", iv: iv, tagLength: tagLen * 8 }, this.aesKey, ctWithTag)
      .then(function (plain) {
        return new Uint8Array(plain);
      })
      .catch(function () {
        return null;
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
    this.e2ee = opts.e2ee || null;

    this.width = 0;
    this.height = 0;
    this.frames = 0;
    this.bytes = 0;
    this.lastDecodeMs = 0;
    this.lastCodec = "RGBA";
    this._lastSeq = -1;
    this._dsSupported = typeof DecompressionStream === "function";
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

  FrameDecoder.prototype.feed = function (buf) {
    var frame = decodeHeader(buf);
    if (!frame) return null;

    if (frame.type === FrameType.FILE_CHUNK) {
      var chunk = decodeFileChunk(frame);
      if (chunk && this.onFileChunk) this.onFileChunk(chunk);
      return frame;
    }

    if (frame.type === FrameType.E2EE_WRAPPED) {
      if (!this.e2ee || !this.e2ee.ready) return null;
      var self = this;
      var wireLen = buf.byteLength;
      this.e2ee.unwrap(frame.payload).then(function (inner) {
        if (inner) self._decodeVideo(decodeHeader(inner), wireLen, true);
      });
      return frame;
    }

    return this._decodeVideo(frame, buf.byteLength, false);
  };

  FrameDecoder.prototype._decodeVideo = function (frame, wireBytes, wasEncrypted) {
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
    HEADER_SIZE: HEADER_SIZE,
    FILE_CHUNK_FLAG_LAST: FILE_CHUNK_FLAG_LAST,
    FILE_CHUNK_FLAG_SHA256: FILE_CHUNK_FLAG_SHA256,
    decodeHeader: decodeHeader,
    decodeFileChunk: decodeFileChunk,
    FrameDecoder: FrameDecoder,
    E2eeSession: E2eeSession,
    b64enc: b64enc,
    b64dec: b64dec,
    cryptoAvailable: !!subtle,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.YoYoDecoder = api;
})(typeof window !== "undefined" ? window : globalThis);
