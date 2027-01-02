/* YoYoRemote controller — v11 Flagship Session Capsule Toolbar & Hardened Host Bridge
 *
 * Zero-bundler classic browser UMD exposing `window.YoYoFlagshipCapsuleV11`
 * (and `module.exports` when loaded in CommonJS/Node tests).
 * ZERO ES-module syntax (`import`/`export`) anywhere in this file.
 *
 * Exports:
 *   - `FlagshipSessionCapsuleV11`:
 *       Auto-hiding dark-glass Session Capsule Toolbar (dockable top/left/right,
 *       collapses to slim pull-tab after idle ms, expands on hover/click,
 *       live latency/transport telemetry pill), Hard View-Only Gate,
 *       Action Registry + 5 Quick Popovers (Display, Video Quality w/ 4:4:4
 *       Chroma + 10-bit HDR + Codec/FPS, Privacy & Audio w/ Privacy Curtain +
 *       Host-Mute + Mic DSP, Pro Input w/ FPS Relative Mouse Lock + System
 *       Keyboard Lock + Ctrl+Alt+Del SAS + Virtual Gamepad Studio, Capture &
 *       Tools w/ 1-click PNG Screenshot + Local WebM Recording via
 *       canvas.captureStream + MediaRecorder with live REC timer + File/Clipboard
 *       + Perf HUD Pro + Fullscreen + Disconnect).
 *   - `HardenedHostBridgeV11`:
 *       Strict origin-allowlisted postMessage bridge (NEVER "*", NO prompt-based
 *       hack), error codes 0 / -1 / -2 / -4, UU facade methods + event dispatch.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module !== "undefined" && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YoYoFlagshipCapsuleV11 = api;
  }
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  /* ------------------------------------------------------------------ *
   * Constants & Presets
   * ------------------------------------------------------------------ */

  var VERSION = "11.0.0";
  var VALID_DOCKS = ["top", "left", "right"];
  var VALID_FPS = [30, 60, 120, 144, 240];
  var VALID_CODECS = ["auto", "h264", "h265", "av1"];
  var VALID_PRIVACY_MODES = ["off", "normal", "enhanced"];

  var QUALITY_PRESETS = {
    smooth: {
      id: "smooth",
      label: "Smooth",
      minBps: 500000,
      startBps: 2500000,
      maxBps: 6000000,
      maxProbeBps: 8000000,
      tier: "smooth",
      chromaSampling: "420",
      bitDepthMinus8: 0,
      hdr: false,
    },
    hd: {
      id: "hd",
      label: "HD",
      minBps: 1000000,
      startBps: 8000000,
      maxBps: 20000000,
      maxProbeBps: 25000000,
      tier: "hd",
      chromaSampling: "420",
      bitDepthMinus8: 0,
      hdr: false,
    },
    bluray: {
      id: "bluray",
      label: "Blu-ray",
      minBps: 4000000,
      startBps: 25000000,
      maxBps: 60000000,
      maxProbeBps: 80000000,
      tier: "bluray",
      chromaSampling: "420",
      bitDepthMinus8: 0,
      hdr: false,
    },
    lossless_444: {
      id: "lossless_444",
      label: "Lossless 4:4:4",
      minBps: 8000000,
      startBps: 40000000,
      maxBps: 120000000,
      maxProbeBps: 150000000,
      tier: "ultra",
      chromaSampling: "444",
      bitDepthMinus8: 0,
      hdr: false,
    },
  };

  var POPOVER_GROUPS = [
    { id: "display", label: "Display", icon: "display" },
    { id: "quality", label: "Quality", icon: "quality" },
    { id: "privacy_audio", label: "Privacy & Audio", icon: "privacy" },
    { id: "pro_input", label: "Pro Input", icon: "input" },
    { id: "capture_tools", label: "Capture & Tools", icon: "tools" },
  ];

  var BRIDGE_CODES = {
    OK: 0,
    LOAD_FAILED: -1,
    NOT_IN_HOST: -2,
    PARSE_FAILED: -4,
  };

  var BRIDGE_MESSAGES = {
    0: "ok",
    "-1": "Bridge environment loading failed.",
    "-2": "Not in the allowed host origin.",
    "-4": "The error parsing failed.",
  };

  var DEFAULT_BRIDGE_METHODS = [
    "onHandleUri",
    "onClose",
    "onCopy",
    "getTicket",
    "getHeaderParams",
    "syncClientStatus",
    "setNavConfig",
    "getOriginUIConfig",
    "setOriginUIConfig",
    "getSystemConfig",
    "setSystemConfig",
    "sendRenderFinishEvent",
    "reloadSkeletonContentUrl",
  ];

  var SENSITIVE_METHODS = {
    getTicket: true,
    getHeaderParams: true,
  };

  /* ------------------------------------------------------------------ *
   * Helpers
   * ------------------------------------------------------------------ */

  function clamp(v, lo, hi) {
    if (typeof v !== "number" || !isFinite(v)) return lo;
    return v < lo ? lo : v > hi ? hi : v;
  }

  function formatDuration(ms) {
    var totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    var mins = Math.floor(totalSec / 60);
    var secs = totalSec % 60;
    return (mins < 10 ? "0" : "") + mins + ":" + (secs < 10 ? "0" : "") + secs;
  }

  function normalizeCodecForProtocol(codec) {
    if (codec === "h265" || codec === "hevc") return "hevc";
    if (codec === "h264" || codec === "av1" || codec === "auto") return codec;
    return "auto";
  }

  function normalizeOrigin(origin) {
    if (typeof origin !== "string") return null;
    var trimmed = origin.trim();
    if (!trimmed || trimmed === "*") return null;
    try {
      var UrlCtor =
        (typeof URL !== "undefined" && URL) ||
        (typeof globalThis !== "undefined" && globalThis.URL) ||
        null;
      if (UrlCtor) {
        var u = new UrlCtor(trimmed);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        return u.origin;
      }
    } catch (e) {
      return null;
    }
    var m = /^(https?):\/\/([^/?#]+)$/.exec(trimmed);
    return m ? m[1] + "://" + m[2] : null;
  }

  var _fallbackIdCounter = 0;
  function generateId(prefix) {
    var c = null;
    try {
      c = (typeof crypto !== "undefined" && crypto) ||
          (typeof globalThis !== "undefined" && globalThis.crypto) ||
          null;
    } catch (e) {
      c = null;
    }
    if (c && typeof c.randomUUID === "function") {
      try {
        return (prefix || "yy11-") + c.randomUUID();
      } catch (e) {
        /* fallback */
      }
    }
    if (c && typeof c.getRandomValues === "function") {
      var bytes = new Uint8Array(12);
      c.getRandomValues(bytes);
      var hex = "";
      for (var i = 0; i < bytes.length; i++) {
        var h = bytes[i].toString(16);
        hex += h.length === 1 ? "0" + h : h;
      }
      return (prefix || "yy11-") + hex;
    }
    _fallbackIdCounter += 1;
    return (prefix || "yy11-") + String(Date.now()) + "-" + String(_fallbackIdCounter);
  }

  function shallowClone(obj) {
    var out = {};
    if (!obj || typeof obj !== "object") return out;
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      out[keys[i]] = obj[keys[i]];
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * FlagshipSessionCapsuleV11
   * ------------------------------------------------------------------ */

  function FlagshipSessionCapsuleV11(opts) {
    opts = opts || {};
    this._doc = opts.document || (typeof document !== "undefined" ? document : null);
    this._win = opts.window || (typeof window !== "undefined" ? window : null);
    this._canvas = opts.canvas || null;
    this._getCanvas = typeof opts.getCanvas === "function" ? opts.getCanvas : null;
    this._MediaRecorder =
      opts.MediaRecorder ||
      (this._win && this._win.MediaRecorder) ||
      (typeof MediaRecorder !== "undefined" ? MediaRecorder : null);
    this._Blob =
      opts.Blob ||
      (this._win && this._win.Blob) ||
      (typeof Blob !== "undefined" ? Blob : null);
    this._URL =
      opts.URL ||
      (this._win && this._win.URL) ||
      (typeof URL !== "undefined" ? URL : null);

    this._setTimeout =
      opts.setTimeout ||
      (this._win && typeof this._win.setTimeout === "function"
        ? this._win.setTimeout.bind(this._win)
        : setTimeout);
    this._clearTimeout =
      opts.clearTimeout ||
      (this._win && typeof this._win.clearTimeout === "function"
        ? this._win.clearTimeout.bind(this._win)
        : clearTimeout);
    this._setInterval =
      opts.setInterval ||
      (this._win && typeof this._win.setInterval === "function"
        ? this._win.setInterval.bind(this._win)
        : setInterval);
    this._clearInterval =
      opts.clearInterval ||
      (this._win && typeof this._win.clearInterval === "function"
        ? this._win.clearInterval.bind(this._win)
        : clearInterval);
    this._now = typeof opts.now === "function" ? opts.now : function () { return Date.now(); };

    this._send = typeof opts.send === "function" ? opts.send : (typeof opts.onEmit === "function" ? opts.onEmit : null);
    this._hooks = {
      onPopout: typeof opts.onPopout === "function" ? opts.onPopout : null,
      onTogglePiP: typeof opts.onTogglePiP === "function" ? opts.onTogglePiP : null,
      onToggleGamepadStudio: typeof opts.onToggleGamepadStudio === "function" ? opts.onToggleGamepadStudio : null,
      onOpenFileTransfer: typeof opts.onOpenFileTransfer === "function" ? opts.onOpenFileTransfer : null,
      onToggleClipboard: typeof opts.onToggleClipboard === "function" ? opts.onToggleClipboard : null,
      onTogglePerfHud: typeof opts.onTogglePerfHud === "function" ? opts.onTogglePerfHud : null,
      onDisconnect: typeof opts.onDisconnect === "function" ? opts.onDisconnect : null,
      onScreenshot: typeof opts.onScreenshot === "function" ? opts.onScreenshot : null,
      onRecordingChange: typeof opts.onRecordingChange === "function" ? opts.onRecordingChange : null,
      onStateChange: typeof opts.onStateChange === "function" ? opts.onStateChange : null,
    };

    var initialDock = VALID_DOCKS.indexOf(opts.dock) !== -1 ? opts.dock : "top";
    this._idleCollapseMs =
      opts.idleCollapseMs === 0 || opts.idleCollapseMs === false || opts.idleCollapseMs === null
        ? 0
        : (typeof opts.idleCollapseMs === "number" && opts.idleCollapseMs > 0 ? opts.idleCollapseMs : 5000);

    this._abilities = opts.abilities ? shallowClone(opts.abilities) : null;

    this._state = {
      dock: initialDock,
      collapsed: !!opts.collapsed,
      activePopover: null,
      viewOnly: !!opts.viewOnly,
      autoHideWithVK: opts.autoHideToolBarWithVK !== false,
      // Display
      displayMode: "single",
      activeScreenId: opts.activeScreenId || "scr-0",
      autoMatch: false,
      superScreen: false,
      windowCaptureId: null,
      pipActive: false,
      // Quality
      qualityPreset: "hd",
      fps: 60,
      chroma444: false,
      hdr10: false,
      codec: "auto",
      // Privacy & Audio
      privacyCurtain: "off",
      hostMuted: false,
      micEnabled: false,
      dsp: {
        hpf: 80,
        ans: true,
        agc2: true,
        aec: true,
        vad: true,
        dtx: false,
        fec: true,
        profile: "voice",
      },
      // Pro Input
      fpsMouseLock: false,
      fpsMouseSensitivity: 1.0,
      keyboardLock: false,
      gamepadStudioOpen: false,
      // Capture & Tools
      recording: false,
      recordingStartedAt: 0,
      recordingElapsedMs: 0,
      clipboardSync: true,
      perfHudOpen: false,
      fullscreen: false,
      // Telemetry
      telemetry: {
        rttMs: null,
        fps: null,
        transport: "p2p_direct",
        lossPct: 0,
        codec: null,
        health: "good",
      },
    };

    this._actions = {};
    this._actionOrder = [];
    this._emitted = [];
    this._listeners = {};
    this._domListeners = [];
    this._idleTimer = null;
    this._recTimer = null;
    this._recorder = null;
    this._recordingStream = null;
    this._recordingChunks = [];
    this._recordingMimeType = "video/webm";
    this._root = null;
    this._container = null;
    this._popoverEl = null;
    this._pillEl = null;
    this._recBadgeEl = null;
    this._viewOnlyBadgeEl = null;
    this._actionButtons = {};
    this._mounted = false;
    this._destroyed = false;

    this._registerBuiltinActions();
  }

  /* ---- Event Emitter ---- */

  FlagshipSessionCapsuleV11.prototype.on = function (event, fn) {
    if (typeof fn !== "function") return this;
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(fn);
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.off = function (event, fn) {
    var list = this._listeners[event];
    if (!list) return this;
    this._listeners[event] = list.filter(function (f) { return f !== fn; });
    return this;
  };

  FlagshipSessionCapsuleV11.prototype._fire = function (event, payload) {
    var list = this._listeners[event];
    if (!list) return;
    for (var i = 0; i < list.length; i++) {
      try {
        list[i](payload);
      } catch (e) {
        /* isolate listener errors */
      }
    }
  };

  FlagshipSessionCapsuleV11.prototype._emitProtocol = function (msg) {
    this._emitted.push(msg);
    if (this._emitted.length > 500) this._emitted.splice(0, this._emitted.length - 500);
    if (this._send) {
      this._send(msg);
    }
    this._fire("emit", msg);
    return msg;
  };

  FlagshipSessionCapsuleV11.prototype.getEmittedMessages = function () {
    return this._emitted.slice();
  };

  FlagshipSessionCapsuleV11.prototype.clearEmittedMessages = function () {
    this._emitted = [];
  };

  /* ---- State & Gating ---- */

  FlagshipSessionCapsuleV11.prototype.getState = function () {
    var copy = shallowClone(this._state);
    copy.dsp = shallowClone(this._state.dsp);
    copy.telemetry = shallowClone(this._state.telemetry);
    return copy;
  };

  FlagshipSessionCapsuleV11.prototype.isViewOnly = function () {
    return this._state.viewOnly === true;
  };

  FlagshipSessionCapsuleV11.prototype.setViewOnly = function (enabled) {
    var next = !!enabled;
    this._state.viewOnly = next;
    if (next) {
      // Disengage active mutating input locks on view-only transition
      this._state.fpsMouseLock = false;
      this._state.keyboardLock = false;
    }
    this._syncDomState();
    this._fire("viewOnly", next);
    if (this._hooks.onStateChange) this._hooks.onStateChange(this.getState());
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.setAbilities = function (abilities) {
    this._abilities = abilities ? shallowClone(abilities) : null;
    this._syncDomState();
    return this;
  };

  /**
   * Reconcile capsule color/HDR/codec toggle state from an inbound agent
   * `media.color.config` reply. Updates internal state and DOM without
   * calling `_emitColorConfig` so no echo loop is possible.
   */
  FlagshipSessionCapsuleV11.prototype.syncColorConfig = function (msg) {
    if (!msg || typeof msg !== "object") return this;
    var chroma = msg.chromaSampling !== undefined ? msg.chromaSampling : msg.chroma;
    if (chroma !== undefined) {
      this._state.chroma444 = chroma === "444" || chroma === "4:4:4" || chroma === 444;
    }
    if (typeof msg.hdr === "boolean") {
      this._state.hdr10 = msg.hdr;
    } else if (typeof msg.bitDepthMinus8 === "number") {
      this._state.hdr10 = msg.bitDepthMinus8 === 2;
    }
    if (typeof msg.codec === "string" && msg.codec) {
      var normalizedCodec = msg.codec === "hevc" ? "h265" : msg.codec.toLowerCase();
      if (VALID_CODECS.indexOf(normalizedCodec) !== -1) {
        this._state.codec = normalizedCodec;
      }
    }
    this._syncDomState();
    if (this._hooks.onStateChange) this._hooks.onStateChange(this.getState());
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.isActionAllowed = function (actionId) {
    var def = this._actions[actionId];
    if (!def) return { allowed: false, reason: "unknown_action" };
    if (this._state.viewOnly && def.mutating) {
      return { allowed: false, reason: "view_only" };
    }
    if (def.ability && this._abilities && this._abilities[def.ability] === false) {
      return { allowed: false, reason: "missing_ability", ability: def.ability };
    }
    return { allowed: true, reason: null };
  };

  /* ---- Action Registry ---- */

  FlagshipSessionCapsuleV11.prototype.registerAction = function (def) {
    if (!def || typeof def.id !== "string" || !def.id) {
      throw new Error("Action definition requires a non-empty string id");
    }
    var entry = {
      id: def.id,
      group: def.group || "capture_tools",
      label: def.label || def.id,
      icon: def.icon || "",
      mutating: def.mutating !== false,
      ability: def.ability || null,
      run: typeof def.run === "function" ? def.run : function () { return { ok: true }; },
    };
    if (!this._actions[entry.id]) {
      this._actionOrder.push(entry.id);
    }
    this._actions[entry.id] = entry;
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.getAction = function (id) {
    return this._actions[id] || null;
  };

  FlagshipSessionCapsuleV11.prototype.listActions = function (group) {
    var out = [];
    for (var i = 0; i < this._actionOrder.length; i++) {
      var def = this._actions[this._actionOrder[i]];
      if (!group || def.group === group) {
        out.push(def);
      }
    }
    return out;
  };

  FlagshipSessionCapsuleV11.prototype.runAction = function (actionId, payload) {
    var check = this.isActionAllowed(actionId);
    if (!check.allowed) {
      var blockedResult = {
        ok: false,
        blocked: true,
        actionId: actionId,
        reason: check.reason,
        ability: check.ability || null,
      };
      this._fire("blocked", blockedResult);
      return blockedResult;
    }
    var def = this._actions[actionId];
    this._resetIdleTimer();
    var res = def.run.call(this, payload || {});
    this._syncDomState();
    this._fire("action", { actionId: actionId, payload: payload || {}, result: res });
    if (this._hooks.onStateChange) this._hooks.onStateChange(this.getState());
    return res;
  };

  /* ---- Built-in v11 Actions ---- */

  FlagshipSessionCapsuleV11.prototype._emitColorConfig = function () {
    var s = this._state;
    var pixelFormat = s.chroma444
      ? (s.hdr10 ? "Y410" : "AYUV")
      : (s.hdr10 ? "P010" : "NV12");
    return this._emitProtocol({
      v: 1,
      type: "media.color.config",
      chromaSampling: s.chroma444 ? "444" : "420",
      bitDepthMinus8: s.hdr10 ? 2 : 0,
      hdr: !!s.hdr10,
      colorEncoding: s.hdr10 ? "bt2020" : "bt709",
      fullRange: !!s.chroma444 || !!s.hdr10,
      pixelFormat: pixelFormat,
      codec: normalizeCodecForProtocol(s.codec),
    });
  };

  FlagshipSessionCapsuleV11.prototype._emitBitrateSet = function () {
    var s = this._state;
    var preset = QUALITY_PRESETS[s.qualityPreset] || QUALITY_PRESETS.hd;
    return this._emitProtocol({
      v: 1,
      type: "media.bitrate.set",
      minBps: preset.minBps,
      startBps: preset.startBps,
      maxBps: preset.maxBps,
      maxProbeBps: preset.maxProbeBps,
      tier: preset.tier,
      targetFps: s.fps,
    });
  };

  FlagshipSessionCapsuleV11.prototype._registerBuiltinActions = function () {
    // --- 1. Display ---
    this.registerAction({
      id: "display.switch",
      group: "display",
      label: "Switch Display",
      mutating: true,
      ability: "desktop_display",
      run: function (payload) {
        var screenId = payload.screenId || this._state.activeScreenId || "scr-0";
        var mode = payload.mode || "single";
        this._state.activeScreenId = screenId;
        this._state.displayMode = mode;
        var msg = this._emitProtocol({
          v: 1,
          type: "display.topology.apply",
          mode: mode,
          chooseType: payload.chooseType || "switch",
          activeScreenId: screenId,
          windowCaptureId: null,
        });
        return { ok: true, message: msg };
      },
    });

    this.registerAction({
      id: "display.auto_match",
      group: "display",
      label: "Auto-Match Resolution",
      mutating: true,
      ability: "follow_local",
      run: function (payload) {
        var enabled = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.autoMatch;
        this._state.autoMatch = enabled;
        var msg = this._emitProtocol({
          v: 1,
          type: "display.topology.apply",
          mode: this._state.displayMode,
          chooseType: enabled ? "follow_local" : "follow_remote",
          activeScreenId: this._state.activeScreenId,
          windowCaptureId: this._state.windowCaptureId,
        });
        return { ok: true, autoMatch: enabled, message: msg };
      },
    });

    this.registerAction({
      id: "display.super_screen",
      group: "display",
      label: "Super-Screen",
      mutating: true,
      ability: "screen_super",
      run: function (payload) {
        var enabled = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.superScreen;
        this._state.superScreen = enabled;
        this._state.displayMode = enabled ? "super_screen" : "single";
        var msg;
        if (enabled) {
          msg = this._emitProtocol({
            v: 1,
            type: "display.virtual.create",
            width: payload.width || 2560,
            height: payload.height || 1440,
            refreshRate: payload.refreshRate || this._state.fps,
            edidPreset: payload.edidPreset || "super_screen",
          });
        } else {
          msg = this._emitProtocol({
            v: 1,
            type: "display.virtual.remove",
            screenId: payload.screenId || this._state.activeScreenId,
          });
        }
        return { ok: true, superScreen: enabled, message: msg };
      },
    });

    this.registerAction({
      id: "display.window_capture",
      group: "display",
      label: "Window Capture",
      mutating: true,
      ability: "windows_display",
      run: function (payload) {
        if (payload.windowId !== undefined) {
          this._state.windowCaptureId = payload.windowId;
          var capMsg = this._emitProtocol({
            v: 1,
            type: "session.window.capture",
            windowId: payload.windowId,
            mode: payload.windowId ? "window" : "desktop",
            activeScreenId: this._state.activeScreenId,
          });
          return { ok: true, windowId: payload.windowId, message: capMsg };
        }
        var listMsg = this._emitProtocol({
          v: 1,
          type: "session.window.list",
          requestId: generateId("winlist-"),
        });
        return { ok: true, message: listMsg };
      },
    });

    this.registerAction({
      id: "display.popout",
      group: "display",
      label: "Popout Monitor",
      mutating: true,
      ability: "multi_screen",
      run: function (payload) {
        var screenId = payload.screenId || this._state.activeScreenId;
        this._state.displayMode = "popout";
        var msg = this._emitProtocol({
          v: 1,
          type: "display.topology.apply",
          mode: "popout",
          chooseType: "extend",
          activeScreenId: screenId,
          windowCaptureId: null,
        });
        if (this._hooks.onPopout) this._hooks.onPopout(screenId);
        return { ok: true, screenId: screenId, message: msg };
      },
    });

    this.registerAction({
      id: "display.pip",
      group: "display",
      label: "Picture-in-Picture",
      mutating: false,
      run: function (payload) {
        var next = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.pipActive;
        this._state.pipActive = next;
        if (this._hooks.onTogglePiP) this._hooks.onTogglePiP(next);
        return { ok: true, pipActive: next };
      },
    });

    // --- 2. Video Quality ---
    this.registerAction({
      id: "quality.preset",
      group: "quality",
      label: "Quality Preset",
      mutating: true,
      ability: "quality_normal",
      run: function (payload) {
        var presetId = payload.preset && QUALITY_PRESETS[payload.preset] ? payload.preset : "hd";
        var preset = QUALITY_PRESETS[presetId];
        this._state.qualityPreset = presetId;
        var messages = [this._emitBitrateSet()];
        if (presetId === "lossless_444") {
          this._state.chroma444 = true;
          messages.push(this._emitColorConfig());
        } else if (payload.syncChroma !== false && this._state.chroma444 && preset.chromaSampling === "420") {
          this._state.chroma444 = false;
          messages.push(this._emitColorConfig());
        }
        return { ok: true, preset: presetId, messages: messages };
      },
    });

    this.registerAction({
      id: "quality.fps",
      group: "quality",
      label: "Frame Rate",
      mutating: true,
      run: function (payload) {
        var fps = Number(payload.fps);
        if (VALID_FPS.indexOf(fps) === -1) {
          return { ok: false, reason: "invalid_fps", validFps: VALID_FPS.slice() };
        }
        this._state.fps = fps;
        var msg = this._emitBitrateSet();
        return { ok: true, fps: fps, message: msg };
      },
    });

    this.registerAction({
      id: "quality.chroma444",
      group: "quality",
      label: "4:4:4 True Color",
      mutating: true,
      ability: "screen_chroma",
      run: function (payload) {
        var enabled = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.chroma444;
        this._state.chroma444 = enabled;
        var msg = this._emitColorConfig();
        return { ok: true, chroma444: enabled, message: msg };
      },
    });

    this.registerAction({
      id: "quality.hdr10",
      group: "quality",
      label: "10-bit HDR",
      mutating: true,
      ability: "screen_hdr",
      run: function (payload) {
        var enabled = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.hdr10;
        this._state.hdr10 = enabled;
        var msg = this._emitColorConfig();
        return { ok: true, hdr10: enabled, message: msg };
      },
    });

    this.registerAction({
      id: "quality.codec",
      group: "quality",
      label: "Video Codec",
      mutating: true,
      run: function (payload) {
        var codec = payload.codec === "hevc" ? "h265" : payload.codec;
        if (VALID_CODECS.indexOf(codec) === -1) {
          return { ok: false, reason: "invalid_codec", validCodecs: VALID_CODECS.slice() };
        }
        this._state.codec = codec;
        var msg = this._emitColorConfig();
        return { ok: true, codec: codec, message: msg };
      },
    });

    // --- 3. Privacy & Audio ---
    this.registerAction({
      id: "privacy.curtain",
      group: "privacy_audio",
      label: "Privacy Curtain",
      mutating: true,
      ability: "screen_privacy",
      run: function (payload) {
        var mode = payload.mode;
        if (!mode) {
          var idx = VALID_PRIVACY_MODES.indexOf(this._state.privacyCurtain);
          mode = VALID_PRIVACY_MODES[(idx + 1) % VALID_PRIVACY_MODES.length];
        }
        if (VALID_PRIVACY_MODES.indexOf(mode) === -1) {
          return { ok: false, reason: "invalid_privacy_mode" };
        }
        this._state.privacyCurtain = mode;
        var msg = this._emitProtocol({
          v: 1,
          type: "privacy.curtain.set",
          mode: mode,
        });
        return { ok: true, mode: mode, message: msg };
      },
    });

    this.registerAction({
      id: "audio.host_mute",
      group: "privacy_audio",
      label: "Host Mute",
      mutating: true,
      ability: "remote_mute",
      run: function (payload) {
        var muted = typeof payload.muted === "boolean" ? payload.muted : !this._state.hostMuted;
        this._state.hostMuted = muted;
        var msg = this._emitProtocol({
          v: 1,
          type: "audio.privacy_mute.set",
          muteHostSpeakers: muted,
        });
        return { ok: true, hostMuted: muted, message: msg };
      },
    });

    this.registerAction({
      id: "audio.mic_dsp",
      group: "privacy_audio",
      label: "Mic & Audio DSP",
      mutating: true,
      ability: "voice_setting",
      run: function (payload) {
        if (typeof payload.micEnabled === "boolean") {
          this._state.micEnabled = payload.micEnabled;
        } else if (Object.keys(payload).length === 0) {
          this._state.micEnabled = !this._state.micEnabled;
        }
        var dsp = this._state.dsp;
        if (typeof payload.hpf === "number") dsp.hpf = payload.hpf;
        if (typeof payload.ans === "boolean") dsp.ans = payload.ans;
        if (typeof payload.agc2 === "boolean") dsp.agc2 = payload.agc2;
        if (typeof payload.aec === "boolean") dsp.aec = payload.aec;
        if (typeof payload.vad === "boolean") dsp.vad = payload.vad;
        if (typeof payload.dtx === "boolean") dsp.dtx = payload.dtx;
        if (typeof payload.fec === "boolean") dsp.fec = payload.fec;
        if (typeof payload.profile === "string") dsp.profile = payload.profile;

        var msg = this._emitProtocol({
          v: 1,
          type: "audio.dsp.config",
          hpf: dsp.hpf,
          ans: dsp.ans,
          agc2: dsp.agc2,
          aec: dsp.aec,
          vad: dsp.vad,
          dtx: dsp.dtx,
          fec: dsp.fec,
          profile: dsp.profile,
        });
        return { ok: true, micEnabled: this._state.micEnabled, dsp: shallowClone(dsp), message: msg };
      },
    });

    // --- 4. Pro Input ---
    this.registerAction({
      id: "input.fps_lock",
      group: "pro_input",
      label: "FPS Mouse Lock",
      mutating: true,
      run: function (payload) {
        var enabled = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.fpsMouseLock;
        var sensitivity =
          typeof payload.sensitivity === "number"
            ? clamp(payload.sensitivity, 0.1, 5.0)
            : this._state.fpsMouseSensitivity;
        this._state.fpsMouseLock = enabled;
        this._state.fpsMouseSensitivity = sensitivity;
        var msg = this._emitProtocol({
          v: 1,
          type: "input.fps_lock.set",
          enabled: enabled,
          sensitivity: sensitivity,
          curve: payload.curve || "linear",
          aggregation: payload.aggregation !== false,
        });
        return { ok: true, enabled: enabled, sensitivity: sensitivity, message: msg };
      },
    });

    this.registerAction({
      id: "input.keyboard_lock",
      group: "pro_input",
      label: "System Keyboard Lock",
      mutating: true,
      run: function (payload) {
        var enabled = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.keyboardLock;
        this._state.keyboardLock = enabled;
        var msg = this._emitProtocol({
          v: 1,
          type: "input.hotkeys.config",
          sendSystemShortcuts: enabled,
          localExceptions: Array.isArray(payload.localExceptions) ? payload.localExceptions : ["Ctrl+Alt+Enter"],
          unlockCombo: payload.unlockCombo || "Ctrl+Alt+Enter",
        });
        return { ok: true, keyboardLock: enabled, message: msg };
      },
    });

    this.registerAction({
      id: "input.cad_sas",
      group: "pro_input",
      label: "Ctrl+Alt+Del (SAS)",
      mutating: true,
      run: function () {
        var msg = this._emitProtocol({
          v: 1,
          type: "host.power.action",
          action: "CAD_SAS",
          confirm: true,
        });
        return { ok: true, message: msg };
      },
    });

    this.registerAction({
      id: "input.gamepad_studio",
      group: "pro_input",
      label: "Virtual Gamepad Studio",
      mutating: true,
      run: function (payload) {
        var next = typeof payload.open === "boolean" ? payload.open : !this._state.gamepadStudioOpen;
        this._state.gamepadStudioOpen = next;
        if (this._hooks.onToggleGamepadStudio) this._hooks.onToggleGamepadStudio(next);
        return { ok: true, open: next };
      },
    });

    // --- 5. Capture & Tools ---
    this.registerAction({
      id: "capture.screenshot",
      group: "capture_tools",
      label: "PNG Screenshot",
      mutating: false,
      run: function (payload) {
        return this.takeScreenshot(payload);
      },
    });

    this.registerAction({
      id: "capture.record",
      group: "capture_tools",
      label: "Local WebM Record",
      mutating: false,
      run: function (payload) {
        if (payload && payload.action === "start") return this.startRecording(payload);
        if (payload && payload.action === "stop") return this.stopRecording();
        return this._state.recording ? this.stopRecording() : this.startRecording(payload);
      },
    });

    this.registerAction({
      id: "tools.file_transfer",
      group: "capture_tools",
      label: "File Transfer",
      mutating: true,
      ability: "file_trans_v4",
      run: function () {
        if (this._hooks.onOpenFileTransfer) this._hooks.onOpenFileTransfer();
        return { ok: true };
      },
    });

    this.registerAction({
      id: "tools.clipboard",
      group: "capture_tools",
      label: "Clipboard Sync",
      mutating: true,
      ability: "remote_clipboard_v3",
      run: function (payload) {
        var next = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.clipboardSync;
        this._state.clipboardSync = next;
        if (this._hooks.onToggleClipboard) this._hooks.onToggleClipboard(next);
        return { ok: true, clipboardSync: next };
      },
    });

    this.registerAction({
      id: "tools.perf_hud",
      group: "capture_tools",
      label: "Perf HUD Pro",
      mutating: false,
      run: function (payload) {
        var next = typeof payload.open === "boolean" ? payload.open : !this._state.perfHudOpen;
        this._state.perfHudOpen = next;
        if (this._hooks.onTogglePerfHud) this._hooks.onTogglePerfHud(next);
        return { ok: true, open: next };
      },
    });

    this.registerAction({
      id: "tools.fullscreen",
      group: "capture_tools",
      label: "Fullscreen",
      mutating: false,
      run: function (payload) {
        var next = typeof payload.enabled === "boolean" ? payload.enabled : !this._state.fullscreen;
        this._state.fullscreen = next;
        var doc = this._doc;
        if (doc) {
          try {
            if (next && doc.documentElement && typeof doc.documentElement.requestFullscreen === "function") {
              doc.documentElement.requestFullscreen();
            } else if (!next && typeof doc.exitFullscreen === "function" && doc.fullscreenElement) {
              doc.exitFullscreen();
            }
          } catch (e) {
            /* ignore headless fullscreen errors */
          }
        }
        return { ok: true, fullscreen: next };
      },
    });

    this.registerAction({
      id: "session.disconnect",
      group: "capture_tools",
      label: "Disconnect",
      mutating: false,
      run: function (payload) {
        if (this._state.recording) {
          this.stopRecording();
        }
        if (this._hooks.onDisconnect) this._hooks.onDisconnect(payload || {});
        this._fire("disconnect", payload || {});
        return { ok: true, disconnected: true };
      },
    });
  };

  /* ---- Screenshot & Local WebM Recording ---- */

  FlagshipSessionCapsuleV11.prototype._resolveCanvas = function (overrideCanvas) {
    if (overrideCanvas) return overrideCanvas;
    if (this._getCanvas) {
      var c = this._getCanvas();
      if (c) return c;
    }
    if (this._canvas) return this._canvas;
    if (this._doc && typeof this._doc.querySelector === "function") {
      return this._doc.querySelector("canvas");
    }
    return null;
  };

  FlagshipSessionCapsuleV11.prototype._triggerDownload = function (href, filename) {
    var doc = this._doc;
    if (!doc || typeof doc.createElement !== "function") return false;
    try {
      var a = doc.createElement("a");
      a.href = href;
      a.download = filename;
      a.style.display = "none";
      if (doc.body && typeof doc.body.appendChild === "function") {
        doc.body.appendChild(a);
      }
      if (typeof a.click === "function") {
        a.click();
      }
      if (a.parentNode && typeof a.parentNode.removeChild === "function") {
        a.parentNode.removeChild(a);
      }
      return true;
    } catch (e) {
      return false;
    }
  };

  FlagshipSessionCapsuleV11.prototype.takeScreenshot = function (opts) {
    opts = opts || {};
    var canvas = this._resolveCanvas(opts.canvas);
    if (!canvas || typeof canvas.toDataURL !== "function") {
      return { ok: false, reason: "no_canvas" };
    }
    var dataUrl = canvas.toDataURL("image/png");
    var ts = this._now();
    var filename = opts.filename || ("yoyo-screenshot-" + ts + ".png");
    var downloaded = opts.download === false ? false : this._triggerDownload(dataUrl, filename);
    var result = {
      ok: true,
      filename: filename,
      mimeType: "image/png",
      dataUrl: dataUrl,
      downloaded: downloaded,
      timestamp: ts,
    };
    if (this._hooks.onScreenshot) this._hooks.onScreenshot(result);
    this._fire("screenshot", result);
    return result;
  };

  FlagshipSessionCapsuleV11.prototype._pickRecordingMimeType = function (preferred) {
    var MR = this._MediaRecorder;
    var candidates = [];
    if (preferred) candidates.push(preferred);
    candidates.push("video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm");
    if (MR && typeof MR.isTypeSupported === "function") {
      for (var i = 0; i < candidates.length; i++) {
        if (MR.isTypeSupported(candidates[i])) return candidates[i];
      }
    }
    return preferred || "video/webm";
  };

  FlagshipSessionCapsuleV11.prototype.startRecording = function (opts) {
    opts = opts || {};
    if (this._state.recording) {
      return { ok: false, reason: "already_recording" };
    }
    var canvas = this._resolveCanvas(opts.canvas);
    if (!canvas || typeof canvas.captureStream !== "function") {
      return { ok: false, reason: "capture_stream_unsupported" };
    }
    var MR = this._MediaRecorder;
    if (typeof MR !== "function") {
      return { ok: false, reason: "media_recorder_unsupported" };
    }

    var fps = typeof opts.fps === "number" && opts.fps > 0 ? opts.fps : 30;
    var stream = canvas.captureStream(fps);
    var mimeType = this._pickRecordingMimeType(opts.mimeType);
    var recorder = new MR(stream, { mimeType: mimeType });

    this._recordingChunks = [];
    this._recordingStream = stream;
    this._recordingMimeType = mimeType;
    this._recorder = recorder;

    var self = this;
    recorder.ondataavailable = function (ev) {
      if (ev && ev.data && (typeof ev.data.size !== "number" || ev.data.size > 0)) {
        self._recordingChunks.push(ev.data);
      }
    };

    var startedAt = this._now();
    this._state.recording = true;
    this._state.recordingStartedAt = startedAt;
    this._state.recordingElapsedMs = 0;

    if (typeof recorder.start === "function") {
      recorder.start(opts.timesliceMs || 1000);
    }

    this._clearRecTimer();
    this._recTimer = this._setInterval(function () {
      if (!self._state.recording) return;
      self._state.recordingElapsedMs = Math.max(0, self._now() - self._state.recordingStartedAt);
      self._updateRecBadge();
    }, 1000);

    this._syncDomState();
    var info = {
      ok: true,
      recording: true,
      mimeType: mimeType,
      fps: fps,
      startedAt: startedAt,
    };
    if (this._hooks.onRecordingChange) this._hooks.onRecordingChange(info);
    this._fire("recordingStart", info);
    return info;
  };

  FlagshipSessionCapsuleV11.prototype.stopRecording = function (opts) {
    opts = opts || {};
    if (!this._state.recording) {
      return { ok: false, reason: "not_recording" };
    }
    var recorder = this._recorder;
    var stream = this._recordingStream;
    var durationMs = Math.max(0, this._now() - this._state.recordingStartedAt);
    var mimeType = this._recordingMimeType || "video/webm";

    this._clearRecTimer();
    this._state.recording = false;
    this._state.recordingElapsedMs = durationMs;

    if (recorder && typeof recorder.stop === "function" && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch (e) {
        /* ignore stop race */
      }
    }
    if (stream && typeof stream.getTracks === "function") {
      var tracks = stream.getTracks();
      for (var i = 0; i < tracks.length; i++) {
        if (tracks[i] && typeof tracks[i].stop === "function") {
          tracks[i].stop();
        }
      }
    }

    var chunks = this._recordingChunks.slice();
    var BlobCtor = this._Blob;
    var blob = typeof BlobCtor === "function" ? new BlobCtor(chunks, { type: mimeType }) : { chunks: chunks, type: mimeType };
    var filename = opts.filename || ("yoyo-recording-" + this._now() + ".webm");
    var objectUrl = null;
    var downloaded = false;
    if (this._URL && typeof this._URL.createObjectURL === "function") {
      try {
        objectUrl = this._URL.createObjectURL(blob);
        if (opts.download !== false) {
          downloaded = this._triggerDownload(objectUrl, filename);
        }
        if (typeof this._URL.revokeObjectURL === "function") {
          this._URL.revokeObjectURL(objectUrl);
        }
      } catch (e) {
        /* headless safe */
      }
    }

    this._recorder = null;
    this._recordingStream = null;
    this._recordingChunks = [];
    this._syncDomState();

    var result = {
      ok: true,
      recording: false,
      filename: filename,
      mimeType: mimeType,
      durationMs: durationMs,
      durationText: formatDuration(durationMs),
      chunksCount: chunks.length,
      blob: blob,
      objectUrl: objectUrl,
      downloaded: downloaded,
    };
    if (this._hooks.onRecordingChange) this._hooks.onRecordingChange(result);
    this._fire("recordingStop", result);
    return result;
  };

  FlagshipSessionCapsuleV11.prototype._clearRecTimer = function () {
    if (this._recTimer !== null) {
      this._clearInterval(this._recTimer);
      this._recTimer = null;
    }
  };

  /* ---- Docking, Collapse / Expand & Idle Auto-Hide ---- */

  FlagshipSessionCapsuleV11.prototype.setDock = function (dock) {
    if (VALID_DOCKS.indexOf(dock) === -1) {
      throw new Error("Invalid dock position: " + String(dock));
    }
    this._state.dock = dock;
    this._syncDomState();
    this._fire("dock", dock);
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.collapse = function () {
    if (this._state.collapsed) return this;
    this._state.collapsed = true;
    this._state.activePopover = null;
    this._clearIdleTimer();
    this._syncDomState();
    this._fire("collapse", true);
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.expand = function () {
    var wasCollapsed = this._state.collapsed;
    this._state.collapsed = false;
    this._resetIdleTimer();
    this._syncDomState();
    if (wasCollapsed) this._fire("expand", true);
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.toggleCollapse = function () {
    return this._state.collapsed ? this.expand() : this.collapse();
  };

  FlagshipSessionCapsuleV11.prototype.openPopover = function (groupId) {
    if (this._state.collapsed) {
      this._state.collapsed = false;
    }
    this._state.activePopover = groupId || null;
    this._clearIdleTimer(); // keep open while popover is visible
    this._renderPopover();
    this._syncDomState();
    this._fire("popover", this._state.activePopover);
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.closePopover = function () {
    this._state.activePopover = null;
    this._renderPopover();
    this._resetIdleTimer();
    this._syncDomState();
    this._fire("popover", null);
    return this;
  };

  FlagshipSessionCapsuleV11.prototype.togglePopover = function (groupId) {
    if (this._state.activePopover === groupId) {
      return this.closePopover();
    }
    return this.openPopover(groupId);
  };

  FlagshipSessionCapsuleV11.prototype._clearIdleTimer = function () {
    if (this._idleTimer !== null) {
      this._clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  };

  FlagshipSessionCapsuleV11.prototype._resetIdleTimer = function () {
    this._clearIdleTimer();
    if (this._destroyed || !this._idleCollapseMs || this._state.collapsed || this._state.activePopover) {
      return;
    }
    var self = this;
    this._idleTimer = this._setTimeout(function () {
      self._idleTimer = null;
      if (!self._destroyed && !self._state.activePopover) {
        self.collapse();
      }
    }, this._idleCollapseMs);
  };

  /* ---- Live Telemetry Pill ---- */

  FlagshipSessionCapsuleV11.prototype.updateTelemetry = function (sample) {
    sample = sample || {};
    var t = this._state.telemetry;
    var rtt = typeof sample.rttMs === "number" ? sample.rttMs : (typeof sample.latencyMs === "number" ? sample.latencyMs : t.rttMs);
    t.rttMs = rtt;
    if (typeof sample.fps === "number") t.fps = sample.fps;
    if (typeof sample.transport === "string") t.transport = sample.transport;
    if (typeof sample.lossPct === "number") t.lossPct = sample.lossPct;
    if (typeof sample.codec === "string") t.codec = sample.codec;

    if (rtt === null || (rtt <= 35 && t.lossPct < 1)) {
      t.health = "good";
    } else if (rtt <= 80 && t.lossPct < 3) {
      t.health = "warn";
    } else {
      t.health = "bad";
    }
    this._updateTelemetryPill();
    return this;
  };

  FlagshipSessionCapsuleV11.prototype._formatTelemetryText = function () {
    var t = this._state.telemetry;
    var parts = [];
    if (typeof t.rttMs === "number" && isFinite(t.rttMs)) {
      parts.push(Math.round(t.rttMs) + "ms");
    } else {
      parts.push("--ms");
    }
    if (typeof t.fps === "number" && isFinite(t.fps)) {
      parts.push(Math.round(t.fps) + "fps");
    }
    if (t.transport) {
      parts.push(t.transport === "p2p_direct" ? "P2P" : t.transport.toUpperCase());
    }
    return parts.join(" · ");
  };

  FlagshipSessionCapsuleV11.prototype._updateTelemetryPill = function () {
    if (!this._pillEl) return;
    this._pillEl.textContent = this._formatTelemetryText();
    this._pillEl.setAttribute("data-health", this._state.telemetry.health);
  };

  FlagshipSessionCapsuleV11.prototype._updateRecBadge = function () {
    if (!this._recBadgeEl) return;
    if (this._state.recording) {
      this._recBadgeEl.textContent = "REC " + formatDuration(this._state.recordingElapsedMs);
      this._recBadgeEl.style.display = "inline-flex";
    } else {
      this._recBadgeEl.textContent = "";
      this._recBadgeEl.style.display = "none";
    }
  };

  /* ---- DOM Mount & Rendering ---- */

  FlagshipSessionCapsuleV11.prototype._addDomListener = function (target, type, fn) {
    if (!target || typeof target.addEventListener !== "function") return;
    target.addEventListener(type, fn);
    this._domListeners.push({ target: target, type: type, fn: fn });
  };

  FlagshipSessionCapsuleV11.prototype.mount = function (container) {
    if (this._mounted) return this._root;
    var doc = this._doc;
    if (!doc) return null;
    this._container = container || doc.body;

    var root = doc.createElement("div");
    root.className = "yy11-capsule yy11-dock-" + this._state.dock;
    root.setAttribute("role", "toolbar");
    root.setAttribute("aria-label", "YoYoRemote v11 Session Capsule");

    // Pull-tab (visible when collapsed)
    var pullTab = doc.createElement("button");
    pullTab.type = "button";
    pullTab.className = "yy11-capsule-pulltab";
    pullTab.setAttribute("data-role", "pulltab");
    pullTab.setAttribute("aria-label", "Expand Session Capsule");
    pullTab.textContent = "YoYo";
    root.appendChild(pullTab);

    // Main bar
    var bar = doc.createElement("div");
    bar.className = "yy11-capsule-bar";

    // Telemetry pill
    var pill = doc.createElement("span");
    pill.className = "yy11-telemetry-pill";
    pill.setAttribute("data-role", "telemetry-pill");
    pill.textContent = this._formatTelemetryText();
    bar.appendChild(pill);
    this._pillEl = pill;

    // Live REC badge
    var recBadge = doc.createElement("span");
    recBadge.className = "yy11-rec-badge";
    recBadge.setAttribute("data-role", "rec-badge");
    recBadge.style.display = "none";
    bar.appendChild(recBadge);
    this._recBadgeEl = recBadge;

    // View-Only badge
    var voBadge = doc.createElement("span");
    voBadge.className = "yy11-view-only-badge";
    voBadge.setAttribute("data-role", "view-only-badge");
    voBadge.textContent = "VIEW ONLY";
    voBadge.style.display = "none";
    bar.appendChild(voBadge);
    this._viewOnlyBadgeEl = voBadge;

    // Popover group triggers
    var nav = doc.createElement("div");
    nav.className = "yy11-capsule-groups";
    var self = this;
    for (var i = 0; i < POPOVER_GROUPS.length; i++) {
      (function (grp) {
        var btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "yy11-group-btn";
        btn.setAttribute("data-group", grp.id);
        btn.textContent = grp.label;
        self._addDomListener(btn, "click", function () {
          self.togglePopover(grp.id);
        });
        nav.appendChild(btn);
      })(POPOVER_GROUPS[i]);
    }
    bar.appendChild(nav);

    // Collapse handle button
    var hideBtn = doc.createElement("button");
    hideBtn.type = "button";
    hideBtn.className = "yy11-collapse-btn";
    hideBtn.setAttribute("data-role", "collapse-btn");
    hideBtn.setAttribute("aria-label", "Collapse Session Capsule");
    hideBtn.textContent = "—";
    self._addDomListener(hideBtn, "click", function () {
      self.collapse();
    });
    bar.appendChild(hideBtn);

    root.appendChild(bar);

    // Popover container
    var popover = doc.createElement("div");
    popover.className = "yy11-popover";
    popover.setAttribute("data-role", "popover");
    popover.style.display = "none";
    root.appendChild(popover);
    this._popoverEl = popover;

    // Hover / click expand on pull-tab & root
    this._addDomListener(pullTab, "click", function () { self.expand(); });
    this._addDomListener(pullTab, "mouseenter", function () { self.expand(); });
    this._addDomListener(root, "mouseenter", function () {
      if (self._state.collapsed) {
        self.expand();
      } else {
        self._clearIdleTimer();
      }
    });
    this._addDomListener(root, "mouseleave", function () {
      if (!self._state.collapsed && !self._state.activePopover) {
        self._resetIdleTimer();
      }
    });

    if (this._container && typeof this._container.appendChild === "function") {
      this._container.appendChild(root);
    }

    this._root = root;
    this._mounted = true;
    this._syncDomState();
    if (!this._state.collapsed) {
      this._resetIdleTimer();
    }
    return root;
  };

  FlagshipSessionCapsuleV11.prototype._renderPopover = function () {
    if (!this._popoverEl || !this._doc) return;
    var group = this._state.activePopover;
    this._popoverEl.innerHTML = "";
    this._actionButtons = {};

    if (!group) {
      this._popoverEl.style.display = "none";
      return;
    }

    this._popoverEl.style.display = "block";
    this._popoverEl.setAttribute("data-active-group", group);

    var doc = this._doc;
    var actions = this.listActions(group);
    var self = this;

    for (var i = 0; i < actions.length; i++) {
      (function (act) {
        var btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "yy11-action-btn";
        btn.setAttribute("data-action", act.id);
        btn.setAttribute("data-mutating", act.mutating ? "true" : "false");
        btn.textContent = act.label;

        var check = self.isActionAllowed(act.id);
        if (!check.allowed) {
          btn.disabled = true;
          btn.setAttribute("aria-disabled", "true");
          btn.className += " yy11-disabled";
        }

        btn.addEventListener("click", function () {
          self.runAction(act.id, {});
        });

        self._popoverEl.appendChild(btn);
        self._actionButtons[act.id] = btn;
      })(actions[i]);
    }
  };

  FlagshipSessionCapsuleV11.prototype._syncDomState = function () {
    if (!this._root) return;
    var classes = ["yy11-capsule", "yy11-dock-" + this._state.dock];
    if (this._state.collapsed) classes.push("yy11-collapsed");
    if (this._state.viewOnly) classes.push("yy11-view-only");
    if (this._state.recording) classes.push("yy11-recording");
    this._root.className = classes.join(" ");
    this._root.setAttribute("data-dock", this._state.dock);
    this._root.setAttribute("data-collapsed", this._state.collapsed ? "true" : "false");
    this._root.setAttribute("data-view-only", this._state.viewOnly ? "true" : "false");
    this._root.setAttribute("data-chroma444", this._state.chroma444 ? "true" : "false");
    this._root.setAttribute("data-hdr10", this._state.hdr10 ? "true" : "false");

    if (this._viewOnlyBadgeEl) {
      this._viewOnlyBadgeEl.style.display = this._state.viewOnly ? "inline-flex" : "none";
    }
    this._updateTelemetryPill();
    this._updateRecBadge();

    // Update disabled state on any rendered popover buttons
    var ids = Object.keys(this._actionButtons);
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      var btn = this._actionButtons[id];
      var check = this.isActionAllowed(id);
      btn.disabled = !check.allowed;
      btn.setAttribute("aria-disabled", check.allowed ? "false" : "true");
      btn.className = check.allowed ? "yy11-action-btn" : "yy11-action-btn yy11-disabled";
      if (id === "quality.chroma444") {
        btn.setAttribute("aria-pressed", this._state.chroma444 ? "true" : "false");
      } else if (id === "quality.hdr10") {
        btn.setAttribute("aria-pressed", this._state.hdr10 ? "true" : "false");
      }
    }
  };

  FlagshipSessionCapsuleV11.prototype.unmount = function () {
    this._clearIdleTimer();
    this._clearRecTimer();
    for (var i = 0; i < this._domListeners.length; i++) {
      var item = this._domListeners[i];
      try {
        item.target.removeEventListener(item.type, item.fn);
      } catch (e) {
        /* ignore */
      }
    }
    this._domListeners = [];
    if (this._root && this._root.parentNode) {
      this._root.parentNode.removeChild(this._root);
    }
    this._root = null;
    this._popoverEl = null;
    this._pillEl = null;
    this._recBadgeEl = null;
    this._viewOnlyBadgeEl = null;
    this._actionButtons = {};
    this._mounted = false;
  };

  FlagshipSessionCapsuleV11.prototype.destroy = function () {
    if (this._state.recording) {
      this.stopRecording({ download: false });
    }
    this._destroyed = true;
    this.unmount();
    this._listeners = {};
  };

  /* ------------------------------------------------------------------ *
   * HardenedHostBridgeV11
   * ------------------------------------------------------------------ */

  function HardenedHostBridgeV11(opts) {
    opts = opts || {};

    if (!Array.isArray(opts.allowedOrigins) || opts.allowedOrigins.length === 0) {
      throw new Error("ERR_INVALID_ALLOWED_ORIGINS: HardenedHostBridgeV11 requires a non-empty allowedOrigins array");
    }

    var allowlist = {};
    var normalizedList = [];
    for (var i = 0; i < opts.allowedOrigins.length; i++) {
      var raw = opts.allowedOrigins[i];
      if (typeof raw === "string" && raw.trim() === "*") {
        throw new Error("ERR_WILDCARD_ORIGIN_FORBIDDEN: '*' is forbidden in allowedOrigins");
      }
      var norm = normalizeOrigin(raw);
      if (!norm) {
        throw new Error("ERR_INVALID_ALLOWED_ORIGINS: invalid origin " + JSON.stringify(raw));
      }
      if (!allowlist[norm]) {
        allowlist[norm] = true;
        normalizedList.push(norm);
      }
    }

    var targetOrigin = opts.targetOrigin !== undefined ? opts.targetOrigin : normalizedList[0];
    if (typeof targetOrigin === "string" && targetOrigin.trim() === "*") {
      throw new Error("ERR_WILDCARD_ORIGIN_FORBIDDEN: targetOrigin must never be '*'");
    }
    var normTarget = normalizeOrigin(targetOrigin);
    if (!normTarget || !allowlist[normTarget]) {
      throw new Error("ERR_TARGET_ORIGIN_NOT_ALLOWED: targetOrigin must be in allowedOrigins");
    }

    this._allowedOriginsMap = allowlist;
    this._allowedOrigins = normalizedList;
    this._targetOrigin = normTarget;
    this._targetWindow = opts.targetWindow || (typeof window !== "undefined" ? window.parent : null);
    this._listenWindow = opts.listenWindow || (typeof window !== "undefined" ? window : null);
    this._timeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : 5000;
    this._readyTimeoutMs = typeof opts.readyTimeoutMs === "number" && opts.readyTimeoutMs > 0 ? opts.readyTimeoutMs : 5000;
    this._setTimeout = opts.setTimeout || setTimeout;
    this._clearTimeout = opts.clearTimeout || clearTimeout;
    this._onRejectedOrigin = typeof opts.onRejectedOrigin === "function" ? opts.onRejectedOrigin : null;

    this._allowedMethods = {};
    var methods = Array.isArray(opts.allowedMethods) ? opts.allowedMethods : DEFAULT_BRIDGE_METHODS;
    for (var m = 0; m < methods.length; m++) {
      this._allowedMethods[methods[m]] = true;
    }

    this._ready = opts.ready === true;
    this._readyWaiters = [];
    this._pending = {};
    this._eventListeners = {};
    this._rejectedOriginCount = 0;
    this._parseErrorCount = 0;
    this._destroyed = false;

    var self = this;
    this._onMessageBound = function (event) {
      self._handleMessage(event);
    };
    if (this._listenWindow && typeof this._listenWindow.addEventListener === "function") {
      this._listenWindow.addEventListener("message", this._onMessageBound);
    }
  }

  HardenedHostBridgeV11.CODES = BRIDGE_CODES;

  HardenedHostBridgeV11.prototype.isOriginAllowed = function (origin) {
    var norm = normalizeOrigin(origin);
    return !!(norm && this._allowedOriginsMap[norm]);
  };

  HardenedHostBridgeV11.prototype.getAllowedOrigins = function () {
    return this._allowedOrigins.slice();
  };

  HardenedHostBridgeV11.prototype.getTargetOrigin = function () {
    return this._targetOrigin;
  };

  HardenedHostBridgeV11.prototype.getStats = function () {
    return {
      ready: this._ready,
      pendingCount: Object.keys(this._pending).length,
      rejectedOriginCount: this._rejectedOriginCount,
      parseErrorCount: this._parseErrorCount,
      targetOrigin: this._targetOrigin,
      allowedOrigins: this._allowedOrigins.slice(),
    };
  };

  HardenedHostBridgeV11.prototype.markReady = function () {
    if (this._ready) return this;
    this._ready = true;
    var waiters = this._readyWaiters.slice();
    this._readyWaiters = [];
    for (var i = 0; i < waiters.length; i++) {
      this._clearTimeout(waiters[i].timer);
      waiters[i].resolve({ code: BRIDGE_CODES.OK, msg: BRIDGE_MESSAGES[0] });
    }
    return this;
  };

  HardenedHostBridgeV11.prototype.waitReady = function (timeoutMs) {
    if (this._ready) {
      return Promise.resolve({ code: BRIDGE_CODES.OK, msg: BRIDGE_MESSAGES[0] });
    }
    var self = this;
    var ms = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : this._readyTimeoutMs;
    return new Promise(function (resolve, reject) {
      var entry = { resolve: resolve, reject: reject, timer: null };
      entry.timer = self._setTimeout(function () {
        self._readyWaiters = self._readyWaiters.filter(function (w) { return w !== entry; });
        reject({ code: BRIDGE_CODES.LOAD_FAILED, msg: BRIDGE_MESSAGES["-1"] });
      }, ms);
      self._readyWaiters.push(entry);
    });
  };

  HardenedHostBridgeV11.prototype.onEvent = function (name, fn) {
    if (typeof fn !== "function") return this;
    if (!this._eventListeners[name]) this._eventListeners[name] = [];
    this._eventListeners[name].push(fn);
    return this;
  };

  HardenedHostBridgeV11.prototype.offEvent = function (name, fn) {
    if (!this._eventListeners[name]) return this;
    this._eventListeners[name] = this._eventListeners[name].filter(function (f) { return f !== fn; });
    return this;
  };

  HardenedHostBridgeV11.prototype._emitEvent = function (name, data) {
    var list = this._eventListeners[name];
    if (list) {
      for (var i = 0; i < list.length; i++) {
        try {
          list[i](data);
        } catch (e) {
          /* isolate */
        }
      }
    }
    if (this._listenWindow && typeof this._listenWindow.dispatchEvent === "function") {
      try {
        var CustomEventCtor = this._listenWindow.CustomEvent || (typeof CustomEvent !== "undefined" ? CustomEvent : null);
        if (typeof CustomEventCtor === "function") {
          this._listenWindow.dispatchEvent(new CustomEventCtor("yoyo_" + name, { detail: data }));
          // Back-compat alias: external hosts built against the legacy
          // event prefix keep working during the transition. New code
          // should listen for "yoyo_<name>".
          this._listenWindow.dispatchEvent(new CustomEventCtor("uuyc_" + name, { detail: data }));
        }
      } catch (e) {
        /* ignore */
      }
    }
  };

  HardenedHostBridgeV11.prototype._handleMessage = function (event) {
    if (this._destroyed || !event) return;
    if (!this.isOriginAllowed(event.origin)) {
      this._rejectedOriginCount += 1;
      if (this._onRejectedOrigin) {
        try {
          this._onRejectedOrigin(event.origin, event);
        } catch (e) {
          /* ignore */
        }
      }
      return;
    }

    var payload = event.data;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch (e) {
        this._parseErrorCount += 1;
        this._emitEvent("bridge_error", { code: BRIDGE_CODES.PARSE_FAILED, msg: BRIDGE_MESSAGES["-4"] });
        return;
      }
    }
    if (!payload || typeof payload !== "object") {
      return;
    }

    if (payload.type === "bridge.ready" || payload.method === "ready") {
      this.markReady();
      return;
    }

    if (payload.method === "dispatch" && typeof payload.event === "string") {
      this._emitEvent(payload.event, payload.data);
      return;
    }

    var id = payload.id;
    if (id && this._pending[id]) {
      var pending = this._pending[id];
      delete this._pending[id];
      this._clearTimeout(pending.timer);

      var code = typeof payload.code === "number" ? payload.code : BRIDGE_CODES.OK;
      if (code === BRIDGE_CODES.OK) {
        pending.resolve({
          code: BRIDGE_CODES.OK,
          data: payload.data !== undefined ? payload.data : null,
          method: pending.method,
        });
      } else {
        pending.reject({
          code: code,
          msg: payload.msg || BRIDGE_MESSAGES[String(code)] || "Bridge call failed.",
          method: pending.method,
        });
      }
    }
  };

  HardenedHostBridgeV11.prototype.onBridge = function (method, params, opts) {
    opts = opts || {};
    if (this._destroyed) {
      return Promise.reject({ code: BRIDGE_CODES.LOAD_FAILED, msg: "Bridge destroyed." });
    }
    if (typeof method !== "string" || !this._allowedMethods[method]) {
      return Promise.reject({
        code: BRIDGE_CODES.NOT_IN_HOST,
        msg: "Method not allowlisted: " + String(method),
      });
    }
    if (!this._targetWindow || typeof this._targetWindow.postMessage !== "function") {
      return Promise.reject({ code: BRIDGE_CODES.NOT_IN_HOST, msg: BRIDGE_MESSAGES["-2"] });
    }

    var targetOrigin = opts.targetOrigin !== undefined ? opts.targetOrigin : this._targetOrigin;
    if (typeof targetOrigin === "string" && targetOrigin.trim() === "*") {
      return Promise.reject({
        code: BRIDGE_CODES.NOT_IN_HOST,
        msg: "ERR_WILDCARD_ORIGIN_FORBIDDEN: '*' is forbidden",
      });
    }
    var normTarget = normalizeOrigin(targetOrigin);
    if (!normTarget || !this._allowedOriginsMap[normTarget]) {
      return Promise.reject({
        code: BRIDGE_CODES.NOT_IN_HOST,
        msg: BRIDGE_MESSAGES["-2"],
      });
    }

    var id = generateId("rpc-");
    var self = this;
    var timeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : this._timeoutMs;

    return new Promise(function (resolve, reject) {
      var timer = self._setTimeout(function () {
        if (self._pending[id]) {
          delete self._pending[id];
          reject({ code: BRIDGE_CODES.LOAD_FAILED, msg: BRIDGE_MESSAGES["-1"], method: method });
        }
      }, timeoutMs);

      self._pending[id] = {
        resolve: resolve,
        reject: reject,
        timer: timer,
        method: method,
        sensitive: !!SENSITIVE_METHODS[method],
      };

      try {
        // Strict explicit targetOrigin — NEVER "*" and NEVER prompt-channel hack
        self._targetWindow.postMessage(
          {
            from: "child",
            id: id,
            method: method,
            data: params !== undefined ? params : {},
          },
          normTarget
        );
      } catch (e) {
        delete self._pending[id];
        self._clearTimeout(timer);
        reject({ code: BRIDGE_CODES.PARSE_FAILED, msg: BRIDGE_MESSAGES["-4"], method: method });
      }
    });
  };

  // UU-parity named facade methods
  HardenedHostBridgeV11.prototype.onHandleUri = function (uri) { return this.onBridge("onHandleUri", { uri: uri }); };
  HardenedHostBridgeV11.prototype.onClose = function () { return this.onBridge("onClose", {}); };
  HardenedHostBridgeV11.prototype.onCopy = function (text) { return this.onBridge("onCopy", { text: text }); };
  HardenedHostBridgeV11.prototype.getTicket = function () { return this.onBridge("getTicket", {}); };
  HardenedHostBridgeV11.prototype.getHeaderParams = function () { return this.onBridge("getHeaderParams", {}); };
  HardenedHostBridgeV11.prototype.syncClientStatus = function (obj) { return this.onBridge("syncClientStatus", obj || {}); };
  HardenedHostBridgeV11.prototype.setNavConfig = function (obj) { return this.onBridge("setNavConfig", obj || {}); };
  HardenedHostBridgeV11.prototype.getOriginUIConfig = function () { return this.onBridge("getOriginUIConfig", {}); };
  HardenedHostBridgeV11.prototype.setOriginUIConfig = function (obj) { return this.onBridge("setOriginUIConfig", obj || {}); };
  HardenedHostBridgeV11.prototype.getSystemConfig = function (obj) { return this.onBridge("getSystemConfig", obj || {}); };
  HardenedHostBridgeV11.prototype.setSystemConfig = function (obj) { return this.onBridge("setSystemConfig", obj || {}); };
  HardenedHostBridgeV11.prototype.sendRenderFinishEvent = function (obj) { return this.onBridge("sendRenderFinishEvent", obj || {}); };
  HardenedHostBridgeV11.prototype.reloadSkeletonContentUrl = function () { return this.onBridge("reloadSkeletonContentUrl", {}); };

  HardenedHostBridgeV11.prototype.destroy = function () {
    this._destroyed = true;
    if (this._listenWindow && typeof this._listenWindow.removeEventListener === "function") {
      try {
        this._listenWindow.removeEventListener("message", this._onMessageBound);
      } catch (e) {
        /* ignore */
      }
    }
    var ids = Object.keys(this._pending);
    for (var i = 0; i < ids.length; i++) {
      var p = this._pending[ids[i]];
      this._clearTimeout(p.timer);
      p.reject({ code: BRIDGE_CODES.LOAD_FAILED, msg: "Bridge destroyed." });
    }
    this._pending = {};
    var waiters = this._readyWaiters.slice();
    this._readyWaiters = [];
    for (var w = 0; w < waiters.length; w++) {
      this._clearTimeout(waiters[w].timer);
      waiters[w].reject({ code: BRIDGE_CODES.LOAD_FAILED, msg: "Bridge destroyed." });
    }
    this._eventListeners = {};
  };

  return {
    VERSION: VERSION,
    QUALITY_PRESETS: QUALITY_PRESETS,
    POPOVER_GROUPS: POPOVER_GROUPS,
    BRIDGE_CODES: BRIDGE_CODES,
    VALID_DOCKS: VALID_DOCKS,
    VALID_FPS: VALID_FPS,
    VALID_CODECS: VALID_CODECS,
    VALID_PRIVACY_MODES: VALID_PRIVACY_MODES,
    FlagshipSessionCapsuleV11: FlagshipSessionCapsuleV11,
    HardenedHostBridgeV11: HardenedHostBridgeV11,
  };
});
