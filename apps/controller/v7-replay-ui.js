/* YoYoRemote controller — v7 interactive .yrmrec session-recording replay modal.
 *
 * Zero bundler, classic browser script. Exposes window.YoYoReplayUI (also CJS
 * export):
 *   - ReplayModalController  modal playback UI over a .yrmrec recording:
 *       status/metadata bar (#replay-meta), timeline scrubber
 *       (#replay-scrubber), transport buttons (#btn-replay-play/pause/step/
 *       close), speed pills ([data-replay-speed="0.5"|"1"|"2"]) and an
 *       optional SHA-256 integrity badge (#replay-sha-badge).
 *   - FallbackPlayer         lightweight built-in .yrmrec parser used when no
 *       player instance is supplied (same API surface as
 *       window.YoYoUU.RecordingPlayer: load/play/pause/seek/setSpeed/
 *       stepNext/state), so the modal works standalone too.
 *
 * .yrmrec binary layout (all big-endian), identical to RecordingPlayer:
 *   header (20B): "YREC" magic, u16 version (1), u16 flags,
 *                 BigUInt64BE startedAtMs, u32 reserved
 *   records:      repeated [u32 offsetMs][u32 frameLen][frameBytes]
 *
 * Every mount point is optional: missing elements are skipped silently.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  }
  if (root) {
    root.YoYoReplayUI = factory();
  }
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var YREC_MAGIC = "YREC";
  var YREC_HEADER_SIZE = 20;
  var YREC_VERSION = 1;

  // ---------------------------------------------------------------------------
  // DOM helpers — all null-safe.
  // ---------------------------------------------------------------------------

  function docOf(opts) {
    if (opts && opts.doc) return opts.doc;
    if (typeof document !== "undefined") return document;
    return null;
  }

  function on(el, ev, fn) {
    if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
  }

  function off(el, ev, fn) {
    if (el && typeof el.removeEventListener === "function") el.removeEventListener(ev, fn);
  }

  function qsel(rootEl, selector) {
    if (rootEl && typeof rootEl.querySelector === "function") {
      return rootEl.querySelector(selector) || null;
    }
    return null;
  }

  function setText(el, text) {
    if (el) el.textContent = text;
  }

  function attr(el, name, value) {
    if (el && typeof el.setAttribute === "function") el.setAttribute(name, value);
  }

  function removeAttr(el, name) {
    if (el && typeof el.removeAttribute === "function") el.removeAttribute(name);
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  // ---------------------------------------------------------------------------
  // FallbackPlayer — built-in lightweight .yrmrec parser/playback.
  //
  // Mirrors the RecordingPlayer contract from window.YoYoUU so the modal can
  // run with no external player: load(buf), play(), pause(), seek(i),
  // setSpeed(s), stepNext(), state.
  // ---------------------------------------------------------------------------

  function FallbackPlayer(opts) {
    opts = opts || {};
    this.doc = docOf(opts);
    this.onFrame = typeof opts.onFrame === "function" ? opts.onFrame : null;
    this.onState = typeof opts.onState === "function" ? opts.onState : null;
    this.frames = [];
    this.loaded = false;
    this.playing = false;
    this.index = -1;
    this.speed = 1;
    this.startedAtMs = 0;
    this._timer = null;
  }

  function fSetTimer(fn, delay) {
    if (typeof setTimeout === "function") {
      return setTimeout(fn, Math.max(0, delay | 0));
    }
    return null;
  }

  function fClearTimer(timer) {
    if (timer != null && typeof clearTimeout === "function") clearTimeout(timer);
  }

  FallbackPlayer.prototype._emitState = function () {
    if (this.onState) this.onState(this.state);
  };

  FallbackPlayer.prototype._stopTimer = function () {
    if (this._timer != null) {
      fClearTimer(this._timer);
      this._timer = null;
    }
  };

  Object.defineProperty(FallbackPlayer.prototype, "state", {
    get: function () {
      var durationMs = 0;
      if (this.frames.length) {
        durationMs = this.frames[this.frames.length - 1].offsetMs;
      }
      return {
        loaded: this.loaded,
        playing: this.playing,
        index: this.index,
        totalFrames: this.frames.length,
        durationMs: durationMs,
        speed: this.speed,
      };
    },
  });

  FallbackPlayer.prototype.load = function (buffer) {
    this._stopTimer();
    this.playing = false;
    this.frames = [];
    this.loaded = false;
    this.index = -1;
    try {
      var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      if (bytes.length < YREC_HEADER_SIZE) {
        return { ok: false, error: "truncated header: buffer shorter than 20 bytes" };
      }
      var magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
      if (magic !== YREC_MAGIC) {
        return { ok: false, error: "invalid magic: expected \"YREC\"" };
      }
      var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      var version = view.getUint16(4);
      if (version !== YREC_VERSION) {
        return { ok: false, error: "unsupported version: " + version };
      }
      var flags = view.getUint16(6);
      var startedHi = view.getUint32(8);
      var startedLo = view.getUint32(12);
      this.startedAtMs = startedHi * 4294967296 + startedLo;

      var offset = YREC_HEADER_SIZE;
      var frames = [];
      while (offset + 8 <= bytes.length) {
        var frameOffsetMs = view.getUint32(offset);
        var frameLen = view.getUint32(offset + 4);
        if (offset + 8 + frameLen > bytes.length) {
          return { ok: false, error: "truncated frame record at byte " + offset };
        }
        frames.push({
          offsetMs: frameOffsetMs,
          bytes: bytes.subarray(offset + 8, offset + 8 + frameLen),
        });
        offset += 8 + frameLen;
      }
      if (offset !== bytes.length) {
        return { ok: false, error: "trailing garbage after final record" };
      }
      this.frames = frames;
      this.loaded = true;
      this.index = frames.length ? 0 : -1;
      this._emitState();
      return { ok: true, totalFrames: frames.length, flags: flags, startedAtMs: this.startedAtMs };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };

  FallbackPlayer.prototype._emitCurrent = function () {
    if (!this.loaded || this.index < 0 || this.index >= this.frames.length) return;
    var frame = this.frames[this.index];
    if (this.onFrame) this.onFrame({ index: this.index, offsetMs: frame.offsetMs, bytes: frame.bytes });
  };

  FallbackPlayer.prototype.play = function () {
    if (!this.loaded || this.playing) return this.state;
    if (this.index < 0) this.index = 0;
    this.playing = true;
    this._emitState();
    var self = this;
    var tick = function () {
      if (!self.playing) return;
      self._emitCurrent();
      if (self.index >= self.frames.length - 1) {
        self.playing = false;
        self._stopTimer();
        self._emitState();
        return;
      }
      self.index += 1;
      var baseDelay = self.frames[self.index].offsetMs - self.frames[self.index - 1].offsetMs;
      if (!(baseDelay > 0)) baseDelay = 16;
      self._timer = fSetTimer(tick, Math.max(1, baseDelay / self.speed));
    };
    this._timer = fSetTimer(tick, 0);
    return this.state;
  };

  FallbackPlayer.prototype.pause = function () {
    if (!this.playing) return this.state;
    this.playing = false;
    this._stopTimer();
    this._emitState();
    return this.state;
  };

  FallbackPlayer.prototype.seek = function (index) {
    if (!this.loaded) return this.state;
    var i = Math.floor(Number(index));
    if (isNaN(i)) return this.state;
    if (i < 0) i = 0;
    if (i >= this.frames.length) i = this.frames.length - 1;
    this.index = i;
    this._emitState();
    this._emitCurrent();
    return this.state;
  };

  FallbackPlayer.prototype.setSpeed = function (mult) {
    var m = Number(mult);
    if (m !== 0.5 && m !== 1 && m !== 2) return false;
    this.speed = m;
    this._emitState();
    return true;
  };

  FallbackPlayer.prototype.stepNext = function () {
    if (!this.loaded || !this.frames.length) return this.state;
    if (this.index < this.frames.length - 1) this.index += 1;
    this._emitState();
    this._emitCurrent();
    return this.state;
  };

  // ---------------------------------------------------------------------------
  // ReplayModalController
  // ---------------------------------------------------------------------------

  function ReplayModalController(opts) {
    opts = opts || {};
    this.doc = docOf(opts);
    this.modalEl = opts.modalEl || null;
    this.hooks = opts.hooks || {};

    // Player: explicit instance wins, otherwise fall back to the built-in
    // lightweight parser so the controller is fully standalone.
    if (opts.player && typeof opts.player.load === "function") {
      this.player = opts.player;
      this.ownsPlayer = false;
    } else {
      this.player = new FallbackPlayer({ doc: this.doc });
      this.ownsPlayer = true;
    }

    this._destroyed = false;
    this._listeners = [];

    var self = this;
    // Bridge external player state changes into the UI. RecordingPlayer calls
    // this.onState(...) when set; only adopt the callback slot if it is
    // currently undefined so caller-provided hooks are never clobbered.
    if (!this.ownsPlayer && this.player && typeof this.player.onState === "undefined") {
      this.player.onState = function () { self._sync(); };
    }

    this._cacheEls();
    this._bind();
    this._sync();
  }

  ReplayModalController.prototype._cacheEls = function () {
    var m = this.modalEl;
    this.metaEl = qsel(m, "#replay-meta");
    this.scrubberEl = qsel(m, "#replay-scrubber");
    this.playBtnEl = qsel(m, "#btn-replay-play");
    this.pauseBtnEl = qsel(m, "#btn-replay-pause");
    this.stepBtnEl = qsel(m, "#btn-replay-step");
    this.closeBtnEl = qsel(m, "#btn-replay-close");
    this.speed05El = qsel(m, '[data-replay-speed="0.5"]');
    this.speed1El = qsel(m, '[data-replay-speed="1"]');
    this.speed2El = qsel(m, '[data-replay-speed="2"]');
    this.shaBadgeEl = qsel(m, "#replay-sha-badge");
  };

  ReplayModalController.prototype._bind = function () {
    var self = this;

    function reg(el, ev, fn) {
      on(el, ev, fn);
      self._listeners.push({ el: el, ev: ev, fn: fn });
    }

    if (this.playBtnEl) reg(this.playBtnEl, "click", function () { self.play(); });
    if (this.pauseBtnEl) reg(this.pauseBtnEl, "click", function () { self.pause(); });
    if (this.stepBtnEl) reg(this.stepBtnEl, "click", function () { self.stepNext(); });
    if (this.closeBtnEl) reg(this.closeBtnEl, "click", function () { self.close(); });

    if (this.scrubberEl) {
      reg(this.scrubberEl, "input", function (ev) {
        var target = ev && ev.target ? ev.target : self.scrubberEl;
        var v = Number(target && target.value);
        if (!isNaN(v)) self.seek(v);
      });
    }

    var speedPairs = [
      [this.speed05El, 0.5],
      [this.speed1El, 1],
      [this.speed2El, 2],
    ];
    speedPairs.forEach(function (pair) {
      if (pair[0]) {
        reg(pair[0], "click", function () { self.setSpeed(pair[1]); });
      }
    });
  };

  /** Re-render metadata, scrubber bounds, play-state and speed pill states. */
  ReplayModalController.prototype._sync = function () {
    if (this._destroyed) return;
    var state = this.player.state || {};
    var frameCount = state.totalFrames || 0;
    var durationMs = state.durationMs || 0;
    var index = state.index;
    var playing = !!state.playing;
    var speed = state.speed || 1;

    if (this.metaEl) {
      var idxText = frameCount > 0 && index >= 0 ? String(index + 1) : "-";
      setText(
        this.metaEl,
        "帧数 " + frameCount + " · 当前 " + idxText + " · 时长 " + this.formatTime(durationMs)
      );
    }

    if (this.scrubberEl) {
      attr(this.scrubberEl, "min", "0");
      attr(this.scrubberEl, "max", frameCount > 0 ? String(frameCount - 1) : "0");
      if (frameCount === 0) {
        this.scrubberEl.value = "0";
      } else if (index >= 0) {
        this.scrubberEl.value = String(index);
      }
    }

    if (this.playBtnEl) {
      if (playing) attr(this.playBtnEl, "data-active", "true");
      else removeAttr(this.playBtnEl, "data-active");
    }
    if (this.pauseBtnEl) {
      if (!playing) attr(this.pauseBtnEl, "data-active", "true");
      else removeAttr(this.pauseBtnEl, "data-active");
    }

    var pills = [
      [this.speed05El, 0.5],
      [this.speed1El, 1],
      [this.speed2El, 2],
    ];
    pills.forEach(function (pair) {
      var el = pair[0];
      if (!el) return;
      if (speed === pair[1]) attr(el, "data-active", "true");
      else removeAttr(el, "data-active");
    });
  };

  /**
   * Load a .yrmrec buffer into the player and refresh UI.
   *
   * @param {ArrayBuffer|Uint8Array} buffer raw recording bytes
   * @param {string} [expectedSha256] optional hex digest to verify against
   * @returns {{ok: boolean, frameCount?: number, durationMs?: number,
   *            error?: string, sha256Ok?: boolean}}
   */
  /**
   * Open the modal. If a buffer was previously loaded it stays loaded;
   * otherwise show an empty state.
   */
  ReplayModalController.prototype.open = function () {
    if (this._destroyed) return;
    if (this.modalEl) this.modalEl.hidden = false;
    this._sync();
  };

  /** Close the modal and pause playback. */
  ReplayModalController.prototype.close = function () {
    if (this._destroyed) return;
    this.pause();
    if (this.modalEl) this.modalEl.hidden = true;
  };

  ReplayModalController.prototype.loadBuffer = function (buffer, expectedSha256) {
    if (this._destroyed) {
      return { ok: false, error: "controller destroyed" };
    }

    var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || []);

    // Reset badge state before parsing.
    if (this.shaBadgeEl) setText(this.shaBadgeEl, "");

    var result = this.player.load(bytes);
    if (!result || !result.ok) {
      var errMsg = (result && result.error) ? result.error : "unknown load error";
      if (this.metaEl) setText(this.metaEl, "加载失败：" + errMsg);
      if (this.scrubberEl) {
        attr(this.scrubberEl, "min", "0");
        attr(this.scrubberEl, "max", "0");
        this.scrubberEl.value = "0";
      }
      return { ok: false, error: errMsg };
    }

    var state = this.player.state || {};
    var frameCount = state.totalFrames || 0;
    var durationMs = state.durationMs || 0;

    this._sync();

    var out = { ok: true, frameCount: frameCount, durationMs: durationMs };

    if (expectedSha256) {
      var sha256Ok;
      try {
        var computed =
          typeof this.hooks.computeSha256 === "function"
            ? this.hooks.computeSha256(bytes)
            : null;
        sha256Ok =
          typeof computed === "string" &&
          computed.toLowerCase() === String(expectedSha256).toLowerCase();
      } catch (err) {
        sha256Ok = false;
      }
      out.sha256Ok = sha256Ok;
      if (this.shaBadgeEl) {
        setText(this.shaBadgeEl, sha256Ok ? "SHA-256 已验证 ✓" : "SHA-256 不匹配 ✗");
      }
    }

    return out;
  };

  ReplayModalController.prototype.play = function () {
    if (this._destroyed) return;
    this.player.play();
    this._sync();
  };

  ReplayModalController.prototype.pause = function () {
    if (this._destroyed) return;
    this.player.pause();
    this._sync();
  };

  ReplayModalController.prototype.stepNext = function () {
    if (this._destroyed) return;
    this.player.stepNext();
    this._sync();
  };

  ReplayModalController.prototype.seek = function (index) {
    if (this._destroyed) return;
    this.player.seek(index);
    this._sync();
  };

  ReplayModalController.prototype.setSpeed = function (speed) {
    if (this._destroyed) return false;
    var ok = this.player.setSpeed(speed);
    this._sync();
    return ok !== false;
  };

  /** Format milliseconds as "MM:SS". */
  ReplayModalController.prototype.formatTime = function (ms) {
    var n = Number(ms);
    if (!isFinite(n) || n < 0) n = 0;
    var totalSeconds = Math.floor(n / 1000);
    var minutes = Math.floor(totalSeconds / 60);
    var seconds = totalSeconds % 60;
    return pad2(minutes) + ":" + pad2(seconds);
  };

  /** Pause playback and remove every DOM listener attached by this controller. */
  ReplayModalController.prototype.destroy = function () {
    if (this._destroyed) return;
    this._destroyed = true;
    this.pause();
    for (var i = 0; i < this._listeners.length; i++) {
      var entry = this._listeners[i];
      off(entry.el, entry.ev, entry.fn);
    }
    this._listeners = [];
  };

  return {
    ReplayModalController: ReplayModalController,
    FallbackPlayer: FallbackPlayer,
  };
});
