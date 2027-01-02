/* YoYoRemote controller — v10 Zero-Build Browser Physical Gamepad 120Hz
 * Poller + Dual-Rumble Haptics + Mobile Multi-Touch & Gyro Aiming Engine.
 *
 * Zero bundler — classic <script> UMD: exposes
 * `window.YoYoMobileGamepadV10` and, when present, `module.exports`
 * (CJS). No ES-module syntax anywhere in this file, so it parses
 * cleanly as a classic script, under Node `vm`, and when required
 * from CommonJS. Do NOT add module syntax here.
 *
 * Pieces:
 *   - `GamepadBridgeV10` polls `navigator.getGamepads()` queues up to
 *     4 slots at a configurable rate (default 120 Hz, via
 *     `setInterval` — `requestAnimationFrame` would cap polling at
 *     the display refresh rate). Axes run through a radial stick
 *     deadzone (default 0.08, rescaled past the deadzone so full
 *     deflection still reaches 1.0) and snapshots are delta-deduped:
 *     a `gamepad.state` message is emitted for a slot only when its
 *     (deadzoned, quantized) buttons/axes or connection actually
 *     changed since the last emission. `handleRumble(msg)` routes a
 *     `gamepad.rumble` control message to the matching pad's
 *     `vibrationActuator.playEffect("dual-rumble", ...)` with a safe
 *     `navigator.vibrate` fallback when the actuator is absent.
 *   - `MobileTouchGestureV10` turns raw touch/pointer streams into
 *     clean semantic callbacks: 1-finger tap (down+up pair),
 *     1-finger drag (down/move/up), 1-finger long-press
 *     right-click (button 2), 2-finger pinch `zoom` and 2-finger
 *     scroll `mouse.wheel` (natural/inverted), and 3-finger swipe /
 *     tap shortcuts (keyboard / toolbar / escape).
 *   - `GyroAimControllerV10` converts `DeviceOrientationEvent`
 *     alpha/beta/gamma deltas into smooth relative mouse deltas for
 *     FPS gyro aiming, with per-axis deadzone, sensitivity,
 *     invert-X/invert-Y, sub-pixel accumulation, optional smoothing
 *     and short-way angle wrapping (359deg -> 1deg is +2deg).
 *
 * Everything degrades to safe no-ops without the platform APIs
 * (headless Node, DOM-only hosts), and every environment touchpoint
 * (navigator, timers, clock, event target) is injectable via opts
 * so the whole engine is unit-testable without a browser.
 */
