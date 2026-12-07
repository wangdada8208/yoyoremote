/* YoYoRemote controller — v6 UU flagship UX toolkit (1:1 UU Remote 4.50 parity).
 *
 * Zero bundler, classic browser script. Exposes window.YoYoUU (also CJS export):
 *   - FloatingToolbar   auto-hide floating toolbar + collapsed pill (UU parity)
 *   - VirtualKeyboard   compact QWERTY + full function row, sticky modifiers
 *   - TouchTrackpad     tablet touch trackpad with UU keymap conflict guard
 *                       and natural-scroll inversion
 *   - ScreenRotator     0/90/180/270° screen rotation + exact inverse mapping
 *                       of normalized display coords back to remote coords
 *   - RecordingPlayer   offline .yrmrec binary recording playback
 *
 * Every mount point is optional: missing elements are skipped silently.
 */
(function (root) {
  "use strict";

  function docOf(opts) {
    if (opts && opts.doc) return opts.doc;
    return typeof document !== "undefined" ? document : null;
  }

  function winOf(doc) {
    if (doc && doc.defaultView) return doc.defaultView;
    return typeof window !== "undefined" ? window : root;
  }

  function on(el, ev, fn) {
    if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
  }

  function off(el, ev, fn) {
    if (el && typeof el.removeEventListener === "function") el.removeEventListener(ev, fn);
  }

  // ---------------------------------------------------------------------------
  // FloatingToolbar — UU-style floating toolbar with auto-hide and a collapsed
  // pill. Idle for autoHideMs while expanded -> collapse back to the pill.
  // ---------------------------------------------------------------------------

  function FloatingToolbar(opts) {
    opts = opts || {};
    this.doc = docOf(opts);
    this.toolbarEl = opts.toolbarEl || null;
    this.pillEl = opts.pillEl || null;
    this.autoHideMs = opts.autoHideMs != null ? opts.autoHideMs : 4000;
    this.autoHideEnabled = opts.autoHide !== false;
    this.collapsed = false;
    this._timer = null;
    this._timerGen = 0;
    this._destroyed = false;

    var self = this;
    this._onPillClick = function () {
      self.expand();
    };
    on(this.pillEl, "click", this._onPillClick);
    this._apply();
    this._schedule();
  }

  // Timer owner is injectable so DOM tests can drive the module with a fake
  // clock; in a plain browser this is window's setTimeout.
  function setTimer(fn, ms, doc) {
    var w = winOf(doc);
    if (w && typeof w.setTimeout === "function") return w.setTimeout(fn, ms);
    if (typeof setTimeout === "function") return setTimeout(fn, ms);
    return root.setTimeout(fn, ms);
  }

  function clearTimer(id, doc) {
    var w = winOf(doc);
    if (w && typeof w.clearTimeout === "function") {
      w.clearTimeout(id);
      return;
    }
    if (typeof clearTimeout === "function") clearTimeout(id);
    else if (root.clearTimeout) root.clearTimeout(id);
  }

  FloatingToolbar.prototype._win = function () {
    return winOf(this.doc);
  };

  FloatingToolbar.prototype._apply = function () {
    if (this.toolbarEl) {
      if (this.collapsed) this.toolbarEl.setAttribute("hidden", "");
      else this.toolbarEl.removeAttribute("hidden");
      this.toolbarEl.setAttribute("data-collapsed", this.collapsed ? "true" : "false");
    }
    if (this.pillEl) {
      if (this.collapsed) this.pillEl.removeAttribute("hidden");
      else this.pillEl.setAttribute("hidden", "");
      this.pillEl.setAttribute("data-collapsed", this.collapsed ? "true" : "false");
    }
  };

  FloatingToolbar.prototype._clearTimer = function () {
    if (this._timer != null) {
      clearTimer(this._timer, this.doc);
      this._timer = null;
    }
  };

  FloatingToolbar.prototype._schedule = function () {
    this._clearTimer();
    if (this._destroyed || !this.autoHideEnabled || this.collapsed) return;
    var self = this;
    var gen = ++this._timerGen;
    var myTimer = function () {
      // Stale-callback guard: only the newest generation may collapse.
      if (self._destroyed || self._timerGen !== gen) return;
      self._timer = null;
      self.collapse();
    };
    this._timer = setTimer(myTimer, this.autoHideMs, this.doc);
  };

  FloatingToolbar.prototype.setAutoHide = function (on) {
    this.autoHideEnabled = !!on;
    if (!this.autoHideEnabled) this._clearTimer();
    else if (!this.collapsed) this._schedule();
    return this.autoHideEnabled;
  };

  FloatingToolbar.prototype.expand = function () {
    if (this._destroyed) return;
    this.collapsed = false;
    this._apply();
    this._schedule();
  };

  FloatingToolbar.prototype.collapse = function () {
    if (this._destroyed) return;
    this.collapsed = true;
    this._apply();
    this._clearTimer();
  };

  /** Any user interaction: reset the idle auto-hide timer (when expanded). */
  FloatingToolbar.prototype.touch = function () {
    if (this._destroyed || this.collapsed) return;
    this._schedule();
  };

  FloatingToolbar.prototype.destroy = function () {
    this._destroyed = true;
    this._timerGen++;
    this._clearTimer();
    off(this.pillEl, "click", this._onPillClick);
    this._onPillClick = null;
  };

  // ---------------------------------------------------------------------------
  // VirtualKeyboard — compact QWERTY + function row with sticky modifier
  // toggles. Pressing a key fires hooks.sendKey for key.down + key.up.
  // ---------------------------------------------------------------------------

  var MODIFIER_KEYS = { ctrl: true, shift: true, alt: true, meta: true };

  function letterKey(ch) {
    return { code: "Key" + ch.toUpperCase(), key: ch.toLowerCase(), label: ch.toUpperCase() };
  }

  function digitKey(d) {
    return { code: "Digit" + d, key: d, label: d };
  }

  var KEY_ROWS = [
    // Function row: Esc, F1..F12, Tab, Caps, Shift, Ctrl, Alt, Meta, Space,
    // Backspace, Enter, Arrows.
    (function () {
      var row = [{ code: "Escape", key: "Escape", label: "Esc" }];
      for (var f = 1; f <= 12; f++) row.push({ code: "F" + f, key: "F" + f, label: "F" + f });
      row.push({ code: "Tab", key: "Tab", label: "Tab" });
      row.push({ code: "CapsLock", key: "CapsLock", label: "Caps" });
      row.push({ code: "ShiftLeft", key: "Shift", label: "Shift", modifier: "shift" });
      row.push({ code: "ControlLeft", key: "Control", label: "Ctrl", modifier: "ctrl" });
      row.push({ code: "AltLeft", key: "Alt", label: "Alt", modifier: "alt" });
      row.push({ code: "MetaLeft", key: "Meta", label: "Meta", modifier: "meta" });
      row.push({ code: "Space", key: " ", label: "Space", wide: true });
      row.push({ code: "Backspace", key: "Backspace", label: "⌫" });
      row.push({ code: "Enter", key: "Enter", label: "↵" });
      row.push({ code: "ArrowLeft", key: "ArrowLeft", label: "←" });
      row.push({ code: "ArrowUp", key: "ArrowUp", label: "↑" });
      row.push({ code: "ArrowDown", key: "ArrowDown", label: "↓" });
      row.push({ code: "ArrowRight", key: "ArrowRight", label: "→" });
      return row;
    })(),
    // Number row.
    (function () {
      var row = [];
      for (var d = 0; d <= 9; d++) row.push(digitKey(d));
      return row;
    })(),
    "QWERTYUIOP".split("").map(letterKey),
    "ASDFGHJKL".split("").map(letterKey),
    "ZXCVBNM".split("").map(letterKey),
  ];

  function VirtualKeyboard(opts) {
    opts = opts || {};
    this.doc = docOf(opts);
    this.containerEl = opts.containerEl || null;
    this.hooks = opts.hooks || {};
    this.visible = false;
    this.modifierLock = !!opts.lockModifiers;
    this.modifiers = { ctrl: false, shift: false, alt: false, meta: false };
    this.keys = [];
    this._keyEls = [];
    this._render();
    this.hide();
  }

  VirtualKeyboard.prototype._render = function () {
    var self = this;
    var doc = this.doc;
    if (!doc || !this.containerEl) return;
    this.containerEl.innerHTML = "";
    this.containerEl.setAttribute("data-vk", "on");
    for (var r = 0; r < KEY_ROWS.length; r++) {
      var rowEl = doc.createElement("div");
      rowEl.className = "vk-row";
      rowEl.setAttribute("data-vk-row", String(r));
      var row = KEY_ROWS[r];
      for (var i = 0; i < row.length; i++) {
        var def = row[i];
        var keyEl = doc.createElement("button");
        keyEl.type = "button";
        keyEl.className = "vk-key";
        if (def.modifier) keyEl.setAttribute("data-vk-modifier", def.modifier);
        else keyEl.setAttribute("data-vk-char", "true");
        keyEl.setAttribute("data-code", def.code);
        keyEl.textContent = def.label;
        (function (keyDef) {
          on(keyEl, "click", function () {
            self.press(keyDef);
          });
        })(def);
        rowEl.appendChild(keyEl);
        this.keys.push(def);
        this._keyEls.push(keyEl);
      }
      this.containerEl.appendChild(rowEl);
    }
  };

  VirtualKeyboard.prototype._syncModifierStyles = function () {
    for (var i = 0; i < this._keyEls.length; i++) {
      var el = this._keyEls[i];
      var mod = el.getAttribute("data-vk-modifier");
      if (mod) {
        var active = !!this.modifiers[mod];
        el.setAttribute("aria-pressed", active ? "true" : "false");
        if (active) el.classList.add("vk-mod-active");
        else el.classList.remove("vk-mod-active");
      }
    }
  };

  /** Current sticky modifier snapshot (fresh copy). */
  VirtualKeyboard.prototype.getModifiers = function () {
    return {
      ctrl: !!this.modifiers.ctrl,
      shift: !!this.modifiers.shift,
      alt: !!this.modifiers.alt,
      meta: !!this.modifiers.meta,
    };
  };

  VirtualKeyboard.prototype.setModifierLock = function (on) {
    this.modifierLock = !!on;
    return this.modifierLock;
  };

  /**
   * Press a key definition. Modifier keys toggle sticky state; other keys fire
   * hooks.sendKey for key.down then key.up, then clear sticky modifiers
   * (unless the modifier lock is engaged).
   */
  VirtualKeyboard.prototype.press = function (def) {
    if (!def || !def.code) return;
    if (def.modifier && MODIFIER_KEYS[def.modifier]) {
      this.modifiers[def.modifier] = !this.modifiers[def.modifier];
      this._syncModifierStyles();
      return;
    }
    var mods = this.getModifiers();
    if (typeof this.hooks.sendKey === "function") {
      this.hooks.sendKey({ kind: "key.down", code: def.code, key: def.key, modifiers: mods });
      this.hooks.sendKey({ kind: "key.up", code: def.code, key: def.key, modifiers: mods });
    }
    if (!this.modifierLock) {
      this.modifiers = { ctrl: false, shift: false, alt: false, meta: false };
      this._syncModifierStyles();
    }
  };

  VirtualKeyboard.prototype.show = function () {
    this.visible = true;
    if (this.containerEl) {
      this.containerEl.removeAttribute("hidden");
      this.containerEl.setAttribute("data-visible", "true");
    }
    return this.visible;
  };

  VirtualKeyboard.prototype.hide = function () {
    this.visible = false;
    if (this.containerEl) {
      this.containerEl.setAttribute("hidden", "");
      this.containerEl.setAttribute("data-visible", "false");
    }
    return this.visible;
  };

  VirtualKeyboard.prototype.toggle = function () {
    return this.visible ? this.hide() : this.show();
  };

  // ---------------------------------------------------------------------------
  // TouchTrackpad — tablet-mode touch trackpad with the UU 1:1 keymapping
  // conflict guard and natural scroll sign inversion.
  // ---------------------------------------------------------------------------

  var TRACKPAD_CONFLICT_MESSAGE = "按键映射与平板触控模式手势存在冲突，无法开启。";

  function TouchTrackpad(opts) {
    opts = opts || {};
    this.doc = docOf(opts);
    this.padEl = opts.padEl || null;
    this.hooks = opts.hooks || {};
    this.tabletMode = false;
    this.naturalScroll = false;
    this.keymapActive = false;
  }

  /**
   * UU 1:1 conflict rule: tablet-mode gestures and key remapping fight over the
   * same touch stream, so tablet mode refuses to enable while the keymap is
   * active.
   */
  TouchTrackpad.prototype.setTabletMode = function (on) {
    var want = !!on;
    if (want && this.keymapActive) {
      return { ok: false, message: TRACKPAD_CONFLICT_MESSAGE };
    }
    this.tabletMode = want;
    return {
      ok: true,
      message: want ? "已开启平板触控模式" : "已关闭平板触控模式",
    };
  };

  /**
   * Enabling the keymap while tablet mode is on auto-disables tablet mode so
   * the two never coexist; returns the conflict note for the caller.
   */
  TouchTrackpad.prototype.setKeymapActive = function (active) {
    var want = !!active;
    var hadTabletMode = this.tabletMode;
    if (want && this.tabletMode) {
      this.tabletMode = false;
      this.keymapActive = true;
      return {
        ok: true,
        tabletModeAutoDisabled: true,
        message: "按键映射已开启，平板触控模式因手势冲突已自动关闭。",
      };
    }
    this.keymapActive = want;
    return { ok: true, tabletModeAutoDisabled: false, message: "" };
  };

  TouchTrackpad.prototype.setNaturalScroll = function (on) {
    this.naturalScroll = !!on;
    return this.naturalScroll;
  };

  /** Invert scroll direction when natural scrolling is on. */
  TouchTrackpad.prototype.transformScroll = function (dx, dy) {
    var x = Number(dx) || 0;
    var y = Number(dy) || 0;
    if (this.naturalScroll) return { dx: -x, dy: -y };
    return { dx: x, dy: y };
  };

  TouchTrackpad.prototype.emitGesture = function (kind, x, y, extra) {
    var payload = { kind: kind, x: x, y: y };
    if (extra && typeof extra === "object") {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) payload[k] = extra[k];
      }
    }
    if (this.hooks && typeof this.hooks.sendTouch === "function") {
      this.hooks.sendTouch(payload);
    }
    return payload;
  };

  // ---------------------------------------------------------------------------
  // ScreenRotator — pure rotation helpers with exact inverse coordinate math.
  // ---------------------------------------------------------------------------

  var ROTATIONS = [0, 90, 180, 270];

  /**
   * Map normalized display coords [0..1] back to exact remote desktop coords
   * for the given rotation:
   *   0°   -> (nx, ny)
   *   90°  -> (ny, 1 - nx)
   *   180° -> (1 - nx, 1 - ny)
   *   270° -> (1 - ny, nx)
   */
  function mapPointToRemote(nx, ny, rotationDeg) {
    var x = Number(nx) || 0;
    var y = Number(ny) || 0;
    var deg = ((Number(rotationDeg) || 0) % 360 + 360) % 360;
    switch (deg) {
      case 90:
        return { x: y, y: 1 - x };
      case 180:
        return { x: 1 - x, y: 1 - y };
      case 270:
        return { x: 1 - y, y: x };
      default:
        return { x: x, y: y };
    }
  }

  /** Cycle 0 -> 90 -> 180 -> 270 -> 0. */
  function rotateNext(currentDeg) {
    var deg = ((Number(currentDeg) || 0) % 360 + 360) % 360;
    var idx = ROTATIONS.indexOf(deg);
    if (idx === -1) return 0;
    return ROTATIONS[(idx + 1) % ROTATIONS.length];
  }

  // ---------------------------------------------------------------------------
  // RecordingPlayer — offline .yrmrec playback.
  //
  // Binary layout (all big-endian):
  //   header (20B): "YREC" magic, u16 version (1), u16 flags,
  //                 BigUInt64BE startedAtMs, u32 reserved
  //   records:      repeated [u32 offsetMs][u32 frameLen][frameBytes]
  // ---------------------------------------------------------------------------

  var YREC_MAGIC = "YREC";
  var YREC_HEADER_SIZE = 20;
  var YREC_VERSION = 1;

  function RecordingPlayer(opts) {
    opts = opts || {};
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

  RecordingPlayer.prototype._emitState = function () {
    if (this.onState) this.onState(this.state);
  };

  RecordingPlayer.prototype._stopTimer = function () {
    if (this._timer != null) {
      clearTimer(this._timer, this.doc || null);
      this._timer = null;
    }
  };

  Object.defineProperty(RecordingPlayer.prototype, "state", {
    get: function () {
      var durationMs = 0;
      if (this.frames.length) {
        var last = this.frames[this.frames.length - 1];
        durationMs = last.offsetMs;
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

  RecordingPlayer.prototype.load = function (buffer) {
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
      // BigUInt64BE startedAtMs: read as two u32 halves to avoid Number
      // precision issues on far-future timestamps.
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
      return {
        ok: true,
        totalFrames: frames.length,
        flags: flags,
        startedAtMs: this.startedAtMs,
      };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };

  RecordingPlayer.prototype._emitCurrent = function () {
    if (!this.loaded || this.index < 0 || this.index >= this.frames.length) return;
    var frame = this.frames[this.index];
    if (this.onFrame) {
      this.onFrame({ index: this.index, offsetMs: frame.offsetMs, bytes: frame.bytes });
    }
  };

  RecordingPlayer.prototype.play = function () {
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
      self._timer = setTimer(tick, Math.max(1, baseDelay / self.speed));
    };
    this._timer = setTimer(tick, 0);
    return this.state;
  };

  RecordingPlayer.prototype.pause = function () {
    if (!this.playing) return this.state;
    this.playing = false;
    this._stopTimer();
    this._emitState();
    return this.state;
  };

  RecordingPlayer.prototype.seek = function (index) {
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

  RecordingPlayer.prototype.setSpeed = function (mult) {
    var m = Number(mult);
    if (m !== 0.5 && m !== 1 && m !== 2) return false;
    this.speed = m;
    this._emitState();
    return true;
  };

  RecordingPlayer.prototype.stepNext = function () {
    if (!this.loaded || !this.frames.length) return this.state;
    if (this.index < this.frames.length - 1) this.index += 1;
    this._emitState();
    this._emitCurrent();
    return this.state;
  };

  // ---------------------------------------------------------------------------

  var api = {
    FloatingToolbar: FloatingToolbar,
    VirtualKeyboard: VirtualKeyboard,
    TouchTrackpad: TouchTrackpad,
    ScreenRotator: {
      ROTATIONS: ROTATIONS,
      mapPointToRemote: mapPointToRemote,
      rotateNext: rotateNext,
    },
    RecordingPlayer: RecordingPlayer,
    YREC_MAGIC: YREC_MAGIC,
    YREC_HEADER_SIZE: YREC_HEADER_SIZE,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.YoYoUU = api;
})(typeof window !== "undefined" ? window : globalThis);