(function (root) {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Constants                                                          */
  /* ------------------------------------------------------------------ */

  /** Maximum polled slots (brief: up to 4 gamepads). */
  var MAX_GAMEPAD_SLOTS = 4;

  /** Default stick deadzone (brief-fixed). */
  var DEFAULT_DEADZONE = 0.08;

  /** Default poll rate in Hz (brief: 120Hz poller). */
  var DEFAULT_POLL_HZ = 120;

  /** Longest single rumble effect accepted, ms (mirrors v8 policy). */
  var RUMBLE_MAX_DURATION_MS = 10000;

  /**
   * W3C "standard" mapping button names, indices 0..16:
   * 0 cross (Xbox A), 1 circle (B), 2 square (X), 3 triangle (Y),
   * 4 left shoulder (LB), 5 right shoulder (RB), 6 left trigger
   * (LT), 7 right trigger (RT), 8 select (Back), 9 start, 10 left
   * stick press (L3), 11 right stick press (R3), 12-15 dpad,
   * 16 home/guide.
   */
  var STANDARD_BUTTON_NAMES = [
    "cross", "circle", "square", "triangle",
    "leftShoulder", "rightShoulder", "leftTrigger", "rightTrigger",
    "select", "start", "leftStick", "rightStick",
    "dpadUp", "dpadDown", "dpadLeft", "dpadRight", "home",
  ];

  /** W3C "standard" mapping axis names, indices 0..3. */
  var STANDARD_AXIS_NAMES = ["leftStickX", "leftStickY", "rightStickX", "rightStickY"];

  /**
   * 3-finger swipe direction -> shortcut action. Horizontal swipes
   * both dismiss (escape); a quick stationary 3-finger tap is also
   * escape (see MobileTouchGestureV10).
   */
  var THREE_FINGER_ACTIONS = {
    up: "show-keyboard",
    down: "toggle-toolbar",
    left: "escape",
    right: "escape",
  };

  var DEFAULT_TOUCH_OPTS = {
    longPressMs: 500,
    tapMaxDurationMs: 300,
    tapMaxMovePx: 10,
    swipeThresholdPx: 40,
    wheelSensitivity: 1,
    naturalScroll: true,
  };

  var DEFAULT_GYRO_OPTS = {
    sensitivity: 2, /* pixels emitted per degree of tilt */
    deadzoneDeg: 0.5, /* degrees; per-event deltas at/below this are dropped */
    invertX: false,
    invertY: false,
    yawAxis: "gamma",
    pitchAxis: "beta",
    maxDeltaPx: 120,
    smoothing: 0, /* 0 = direct; >0 = low-pass factor per event */
    enabled: true,
  };

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                      */
  /* ------------------------------------------------------------------ */

  function lookupGlobal(name) {
    try {
      if (typeof globalThis !== "undefined" && globalThis[name] !== undefined) return globalThis[name];
    } catch (e) { /* non-browser sandbox */ }
    try {
      if (root && root[name] !== undefined) return root[name];
    } catch (e) { /* detached root */ }
    return null;
  }

  function defaultNow() {
    if (typeof performance !== "undefined" && performance && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  function isFiniteNumber(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  /** First finite number among args, else `fallback`. */
  function numOr() {
    var fallback = arguments[arguments.length - 1];
    for (var i = 0; i < arguments.length - 1; i++) {
      if (isFiniteNumber(arguments[i])) return arguments[i];
    }
    return fallback;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function clamp01(v) {
    return clamp(isFiniteNumber(v) ? v : 0, 0, 1);
  }

  function roundTo(v, places) {
    var f = Math.pow(10, places);
    var r = Math.round(v * f) / f;
    return r === 0 ? 0 : r; /* normalize -0 */
  }

  /** Invoke a consumer callback without ever letting it break us. */
  function safeCall(fn, a1, a2) {
    if (typeof fn !== "function") return true;
    try {
      fn(a1, a2);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Detect Capacitor's native YoYoNativeHid plugin at runtime.
   * Returns the plugin object inside the Android APK (or when explicitly
   * injected for tests), and null on desktop web with zero errors.
   */
  function detectCapacitorNativeHid(explicitPlugin) {
    if (explicitPlugin && typeof explicitPlugin === "object") {
      if (
        typeof explicitPlugin.startCapture === "function" ||
        typeof explicitPlugin.startGyro === "function" ||
        typeof explicitPlugin.rumble === "function"
      ) {
        return explicitPlugin;
      }
      return null;
    }
    try {
      var cap = lookupGlobal("Capacitor");
      if (!cap || typeof cap !== "object") return null;
      if (typeof cap.isNativePlatform === "function" && !cap.isNativePlatform()) return null;
      var plugins = cap.Plugins;
      var plugin = plugins && plugins.YoYoNativeHid ? plugins.YoYoNativeHid : null;
      if (
        plugin &&
        (typeof plugin.startCapture === "function" ||
          typeof plugin.startGyro === "function" ||
          typeof plugin.rumble === "function")
      ) {
        return plugin;
      }
    } catch (e) { /* non-Capacitor browser */ }
    return null;
  }

  function removeNativeListenerHandle(handle) {
    if (!handle) return;
    try {
      if (typeof handle.remove === "function") {
        handle.remove();
      } else if (typeof handle.then === "function") {
        handle.then(function (resolved) {
          if (resolved && typeof resolved.remove === "function") resolved.remove();
        }, function () {});
      }
    } catch (e) { /* ignore teardown error */ }
  }

  /**
   * Axial deadzone with rescale: |v| <= dz -> 0, otherwise the
   * remaining travel is stretched back onto [0, 1] so a fully
   * deflected stick still reports exactly +/-1. Works for both
   * unit axes ([-1, 1] with dz < 1) and degree deltas.
   */
  function applyDeadzone(v, dz, rescale) {
    var d = isFiniteNumber(dz) && dz > 0 ? dz : 0;
    if (!isFiniteNumber(v)) return 0;
    var a = Math.abs(v);
    if (a <= d) return 0;
    var sign = v < 0 ? -1 : 1;
    if (rescale && d < 1) {
      /* Unit axes (gamepad sticks): rescale [d, 1] onto [0, 1] so
         full deflection still reports exactly +/-1. Gyro degree
         deltas must NOT use this (a 1deg delta with dz 0.5 would
         inflate to a full degree); they use the pass-through. */
      return sign * Math.min(1, (a - d) / Math.max(1e-9, 1 - d));
    }
    /* Pass-through (gyro degrees): only the deadzone band is removed. */
    return sign * (a - d);
  }

  /**
   * Radial deadzone for a stick pair (x, y): magnitudes inside the
   * deadzone collapse to (0, 0); outside, the magnitude is rescaled
   * from [dz, 1] onto [0, 1] preserving direction, capped at 1.
   * Returns a fresh [x, y] pair.
   */
  function applyRadialDeadzone(x, y, dz) {
    var d = isFiniteNumber(dz) && dz > 0 ? dz : 0;
    var px = isFiniteNumber(x) ? x : 0;
    var py = isFiniteNumber(y) ? y : 0;
    var mag = Math.hypot(px, py);
    if (mag === 0 || mag <= d) return [0, 0];
    var outMag = Math.min(1, (mag - d) / Math.max(1e-9, 1 - d));
    var f = outMag / mag;
    return [px * f, py * f];
  }

  /**
   * Deadzone a raw axes array: stick pairs (0,1), (2,3), ... get the
   * radial treatment; a trailing unpaired axis gets the axial one.
   * Values are clamped to [-1, 1] and rounded to 4 decimals.
   */
  function normalizeAxes(axes, dz) {
    var src = Array.isArray(axes) ? axes : [];
    var out = new Array(src.length);
    var i;
    for (i = 0; i + 1 < src.length; i += 2) {
      var pair = applyRadialDeadzone(
        clamp(isFiniteNumber(src[i]) ? src[i] : 0, -1, 1),
        clamp(isFiniteNumber(src[i + 1]) ? src[i + 1] : 0, -1, 1),
        dz
      );
      out[i] = roundTo(pair[0], 4);
      out[i + 1] = roundTo(pair[1], 4);
    }
    if (i < src.length) {
      var d = isFiniteNumber(dz) && dz > 0 ? dz : 0;
      var a = clamp(isFiniteNumber(src[i]) ? src[i] : 0, -1, 1);
      out[i] = roundTo(Math.abs(a) <= d ? 0 : (a < 0 ? -1 : 1) * Math.min(1, (Math.abs(a) - d) / Math.max(1e-9, 1 - d)), 4);
    }
    return out;
  }

  /**
   * Normalize one raw Gamepad into the wire shape:
   * { index, padIndex, id, mapping, connected,
   *   buttons: [{pressed, value, name}], axes: [deadzoned...],
   *   namedButtons: {cross: bool, ...} }.
   * Accepts browser Gamepad objects ({pressed, value} buttons) and
   * loose test doubles (boolean/number buttons).
   */
  function normalizeGamepad(pad, opts) {
    var options = opts || {};
    var dz = isFiniteNumber(options.deadzone) ? options.deadzone : DEFAULT_DEADZONE;
    var slot = isFiniteNumber(pad && pad.index) ? pad.index : (options.padIndex || 0);
    var rawButtons = pad && Array.isArray(pad.buttons) ? pad.buttons : [];
    var buttons = rawButtons.map(function (b, i) {
      var pressed;
      var value;
      if (b && typeof b === "object") {
        value = clamp01(isFiniteNumber(b.value) ? b.value : b.pressed ? 1 : 0);
        pressed = !!b.pressed;
      } else if (typeof b === "number") {
        value = clamp01(b);
        pressed = value > 0;
      } else {
        pressed = !!b;
        value = pressed ? 1 : 0;
      }
      return {
        pressed: pressed,
        value: roundTo(value, 4),
        name: STANDARD_BUTTON_NAMES[i] || "button" + i,
      };
    });
    var namedButtons = {};
    for (var j = 0; j < buttons.length && j < STANDARD_BUTTON_NAMES.length; j++) {
      namedButtons[STANDARD_BUTTON_NAMES[j]] = buttons[j].pressed;
    }
    return {
      index: slot,
      padIndex: slot,
      id: pad && typeof pad.id === "string" ? pad.id : "",
      mapping: pad && typeof pad.mapping === "string" ? pad.mapping : "",
      connected: !pad || pad.connected !== false,
      buttons: buttons,
      axes: normalizeAxes(pad && pad.axes, dz),
      namedButtons: namedButtons,
    };
  }

  /** Dedup key over a normalized snapshot (connection + id + quantized state). */
  function snapshotKey(snap) {
    var axesKey = snap.axes.map(function (a) { return Math.round(a * 1000); }).join(",");
    var btnKey = snap.buttons.map(function (b) {
      return (b.pressed ? "1" : "0") + ":" + Math.round(b.value * 100);
    }).join(",");
    return (snap.connected ? "c" : "d") + "|" + snap.id + "|" + axesKey + "|" + btnKey;
  }

  /**
   * Shortest signed angular delta from `prev` to `next` in degrees,
   * wrapped to (-180, 180]. 359 -> 1 yields +2, not -358.
   */
  function shortestAngleDelta(prev, next) {
    if (!isFiniteNumber(prev) || !isFiniteNumber(next)) return 0;
    var d = (next - prev) % 360;
    if (d > 180) d -= 360;
    else if (d < -180) d += 360;
    return d;
  }

  function pickField(obj, names, fallback) {
    for (var i = 0; i < names.length; i++) {
      if (obj && isFiniteNumber(obj[names[i]])) return obj[names[i]];
    }
    return fallback;
  }

  /* ------------------------------------------------------------------ */
  /* GamepadBridgeV10                                                   */
  /* ------------------------------------------------------------------ */

  /**
   * Physical gamepad poller + rumble dispatcher.
   *
   * opts:
   *   navigator       navigator-like object (default: global
   *                   `navigator`); its `getGamepads()` is read on
   *                   every poll and every rumble.
   *   getGamepads     fn() override returning the pads array.
   *   onGamepadState  fn(msg) — also readable/writable as
   *                   `bridge.onGamepadState` after construction.
   *   onState / send  fallback callback names, same role.
   *   roomId          stamped onto every `gamepad.state` message.
   *   deadzone        stick deadzone, default 0.08 (0..0.95).
   *   pollHz          poll rate, default 120.
   *   maxSlots        slots polled, default 4.
   *   setIntervalFn / clearIntervalFn / now   clock injection.
   *   eventTarget     optional EventTarget for
   *                   gamepadconnected/gamepaddisconnected (also
   *                   `target` / `window`); polls immediately on
   *                   connect/disconnect when attached.
   *   onGamepadEvent  fn(kind, {padIndex, gamepad}) for those events.
   *
   * Emitted message (per changed slot):
   *   { v:1, type:"gamepad.state", roomId, padIndex, index, id,
   *     mapping, connected, buttons:[{pressed,value,name}],
   *     axes:[...deadzoned], namedButtons:{...}, timestampMs }
   */
  function GamepadBridgeV10(opts) {
    var options = opts || {};
    this._navigator =
      options.navigator || options.navigatorObj ||
      lookupGlobal("navigator") || null;
    this._getGamepadsOverride = typeof options.getGamepads === "function" ? options.getGamepads : null;
    this.onGamepadState =
      typeof options.onGamepadState === "function" ? options.onGamepadState :
      typeof options.onState === "function" ? options.onState :
      typeof options.send === "function" ? options.send : null;
    this.onGamepadEvent = typeof options.onGamepadEvent === "function" ? options.onGamepadEvent : null;
    this.roomId = typeof options.roomId === "string" ? options.roomId : "";
    this.deadzone = clamp(numOr(options.deadzone, DEFAULT_DEADZONE), 0, 0.95);
    this.pollHz = numOr(options.pollHz, DEFAULT_POLL_HZ) > 0 ? numOr(options.pollHz, DEFAULT_POLL_HZ) : DEFAULT_POLL_HZ;
    this.pollIntervalMs = 1000 / this.pollHz;
    this.maxSlots = Math.max(1, Math.floor(numOr(options.maxSlots, MAX_GAMEPAD_SLOTS)));
    this._setIntervalFn =
      typeof options.setIntervalFn === "function" ? options.setIntervalFn :
      typeof options.setInterval === "function" ? options.setInterval :
      typeof setInterval === "function" ? setInterval : null;
    this._clearIntervalFn =
      typeof options.clearIntervalFn === "function" ? options.clearIntervalFn :
      typeof options.clearInterval === "function" ? options.clearInterval :
      typeof clearInterval === "function" ? clearInterval : null;
    this._now = typeof options.now === "function" ? options.now : defaultNow;
    this._eventTarget = options.eventTarget || options.target || options.window || null;
    this._nativeHid =
      "nativeHid" in options
        ? (options.nativeHid ? detectCapacitorNativeHid(options.nativeHid) : null)
        : detectCapacitorNativeHid(null);
    this._nativePadListener = null;
    this._nativeActive = false;

    this._snapshots = new Array(this.maxSlots).fill(null);
    this._wasConnected = new Array(this.maxSlots).fill(false);
    this._lastPads = [];
    this._timer = null;
    this._running = false;
    this._destroyed = false;
    this._boundPadEvent = null;

    this.polls = 0;
    this.emitted = 0;
    this.suppressed = 0;
    this.errors = 0;
    this.callbackErrors = 0;
    this.rumblesSent = 0;
    this.rumbleFallbacks = 0;
    this.rumbleErrors = 0;
    this.rumbleMissed = 0;
    this.lastPollAtMs = null;
    this.connectedCount = 0;
  }

  Object.defineProperty(GamepadBridgeV10.prototype, "usingNativeHid", {
    enumerable: true,
    get: function () {
      return !!this._nativeHid && !this._destroyed;
    },
  });
  Object.defineProperty(GamepadBridgeV10.prototype, "available", {
    enumerable: true,
    get: function () {
      return (!!this._nativeHid || !!this._resolveGetGamepads()) && !this._destroyed;
    },
  });
  Object.defineProperty(GamepadBridgeV10.prototype, "running", {
    enumerable: true,
    get: function () {
      return this._running;
    },
  });

  GamepadBridgeV10.prototype._resolveGetGamepads = function () {
    if (this._getGamepadsOverride) return this._getGamepadsOverride;
    var nav = this._navigator;
    if (nav && typeof nav.getGamepads === "function") {
      return function () { return nav.getGamepads(); };
    }
    return null;
  };

  GamepadBridgeV10.prototype._readPads = function () {
    var getter = this._resolveGetGamepads();
    if (!getter) return [];
    try {
      var pads = getter();
      if (!pads) return [];
      var out = [];
      for (var i = 0; i < pads.length; i++) out.push(pads[i] || null);
      return out;
    } catch (e) {
      this.errors++;
      return [];
    }
  };

  GamepadBridgeV10.prototype._emitState = function (snap, nowMs) {
    var msg = {
      v: 1,
      type: "gamepad.state",
      roomId: this.roomId,
      padIndex: snap.padIndex,
      index: snap.padIndex,
      id: snap.id,
      mapping: snap.mapping,
      connected: snap.connected,
      buttons: snap.buttons,
      axes: snap.axes,
      namedButtons: snap.namedButtons,
      timestampMs: nowMs,
    };
    this.emitted++;
    if (!safeCall(this.onGamepadState, msg)) this.callbackErrors++;
    return msg;
  };

  /**
   * Read every slot once, emitting `gamepad.state` only for slots
   * whose snapshot changed (or connected/disconnected). Returns the
   * number of messages emitted by this poll.
   */
  GamepadBridgeV10.prototype.pollOnce = function (nowMs) {
    var now = isFiniteNumber(nowMs) ? nowMs : this._now();
    this.polls++;
    this.lastPollAtMs = now;
    var pads = this._readPads();
    this._lastPads = pads;
    var emissionCount = 0;
    var connectedNow = 0;
    var limit = Math.min(this.maxSlots, pads.length);
    for (var slot = 0; slot < this.maxSlots; slot++) {
      var pad = slot < limit ? pads[slot] : null;
      var present = !!pad && pad.connected !== false;
      if (!present) {
        if (this._wasConnected[slot]) {
          this._wasConnected[slot] = false;
          this._snapshots[slot] = null;
          this._emitState({
            padIndex: slot, id: pad && typeof pad.id === "string" ? pad.id : "",
            mapping: "", connected: false, buttons: [], axes: [], namedButtons: {},
          }, now);
          emissionCount++;
        }
        continue;
      }
      connectedNow++;
      var snap = normalizeGamepad(pad, { deadzone: this.deadzone, padIndex: slot });
      snap.padIndex = slot;
      snap.index = slot;
      var key = snapshotKey(snap);
      if (this._wasConnected[slot] && this._snapshots[slot] === key) {
        this.suppressed++;
        continue;
      }
      this._wasConnected[slot] = true;
      this._snapshots[slot] = key;
      this._emitState(snap, now);
      emissionCount++;
    }
    this.connectedCount = connectedNow;
    return emissionCount;
  };

  /** Alias for pollOnce (some call sites poll by name). */
  GamepadBridgeV10.prototype.poll = GamepadBridgeV10.prototype.pollOnce;

  /**
   * Process one native gamepad snapshot delivered by YoYoNativeHid
   * (Android MotionEvent / KeyEvent). Applies the same deadzone and
   * delta-dedup pipeline as browser polling.
   */
  GamepadBridgeV10.prototype.handleNativeGamepadState = function (pad, nowMs) {
    if (this._destroyed || !pad || typeof pad !== "object") return false;
    var now = isFiniteNumber(nowMs) ? nowMs : (isFiniteNumber(pad.timestampMs) ? pad.timestampMs : this._now());
    var slot = Math.floor(numOr(pad.padIndex, pad.index, 0));
    if (slot < 0 || slot >= this.maxSlots) return false;
    this.polls++;
    this.lastPollAtMs = now;
    if (pad.connected === false) {
      if (this._wasConnected[slot]) {
        this._wasConnected[slot] = false;
        this._snapshots[slot] = null;
        this._emitState({
          padIndex: slot, id: typeof pad.id === "string" ? pad.id : "",
          mapping: "standard", connected: false, buttons: [], axes: [], namedButtons: {},
        }, now);
        this.connectedCount = this._wasConnected.filter(Boolean).length;
        return true;
      }
      return false;
    }
    var snap = normalizeGamepad(pad, { deadzone: this.deadzone, padIndex: slot });
    snap.padIndex = slot;
    snap.index = slot;
    var key = snapshotKey(snap);
    if (this._wasConnected[slot] && this._snapshots[slot] === key) {
      this.suppressed++;
      return false;
    }
    this._wasConnected[slot] = true;
    this._snapshots[slot] = key;
    this.connectedCount = this._wasConnected.filter(Boolean).length;
    this._emitState(snap, now);
    return true;
  };

  /**
   * Start the interval poll loop at `pollHz` (or native HID capture when
   * running inside the Capacitor Android APK). Returns false (safe
   * no-op) when no interval function exists in the host. Calling
   * start() twice is idempotent.
   */
  GamepadBridgeV10.prototype.start = function () {
    if (this._destroyed || this._running) return this._running;
    if (this._nativeHid && typeof this._nativeHid.startCapture === "function") {
      var self = this;
      try {
        if (typeof this._nativeHid.addListener === "function") {
          this._nativePadListener = this._nativeHid.addListener("gamepadState", function (ev) {
            self.handleNativeGamepadState(ev);
          });
        }
        this._nativeHid.startCapture();
        this._nativeActive = true;
        this._running = true;
        return true;
      } catch (e) {
        this.errors++;
        this._nativeActive = false;
        /* fall through to browser polling if available */
      }
    }
    if (!this._setIntervalFn) return false;
    var self2 = this;
    this._timer = this._setIntervalFn(function () { self2.pollOnce(); }, this.pollIntervalMs);
    if (this._timer && typeof this._timer.unref === "function") {
      try { this._timer.unref(); } catch (e) { /* browser timer */ }
    }
    this._running = true;
    this._attachPadEvents();
    return true;
  };

  /** Stop the poll loop and detach pad events. Safe to repeat. */
  GamepadBridgeV10.prototype.stop = function () {
    if (this._nativeActive) {
      removeNativeListenerHandle(this._nativePadListener);
      this._nativePadListener = null;
      this._nativeActive = false;
      if (this._nativeHid && typeof this._nativeHid.stopCapture === "function") {
        try { this._nativeHid.stopCapture(); } catch (e) { /* already stopped */ }
      }
    }
    if (this._timer !== null && this._timer !== undefined && this._clearIntervalFn) {
      try { this._clearIntervalFn(this._timer); } catch (e) { /* already gone */ }
    }
    this._timer = null;
    this._running = false;
    this._detachPadEvents();
  };

  GamepadBridgeV10.prototype.destroy = function () {
    this.stop();
    this._destroyed = true;
  };
  GamepadBridgeV10.prototype.close = GamepadBridgeV10.prototype.destroy;

  GamepadBridgeV10.prototype._attachPadEvents = function () {
    var target = this._eventTarget;
    if (!target || typeof target.addEventListener !== "function") return;
    if (this._boundPadEvent) return;
    var self = this;
    this._boundPadEvent = function (ev) {
      var kind = ev && ev.type ? ev.type : "gamepadconnected";
      safeCall(self.onGamepadEvent, kind, {
        padIndex: ev && ev.gamepad ? (isFiniteNumber(ev.gamepad.index) ? ev.gamepad.index : 0) : 0,
        gamepad: ev ? ev.gamepad : null,
      });
      self.pollOnce();
    };
    try { target.addEventListener("gamepadconnected", this._boundPadEvent); } catch (e) { /* mock target */ }
    try { target.addEventListener("gamepaddisconnected", this._boundPadEvent); } catch (e) { /* mock target */ }
  };

  GamepadBridgeV10.prototype._detachPadEvents = function () {
    var target = this._eventTarget;
    if (!target || !this._boundPadEvent || typeof target.removeEventListener !== "function") return;
    try { target.removeEventListener("gamepadconnected", this._boundPadEvent); } catch (e) { /* mock target */ }
    try { target.removeEventListener("gamepaddisconnected", this._boundPadEvent); } catch (e) {}
    this._boundPadEvent = null;
  };

  GamepadBridgeV10.prototype.setDeadzone = function (dz) {
    if (isFiniteNumber(dz)) {
      this.deadzone = clamp(dz, 0, 0.95);
      /* Next poll must re-emit under the new deadzone. */
      this._snapshots.fill(null);
      this._wasConnected.fill(false);
    }
    return this.deadzone;
  };

  GamepadBridgeV10.prototype.setRoomId = function (roomId) {
    this.roomId = typeof roomId === "string" ? roomId : "";
  };

  /** Forget dedup snapshots so the next poll re-emits every pad. */
  GamepadBridgeV10.prototype.resetDedup = function () {
    this._snapshots.fill(null);
    this._wasConnected.fill(false);
  };

  /**
   * Dispatch one `gamepad.rumble` message to the physical pad:
   *   pad.vibrationActuator.playEffect("dual-rumble",
   *     { duration, strongMagnitude, weakMagnitude, startDelay })
   * Message fields (aliases accepted): padIndex|index|slot,
   * durationMs|duration, strongMagnitude, weakMagnitude,
   * startDelayMs|startDelay; values are clamped (magnitudes 0..1,
   * duration 0..10000ms). Falls back to `navigator.vibrate` when
   * the pad has no actuator. Never throws. Returns true when a
   * vibration was actually dispatched (effect or fallback).
   */
  GamepadBridgeV10.prototype.handleRumble = function (msg) {
    var m = msg && typeof msg === "object" ? msg : {};
    var params = m.params && typeof m.params === "object" ? m.params
      : m.effect && typeof m.effect === "object" ? m.effect : m;
    var padIndex = Math.floor(pickField(m, ["padIndex", "index", "slot", "pad"], pickField(params, ["padIndex", "index", "slot"], 0)));
    if (padIndex < 0) padIndex = 0;
    var duration = clamp(pickField(params, ["durationMs", "duration"], pickField(m, ["durationMs", "duration"], 200)), 0, RUMBLE_MAX_DURATION_MS);
    var strong = clamp01(pickField(params, ["strongMagnitude", "strong"], pickField(m, ["strongMagnitude", "strong"], 0.5)));
    var weak = clamp01(pickField(params, ["weakMagnitude", "weak"], pickField(m, ["weakMagnitude", "weak"], 0.5)));
    var startDelay = Math.max(0, pickField(params, ["startDelayMs", "startDelay"], pickField(m, ["startDelayMs", "startDelay"], 0)));

    var pads = this._readPads();
    if (pads.length > 0) this._lastPads = pads;
    var pad = padIndex < pads.length ? pads[padIndex] : null;
    if (!pad && padIndex < this._lastPads.length) pad = this._lastPads[padIndex];

    var effect = {
      duration: roundTo(duration, 3),
      strongMagnitude: roundTo(strong, 4),
      weakMagnitude: roundTo(weak, 4),
      startDelay: roundTo(startDelay, 3),
    };

    if (this._nativeHid && typeof this._nativeHid.rumble === "function" && effect.duration > 0) {
      try {
        var nativeRumble = this._nativeHid.rumble({
          padIndex: padIndex,
          durationMs: effect.duration,
          strongMagnitude: effect.strongMagnitude,
          weakMagnitude: effect.weakMagnitude,
          startDelayMs: effect.startDelay,
        });
        this.rumblesSent++;
        if (nativeRumble && typeof nativeRumble.then === "function") {
          var selfNative = this;
          nativeRumble.then(undefined, function () { selfNative.rumbleErrors++; });
        }
        return true;
      } catch (e) {
        this.rumbleErrors++;
        /* fall through to browser vibrationActuator / navigator.vibrate */
      }
    }

    if (pad && pad.vibrationActuator && typeof pad.vibrationActuator.playEffect === "function") {
      this.rumblesSent++;
      try {
        var result = pad.vibrationActuator.playEffect("dual-rumble", effect);
        if (result && typeof result.then === "function") {
          var self = this;
          result.then(undefined, function () { self.rumbleErrors++; });
        }
        return true;
      } catch (e) {
        this.rumbleErrors++;
        /* fall through to the vibrate fallback */
      }
    }

    var nav = this._navigator;
    if (nav && typeof nav.vibrate === "function" && effect.duration > 0) {
      try {
        if (nav.vibrate(effect.duration)) {
          this.rumbleFallbacks++;
          return true;
        }
      } catch (e) {
        this.rumbleErrors++;
      }
    }
    this.rumbleMissed++;
    return false;
  };

  /** Convenience form: rumble(padIndex, {durationMs, strongMagnitude, ...}). */
  GamepadBridgeV10.prototype.rumble = function (padIndex, opts) {
    var o = opts && typeof opts === "object" ? opts : {};
    return this.handleRumble({
      type: "gamepad.rumble", padIndex: padIndex,
      durationMs: o.durationMs, duration: o.duration,
      strongMagnitude: o.strongMagnitude, weakMagnitude: o.weakMagnitude,
      startDelayMs: o.startDelayMs, startDelay: o.startDelay,
    });
  };
  GamepadBridgeV10.prototype.playRumble = GamepadBridgeV10.prototype.rumble;

  GamepadBridgeV10.prototype.getStats = function () {
    return {
      available: this.available,
      usingNativeHid: this.usingNativeHid,
      running: this._running,
      polls: this.polls,
      emitted: this.emitted,
      suppressed: this.suppressed,
      errors: this.errors,
      callbackErrors: this.callbackErrors,
      connectedPads: this.connectedCount,
      deadzone: this.deadzone,
      pollHz: this.pollHz,
      pollIntervalMs: this.pollIntervalMs,
      maxSlots: this.maxSlots,
      roomId: this.roomId,
      rumblesSent: this.rumblesSent,
      rumbleFallbacks: this.rumbleFallbacks,
      rumbleErrors: this.rumbleErrors,
      rumbleMissed: this.rumbleMissed,
      lastPollAtMs: this.lastPollAtMs,
    };
  };

  /* ------------------------------------------------------------------ */
  /* MobileTouchGestureV10                                              */
  /* ------------------------------------------------------------------ */

  /**
   * Multi-touch gesture recognizer.
   *
   * Feed it raw input via touchStart/touchMove/touchEnd/
   * touchCancel (arrays of {identifier|pointerId|id, clientX|x,
   * clientY|y}, single touches, or TouchEvent-shaped objects with
   * touches/changedTouches), via the pointer* wrappers, or via
   * attach(el) for real DOM touch events.
   *
   * Emitted objects (specific callback + generic onEvent/onInput):
   *   input.touch  {v:1, type:"input.touch", roomId, phase:
   *                "down"|"move"|"up"|"cancel", pointerId, x, y,
   *                button: 0|2, pressed}
   *   mouse.wheel  {v:1, type:"mouse.wheel", roomId, deltaX,
   *                deltaY, x, y}        (2-finger scroll)
   *   zoom         {v:1, type:"zoom", roomId, scale, x, y,
   *                distance, startDistance}   (2-finger pinch)
   *   gesture      {gesture:"tap"|"long-press"|"pinch"|
   *                "two-finger-scroll"|"three-finger-swipe"|
   *                "three-finger-tap", ...}
   *   shortcut     {type:"shortcut", gesture:..., direction?,
   *                action:"show-keyboard"|"toggle-toolbar"|"escape"}
   *
   * Callbacks (opts or assignable properties): onTouch,
   * onWheel, onZoom, onGesture, onShortcut, onEvent (all objects),
   * onInput (alias of onEvent). `roomId` is stamped when set.
   *
   * Semantics: a 1-finger contact emits nothing until it either
   * moves past tapMaxMovePx (drag: down at the start point, then
   * moves), is held past longPressMs (~right-click: down with
   * button 2), or lifts quickly (tap: down+up pair). Adding a
   * second finger cancels the pending tap/long-press (and closes
   * an active drag with "up") and starts pinch/scroll tracking.
   * A finger remaining after a 2-finger gesture never produces a
   * phantom tap.
   */
  function MobileTouchGestureV10(opts) {
    var options = opts || {};
    this.roomId = typeof options.roomId === "string" ? options.roomId : "";
    this.longPressMs = numOr(options.longPressMs, DEFAULT_TOUCH_OPTS.longPressMs);
    this.tapMaxDurationMs = numOr(options.tapMaxDurationMs, DEFAULT_TOUCH_OPTS.tapMaxDurationMs);
    this.tapMaxMovePx = numOr(options.tapMaxMovePx, DEFAULT_TOUCH_OPTS.tapMaxMovePx);
    this.swipeThresholdPx = numOr(options.swipeThresholdPx, DEFAULT_TOUCH_OPTS.swipeThresholdPx);
    this.wheelSensitivity = numOr(options.wheelSensitivity, DEFAULT_TOUCH_OPTS.wheelSensitivity);
    this.naturalScroll = options.naturalScroll !== false;
    if (options.invertedScroll === true) this.naturalScroll = false;

    this.onTouch = typeof options.onTouch === "function" ? options.onTouch : null;
    this.onWheel = typeof options.onWheel === "function" ? options.onWheel : null;
    this.onZoom = typeof options.onZoom === "function" ? options.onZoom : null;
    this.onGesture = typeof options.onGesture === "function" ? options.onGesture : null;
    this.onShortcut = typeof options.onShortcut === "function" ? options.onShortcut : null;
    this.onEvent = typeof options.onEvent === "function" ? options.onEvent :
      typeof options.onInput === "function" ? options.onInput : null;
    this.onInput = this.onEvent;

    this._now = typeof options.now === "function" ? options.now : defaultNow;
    this._setTimeoutFn =
      typeof options.setTimeoutFn === "function" ? options.setTimeoutFn :
      typeof options.setTimeout === "function" ? options.setTimeout :
      typeof setTimeout === "function" ? setTimeout : null;
    this._clearTimeoutFn =
      typeof options.clearTimeoutFn === "function" ? options.clearTimeoutFn :
      typeof options.clearTimeout === "function" ? options.clearTimeout :
      typeof clearTimeout === "function" ? clearTimeout : null;

    this._points = new Map();
    this._one = null;
    this._two = null;
    this._three = null;
    this._lpTimer = null;
    this._attachedTarget = null;
    this._boundHandlers = null;

    this.taps = 0;
    this.longPresses = 0;
    this.drags = 0;
    this.wheels = 0;
    this.zooms = 0;
    this.shortcuts = 0;
    this.touchEvents = 0;
  }

  /* -- emit helpers -------------------------------------------------- */

  MobileTouchGestureV10.prototype._emitTouch = function (phase, pointerId, x, y, button) {
    var evt = {
      v: 1, type: "input.touch", roomId: this.roomId, phase: phase,
      pointerId: pointerId, x: roundTo(x, 2), y: roundTo(y, 2),
      button: button, pressed: phase === "down" || phase === "move",
      pointerType: "touch",
    };
    this.touchEvents++;
    if (!safeCall(this.onTouch, evt)) { /* consumer bug */ }
    if (!safeCall(this.onEvent, evt)) { /* consumer bug */ }
    return evt;
  };

  MobileTouchGestureV10.prototype._emitWheel = function (deltaX, deltaY, x, y) {
    var evt = {
      v: 1, type: "mouse.wheel", roomId: this.roomId,
      deltaX: roundTo(deltaX, 2), deltaY: roundTo(deltaY, 2),
      x: roundTo(x, 2), y: roundTo(y, 2),
    };
    this.wheels++;
    if (!safeCall(this.onWheel, evt)) { /* consumer bug */ }
    if (!safeCall(this.onEvent, evt)) { /* consumer bug */ }
    safeCall(this.onGesture, {
      gesture: "two-finger-scroll", deltaX: evt.deltaX, deltaY: evt.deltaY, x: evt.x, y: evt.y,
    });
    return evt;
  };

  MobileTouchGestureV10.prototype._emitZoom = function (scale, x, y, distance, startDistance) {
    var evt = {
      v: 1, type: "zoom", roomId: this.roomId,
      scale: roundTo(scale, 4), x: roundTo(x, 2), y: roundTo(y, 2),
      distance: roundTo(distance, 2), startDistance: roundTo(startDistance, 2),
    };
    this.zooms++;
    if (!safeCall(this.onZoom, evt)) { /* consumer bug */ }
    if (!safeCall(this.onEvent, evt)) { /* consumer bug */ }
    safeCall(this.onGesture, { gesture: "pinch", scale: evt.scale, x: evt.x, y: evt.y });
    return evt;
  };

  MobileTouchGestureV10.prototype._emitGesture = function (g) {
    safeCall(this.onGesture, g);
    if (!safeCall(this.onEvent, g)) { /* consumer bug */ }
  };

  MobileTouchGestureV10.prototype._emitShortcut = function (g) {
    this.shortcuts++;
    safeCall(this.onShortcut, g);
    safeCall(this.onGesture, g);
    if (!safeCall(this.onEvent, g)) { /* consumer bug */ }
  };

  /* -- config -------------------------------------------------------- */

  MobileTouchGestureV10.prototype.setNaturalScroll = function (v) {
    this.naturalScroll = !!v;
    return this.naturalScroll;
  };
  MobileTouchGestureV10.prototype.setInvertedScroll = function (v) {
    this.naturalScroll = !v;
    return !this.naturalScroll;
  };
  MobileTouchGestureV10.prototype.setLongPressMs = function (ms) {
    if (isFiniteNumber(ms) && ms >= 0) this.longPressMs = ms;
    return this.longPressMs;
  };

  /* -- input normalization ------------------------------------------- */

  MobileTouchGestureV10.prototype._resolveNow = function (input, nowMs) {
    if (isFiniteNumber(nowMs)) return nowMs;
    if (input && isFiniteNumber(input.timeStamp)) return input.timeStamp;
    return this._now();
  };

  MobileTouchGestureV10.prototype._touchList = function (input, preferChanged) {
    if (!input) return [];
    if (Array.isArray(input)) return input;
    if (preferChanged && Array.isArray(input.changedTouches)) return input.changedTouches;
    if (Array.isArray(input.touches)) return input.touches;
    if (Array.isArray(input.changedTouches)) return input.changedTouches;
    return [input];
  };

  MobileTouchGestureV10.prototype._pointOf = function (t) {
    var id = 0;
    if (t && isFiniteNumber(t.identifier)) id = t.identifier;
    else if (t && isFiniteNumber(t.pointerId)) id = t.pointerId;
    else if (t && isFiniteNumber(t.id)) id = t.id;
    var x = numOr(t && t.clientX, t && t.pageX, t && t.x, 0);
    var y = numOr(t && t.clientY, t && t.pageY, t && t.y, 0);
    return { id: id, x: x, y: y };
  };

  MobileTouchGestureV10.prototype._activePoints = function () {
    return Array.from(this._points.values());
  };

  MobileTouchGestureV10.prototype._centroid = function (pts) {
    var sx = 0, sy = 0;
    for (var i = 0; i < pts.length; i++) { sx += pts[i].x; sy += pts[i].y; }
    return { x: pts.length ? sx / pts.length : 0, y: pts.length ? sy / pts.length : 0 };
  };

  /* -- long-press timer ----------------------------------------------- */

  MobileTouchGestureV10.prototype._scheduleLongPress = function () {
    this._cancelLongPress();
    if (!this._setTimeoutFn) return;
    var self = this;
    this._lpTimer = this._setTimeoutFn(function () {
      self._lpTimer = null;
      self._maybeFireLongPress(self._now());
    }, this.longPressMs);
    if (this._lpTimer && typeof this._lpTimer.unref === "function") {
      try { this._lpTimer.unref(); } catch (e) { /* browser timer */ }
    }
  };

  MobileTouchGestureV10.prototype._cancelLongPress = function () {
    if (this._lpTimer !== null && this._lpTimer !== undefined) {
      if (this._clearTimeoutFn) {
        try { this._clearTimeoutFn(this._lpTimer); } catch (e) { /* already gone */ }
      }
      this._lpTimer = null;
    }
  };

  MobileTouchGestureV10.prototype._maybeFireLongPress = function (now) {
    var one = this._one;
    if (!one || this._points.size !== 1 || one.downEmitted || one.longPressed) return false;
    if (now - one.startAt < this.longPressMs) return false;
    var pt = this._points.get(one.id);
    if (!pt) return false;
    if (Math.hypot(pt.x - one.startX, pt.y - one.startY) > this.tapMaxMovePx) return false;
    one.longPressed = true;
    this._cancelLongPress();
    this.longPresses++;
    this._emitTouch("down", one.id, pt.x, pt.y, 2);
    this._emitGesture({
      gesture: "long-press", action: "right-click", button: 2,
      pointerId: one.id, x: roundTo(pt.x, 2), y: roundTo(pt.y, 2),
    });
    return true;
  };

  /* -- mode entry ------------------------------------------------------ */

  MobileTouchGestureV10.prototype._startOne = function (pt, now, tapInvalidated) {
    this._one = {
      id: pt.id, startX: pt.x, startY: pt.y, lastX: pt.x, lastY: pt.y,
      startAt: now, downEmitted: false, dragging: false, longPressed: false,
      tapInvalidated: !!tapInvalidated,
    };
    this._scheduleLongPress();
  };

  MobileTouchGestureV10.prototype._startTwo = function () {
    var pts = this._activePoints().slice(0, 2);
    if (pts.length < 2) { this._two = null; return; }
    var dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    var c = this._centroid(pts);
    this._two = { startDistance: dist, lastDistance: dist, lastCentroidX: c.x, lastCentroidY: c.y };
  };

  MobileTouchGestureV10.prototype._startThree = function (now) {
    var pts = this._activePoints();
    var c = this._centroid(pts);
    var last = new Map();
    var ids = [];
    for (var i = 0; i < pts.length; i++) {
      last.set(pts[i].id, { x: pts[i].x, y: pts[i].y });
      ids.push(pts[i].id);
    }
    /* Member positions are tracked (including after a member lifts)
       so the swipe vector never skews when fingers leave one by one. */
    this._three = {
      startX: c.x, startY: c.y, startAt: now, fired: false,
      memberIds: ids, last: last, remaining: ids.length,
    };
  };

  MobileTouchGestureV10.prototype._threeCentroid = function () {
    var three = this._three;
    if (!three) return null;
    var sx = 0, sy = 0, n = 0;
    three.last.forEach(function (p) { sx += p.x; sy += p.y; n++; });
    return n > 0 ? { x: sx / n, y: sy / n } : null;
  };

  MobileTouchGestureV10.prototype._trackThree = function () {
    var three = this._three;
    if (!three) return;
    for (var i = 0; i < three.memberIds.length; i++) {
      var p = this._points.get(three.memberIds[i]);
      if (p) three.last.set(p.id, { x: p.x, y: p.y });
    }
  };

  /** Record lifted members' final positions; true when all are up. */
  MobileTouchGestureV10.prototype._liftThreeMembers = function (lifted) {
    var three = this._three;
    if (!three) return false;
    for (var j = 0; j < lifted.length; j++) {
      if (three.last.has(lifted[j].id)) {
        three.last.set(lifted[j].id, { x: lifted[j].x, y: lifted[j].y });
        three.remaining--;
      }
    }
    return three.remaining <= 0;
  };

  /**
   * Evaluate the 3-finger gesture against its frozen baseline.
   * Fires live (during moves) at the swipe threshold, or as a tap
   * when the last member lifts quickly without moving.
   */
  MobileTouchGestureV10.prototype._evaluateThree = function (now, finalRelease) {
    var three = this._three;
    if (!three || three.fired) return false;
    var c = this._threeCentroid();
    if (!c) return false;
    var dx = c.x - three.startX;
    var dy = c.y - three.startY;
    var adx = Math.abs(dx), ady = Math.abs(dy);
    if (Math.max(adx, ady) >= this.swipeThresholdPx) {
      var direction = ady >= adx ? (dy < 0 ? "up" : "down") : (dx < 0 ? "left" : "right");
      three.fired = true;
      this._emitShortcut({
        gesture: "three-finger-swipe", direction: direction,
        action: THREE_FINGER_ACTIONS[direction],
        x: roundTo(c.x, 2), y: roundTo(c.y, 2),
      });
      return true;
    }
    if (finalRelease &&
        now - three.startAt <= this.tapMaxDurationMs &&
        Math.hypot(dx, dy) <= this.tapMaxMovePx) {
      three.fired = true;
      this._emitShortcut({
        gesture: "three-finger-tap", direction: "tap",
        action: "escape", x: roundTo(c.x, 2), y: roundTo(c.y, 2),
      });
      return true;
    }
    return false;
  };

  MobileTouchGestureV10.prototype._closeOneDrag = function (phase) {
    var one = this._one;
    if (!one) return;
    if (one.longPressed) {
      this._emitTouch(phase || "up", one.id, one.lastX, one.lastY, 2);
      one.longPressed = false;
    } else if (one.downEmitted) {
      this._emitTouch(phase || "up", one.id, one.lastX, one.lastY, 0);
    }
    one.downEmitted = false;
    one.dragging = false;
  };

  /* -- public feed entry points ---------------------------------------- */

  MobileTouchGestureV10.prototype.touchStart = function (input, nowMs) {
    var now = this._resolveNow(input, nowMs);
    var list = this._touchList(input, true);
    var addedFirst = false;
    for (var i = 0; i < list.length; i++) {
      var p = this._pointOf(list[i]);
      if (!this._points.has(p.id)) {
        this._points.set(p.id, { id: p.id, x: p.x, y: p.y, startX: p.x, startY: p.y, startAt: now });
        if (!addedFirst) addedFirst = p;
      } else {
        var cur = this._points.get(p.id);
        cur.x = p.x; cur.y = p.y;
      }
    }
    var count = this._points.size;
    if (count === 1 && addedFirst !== false) {
      this._startOne(this._points.get(addedFirst.id), now, false);
    } else if (count === 2) {
      this._cancelLongPress();
      if (this._one) {
        this._closeOneDrag("up");
        this._one = null;
      }
      if (!this._three || this._three.remaining === 0) {
        this._three = null;
        this._startTwo();
      }
    } else if (count === 3) {
      this._cancelLongPress();
      this._two = null;
      if (!this._three || this._three.remaining === 0) this._startThree(now);
      else this._trackThree();
    }
    /* 4+ fingers: points are tracked; the 3-finger gesture keeps
       its baseline and still evaluates when the count drops. */
    return count;
  };

  MobileTouchGestureV10.prototype.touchMove = function (input, nowMs) {
    var now = this._resolveNow(input, nowMs);
    var list = this._touchList(input, true);
    for (var i = 0; i < list.length; i++) {
      var p = this._pointOf(list[i]);
      var cur = this._points.get(p.id);
      if (cur) { cur.x = p.x; cur.y = p.y; }
    }
    this._trackThree();
    var count = this._points.size;
    if (count >= 2 && this._three && this._three.remaining > 0) {
      /* A 3-finger gesture owns the stream until its members lift;
         pinch/scroll tracking stays suppressed meanwhile. */
      this._evaluateThree(now, false);
      return count;
    }
    if (count === 1) {
      var pt = this._activePoints()[0];
      var one = this._one;
      if (pt && one && one.id === pt.id) {
        one.lastX = pt.x; one.lastY = pt.y;
        var dist = Math.hypot(pt.x - one.startX, pt.y - one.startY);
        if (one.longPressed) {
          if (dist > this.tapMaxMovePx) this._emitTouch("move", one.id, pt.x, pt.y, 2);
        } else if (!one.downEmitted) {
          if (dist <= this.tapMaxMovePx) {
            this._maybeFireLongPress(now);
          } else {
            this._cancelLongPress();
            one.downEmitted = true;
            one.dragging = true;
            this.drags++;
            this._emitTouch("down", one.id, one.startX, one.startY, 0);
            this._emitTouch("move", one.id, pt.x, pt.y, 0);
          }
        } else {
          this._emitTouch("move", one.id, pt.x, pt.y, 0);
        }
      }
    } else if (count === 2) {
      if (!this._two) this._startTwo();
      if (this._two) {
        var pts = this._activePoints().slice(0, 2);
        var dist2 = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        var c = this._centroid(pts);
        if (this._two.startDistance > 0 && Math.abs(dist2 - this._two.lastDistance) > 0.25) {
          this._emitZoom(dist2 / this._two.startDistance, c.x, c.y, dist2, this._two.startDistance);
        }
        var dcx = c.x - this._two.lastCentroidX;
        var dcy = c.y - this._two.lastCentroidY;
        if (dcx !== 0 || dcy !== 0) {
          var sign = this.naturalScroll ? 1 : -1;
          this._emitWheel(
            dcx * this.wheelSensitivity * sign,
            dcy * this.wheelSensitivity * sign,
            c.x, c.y
          );
        }
        this._two.lastDistance = dist2;
        this._two.lastCentroidX = c.x;
        this._two.lastCentroidY = c.y;
      }
    }
    /* count >= 3: tracking only; evaluated on release. */
    return count;
  };

  MobileTouchGestureV10.prototype._finishOne = function (lifted, now, cancelled) {
    var one = this._one;
    this._cancelLongPress();
    if (!one) return;
    var pt = lifted || this._points.get(one.id) || { x: one.lastX, y: one.lastY };
    var dist = Math.hypot(pt.x - one.startX, pt.y - one.startY);
    var duration = now - one.startAt;
    if (one.longPressed) {
      this._emitTouch(cancelled ? "cancel" : "up", one.id, pt.x, pt.y, 2);
      one.longPressed = false;
      return;
    }
    /* Lazy long-press: fired by the timer in live use; here it also
       fires when the clock simply crossed the threshold before the
       release event arrived (deterministic under fake clocks). */
    if (!cancelled && !one.downEmitted && !one.tapInvalidated &&
        dist <= this.tapMaxMovePx && duration >= this.longPressMs) {
      lpFire(this, one, pt);
      this._emitTouch("up", one.id, pt.x, pt.y, 2);
      return;
    }
    if (one.downEmitted) {
      this._emitTouch(cancelled ? "cancel" : "up", one.id, pt.x, pt.y, 0);
      one.downEmitted = false;
      one.dragging = false;
      return;
    }
    if (cancelled || one.tapInvalidated) return;
    if (dist <= this.tapMaxMovePx && duration <= this.tapMaxDurationMs) {
      this.taps++;
      this._emitTouch("down", one.id, one.startX, one.startY, 0);
      this._emitTouch("up", one.id, pt.x, pt.y, 0);
      this._emitGesture({
        gesture: "tap", button: 0, pointerId: one.id,
        x: roundTo(pt.x, 2), y: roundTo(pt.y, 2),
      });
    }
  };

  function lpFire(self, one, pt) {
    one.longPressed = true;
    self.longPresses++;
    self._emitTouch("down", one.id, pt.x, pt.y, 2);
    self._emitGesture({
      gesture: "long-press", action: "right-click", button: 2,
      pointerId: one.id, x: roundTo(pt.x, 2), y: roundTo(pt.y, 2),
    });
    one.longPressed = false;
  }

  MobileTouchGestureV10.prototype._endGroup = function (input, nowMs, cancelled) {
    var now = this._resolveNow(input, nowMs);
    var list = this._touchList(input, true);
    var lifted = [];
    for (var i = 0; i < list.length; i++) {
      var p = this._pointOf(list[i]);
      if (this._points.has(p.id)) lifted.push({ id: p.id, x: p.x, y: p.y });
    }
    if (lifted.length === 0) return this._points.size;
    var before = this._points.size;

    if (before === 1) {
      this._finishOne(lifted[0], now, cancelled);
      if (this._three) {
        var finalThree = this._liftThreeMembers(lifted);
        if (!cancelled) this._evaluateThree(now, finalThree);
      }
    } else if (this._three) {
      for (var j = 0; j < lifted.length; j++) {
        var cur = this._points.get(lifted[j].id);
        if (cur) { cur.x = lifted[j].x; cur.y = lifted[j].y; }
      }
      var finalThree2 = this._liftThreeMembers(lifted);
      if (!cancelled) this._evaluateThree(now, finalThree2);
    }

    for (var k = 0; k < lifted.length; k++) this._points.delete(lifted[k].id);

    if (this._points.size === 0) {
      this._cancelLongPress();
      this._one = null;
      this._two = null;
      this._three = null;
    } else if (this._points.size === 1) {
      /* Residual finger (after pinch, scroll or a 3-finger gesture):
         a fresh 1-finger session whose release is never a tap. Any
         3-finger baseline stays alive for its final evaluation. */
      var pt = this._activePoints()[0];
      this._two = null;
      this._startOne(pt, now, true);
    }
    /* size === 2 after a partial 3-finger lift: keep _three. */
    return this._points.size;
  };

  MobileTouchGestureV10.prototype.touchEnd = function (input, nowMs) {
    return this._endGroup(input, nowMs, false);
  };

  MobileTouchGestureV10.prototype.touchCancel = function (input, nowMs) {
    return this._endGroup(input, nowMs, true);
  };

  /* Pointer-event shaped single-point wrappers. */
  MobileTouchGestureV10.prototype.pointerDown = function (p, nowMs) {
    return this.touchStart([p], nowMs);
  };
  MobileTouchGestureV10.prototype.pointerMove = function (p, nowMs) {
    return this.touchMove([p], nowMs);
  };
  MobileTouchGestureV10.prototype.pointerUp = function (p, nowMs) {
    return this.touchEnd([p], nowMs);
  };
  MobileTouchGestureV10.prototype.pointerCancel = function (p, nowMs) {
    return this.touchCancel([p], nowMs);
  };

  /**
   * Attach real DOM touch listeners to `target` (element or window).
   * Start/move events preventDefault (when cancelable) so the page
   * does not scroll under the remote viewport. Returns true when
   * attached; detach() removes the listeners.
   */
  MobileTouchGestureV10.prototype.attach = function (target) {
    var el = target || null;
    if (!el || typeof el.addEventListener !== "function") return false;
    if (this._attachedTarget === el) return true;
    this.detach();
    var self = this;
    var prevent = function (ev) {
      try { if (ev && typeof ev.preventDefault === "function") ev.preventDefault(); } catch (e) { /* passive host */ }
    };
    this._boundHandlers = {
      touchstart: function (ev) { prevent(ev); self.touchStart(ev); },
      touchmove: function (ev) { prevent(ev); self.touchMove(ev); },
      touchend: function (ev) { self.touchEnd(ev); },
      touchcancel: function (ev) { self.touchCancel(ev); },
    };
    this._attachedTarget = el;
    for (var name in this._boundHandlers) {
      try { el.addEventListener(name, this._boundHandlers[name], { passive: false }); }
      catch (e) {
        try { el.addEventListener(name, this._boundHandlers[name]); } catch (e2) { /* mock target */ }
      }
    }
    return true;
  };

  MobileTouchGestureV10.prototype.detach = function () {
    if (!this._attachedTarget || !this._boundHandlers) return;
    for (var name in this._boundHandlers) {
      try { this._attachedTarget.removeEventListener(name, this._boundHandlers[name]); } catch (e) { /* mock target */ }
    }
    this._attachedTarget = null;
    this._boundHandlers = null;
    this._cancelLongPress();
  };

  MobileTouchGestureV10.prototype.destroy = function () {
    this.detach();
    this._points.clear();
    this._one = null;
    this._two = null;
    this._three = null;
  };

  /** Forget all in-flight touches without emitting anything. */
  MobileTouchGestureV10.prototype.reset = function () {
    this._cancelLongPress();
    this._points.clear();
    this._one = null;
    this._two = null;
    this._three = null;
  };

  MobileTouchGestureV10.prototype.getStats = function () {
    return {
      activePoints: this._points.size,
      taps: this.taps,
      longPresses: this.longPresses,
      drags: this.drags,
      wheels: this.wheels,
      zooms: this.zooms,
      shortcuts: this.shortcuts,
      touchEvents: this.touchEvents,
      naturalScroll: this.naturalScroll,
      longPressMs: this.longPressMs,
      tapMaxDurationMs: this.tapMaxDurationMs,
      tapMaxMovePx: this.tapMaxMovePx,
      swipeThresholdPx: this.swipeThresholdPx,
      wheelSensitivity: this.wheelSensitivity,
      roomId: this.roomId,
    };
  };

  /* ------------------------------------------------------------------ */
  /* GyroAimControllerV10                                               */
  /* ------------------------------------------------------------------ */

  /**
   * Gyro FPS aiming from DeviceOrientationEvent deltas.
   *
   * opts:
   *   onAim / onDelta / onMouseDelta / onMouseMove  fn(evt) where
   *     evt = {type:"gyro.aim", kind:"mouse.relative", dx, dy,
   *            timestampMs}. Also assignable: `gyro.onAim`.
   *   sensitivity (alias pxPerDegree)  pixels per degree, def 2.
   *   deadzoneDeg (alias deadzone)     per-event degree deadzone
   *     (rescaled past the edge, like stick axes), default 0.5.
   *   invertX / invertY                sign flips, default false.
   *   yawAxis / pitchAxis              DeviceOrientation fields,
   *     default "gamma" (tilt left/right) / "beta" (tilt fwd/back).
   *   orientation   "portrait" (default, auto-detected) |
   *     "landscape". In landscape the beta/gamma roles swap (the
   *     device itself is rotated 90deg) unless autoSwapAxes:false.
   *   maxDeltaPx    per-event output clamp, default 120.
   *   smoothing     0 (direct) .. 1 low-pass factor per event.
   *   enabled       default true.
   *   now           clock injection.
   *
   * The first valid event after construction/recalibrate() only
   * seeds the baseline (no jump). While disabled, events still
   * track the baseline so re-enabling never jumps. Sub-pixel
   * remainders accumulate across events, so slow tilts below 1px
   * per event still move the crosshair eventually.
   */
  function GyroAimControllerV10(opts) {
    var options = opts || {};
    this.onAim =
      typeof options.onAim === "function" ? options.onAim :
      typeof options.onDelta === "function" ? options.onDelta :
      typeof options.onMouseDelta === "function" ? options.onMouseDelta :
      typeof options.onMouseMove === "function" ? options.onMouseMove : null;
    // Back-compat aliases kept in sync by handleOrientation reads.
    this.onDelta = this.onAim;

    this._sensitivity = numOr(options.sensitivity, options.pxPerDegree, DEFAULT_GYRO_OPTS.sensitivity);
    this._deadzoneDeg = Math.max(0, numOr(options.deadzoneDeg, options.deadzone, DEFAULT_GYRO_OPTS.deadzoneDeg));
    this.invertX = !!options.invertX;
    this.invertY = !!options.invertY;
    this._enabled = options.enabled !== false;
    this.maxDeltaPx = numOr(options.maxDeltaPx, DEFAULT_GYRO_OPTS.maxDeltaPx) > 0
      ? numOr(options.maxDeltaPx, DEFAULT_GYRO_OPTS.maxDeltaPx) : DEFAULT_GYRO_OPTS.maxDeltaPx;
    this.smoothing = clamp01(numOr(options.smoothing, DEFAULT_GYRO_OPTS.smoothing));
    this.roomId = typeof options.roomId === "string" ? options.roomId : "";
    this._now = typeof options.now === "function" ? options.now : defaultNow;
    this._DeviceOrientationEventCtor =
      "DeviceOrientationEvent" in options ? options.DeviceOrientationEvent : lookupGlobal("DeviceOrientationEvent");
    this._nativeHid =
      "nativeHid" in options
        ? (options.nativeHid ? detectCapacitorNativeHid(options.nativeHid) : null)
        : detectCapacitorNativeHid(null);
    this._nativeGyroListener = null;
    this._nativeGyroActive = false;

    var yawAxis = typeof options.yawAxis === "string" ? options.yawAxis : DEFAULT_GYRO_OPTS.yawAxis;
    var pitchAxis = typeof options.pitchAxis === "string" ? options.pitchAxis : DEFAULT_GYRO_OPTS.pitchAxis;
    this.orientation = (options.orientation === "landscape" || options.orientation === "portrait")
      ? options.orientation : this._detectOrientation();
    if (this.orientation === "landscape" && options.autoSwapAxes !== false) {
      var tmp = yawAxis;
      yawAxis = pitchAxis;
      pitchAxis = tmp;
    }
    this.yawAxis = yawAxis;
    this.pitchAxis = pitchAxis;

    this._last = null;
    this._accX = 0;
    this._accY = 0;
    this._smoothX = 0;
    this._smoothY = 0;
    this._attachedTarget = null;
    this._boundOrientation = null;

    this.events = 0;
    this.emitted = 0;
    this.suppressed = 0;
    this.droppedDisabled = 0;
    this.ignored = 0;
    this.totalDx = 0;
    this.totalDy = 0;
    this.lastDelta = null;
  }

  Object.defineProperty(GyroAimControllerV10.prototype, "sensitivity", {
    enumerable: true,
    get: function () { return this._sensitivity; },
    set: function (v) { if (isFiniteNumber(v) && v >= 0) this._sensitivity = v; },
  });
  Object.defineProperty(GyroAimControllerV10.prototype, "pxPerDegree", {
    enumerable: true,
    get: function () { return this._sensitivity; },
    set: function (v) { if (isFiniteNumber(v) && v >= 0) this._sensitivity = v; },
  });
  Object.defineProperty(GyroAimControllerV10.prototype, "deadzoneDeg", {
    enumerable: true,
    get: function () { return this._deadzoneDeg; },
    set: function (v) { if (isFiniteNumber(v) && v >= 0) this._deadzoneDeg = v; },
  });
  Object.defineProperty(GyroAimControllerV10.prototype, "deadzone", {
    enumerable: true,
    get: function () { return this._deadzoneDeg; },
    set: function (v) { if (isFiniteNumber(v) && v >= 0) this._deadzoneDeg = v; },
  });
  Object.defineProperty(GyroAimControllerV10.prototype, "enabled", {
    enumerable: true,
    get: function () { return this._enabled; },
    set: function (v) { this._enabled = !!v; },
  });
  Object.defineProperty(GyroAimControllerV10.prototype, "usingNativeHid", {
    enumerable: true,
    get: function () { return !!this._nativeHid; },
  });

  GyroAimControllerV10.prototype._detectOrientation = function () {
    try {
      var so = lookupGlobal("screen");
      var angle = so && so.orientation ? so.orientation.angle : null;
      if (isFiniteNumber(angle)) return angle % 180 !== 0 ? "landscape" : "portrait";
    } catch (e) { /* headless */ }
    try {
      var wo = lookupGlobal("window");
      if (wo && isFiniteNumber(wo.orientation)) return Math.abs(wo.orientation) === 90 ? "landscape" : "portrait";
    } catch (e) { /* headless */ }
    return "portrait";
  };

  GyroAimControllerV10.prototype.setSensitivity = function (v) {
    if (isFiniteNumber(v) && v >= 0) this._sensitivity = v;
    return this._sensitivity;
  };
  GyroAimControllerV10.prototype.setDeadzone = function (v) {
    if (isFiniteNumber(v) && v >= 0) this._deadzoneDeg = v;
    return this._deadzoneDeg;
  };
  GyroAimControllerV10.prototype.setInvertY = function (v) {
    this.invertY = !!v;
    return this.invertY;
  };
  GyroAimControllerV10.prototype.setInvertX = function (v) {
    this.invertX = !!v;
    return this.invertX;
  };

  GyroAimControllerV10.prototype.setEnabled = function (v) {
    this._enabled = !!v;
    return this._enabled;
  };
  GyroAimControllerV10.prototype.enable = function () { return this.setEnabled(true); };
  GyroAimControllerV10.prototype.disable = function () { return this.setEnabled(false); };
  GyroAimControllerV10.prototype.toggle = function () { return this.setEnabled(!this._enabled); };

  /** Drop the baseline + accumulators; the next event only re-seeds. */
  GyroAimControllerV10.prototype.recalibrate = function () {
    this._last = null;
    this._accX = 0;
    this._accY = 0;
    this._smoothX = 0;
    this._smoothY = 0;
  };

  GyroAimControllerV10.prototype.reset = function () {
    this.recalibrate();
    this.totalDx = 0;
    this.totalDy = 0;
    this.lastDelta = null;
  };

  /**
   * Feed one DeviceOrientationEvent-shaped object
   * {alpha, beta, gamma} (extra fields ignored). Returns the emitted
   * {dx, dy} event, or null when seeded / disabled / inside the
   * deadzone / sub-pixel. Never throws on null axes.
   */
  GyroAimControllerV10.prototype.handleOrientation = function (ev, nowMs) {
    if (!ev || typeof ev !== "object") { this.ignored++; return null; }
    var yaw = ev[this.yawAxis];
    var pitch = ev[this.pitchAxis];
    if (!isFiniteNumber(yaw) || !isFiniteNumber(pitch)) { this.ignored++; return null; }
    this.events++;

    if (!this._last) {
      this._last = { yaw: yaw, pitch: pitch };
      return null;
    }
    var dYaw = shortestAngleDelta(this._last.yaw, yaw);
    var dPitch = shortestAngleDelta(this._last.pitch, pitch);
    this._last = { yaw: yaw, pitch: pitch };

    if (!this._enabled) {
      this.droppedDisabled++;
      return null;
    }

    var dxDeg = applyDeadzone(dYaw, this._deadzoneDeg) * (this.invertX ? -1 : 1);
    var dyDeg = applyDeadzone(dPitch, this._deadzoneDeg) * (this.invertY ? -1 : 1);
    var dx = dxDeg * this._sensitivity;
    var dy = dyDeg * this._sensitivity;

    if (this.smoothing > 0) {
      this._smoothX += (dx - this._smoothX) * this.smoothing;
      this._smoothY += (dy - this._smoothY) * this.smoothing;
      dx = this._smoothX;
      dy = this._smoothY;
    }

    this._accX += dx;
    this._accY += dy;
    var outX = Math.trunc(this._accX);
    var outY = Math.trunc(this._accY);
    this._accX -= outX;
    this._accY -= outY;

    if (Math.abs(outX) > this.maxDeltaPx) { outX = Math.sign(outX) * this.maxDeltaPx; this._accX = 0; }
    if (Math.abs(outY) > this.maxDeltaPx) { outY = Math.sign(outY) * this.maxDeltaPx; this._accY = 0; }

    if (outX === 0 && outY === 0) {
      this.suppressed++;
      return null;
    }

    var evt = {
      v: 1, type: "gyro.aim", kind: "mouse.relative", roomId: this.roomId,
      dx: outX, dy: outY,
      timestampMs: isFiniteNumber(nowMs) ? nowMs : this._now(),
    };
    this.emitted++;
    this.totalDx += outX;
    this.totalDy += outY;
    this.lastDelta = { dx: outX, dy: outY };
    var cb = this.onAim || this.onDelta;
    safeCall(cb, evt);
    return evt;
  };

  /** Alias: feed(ev) === handleOrientation(ev). */
  GyroAimControllerV10.prototype.feed = GyroAimControllerV10.prototype.handleOrientation;
  GyroAimControllerV10.prototype.onDeviceOrientation = GyroAimControllerV10.prototype.handleOrientation;

  /**
   * Process one native SensorManager gyro delta { dYaw, dPitch, timestampMs }
   * delivered by YoYoNativeHid through the same deadzone, sensitivity,
   * smoothing, and sub-pixel accumulation pipeline as DeviceOrientation.
   */
  GyroAimControllerV10.prototype.handleNativeGyro = function (ev, nowMs) {
    if (!ev || typeof ev !== "object") { this.ignored++; return null; }
    var dYaw = ev.dYaw;
    var dPitch = ev.dPitch;
    if (!isFiniteNumber(dYaw) || !isFiniteNumber(dPitch)) { this.ignored++; return null; }
    this.events++;
    if (!this._enabled) {
      this.droppedDisabled++;
      return null;
    }
    var dxDeg = applyDeadzone(dYaw, this._deadzoneDeg) * (this.invertX ? -1 : 1);
    var dyDeg = applyDeadzone(dPitch, this._deadzoneDeg) * (this.invertY ? -1 : 1);
    var dx = dxDeg * this._sensitivity;
    var dy = dyDeg * this._sensitivity;

    if (this.smoothing > 0) {
      this._smoothX += (dx - this._smoothX) * this.smoothing;
      this._smoothY += (dy - this._smoothY) * this.smoothing;
      dx = this._smoothX;
      dy = this._smoothY;
    }

    this._accX += dx;
    this._accY += dy;
    var outX = Math.trunc(this._accX);
    var outY = Math.trunc(this._accY);
    this._accX -= outX;
    this._accY -= outY;

    if (Math.abs(outX) > this.maxDeltaPx) { outX = Math.sign(outX) * this.maxDeltaPx; this._accX = 0; }
    if (Math.abs(outY) > this.maxDeltaPx) { outY = Math.sign(outY) * this.maxDeltaPx; this._accY = 0; }

    if (outX === 0 && outY === 0) {
      this.suppressed++;
      return null;
    }

    var evt = {
      v: 1, type: "gyro.aim", kind: "mouse.relative", roomId: this.roomId,
      dx: outX, dy: outY,
      timestampMs: isFiniteNumber(nowMs) ? nowMs : (isFiniteNumber(ev.timestampMs) ? ev.timestampMs : this._now()),
    };
    this.emitted++;
    this.totalDx += outX;
    this.totalDy += outY;
    this.lastDelta = { dx: outX, dy: outY };
    var cb = this.onAim || this.onDelta;
    safeCall(cb, evt);
    return evt;
  };

  /**
   * iOS 13+ permission flow: resolves true when permission is
   * granted or not required (no `requestPermission` on the ctor),
   * false when denied or the request rejects/throws.
   */
  GyroAimControllerV10.prototype.requestPermission = function () {
    var Ctor = this._DeviceOrientationEventCtor;
    if (Ctor && typeof Ctor.requestPermission === "function") {
      try {
        return Promise.resolve(Ctor.requestPermission()).then(
          function (v) { return v === "granted"; },
          function () { return false; }
        );
      } catch (e) {
        return Promise.resolve(false);
      }
    }
    return Promise.resolve(true);
  };

  /**
   * Listen for `deviceorientation` on `target` (default: global
   * window-like). Returns true when a listener was attached.
   */
  GyroAimControllerV10.prototype.attach = function (target) {
    if (!target && this._nativeHid && typeof this._nativeHid.startGyro === "function") {
      if (this._nativeGyroActive) return true;
      this.detach();
      var selfNative = this;
      try {
        if (typeof this._nativeHid.addListener === "function") {
          this._nativeGyroListener = this._nativeHid.addListener("gyroData", function (ev) {
            selfNative.handleNativeGyro(ev);
          });
        }
        this._nativeHid.startGyro({ delay: "game" });
        this._nativeGyroActive = true;
        return true;
      } catch (e) {
        this._nativeGyroActive = false;
        /* fall through to DOM deviceorientation */
      }
    }
    var el = target || lookupGlobal("window") || lookupGlobal("globalThis");
    if (!el || typeof el.addEventListener !== "function") return false;
    if (this._attachedTarget === el) return true;
    this.detach();
    var self = this;
    this._boundOrientation = function (ev) { self.handleOrientation(ev); };
    this._attachedTarget = el;
    try {
      el.addEventListener("deviceorientation", this._boundOrientation);
      return true;
    } catch (e) {
      this._attachedTarget = null;
      this._boundOrientation = null;
      return false;
    }
  };

  GyroAimControllerV10.prototype.detach = function () {
    if (this._nativeGyroActive) {
      removeNativeListenerHandle(this._nativeGyroListener);
      this._nativeGyroListener = null;
      this._nativeGyroActive = false;
      if (this._nativeHid && typeof this._nativeHid.stopGyro === "function") {
        try { this._nativeHid.stopGyro(); } catch (e) { /* already stopped */ }
      }
    }
    if (!this._attachedTarget || !this._boundOrientation) return;
    try {
      if (typeof this._attachedTarget.removeEventListener === "function") {
        this._attachedTarget.removeEventListener("deviceorientation", this._boundOrientation);
      }
    } catch (e) { /* mock target */ }
    this._attachedTarget = null;
    this._boundOrientation = null;
  };

  GyroAimControllerV10.prototype.destroy = function () {
    this.detach();
  };

  GyroAimControllerV10.prototype.getStats = function () {
    return {
      enabled: this._enabled,
      usingNativeHid: this.usingNativeHid,
      seeded: !!this._last,
      events: this.events,
      emitted: this.emitted,
      suppressed: this.suppressed,
      droppedDisabled: this.droppedDisabled,
      ignored: this.ignored,
      totalDx: this.totalDx,
      totalDy: this.totalDy,
      lastDelta: this.lastDelta,
      sensitivity: this._sensitivity,
      deadzoneDeg: this._deadzoneDeg,
      invertX: this.invertX,
      invertY: this.invertY,
      yawAxis: this.yawAxis,
      pitchAxis: this.pitchAxis,
      orientation: this.orientation,
      maxDeltaPx: this.maxDeltaPx,
      smoothing: this.smoothing,
      roomId: this.roomId,
    };
  };

  /* ------------------------------------------------------------------ */
  /* Bundle factory                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * Build all three pieces wired to one set of callbacks:
   * createV10MobileEngine({ gamepad: {...}, touch: {...}, gyro: {...} })
   * or a flat options object shared by all three. Returns
   * { gamepad, touch, gyro, start(), stop() } where start/stop drive
   * the gamepad poll loop and DOM attachments when targets exist.
   */
  function createV10MobileEngine(opts) {
    var options = opts || {};
    var touch = new MobileTouchGestureV10(options.touch || options);
    var gyro = new GyroAimControllerV10(options.gyro || options);
    var gamepad = new GamepadBridgeV10(options.gamepad || options);
    return {
      gamepad: gamepad,
      touch: touch,
      gyro: gyro,
      start: function () {
        var ok = gamepad.start();
        if (options.touchTarget) touch.attach(options.touchTarget);
        if (options.gyroTarget) gyro.attach(options.gyroTarget);
        return ok;
      },
      stop: function () {
        gamepad.stop();
        touch.detach();
        gyro.detach();
      },
      destroy: function () {
        gamepad.destroy();
        touch.destroy();
        gyro.destroy();
      },
    };
  }

  /* ------------------------------------------------------------------ */
  /* Exports (UMD)                                                      */
  /* ------------------------------------------------------------------ */

  var api = {
    GamepadBridgeV10: GamepadBridgeV10,
    MobileTouchGestureV10: MobileTouchGestureV10,
    GyroAimControllerV10: GyroAimControllerV10,
    /* Aliases (same constructors, friendlier names). */
    GamepadBridge: GamepadBridgeV10,
    MobileTouchGesture: MobileTouchGestureV10,
    GyroAimController: GyroAimControllerV10,
    createGamepadBridge: function (o) { return new GamepadBridgeV10(o); },
    createTouchGestures: function (o) { return new MobileTouchGestureV10(o); },
    createGyroAim: function (o) { return new GyroAimControllerV10(o); },
    createV10MobileEngine: createV10MobileEngine,
    MAX_GAMEPAD_SLOTS: MAX_GAMEPAD_SLOTS,
    DEFAULT_DEADZONE: DEFAULT_DEADZONE,
    DEFAULT_POLL_HZ: DEFAULT_POLL_HZ,
    RUMBLE_MAX_DURATION_MS: RUMBLE_MAX_DURATION_MS,
    STANDARD_BUTTON_NAMES: STANDARD_BUTTON_NAMES,
    STANDARD_AXIS_NAMES: STANDARD_AXIS_NAMES,
    THREE_FINGER_ACTIONS: THREE_FINGER_ACTIONS,
    DEFAULT_TOUCH_OPTS: DEFAULT_TOUCH_OPTS,
    DEFAULT_GYRO_OPTS: DEFAULT_GYRO_OPTS,
    applyDeadzone: applyDeadzone,
    applyRadialDeadzone: applyRadialDeadzone,
    normalizeAxes: normalizeAxes,
    normalizeGamepad: normalizeGamepad,
    shortestAngleDelta: shortestAngleDelta,
    clamp01: clamp01,
    detectCapacitorNativeHid: detectCapacitorNativeHid,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.YoYoMobileGamepadV10 = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
