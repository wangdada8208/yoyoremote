/* YoYoRemote controller — v8 Pro Controls.
 *
 * Zero-build ES module (also attaches window.YoYoProControlsV8).
 *
 * Export `ProControlsV8` combines six sub-panels, mirroring the v8 control
 * protocol (packages/protocol/src/v8-types.ts):
 *   1. MouseModeSwitcher     — 4-mode pad_touch / virtual_mouse /
 *                              simulate_mouse / smart_mouse + sensitivity
 *                              (emits `input.mouse_mode`)
 *   2. HardwareCursorOverlay — applies CURSOR_SHAPE system/RGBA/hidden
 *                              updates with exact hotX/hotY hotspots
 *   3. AudioMixer            — bidirectional mic toggle, master/mic volume,
 *                              AEC toggle, VAD indicator
 *                              (`audio.mic.state` / `audio.mixer.set`)
 *   4. ProcessManager        — CPU/MEM-sorted table, search filter, Kill
 *                              with confirmation (`proc.list.req` / `proc.kill`)
 *   5. HotkeyRemapper        — rebind session shortcuts, persisted to
 *                              localStorage, conflict detection
 *   6. SecurityPanel         — TOTP 2FA setup/verify, IP allowlist manager,
 *                              E2EE epoch rekey trigger, hash-chained audit
 *                              log viewer with JSON/CSV export
 *
 * All DOM mount points are optional; missing elements are skipped silently.
 * Every sub-panel is also usable standalone (named exports below).
 */

function rootObj() {
  if (typeof window !== "undefined" && window) return window;
  return globalThis;
}

function docOf(opts) {
  if (opts && opts.doc) return opts.doc;
  if (typeof document !== "undefined") return document;
  return null;
}

function storageOf(opts) {
  if (opts && opts.storage) return opts.storage;
  try {
    if (typeof localStorage !== "undefined" && localStorage) return localStorage;
  } catch (e) { /* optional */ }
  try {
    if (globalThis && globalThis.localStorage) return globalThis.localStorage;
  } catch (e) { /* ignore */ }
  return null;
}

function clampNum(v, min, max, fallback) {
  var n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function round2(v) { return Math.round(Number(v) * 100) / 100; }

function deepClone(v) {
  if (v === undefined) return undefined;
  if (typeof structuredClone === "function") {
    try { return structuredClone(v); } catch (e) { /* fall through */ }
  }
  return JSON.parse(JSON.stringify(v));
}

function customEventOf(doc, name, detail) {
  var CE = null;
  try {
    if (doc && doc.defaultView && typeof doc.defaultView.CustomEvent === "function") CE = doc.defaultView.CustomEvent;
  } catch (e) { /* ignore */ }
  if (!CE && typeof CustomEvent !== "undefined") CE = CustomEvent;
  if (!CE) return null;
  try { return new CE(name, { detail: detail, bubbles: true, cancelable: false }); } catch (e) { return null; }
}

function elText(doc, text) {
  var el = doc.createElement("div");
  el.textContent = String(text);
  return el;
}

function makeBtn(doc, label, className, actionAttr, handler) {
  var btn = doc.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  if (actionAttr) btn.setAttribute("data-action", actionAttr);
  btn.addEventListener("click", function (ev) { handler(ev, btn); });
  return btn;
}

function makeInput(doc, type, className, attrs) {
  var input = doc.createElement("input");
  input.type = type || "text";
  if (className) input.className = className;
  if (attrs) {
    Object.keys(attrs).forEach(function (k) { input.setAttribute(k, String(attrs[k])); });
  }
  return input;
}

function makeRange(doc, className, attrs) {
  var input = doc.createElement("input");
  input.type = "range";
  if (className) input.className = className;
  if (attrs) {
    Object.keys(attrs).forEach(function (k) { input.setAttribute(k, String(attrs[k])); });
  }
  return input;
}

function clearEl(el) {
  if (!el) return;
  while (el.firstChild) el.removeChild(el.firstChild);
}

function basePanel(opts, doc) {
  return {
    doc: doc,
    hooks: (opts && opts.hooks) || {},
    roomId: (opts && opts.roomId) || "room",
    destroyed: false,
    rootEl: null,
    _send(msg) {
      var send = this.hooks.send || this.hooks.sendMessage;
      if (typeof send === "function") { try { send(msg); } catch (e) { /* ignore */ } }
    },
    _dispatch(name, detail) {
      if (!this.doc || typeof this.doc.dispatchEvent !== "function") return;
      var ev = customEventOf(this.doc, name, detail);
      if (ev) { try { this.doc.dispatchEvent(ev); } catch (e) { /* ignore */ } }
    },
    _hook(name, args) {
      var fn = this.hooks[name];
      if (typeof fn === "function") { try { fn.apply(null, args); } catch (e) { /* ignore */ } }
    },
  };
}

function mountRoot(self, opts, className, dataAttr) {
  var doc = self.doc;
  if (!doc || typeof doc.createElement !== "function") { self.rootEl = null; return null; }
  var root = doc.createElement("section");
  root.className = className;
  root.setAttribute(dataAttr, "");
  self.rootEl = root;
  var host = (opts && (opts.rootEl || opts.containerEl || opts.mountEl)) || null;
  if (host && typeof host.appendChild === "function") host.appendChild(root);
  else if (doc.body && typeof doc.body.appendChild === "function") doc.body.appendChild(root);
  return root;
}

function destroyRoot(self) {
  self.destroyed = true;
  if (self.rootEl && self.rootEl.parentNode && typeof self.rootEl.parentNode.removeChild === "function") {
    try { self.rootEl.parentNode.removeChild(self.rootEl); } catch (e) { /* ignore */ }
  }
}

/* ================================================================== */
/* 1. Mouse / touch mode switcher                                      */
/* ================================================================== */

var V8_MOUSE_MODES = ["pad_touch", "virtual_mouse", "simulate_mouse", "smart_mouse"];

var MOUSE_MODE_LABELS = {
  pad_touch: "Pad Touch",
  virtual_mouse: "Virtual Mouse",
  simulate_mouse: "Simulate Mouse",
  smart_mouse: "Smart Mouse",
};

function MouseModeSwitcher(opts) {
  var o = opts || {};
  var self = basePanel(o, docOf(o));
  Object.setPrototypeOf(self, MouseModeSwitcher.prototype);
  self.mode = V8_MOUSE_MODES.indexOf(o.mode) >= 0 ? o.mode : "smart_mouse";
  self.sensitivity = clampNum(o.sensitivity, 0.1, 5, 1);
  self.lock = !!o.lock;
  self.modeButtons = {};
  var root = mountRoot(self, o, "v8-pro-mouse-modes", "data-v8-mouse-modes");
  if (root) {
    var doc = self.doc;
    var heading = doc.createElement("h3");
    heading.className = "v8-pro-title";
    heading.textContent = "Mouse / Touch Mode";
    root.appendChild(heading);
    var row = doc.createElement("div");
    row.className = "v8-mode-row";
    row.setAttribute("role", "radiogroup");
    row.setAttribute("aria-label", "Mouse touch mode");
    V8_MOUSE_MODES.forEach(function (mode) {
      var btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "v8-mode-btn";
      btn.setAttribute("data-mode", mode);
      btn.setAttribute("role", "radio");
      btn.textContent = MOUSE_MODE_LABELS[mode] || mode;
      btn.addEventListener("click", function () { self.setMode(mode); });
      self.modeButtons[mode] = btn;
      row.appendChild(btn);
    });
    root.appendChild(row);
    var sensWrap = doc.createElement("label");
    sensWrap.className = "v8-sensitivity";
    sensWrap.textContent = "Sensitivity ";
    self.sensitivityEl = makeRange(doc, "v8-sensitivity-range", {
      min: "0.1", max: "5", step: "0.1", value: String(self.sensitivity),
      "data-sensitivity": "",
    });
    self.sensitivityEl.addEventListener("input", function () {
      self.setSensitivity(Number(self.sensitivityEl.value), true);
    });
    sensWrap.appendChild(self.sensitivityEl);
    self.sensitivityValueEl = doc.createElement("span");
    self.sensitivityValueEl.className = "v8-sensitivity-value";
    self.sensitivityValueEl.setAttribute("data-sensitivity-value", "");
    self.sensitivityValueEl.textContent = self.sensitivity.toFixed(1) + "x";
    sensWrap.appendChild(self.sensitivityValueEl);
    root.appendChild(sensWrap);
  }
  self._syncModeButtons();
  return self;
}

MouseModeSwitcher.prototype.setMode = function (mode, opts) {
  if (V8_MOUSE_MODES.indexOf(mode) < 0) return false;
  this.mode = mode;
  this._syncModeButtons();
  var msg = {
    v: 1, type: "input.mouse_mode", roomId: this.roomId,
    mode: mode, sensitivity: this.sensitivity, lock: this.lock,
  };
  this._send(msg);
  this._dispatch("input.mouse_mode", msg);
  this._hook("onModeChange", [mode, deepClone(msg)]);
  this._hook("onChange", [msg]);
  return true;
};

MouseModeSwitcher.prototype.getMode = function () { return this.mode; };

MouseModeSwitcher.prototype.setSensitivity = function (value, silent) {
  this.sensitivity = clampNum(value, 0.1, 5, this.sensitivity);
  if (this.sensitivityEl) this.sensitivityEl.value = String(this.sensitivity);
  if (this.sensitivityValueEl) this.sensitivityValueEl.textContent = this.sensitivity.toFixed(1) + "x";
  if (!silent) this.setMode(this.mode);
  return this.sensitivity;
};

MouseModeSwitcher.prototype.setLock = function (lock) {
  this.lock = !!lock;
  this.setMode(this.mode);
  return this.lock;
};

MouseModeSwitcher.prototype._syncModeButtons = function () {
  var self = this;
  Object.keys(this.modeButtons).forEach(function (mode) {
    var btn = self.modeButtons[mode];
    var active = mode === self.mode;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-checked", active ? "true" : "false");
    if (active) btn.setAttribute("data-active", "");
    else btn.removeAttribute("data-active");
  });
};

MouseModeSwitcher.prototype.destroy = function () { destroyRoot(this); };

/* ================================================================== */
/* 2. Hardware cursor overlay                                          */
/* ================================================================== */

var CURSOR_SYSTEM_NAMES = ["arrow", "crosshair", "hand", "text", "wait", "help", "move", "not-allowed"];

function isCursorVisibleShape(shape) {
  if (!shape) return false;
  if (shape.format === "hidden" || shape.format === 2) return false;
  return true;
}

function HardwareCursorOverlay(opts) {
  var o = opts || {};
  var self = basePanel(o, docOf(o));
  Object.setPrototypeOf(self, HardwareCursorOverlay.prototype);
  self.x = 0;
  self.y = 0;
  self.shape = null;
  self.rgbaCanvas = null;
  var host = o.hostEl || o.containerEl || o.rootEl || null;
  if (host && host.style) host.style.position = host.style.position || "relative";
  self.hostEl = host;
  var root = mountRoot(self, o, "v8-cursor-overlay", "data-v8-cursor-overlay");
  self.cursorEl = null;
  if (root) {
    var doc = self.doc;
    root.setAttribute("aria-hidden", "true");
    var cursorEl = doc.createElement("div");
    cursorEl.className = "v8-hardware-cursor";
    cursorEl.setAttribute("data-v8-hardware-cursor", "");
    cursorEl.style.pointerEvents = "none";
    cursorEl.style.position = "absolute";
    cursorEl.style.left = "0px";
    cursorEl.style.top = "0px";
    cursorEl.style.display = "none";
    root.appendChild(cursorEl);
    self.cursorEl = cursorEl;
    self._ensureCanvas();
  }
  return self;
}

HardwareCursorOverlay.prototype._ensureCanvas = function () {
  if (!this.doc || !this.cursorEl) return null;
  if (this.rgbaCanvas) return this.rgbaCanvas;
  if (typeof this.doc.createElement !== "function") return null;
  var canvas = this.doc.createElement("canvas");
  canvas.className = "v8-hardware-cursor__canvas";
  canvas.setAttribute("data-cursor-canvas", "");
  this.cursorEl.appendChild(canvas);
  this.rgbaCanvas = canvas;
  return canvas;
};

HardwareCursorOverlay.prototype.applyShape = function (shape) {
  if (!shape || typeof shape !== "object") return null;
  var format = shape.format;
  if (format === 0) format = "rgba";
  else if (format === 1) format = "deflate-rgba";
  else if (format === 2) format = "hidden";
  else if (format === 3) format = "system";
  var normalized = {
    shapeId: shape.shapeId !== undefined ? Number(shape.shapeId) : 0,
    format: format,
    width: Math.max(0, Math.floor(Number(shape.width) || 0)),
    height: Math.max(0, Math.floor(Number(shape.height) || 0)),
    hotX: Math.max(0, Math.floor(Number(shape.hotX) || 0)),
    hotY: Math.max(0, Math.floor(Number(shape.hotY) || 0)),
    systemCursorId: shape.systemCursorId !== undefined ? Number(shape.systemCursorId) : undefined,
    pixels: shape.pixels || shape.data || null,
    rgbaBase64: shape.rgbaBase64 || shape.pixelsBase64 || null,
  };
  this.shape = normalized;
  var el = this.cursorEl;
  if (el) {
    el.setAttribute("data-shape-id", String(normalized.shapeId));
    el.setAttribute("data-format", String(normalized.format));
    el.setAttribute("data-hot-x", String(normalized.hotX));
    el.setAttribute("data-hot-y", String(normalized.hotY));
    el.setAttribute("data-cursor-width", String(normalized.width));
    el.setAttribute("data-cursor-height", String(normalized.height));
    if (normalized.format === "hidden") {
      el.style.display = "none";
      el.removeAttribute("data-visible");
    } else {
      el.style.display = "block";
      el.setAttribute("data-visible", "");
      el.style.marginLeft = (-normalized.hotX) + "px";
      el.style.marginTop = (-normalized.hotY) + "px";
      if (normalized.format === "system") {
        var name = CURSOR_SYSTEM_NAMES[normalized.systemCursorId || 0] || "arrow";
        el.setAttribute("data-system-cursor", name);
        el.style.cursor = name === "arrow" ? "default" : name;
      } else {
        el.removeAttribute("data-system-cursor");
      }
      if (normalized.format === "rgba" || normalized.format === "deflate-rgba") {
        this._renderRgba(normalized);
      }
    }
    this._positionEl();
  }
  this._dispatch("cursor.shape.meta", normalized);
  this._hook("onShape", [deepClone(normalized)]);
  return deepClone(normalized);
};

HardwareCursorOverlay.prototype._renderRgba = function (shape) {
  var canvas = this._ensureCanvas();
  if (!canvas) return;
  canvas.width = shape.width;
  canvas.height = shape.height;
  var ctx = null;
  try { ctx = canvas.getContext("2d"); } catch (e) { ctx = null; }
  if (!ctx) {
    canvas.setAttribute("data-rgba-width", String(shape.width));
    canvas.setAttribute("data-rgba-height", String(shape.height));
    return;
  }
  try {
    if (typeof ctx.createImageData === "function") {
      var img = ctx.createImageData(shape.width, shape.height);
      var px = shape.pixels;
      if (px && px.length >= shape.width * shape.height * 4) {
        for (var i = 0; i < shape.width * shape.height * 4; i++) img.data[i] = px[i];
      }
      if (typeof ctx.putImageData === "function") ctx.putImageData(img, 0, 0);
      canvas.setAttribute("data-rgba-drawn", "");
    }
  } catch (e) { /* canvas unsupported in this host — attributes still describe the shape */ }
};

HardwareCursorOverlay.prototype.setPosition = function (x, y) {
  this.x = Number(x) || 0;
  this.y = Number(y) || 0;
  this._positionEl();
  return { x: this.x, y: this.y };
};

HardwareCursorOverlay.prototype.moveTo = function (x, y) { return this.setPosition(x, y); };

HardwareCursorOverlay.prototype._positionEl = function () {
  var el = this.cursorEl;
  if (!el) return;
  el.style.left = this.x + "px";
  el.style.top = this.y + "px";
  el.setAttribute("data-x", String(this.x));
  el.setAttribute("data-y", String(this.y));
};

HardwareCursorOverlay.prototype.show = function () {
  if (this.cursorEl) {
    this.cursorEl.style.display = "block";
    this.cursorEl.setAttribute("data-visible", "");
  }
};

HardwareCursorOverlay.prototype.hide = function () {
  if (this.cursorEl) {
    this.cursorEl.style.display = "none";
    this.cursorEl.removeAttribute("data-visible");
  }
};

HardwareCursorOverlay.prototype.isVisible = function () { return isCursorVisibleShape(this.shape); };

HardwareCursorOverlay.prototype.getShape = function () {
  return this.shape ? deepClone(this.shape) : null;
};

HardwareCursorOverlay.prototype.destroy = function () { destroyRoot(this); };

/* ================================================================== */
/* 3. Bidirectional mic & audio mixer                                  */
/* ================================================================== */

function AudioMixer(opts) {
  var o = opts || {};
  var self = basePanel(o, docOf(o));
  Object.setPrototypeOf(self, AudioMixer.prototype);
  self.micEnabled = !!o.micEnabled;
  self.micMuted = !!o.micMuted;
  self.masterGain = clampNum(o.masterGain !== undefined ? o.masterGain : o.masterVolume, 0, 2, 1);
  self.micGain = clampNum(o.micGain !== undefined ? o.micGain : o.micVolume, 0, 2, 1);
  self.systemMute = !!o.systemMute;
  self.aecEnabled = o.aecEnabled !== undefined ? !!o.aecEnabled : true;
  self.vadThreshold = clampNum(o.vadThreshold, 0, 1, 0.4);
  self.vadLevel = 0;
  self.vadActive = false;
  self.deviceLabel = o.deviceLabel || "";
  var root = mountRoot(self, o, "v8-audio-mixer", "data-v8-audio-mixer");
  if (root) {
    var doc = self.doc;
    var heading = doc.createElement("h3");
    heading.className = "v8-pro-title";
    heading.textContent = "Microphone & Audio Mixer";
    root.appendChild(heading);

    self.micToggleEl = makeBtn(doc, "Mic: Off", "v8-audio-mic-toggle", "mic-toggle", function () {
      self.setMicEnabled(!self.micEnabled);
    });
    self.micToggleEl.setAttribute("data-mic-toggle", "");
    root.appendChild(self.micToggleEl);

    self.vadEl = doc.createElement("div");
    self.vadEl.className = "v8-audio-vad";
    self.vadEl.setAttribute("data-vad-indicator", "");
    self.vadEl.textContent = "VAD idle";
    root.appendChild(self.vadEl);

    function sliderRow(label, className, min, max, sliderAttr, getValue, onChange) {
      var wrap = doc.createElement("label");
      wrap.className = "v8-audio-slider " + className;
      wrap.textContent = label + " ";
      var range = makeRange(doc, "v8-audio-range", {
        min: String(min), max: String(max), step: "0.05", value: String(getValue()),
      });
      range.setAttribute(sliderAttr, "");
      range.addEventListener("input", function () { onChange(Number(range.value)); });
      wrap.appendChild(range);
      var valueEl = doc.createElement("span");
      valueEl.className = "v8-audio-value";
      valueEl.textContent = String(Math.round(getValue() * 100)) + "%";
      wrap.appendChild(valueEl);
      root.appendChild(wrap);
      return { range: range, valueEl: valueEl };
    }

    var master = sliderRow("Master", "v8-audio-master", 0, 2, "data-master-volume", function () { return self.masterGain; }, function (v) {
      self.setMasterGain(v); master.valueEl.textContent = String(Math.round(self.masterGain * 100)) + "%";
    });
    self.masterEl = master.range;
    self.masterValueEl = master.valueEl;

    var mic = sliderRow("Mic", "v8-audio-mic", 0, 2, "data-mic-volume", function () { return self.micGain; }, function (v) {
      self.setMicGain(v); mic.valueEl.textContent = String(Math.round(self.micGain * 100)) + "%";
    });
    self.micVolumeEl = mic.range;
    self.micValueEl = mic.valueEl;

    self.aecEl = makeBtn(doc, "AEC: On", "v8-audio-aec-toggle", "aec-toggle", function () {
      self.setAecEnabled(!self.aecEnabled);
    });
    self.aecEl.setAttribute("data-aec-toggle", "");
    root.appendChild(self.aecEl);
  }
  self._syncUi();
  return self;
}

AudioMixer.prototype.getState = function () {
  return {
    micEnabled: this.micEnabled,
    muted: this.micMuted,
    micMuted: this.micMuted,
    masterGain: this.masterGain,
    masterVolume: this.masterGain,
    micGain: this.micGain,
    micVolume: this.micGain,
    systemMute: this.systemMute,
    aecEnabled: this.aecEnabled,
    vadThreshold: this.vadThreshold,
    vadLevel: this.vadLevel,
    vadActive: this.vadActive,
    deviceLabel: this.deviceLabel,
  };
};

AudioMixer.prototype._syncUi = function () {
  if (this.micToggleEl) {
    this.micToggleEl.textContent = this.micEnabled && !this.micMuted ? "Mic: On" : (this.micEnabled ? "Mic: Muted" : "Mic: Off");
    this.micToggleEl.classList.toggle("is-active", this.micEnabled && !this.micMuted);
    this.micToggleEl.setAttribute("aria-pressed", this.micEnabled && !this.micMuted ? "true" : "false");
    if (this.micEnabled && !this.micMuted) this.micToggleEl.setAttribute("data-active", "");
    else this.micToggleEl.removeAttribute("data-active");
  }
  if (this.aecEl) {
    this.aecEl.textContent = this.aecEnabled ? "AEC: On" : "AEC: Off";
    this.aecEl.classList.toggle("is-active", this.aecEnabled);
    this.aecEl.setAttribute("aria-pressed", this.aecEnabled ? "true" : "false");
  }
  if (this.masterEl) this.masterEl.value = String(this.masterGain);
  if (this.masterValueEl) this.masterValueEl.textContent = String(Math.round(this.masterGain * 100)) + "%";
  if (this.micVolumeEl) this.micVolumeEl.value = String(this.micGain);
  if (this.micValueEl) this.micValueEl.textContent = String(Math.round(this.micGain * 100)) + "%";
  if (this.vadEl) {
    this.vadEl.textContent = this.vadActive ? "VAD speaking" : "VAD idle";
    this.vadEl.classList.toggle("is-active", this.vadActive);
    if (this.vadActive) this.vadEl.setAttribute("data-vad-active", "");
    else this.vadEl.removeAttribute("data-vad-active");
    this.vadEl.setAttribute("data-vad-level", String(this.vadLevel));
  }
};

AudioMixer.prototype.setMicEnabled = function (enabled) {
  this.micEnabled = !!enabled;
  if (!this.micEnabled) this.micMuted = false;
  var msg = {
    v: 1, type: "audio.mic.state", roomId: this.roomId,
    enabled: this.micEnabled, muted: this.micMuted,
    deviceLabel: this.deviceLabel || undefined,
  };
  this._send(msg);
  this._dispatch("audio.mic.state", msg);
  this._syncUi();
  this._hook("onMicChange", [this.getState(), msg]);
  return this.getState();
};

AudioMixer.prototype.toggleMic = function () { return this.setMicEnabled(!this.micEnabled); };

AudioMixer.prototype.setMicMuted = function (muted) {
  this.micMuted = !!muted;
  this._syncUi();
  this._emitMixer();
  return this.getState();
};

AudioMixer.prototype.setMasterGain = function (gain) {
  this.masterGain = clampNum(gain, 0, 2, this.masterGain);
  this._syncUi();
  this._emitMixer();
  return this.masterGain;
};

AudioMixer.prototype.setMasterVolume = function (v) { return this.setMasterGain(v); };

AudioMixer.prototype.setMicGain = function (gain) {
  this.micGain = clampNum(gain, 0, 2, this.micGain);
  this._syncUi();
  this._emitMixer();
  return this.micGain;
};

AudioMixer.prototype.setMicVolume = function (v) { return this.setMicGain(v); };

AudioMixer.prototype.setAecEnabled = function (enabled) {
  this.aecEnabled = !!enabled;
  this._syncUi();
  this._emitMixer();
  return this.aecEnabled;
};

AudioMixer.prototype.setVadLevel = function (level) {
  this.vadLevel = clampNum(level, 0, 1, 0);
  this.vadActive = this.vadLevel >= this.vadThreshold;
  this._syncUi();
  this._dispatch("audio.vad", { level: this.vadLevel, active: this.vadActive, threshold: this.vadThreshold });
  return this.vadActive;
};

AudioMixer.prototype.setVadThreshold = function (threshold) {
  this.vadThreshold = clampNum(threshold, 0, 1, this.vadThreshold);
  this.vadActive = this.vadLevel >= this.vadThreshold;
  this._syncUi();
  this._emitMixer();
  return this.vadThreshold;
};

AudioMixer.prototype._emitMixer = function () {
  var msg = {
    v: 1, type: "audio.mixer.set", roomId: this.roomId,
    masterGain: this.masterGain, micGain: this.micGain,
    micMute: this.micMuted, systemMute: this.systemMute,
    aecEnabled: this.aecEnabled, vadThreshold: this.vadThreshold,
  };
  this._send(msg);
  this._dispatch("audio.mixer.set", msg);
  this._hook("onMixerChange", [this.getState(), msg]);
};

AudioMixer.prototype.destroy = function () { destroyRoot(this); };

/* ================================================================== */
/* 4. Remote task / process manager                                    */
/* ================================================================== */

function ProcessManager(opts) {
  var o = opts || {};
  var self = basePanel(o, docOf(o));
  Object.setPrototypeOf(self, ProcessManager.prototype);
  self.processes = [];
  self.filter = "";
  self.sortBy = o.sortBy === "memMb" || o.sortBy === "mem" ? "memMb" : "cpuPct";
  self.sortDir = o.sortDir === "asc" ? 1 : -1;
  self.confirmKill = o.confirmKill !== false;
  self._confirmHandler = typeof o.confirm === "function" ? o.confirm : null;
  var root = mountRoot(self, o, "v8-process-manager", "data-v8-process-manager");
  if (root) {
    var doc = self.doc;
    var heading = doc.createElement("h3");
    heading.className = "v8-pro-title";
    heading.textContent = "Remote Task Manager";
    root.appendChild(heading);
    self.searchEl = makeInput(doc, "search", "v8-proc-search", { placeholder: "Search processes…", "data-proc-search": "" });
    self.searchEl.addEventListener("input", function () {
      self.setFilter(self.searchEl.value);
    });
    root.appendChild(self.searchEl);
    var controls = doc.createElement("div");
    controls.className = "v8-proc-controls";
    self.sortCpuBtn = makeBtn(doc, "Sort: CPU", "v8-proc-sort-cpu", "sort-cpu", function () { self.setSort("cpuPct"); });
    self.sortCpuBtn.setAttribute("data-sort-cpu", "");
    controls.appendChild(self.sortCpuBtn);
    self.sortMemBtn = makeBtn(doc, "Sort: Memory", "v8-proc-sort-mem", "sort-mem", function () { self.setSort("memMb"); });
    self.sortMemBtn.setAttribute("data-sort-mem", "");
    controls.appendChild(self.sortMemBtn);
    self.refreshBtn = makeBtn(doc, "Refresh", "v8-proc-refresh", "refresh", function () { self.refresh(); });
    self.refreshBtn.setAttribute("data-proc-refresh", "");
    controls.appendChild(self.refreshBtn);
    root.appendChild(controls);
    self.tableEl = doc.createElement("table");
    self.tableEl.className = "v8-proc-table";
    self.tableEl.setAttribute("data-proc-table", "");
    var thead = doc.createElement("thead");
    var headRow = doc.createElement("tr");
    ["PID", "Name", "CPU %", "Mem MB", "User", ""].forEach(function (label) {
      var th = doc.createElement("th");
      th.textContent = label;
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    self.tableEl.appendChild(thead);
    self.tbodyEl = doc.createElement("tbody");
    self.tbodyEl.setAttribute("data-proc-tbody", "");
    self.tableEl.appendChild(self.tbodyEl);
    root.appendChild(self.tableEl);
  }
  self._renderTable();
  return self;
}

ProcessManager.prototype.normalizeProcess = function (p) {
  var proc = p && typeof p === "object" ? p : {};
  return {
    pid: Math.floor(Number(proc.pid) || 0),
    name: String(proc.name || proc.processName || "unknown"),
    ppid: proc.ppid !== undefined ? Math.floor(Number(proc.ppid)) : undefined,
    cpuPct: clampNum(proc.cpuPct !== undefined ? proc.cpuPct : proc.cpu, 0, 100, 0),
    memMb: clampNum(proc.memMb !== undefined ? proc.memMb : proc.memoryMb, 0, Number.MAX_SAFE_INTEGER, 0),
    user: proc.user !== undefined ? String(proc.user) : "",
  };
};

ProcessManager.prototype.setProcesses = function (list) {
  var arr = Array.isArray(list) ? list : [];
  this.processes = arr.map(function (p) { return this.normalizeProcess(p); }, this);
  this._renderTable();
  this._dispatch("proc.list.res", { processes: this.getVisibleProcesses(), timestamp: Date.now() });
  return this.getVisibleProcesses();
};

ProcessManager.prototype.setFilter = function (filter) {
  this.filter = String(filter || "").trim().toLowerCase();
  if (this.searchEl && this.searchEl.value !== String(filter || "")) this.searchEl.value = String(filter || "");
  this._renderTable();
  return this.getVisibleProcesses();
};

ProcessManager.prototype.getVisibleProcesses = function () {
  var key = this.sortBy;
  var dir = this.sortDir;
  var f = this.filter;
  var list = this.processes.filter(function (p) {
    if (!f) return true;
    return p.name.toLowerCase().indexOf(f) >= 0 || String(p.pid).indexOf(f) >= 0 ||
      (p.user || "").toLowerCase().indexOf(f) >= 0;
  });
  list.sort(function (a, b) {
    var av = a[key] || 0;
    var bv = b[key] || 0;
    if (av === bv) return a.pid - b.pid;
    return (av - bv) * dir;
  });
  return list.map(function (p) { return deepClone(p); });
};

ProcessManager.prototype.setSort = function (by, dir) {
  var key = by === "memMb" || by === "mem" || by === "memory" ? "memMb" : "cpuPct";
  if (this.sortBy === key && dir === undefined) this.sortDir = -this.sortDir;
  else {
    this.sortBy = key;
    this.sortDir = dir === "asc" ? 1 : -1;
  }
  this._renderTable();
  return this.getVisibleProcesses();
};

ProcessManager.prototype._renderTable = function () {
  if (this.sortCpuBtn) this.sortCpuBtn.classList.toggle("is-active", this.sortBy === "cpuPct");
  if (this.sortMemBtn) this.sortMemBtn.classList.toggle("is-active", this.sortBy === "memMb");
  if (!this.tbodyEl) return;
  clearEl(this.tbodyEl);
  var doc = this.doc;
  var self = this;
  this.getVisibleProcesses().forEach(function (proc) {
    var tr = doc.createElement("tr");
    tr.className = "v8-proc-row";
    tr.setAttribute("data-pid", String(proc.pid));
    [String(proc.pid), proc.name, round2(proc.cpuPct) + "%", String(Math.round(proc.memMb)), proc.user || ""]
      .forEach(function (text, idx) {
        var td = doc.createElement("td");
        if (idx === 2) td.className = "v8-proc-cpu";
        if (idx === 3) td.className = "v8-proc-mem";
        td.textContent = text;
        tr.appendChild(td);
      });
    var actionTd = doc.createElement("td");
    var killBtn = doc.createElement("button");
    killBtn.type = "button";
    killBtn.className = "v8-proc-kill";
    killBtn.setAttribute("data-kill-pid", String(proc.pid));
    killBtn.setAttribute("data-action", "kill");
    killBtn.textContent = "Kill";
    killBtn.addEventListener("click", function () { self.killProcess(proc.pid); });
    actionTd.appendChild(killBtn);
    tr.appendChild(actionTd);
    self.tbodyEl.appendChild(tr);
  });
};

ProcessManager.prototype.refresh = function () {
  var msg = { v: 1, type: "proc.list.req", roomId: this.roomId, filter: this.filter || undefined };
  this._send(msg);
  this._dispatch("proc.list.req", msg);
  this._hook("onRefresh", [msg]);
  return msg;
};

ProcessManager.prototype.requestKill = function (pid, opts) {
  var o = opts || {};
  var proc = null;
  for (var i = 0; i < this.processes.length; i++) {
    if (this.processes[i].pid === Number(pid)) { proc = this.processes[i]; break; }
  }
  var confirmed = true;
  if (this.confirmKill && !o.forceConfirm) {
    var message = "Kill process " + (proc ? proc.name : "") + " (PID " + pid + ")?";
    if (this._confirmHandler) {
      try { confirmed = !!this._confirmHandler(message, deepClone(proc)); } catch (e) { confirmed = false; }
    } else if (this.doc && this.doc.defaultView && typeof this.doc.defaultView.confirm === "function") {
      try { confirmed = !!this.doc.defaultView.confirm(message); } catch (e) { confirmed = false; }
    }
  }
  if (!confirmed) return { ok: false, cancelled: true, pid: Number(pid) };
  var msg = {
    v: 1, type: "proc.kill", roomId: this.roomId, pid: Number(pid),
    signal: o.signal || "TERM", force: !!o.force,
  };
  this.processes = this.processes.filter(function (p) { return p.pid !== Number(pid); });
  this._renderTable();
  this._send(msg);
  this._dispatch("proc.kill", msg);
  this._hook("onKill", [deepClone(msg), proc ? deepClone(proc) : null]);
  return { ok: true, pid: Number(pid), message: msg };
};

ProcessManager.prototype.killProcess = function (pid, opts) { return this.requestKill(pid, opts); };
ProcessManager.prototype.kill = function (pid, opts) { return this.requestKill(pid, opts); };
ProcessManager.prototype.terminateProcess = function (pid, opts) { return this.requestKill(pid, opts); };

ProcessManager.prototype.destroy = function () { destroyRoot(this); };

/* ================================================================== */
/* 5. Hotkey remapper                                                  */
/* ================================================================== */

var HOTKEY_STORAGE_KEY = "yoyo.v8.hotkeys";

var DEFAULT_HOTKEYS = {
  exitRemote: "Alt+F4",
  networkStatus: "Ctrl+Shift+N",
  privacyScreen: "Ctrl+Shift+P",
  switchWindow: "Alt+Tab",
  toggleMini: "Alt+Shift+M",
  togglePen: "Alt+Shift+A",
  zoomIn: "Ctrl+Equal",
  zoomOut: "Ctrl+Minus",
  fullscreen: "F11",
  switchScreen: "Ctrl+Alt+ArrowRight",
};

var HOTKEY_ACTION_LABELS = {
  exitRemote: "Exit Remote",
  networkStatus: "Network Status",
  privacyScreen: "Privacy Screen",
  switchWindow: "Switch Window",
  toggleMini: "Toggle Mini Window",
  togglePen: "Toggle Pen",
  zoomIn: "Zoom In",
  zoomOut: "Zoom Out",
  fullscreen: "Fullscreen",
  switchScreen: "Switch Screen",
};

function formatHotkeyFromEvent(ev) {
  if (!ev) return "";
  var key = ev.code || ev.key || "";
  if (!key) return "";
  if (/^(Control|Shift|Alt|Meta)(Left|Right)?$/.test(key) || key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") {
    return "";
  }
  var primary;
  if (ev.code) primary = ev.code;
  else if (ev.key && ev.key.length === 1) primary = "Key" + ev.key.toUpperCase();
  else primary = String(ev.key);
  var parts = [];
  if (ev.ctrlKey) parts.push("Ctrl");
  if (ev.altKey) parts.push("Alt");
  if (ev.shiftKey) parts.push("Shift");
  if (ev.metaKey) parts.push("Meta");
  parts.push(primary);
  return parts.join("+");
}

function HotkeyRemapper(opts) {
  var o = opts || {};
  var self = basePanel(o, docOf(o));
  Object.setPrototypeOf(self, HotkeyRemapper.prototype);
  self.storage = storageOf(o);
  self.storageKey = o.storageKey || HOTKEY_STORAGE_KEY;
  self.bindings = Object.assign({}, DEFAULT_HOTKEYS, o.bindings || {});
  self.actions = Object.keys(self.bindings);
  self._captureAction = null;
  var saved = self._load();
  if (saved) self.bindings = Object.assign({}, DEFAULT_HOTKEYS, saved);
  var root = mountRoot(self, o, "v8-hotkey-remapper", "data-v8-hotkey-remapper");
  if (root) {
    var doc = self.doc;
    var heading = doc.createElement("h3");
    heading.className = "v8-pro-title";
    heading.textContent = "Hotkey Remapper";
    root.appendChild(heading);
    self.listEl = doc.createElement("div");
    self.listEl.className = "v8-hotkey-list";
    self.listEl.setAttribute("data-hotkey-list", "");
    root.appendChild(self.listEl);
    self.resetBtn = makeBtn(doc, "Reset Defaults", "v8-hotkey-reset", "reset-hotkeys", function () {
      self.resetToDefaults();
    });
    self.resetBtn.setAttribute("data-hotkey-reset", "");
    root.appendChild(self.resetBtn);
  }
  self._renderList();
  self._bindCapture();
  return self;
}

HotkeyRemapper.prototype._load = function () {
  if (!this.storage) return null;
  try {
    var raw = this.storage.getItem(this.storageKey);
    if (!raw) return null;
    var parsed = JSON.parse(raw);
    if (parsed && parsed.bindings) return parsed.bindings;
    if (parsed && typeof parsed === "object") return parsed;
    return null;
  } catch (e) { return null; }
};

HotkeyRemapper.prototype._save = function () {
  if (!this.storage) return false;
  try {
    this.storage.setItem(this.storageKey, JSON.stringify({
      version: 1, bindings: this.bindings, savedAt: Date.now(),
    }));
    return true;
  } catch (e) { return false; }
};

HotkeyRemapper.prototype.getBindings = function () { return Object.assign({}, this.bindings); };
HotkeyRemapper.prototype.getBinding = function (action) { return this.bindings[action] || ""; };

HotkeyRemapper.prototype.findConflict = function (combo, exceptAction) {
  if (!combo) return null;
  var target = String(combo).toLowerCase();
  var actions = Object.keys(this.bindings);
  for (var i = 0; i < actions.length; i++) {
    var a = actions[i];
    if (exceptAction && a === exceptAction) continue;
    if (String(this.bindings[a]).toLowerCase() === target) return a;
  }
  return null;
};

HotkeyRemapper.prototype.hasConflict = function (combo, exceptAction) {
  return this.findConflict(combo, exceptAction) !== null;
};

HotkeyRemapper.prototype.rebind = function (action, comboOrEvent) {
  if (!action || !(action in this.bindings)) return { ok: false, error: "unknown action: " + action };
  var combo = typeof comboOrEvent === "string" ? comboOrEvent.trim() : formatHotkeyFromEvent(comboOrEvent);
  if (!combo) return { ok: false, error: "empty shortcut" };
  var conflict = this.findConflict(combo, action);
  this.bindings[action] = combo;
  this._save();
  this._renderList();
  var result = { ok: true, action: action, combo: combo, conflict: conflict, conflictAction: conflict };
  this._dispatch("hotkeys:rebind", result);
  this._hook("onRebind", [deepClone(result)]);
  return result;
};

HotkeyRemapper.prototype.setBinding = function (action, combo) { return this.rebind(action, combo); };
HotkeyRemapper.prototype.assignHotkey = function (action, combo) { return this.rebind(action, combo); };

HotkeyRemapper.prototype.resetAction = function (action) {
  return this.rebind(action, DEFAULT_HOTKEYS[action] || "");
};

HotkeyRemapper.prototype.resetToDefaults = function () {
  this.bindings = Object.assign({}, DEFAULT_HOTKEYS);
  this.actions = Object.keys(this.bindings);
  this._save();
  this._renderList();
  var result = { ok: true, bindings: this.getBindings() };
  this._dispatch("hotkeys:reset", result);
  this._hook("onReset", [this.getBindings()]);
  return result;
};

HotkeyRemapper.prototype.exportJSON = function () {
  return JSON.stringify({ version: 1, bindings: this.bindings }, null, 2);
};

HotkeyRemapper.prototype.importJSON = function (text) {
  try {
    var parsed = JSON.parse(String(text));
    var incoming = parsed && parsed.bindings ? parsed.bindings : parsed;
    if (!incoming || typeof incoming !== "object") return { ok: false, error: "invalid hotkey JSON" };
    Object.keys(incoming).forEach(function (action) {
      if (incoming[action]) this.bindings[action] = String(incoming[action]);
    }, this);
    this._save();
    this._renderList();
    return { ok: true, bindings: this.getBindings() };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
};

HotkeyRemapper.prototype._renderList = function () {
  if (!this.listEl) return;
  clearEl(this.listEl);
  var doc = this.doc;
  var self = this;
  Object.keys(this.bindings).forEach(function (action) {
    var row = doc.createElement("div");
    row.className = "v8-hotkey-row";
    row.setAttribute("data-action", action);
    var conflict = self.findConflict(self.bindings[action], action);
    if (conflict) {
      row.classList.add("has-conflict");
      row.setAttribute("data-conflict", conflict);
    }
    var label = doc.createElement("span");
    label.className = "v8-hotkey-label";
    label.textContent = HOTKEY_ACTION_LABELS[action] || action;
    row.appendChild(label);
    var input = doc.createElement("input");
    input.type = "text";
    input.readOnly = true;
    input.className = "v8-hotkey-input";
    input.setAttribute("data-hotkey-input", action);
    input.value = self._captureAction === action ? "Press keys… (Esc cancels)" : self.bindings[action];
    input.addEventListener("click", function () { self.beginCapture(action); });
    row.appendChild(input);
    var conflictEl = doc.createElement("span");
    conflictEl.className = "v8-hotkey-conflict";
    conflictEl.textContent = conflict ? "conflicts with " + conflict : "";
    row.appendChild(conflictEl);
    self.listEl.appendChild(row);
  });
};

HotkeyRemapper.prototype.beginCapture = function (action) {
  this._captureAction = action;
  this._renderList();
  return action;
};

HotkeyRemapper.prototype.cancelCapture = function () {
  this._captureAction = null;
  this._renderList();
};

HotkeyRemapper.prototype._bindCapture = function () {
  if (!this.doc || typeof this.doc.addEventListener !== "function") return;
  var self = this;
  this._docKeyDown = function (ev) {
    if (!self._captureAction || self.destroyed) return;
    if (ev && (ev.key === "Escape" || ev.code === "Escape")) {
      self.cancelCapture();
      if (ev.preventDefault) ev.preventDefault();
      return;
    }
    var combo = formatHotkeyFromEvent(ev);
    if (!combo) return;
    var result = self.rebind(self._captureAction, combo);
    self._captureAction = null;
    self._renderList();
    if (ev.preventDefault) ev.preventDefault();
    self._lastCaptureResult = result;
  };
  this.doc.addEventListener("keydown", this._docKeyDown, true);
};

HotkeyRemapper.prototype.handleKeyEvent = function (ev) {
  if (!this._captureAction) return null;
  if (ev && (ev.key === "Escape" || ev.code === "Escape")) {
    this.cancelCapture();
    return { ok: false, cancelled: true };
  }
  var combo = formatHotkeyFromEvent(ev);
  if (!combo) return null;
  var result = this.rebind(this._captureAction, combo);
  this._captureAction = null;
  return result;
};

HotkeyRemapper.prototype.destroy = function () {
  if (this.doc && this._docKeyDown && typeof this.doc.removeEventListener === "function") {
    try { this.doc.removeEventListener("keydown", this._docKeyDown, true); } catch (e) { /* ignore */ }
  }
  destroyRoot(this);
};

/* ================================================================== */
/* 6. Zero-trust security panel                                        */
/* ================================================================== */

var AUDIT_GENESIS = "yoyoremote-audit-genesis-v8";

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) {
    return "[" + value.map(function (v) { return canonicalStringify(v); }).join(",") + "]";
  }
  var keys = Object.keys(value).filter(function (k) { return value[k] !== undefined; }).sort();
  return "{" + keys.map(function (k) {
    return JSON.stringify(k) + ":" + canonicalStringify(value[k]);
  }).join(",") + "}";
}

function simpleHashHex(input) {
  var h1 = 0x811c9dc5;
  var h2 = 5381;
  var s = String(input);
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = ((h2 * 33) ^ c) >>> 0;
  }
  var out = "";
  for (var j = 0; j < 8; j++) {
    h1 = Math.imul(h1 ^ (h1 >>> 13), 0x5bd1e995) >>> 0;
    h2 = Math.imul(h2 ^ (h2 >>> 17), 0x27d4eb2f) >>> 0;
    out += ("0000000" + h1.toString(16)).slice(-8);
    out += ("0000000" + h2.toString(16)).slice(-8);
  }
  return out;
}

function normalizeSecurityApi(raw) {
  if (!raw) return null;
  if (typeof raw === "function") {
    var fn = raw;
    var reqFn = function (path, init) {
      return Promise.resolve(fn(path, init)).then(function (res) {
        if (res && typeof res.text === "function") {
          return res.text().then(function (text) {
            var data = null;
            try { data = JSON.parse(text); } catch (e) { data = null; }
            return { ok: !!res.ok, status: res.status || 0, data: data, text: text, headers: res.headers };
          });
        }
        return res;
      });
    };
    return {
      request: reqFn,
      get: function (p) { return reqFn(p, { method: "GET" }); },
      post: function (p, b) {
        return reqFn(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) });
      },
      put: function (p, b) {
        return reqFn(p, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) });
      },
      isAuthenticated: function () { return true; },
      onSessionsRevoked: null,
    };
  }
  if (typeof raw === "object") {
    var baseRequest = typeof raw.request === "function" ? raw.request.bind(raw) : null;
    if (!baseRequest && typeof raw.get !== "function" && typeof raw.post !== "function" && typeof raw.put !== "function") {
      return null;
    }
    return {
      request: baseRequest || function (path, init) {
        var m = (init && init.method ? String(init.method) : "GET").toUpperCase();
        if (m === "GET" && typeof raw.get === "function") return raw.get(path);
        if (m === "PUT" && typeof raw.put === "function") {
          return raw.put(path, init && init.body ? JSON.parse(init.body) : {});
        }
        if (m === "POST" && typeof raw.post === "function") {
          return raw.post(path, init && init.body ? JSON.parse(init.body) : {});
        }
        return Promise.resolve({ ok: false, status: 500, data: { ok: false, error: "API method unavailable" }, text: "" });
      },
      get: typeof raw.get === "function" ? raw.get.bind(raw) : function (p) { return baseRequest(p, { method: "GET" }); },
      post: typeof raw.post === "function" ? raw.post.bind(raw) : function (p, b) {
        return baseRequest(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) });
      },
      put: typeof raw.put === "function" ? raw.put.bind(raw) : function (p, b) {
        return baseRequest(p, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) });
      },
      isAuthenticated: typeof raw.isAuthenticated === "function" ? raw.isAuthenticated.bind(raw) : function () { return true; },
      onSessionsRevoked: typeof raw.onSessionsRevoked === "function" ? raw.onSessionsRevoked.bind(raw) : null,
    };
  }
  return null;
}

function SecurityPanel(opts) {
  var o = opts || {};
  var self = basePanel(o, docOf(o));
  Object.setPrototypeOf(self, SecurityPanel.prototype);
  self.storage = storageOf(o);
  self._api = normalizeSecurityApi(o.api || o.apiClient || null);
  self.epoch = Math.max(1, Math.floor(Number(o.epoch) || 1));
  self.sasFingerprint = null;
  self.totpEnabled = !!o.totpEnabled;
  self.totpPending = !!o.totpPending;
  self.totpSecret = o.totpSecret || "";
  self.totpOtpAuthUri = "";
  self.totpRecoveryCodes = [];
  self.totpRemainingRecoveryCodes = 0;
  self.totpVerified = false;
  self.totpMessage = "";
  self.cidrNotice = "";
  self.auditNotice = "";
  self.auditVerifyStatus = "";
  self.sessionMessage = "";
  self.ipAllowlist = Array.isArray(o.ipAllowlist) ? o.ipAllowlist.slice() : [];
  self.auditLog = [];
  self._auditSeq = 0;
  self._auditHead = simpleHashHex(AUDIT_GENESIS);
  if (Array.isArray(o.auditLog)) {
    o.auditLog.forEach(function (entry) { self._appendAudit(entry, true); });
  }
  var root = mountRoot(self, o, "v8-security-panel", "data-v8-security-panel");
  if (root) {
    var doc = self.doc;
    var heading = doc.createElement("h3");
    heading.className = "v8-pro-title";
    heading.textContent = "Zero-Trust Security";
    root.appendChild(heading);

    /* TOTP 2FA */
    var totpBox = doc.createElement("div");
    totpBox.className = "v8-security-totp";
    var totpTitle = doc.createElement("h4");
    totpTitle.textContent = "Two-Factor (TOTP)";
    totpBox.appendChild(totpTitle);
    self.totpStatusEl = doc.createElement("div");
    self.totpStatusEl.className = "v8-totp-status";
    self.totpStatusEl.setAttribute("data-totp-status", "");
    totpBox.appendChild(self.totpStatusEl);
    self.totpSecretEl = doc.createElement("code");
    self.totpSecretEl.className = "v8-totp-secret";
    self.totpSecretEl.setAttribute("data-totp-secret", "");
    totpBox.appendChild(self.totpSecretEl);
    self.totpUriEl = doc.createElement("div");
    self.totpUriEl.className = "v8-totp-uri";
    self.totpUriEl.setAttribute("data-totp-uri", "");
    totpBox.appendChild(self.totpUriEl);
    self.totpRecoveryEl = doc.createElement("div");
    self.totpRecoveryEl.className = "v8-totp-recovery";
    self.totpRecoveryEl.setAttribute("data-totp-recovery", "");
    totpBox.appendChild(self.totpRecoveryEl);
    self.totpSetupBtn = makeBtn(doc, "Set Up 2FA", "v8-totp-setup", "totp-setup", function () { self.setupTotp(); });
    self.totpSetupBtn.setAttribute("data-totp-setup", "");
    totpBox.appendChild(self.totpSetupBtn);
    self.totpInputEl = makeInput(doc, "text", "v8-totp-input", {
      placeholder: "6-digit code", maxlength: "6", "data-totp-code": "",
    });
    totpBox.appendChild(self.totpInputEl);
    self.totpVerifyBtn = makeBtn(doc, "Verify", "v8-totp-verify", "totp-verify", function () {
      self.verifyTotp(self.totpInputEl ? self.totpInputEl.value : "");
    });
    self.totpVerifyBtn.setAttribute("data-totp-verify", "");
    totpBox.appendChild(self.totpVerifyBtn);
    self.totpDisableInputEl = makeInput(doc, "password", "v8-totp-disable-input", {
      placeholder: "Password or TOTP code", "data-totp-disable-credential": "",
    });
    totpBox.appendChild(self.totpDisableInputEl);
    self.totpDisableBtn = makeBtn(doc, "Disable 2FA", "v8-totp-disable", "totp-disable", function () {
      var cred = self.totpDisableInputEl ? self.totpDisableInputEl.value : "";
      self.disableTotp(cred);
    });
    self.totpDisableBtn.setAttribute("data-totp-disable", "");
    totpBox.appendChild(self.totpDisableBtn);
    self.totpMessageEl = doc.createElement("div");
    self.totpMessageEl.className = "v8-security-notice";
    self.totpMessageEl.setAttribute("data-totp-message", "");
    totpBox.appendChild(self.totpMessageEl);
    root.appendChild(totpBox);

    /* IP allowlist */
    var ipBox = doc.createElement("div");
    ipBox.className = "v8-security-ip";
    var ipTitle = doc.createElement("h4");
    ipTitle.textContent = "IP Allowlist";
    ipBox.appendChild(ipTitle);
    self.ipInputEl = makeInput(doc, "text", "v8-ip-input", { placeholder: "192.168.1.0/24", "data-ip-input": "" });
    ipBox.appendChild(self.ipInputEl);
    self.ipAddBtn = makeBtn(doc, "Add IP", "v8-ip-add", "ip-add", function () {
      self.addIpAllowlist(self.ipInputEl ? self.ipInputEl.value : "");
      if (self.ipInputEl) self.ipInputEl.value = "";
    });
    self.ipAddBtn.setAttribute("data-ip-add", "");
    ipBox.appendChild(self.ipAddBtn);
    self.ipNoticeEl = doc.createElement("div");
    self.ipNoticeEl.className = "v8-security-notice";
    self.ipNoticeEl.setAttribute("data-ip-notice", "");
    ipBox.appendChild(self.ipNoticeEl);
    self.ipListEl = doc.createElement("ul");
    self.ipListEl.className = "v8-ip-list";
    self.ipListEl.setAttribute("data-ip-list", "");
    ipBox.appendChild(self.ipListEl);
    root.appendChild(ipBox);

    /* E2EE rekey */
    var rekeyBox = doc.createElement("div");
    rekeyBox.className = "v8-security-rekey";
    var rekeyTitle = doc.createElement("h4");
    rekeyTitle.textContent = "E2EE Epoch Rekey";
    rekeyBox.appendChild(rekeyTitle);
    self.epochEl = doc.createElement("div");
    self.epochEl.className = "v8-epoch-value";
    self.epochEl.setAttribute("data-epoch", String(self.epoch));
    rekeyBox.appendChild(self.epochEl);
    self.sasEl = doc.createElement("div");
    self.sasEl.className = "v8-e2ee-sas";
    self.sasEl.setAttribute("data-e2ee-sas", "");
    rekeyBox.appendChild(self.sasEl);
    self.rekeyBtn = makeBtn(doc, "Rekey Now", "v8-rekey-trigger", "e2ee-rekey", function () { self.triggerRekey(); });
    self.rekeyBtn.setAttribute("data-rekey-trigger", "");
    rekeyBox.appendChild(self.rekeyBtn);
    root.appendChild(rekeyBox);

    /* Active Sessions */
    var sessionBox = doc.createElement("div");
    sessionBox.className = "v8-security-sessions";
    var sessionTitle = doc.createElement("h4");
    sessionTitle.textContent = "Active Sessions";
    sessionBox.appendChild(sessionTitle);
    self.sessionRevokeAllBtn = makeBtn(doc, "Revoke All Sessions", "v8-sessions-revoke-all", "sessions-revoke-all", function () {
      self.revokeAllSessions();
    });
    self.sessionRevokeAllBtn.setAttribute("data-sessions-revoke-all", "");
    sessionBox.appendChild(self.sessionRevokeAllBtn);
    self.sessionMessageEl = doc.createElement("div");
    self.sessionMessageEl.className = "v8-security-notice";
    self.sessionMessageEl.setAttribute("data-sessions-message", "");
    sessionBox.appendChild(self.sessionMessageEl);
    root.appendChild(sessionBox);

    /* Audit log */
    var auditBox = doc.createElement("div");
    auditBox.className = "v8-security-audit";
    var auditTitle = doc.createElement("h4");
    auditTitle.textContent = "Hash-Chained Audit Log";
    auditBox.appendChild(auditTitle);
    self.auditNoticeEl = doc.createElement("div");
    self.auditNoticeEl.className = "v8-security-notice";
    self.auditNoticeEl.setAttribute("data-audit-notice", "");
    auditBox.appendChild(self.auditNoticeEl);
    self.auditVerifyStatusEl = doc.createElement("div");
    self.auditVerifyStatusEl.className = "v8-audit-verify-status";
    self.auditVerifyStatusEl.setAttribute("data-audit-verify-status", "");
    auditBox.appendChild(self.auditVerifyStatusEl);
    self.auditListEl = doc.createElement("div");
    self.auditListEl.className = "v8-audit-list";
    self.auditListEl.setAttribute("data-audit-list", "");
    auditBox.appendChild(self.auditListEl);
    self.auditRefreshBtn = makeBtn(doc, "Refresh", "v8-audit-refresh", "audit-refresh", function () {
      self.loadAuditLogs();
    });
    self.auditRefreshBtn.setAttribute("data-audit-refresh", "");
    auditBox.appendChild(self.auditRefreshBtn);
    self.auditVerifyBtn = makeBtn(doc, "Verify Chain", "v8-audit-verify", "audit-verify", function () {
      self.verifyAuditChain();
    });
    self.auditVerifyBtn.setAttribute("data-audit-verify", "");
    auditBox.appendChild(self.auditVerifyBtn);
    self.auditExportJsonBtn = makeBtn(doc, "Export JSON", "v8-audit-export-json", "audit-export-json", function () {
      self.exportAuditJSON();
    });
    self.auditExportJsonBtn.setAttribute("data-audit-export-json", "");
    auditBox.appendChild(self.auditExportJsonBtn);
    self.auditExportCsvBtn = makeBtn(doc, "Export CSV", "v8-audit-export-csv", "audit-export-csv", function () {
      self.exportAuditCSV();
    });
    self.auditExportCsvBtn.setAttribute("data-audit-export-csv", "");
    auditBox.appendChild(self.auditExportCsvBtn);
    self.auditExportEl = doc.createElement("textarea");
    self.auditExportEl.className = "v8-audit-export-text";
    self.auditExportEl.setAttribute("data-audit-export-text", "");
    self.auditExportEl.rows = 4;
    auditBox.appendChild(self.auditExportEl);
    root.appendChild(auditBox);
  }
  self._syncTotpUi();
  self._renderIpList();
  self._renderAudit();
  if (self._api) {
    if (!self._api.isAuthenticated || self._api.isAuthenticated()) {
      self.refreshFromServer();
    }
  } else if (!self.auditLog.length) {
    self.logAudit("security.panel.open");
  }
  return self;
}

SecurityPanel.prototype._randomHex = function (bytes) {
  var n = Math.max(1, Math.floor(Number(bytes) || 16));
  var out = "";
  var view = rootObj();
  var cryptoObj = view && view.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    var arr = new Uint8Array(n);
    cryptoObj.getRandomValues(arr);
    for (var i = 0; i < arr.length; i++) out += ("0" + arr[i].toString(16)).slice(-2);
    return out;
  }
  for (var j = 0; j < n * 2; j++) out += Math.floor(Math.random() * 16).toString(16);
  return out;
};

SecurityPanel.prototype._appendAudit = function (entry, silent) {
  var body = {
    seq: this._auditSeq + 1,
    id: "audit-" + (this._auditSeq + 1),
    at: entry && entry.at !== undefined ? Number(entry.at) : Date.now(),
    kind: String(entry && entry.kind || "event"),
    actor: String(entry && entry.actor || "-"),
    deviceId: entry && entry.deviceId,
    detail: entry && entry.detail !== undefined ? deepClone(entry.detail) : undefined,
    prevHash: this._auditHead,
  };
  body.hash = simpleHashHex(body.prevHash + "|" + canonicalStringify(body));
  this._auditSeq += 1;
  this._auditHead = body.hash;
  this.auditLog.push(body);
  if (!silent) this._renderAudit();
  return deepClone(body);
};

SecurityPanel.prototype.logAudit = function (kind, detail, actor) {
  return this._appendAudit({ kind: kind, detail: detail, actor: actor });
};

SecurityPanel.prototype.appendAudit = function (entry) { return this._appendAudit(entry); };
SecurityPanel.prototype.addAuditEntry = function (kind, detail) { return this.logAudit(kind, detail); };

SecurityPanel.prototype._normalizeServerAuditEntries = function (rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  return rawEntries.map(function (e, idx) {
    return {
      seq: e && e.seq !== undefined ? Number(e.seq) : idx + 1,
      id: e && e.id ? String(e.id) : ("audit-" + (e && e.seq !== undefined ? e.seq : idx + 1)),
      at: e && e.ts !== undefined ? Number(e.ts) : (e && e.at !== undefined ? Number(e.at) : Date.now()),
      kind: String(e && e.kind || "event"),
      actor: String(e && e.actor || "-"),
      deviceId: e && e.deviceId,
      detail: e && e.detail !== undefined ? e.detail : undefined,
      prevHash: e && e.prevHash ? String(e.prevHash) : "",
      hash: e && e.hash ? String(e.hash) : "",
    };
  });
};

SecurityPanel.prototype.refreshFromServer = function () {
  if (!this._api) return Promise.resolve({ ok: false, offline: true });
  return Promise.all([
    this.loadTotpStatus().catch(function () { return null; }),
    this.loadCidr().catch(function () { return null; }),
    this.loadAuditLogs().catch(function () { return null; }),
  ]).then(function (results) {
    return { ok: true, totp: results[0], cidr: results[1], audit: results[2] };
  });
};

SecurityPanel.prototype.loadTotpStatus = function () {
  var self = this;
  if (!this._api) return Promise.resolve(this.getTotpState());
  return this._api.get("/api/v1/security/totp/status").then(function (res) {
    var data = res && res.data;
    if (res && res.ok && data && data.ok !== false) {
      self.totpEnabled = !!(data.enabled || data.enrolled);
      self.totpPending = !!data.pending;
      self.totpVerified = self.totpEnabled;
      self.totpRemainingRecoveryCodes = Number(data.remainingRecoveryCodes) || 0;
      self._syncTotpUi();
      return {
        ok: true,
        enabled: self.totpEnabled,
        pending: self.totpPending,
        remainingRecoveryCodes: self.totpRemainingRecoveryCodes,
      };
    }
    return { ok: false, status: res ? res.status : 0, error: (data && data.error) || "Failed to load TOTP status" };
  });
};

SecurityPanel.prototype.loadCidr = function () {
  var self = this;
  if (!this._api) return Promise.resolve({ ok: true, allowlist: this.ipAllowlist.slice() });
  return this._api.get("/api/v1/security/cidr").then(function (res) {
    var data = res && res.data;
    if (res && res.ok && data && data.ok !== false) {
      self.ipAllowlist = Array.isArray(data.allowlist) ? data.allowlist.slice() : [];
      self.cidrNotice = "";
      self._renderIpList();
      return { ok: true, allowlist: self.ipAllowlist.slice() };
    }
    if (res && res.status === 403) {
      self.cidrNotice = (data && data.error) || "Admin permission required to view/manage IP allowlist (403)";
      self._renderIpList();
      return { ok: false, status: 403, error: self.cidrNotice };
    }
    self.cidrNotice = (data && data.error) || "Failed to load IP allowlist";
    self._renderIpList();
    return { ok: false, status: res ? res.status : 0, error: self.cidrNotice };
  });
};

SecurityPanel.prototype.loadAuditLogs = function () {
  var self = this;
  if (!this._api) return Promise.resolve({ ok: true, events: deepClone(this.auditLog) });
  return this._api.get("/api/v1/security/audit/export?format=json").then(function (res) {
    var data = res && res.data;
    if (res && res.ok && data && data.ok !== false && data.audit) {
      var entries = self._normalizeServerAuditEntries(data.audit.entries || []);
      self.auditLog = entries;
      self._auditSeq = entries.length ? entries[entries.length - 1].seq : 0;
      self._auditHead = data.audit.headHash || (entries.length ? entries[entries.length - 1].hash : "");
      self.auditNotice = "";
      self._renderAudit();
      return { ok: true, source: "global", events: deepClone(self.auditLog), headHash: self._auditHead };
    }
    if (res && res.status === 403) {
      self.auditNotice = (data && data.error) || "Global audit export requires admin permission (403); showing personal audit logs.";
      return self._api.get("/api/v1/audit/logs").then(function (res2) {
        var d2 = res2 && res2.data;
        if (res2 && res2.ok && d2 && d2.ok !== false) {
          self.auditLog = self._normalizeServerAuditEntries(d2.items || []);
          self._auditSeq = self.auditLog.length;
          self._renderAudit();
          return { ok: true, source: "personal", status: 403, events: deepClone(self.auditLog) };
        }
        self._renderAudit();
        return { ok: false, status: res2 ? res2.status : 403, error: self.auditNotice };
      });
    }
    self.auditNotice = (data && data.error) || "Failed to load audit logs";
    self._renderAudit();
    return { ok: false, status: res ? res.status : 0, error: self.auditNotice };
  });
};

SecurityPanel.prototype.verifyAuditChain = function () {
  var self = this;
  if (this._api) {
    return this._api.get("/api/v1/security/audit/verify").then(function (res) {
      var data = res && res.data;
      if (res && res.ok && data) {
        var valid = data.valid !== false && data.ok !== false;
        self.auditVerifyStatus = valid
          ? ("Chain valid (" + (data.count !== undefined ? data.count : self.auditLog.length) + " entries)")
          : ("Chain invalid: " + (data.reason || "verification failed"));
        self._renderAudit();
        return {
          ok: valid,
          valid: valid,
          count: data.count,
          headHash: data.headHash,
          reason: data.reason,
        };
      }
      self.auditVerifyStatus = (data && data.error) || "Audit verification failed";
      self._renderAudit();
      return { ok: false, valid: false, status: res ? res.status : 0, error: self.auditVerifyStatus };
    });
  }
  var prev = simpleHashHex(AUDIT_GENESIS);
  for (var i = 0; i < this.auditLog.length; i++) {
    var e = this.auditLog[i];
    if (e.prevHash !== prev) return { ok: false, index: i, seq: e.seq, reason: "prevHash mismatch" };
    var copy = Object.assign({}, e);
    delete copy.hash;
    var expected = simpleHashHex(e.prevHash + "|" + canonicalStringify(copy));
    if (expected !== e.hash) return { ok: false, index: i, seq: e.seq, reason: "hash mismatch" };
    prev = e.hash;
  }
  return { ok: true, count: this.auditLog.length, headHash: prev };
};

SecurityPanel.prototype.getAuditLog = function () { return deepClone(this.auditLog); };
SecurityPanel.prototype.auditHead = function () { return this._auditHead; };

SecurityPanel.prototype._buildLocalAuditCSV = function (entries) {
  var header = "seq,id,at,kind,actor,deviceId,prevHash,hash,detail";
  var lines = [header];
  (entries || []).forEach(function (e) {
    var detail = e.detail === undefined ? "" : (typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail));
    var esc = function (v) {
      var s = String(v === undefined || v === null ? "" : v);
      if (s.indexOf(",") >= 0 || s.indexOf('"') >= 0 || s.indexOf("\n") >= 0) {
        return '"' + s.replace(/"/g, '""') + '"';
      }
      return s;
    };
    lines.push([e.seq, e.id, e.at, e.kind, e.actor, e.deviceId || "", e.prevHash || "", e.hash || "", detail].map(esc).join(","));
  });
  return lines.join("\n");
};

SecurityPanel.prototype.exportAuditJSON = function () {
  var self = this;
  if (this._api) {
    return this._api.get("/api/v1/security/audit/export?format=json").then(function (res) {
      var data = res && res.data;
      if (res && res.ok && data && data.ok !== false && data.audit) {
        self.auditLog = self._normalizeServerAuditEntries(data.audit.entries || []);
        self._auditHead = data.audit.headHash || "";
        self.auditNotice = "";
        self._renderAudit();
        var text = JSON.stringify(data.audit, null, 2);
        if (self.auditExportEl) self.auditExportEl.value = text;
        self._dispatch("audit:export", { format: "json", text: text });
        self._hook("onAuditExport", ["json", text]);
        return text;
      }
      if (res && res.status === 403) {
        self.auditNotice = (data && data.error) || "Admin permission required for global audit export (403); exporting personal audit logs.";
        return self._api.get("/api/v1/audit/logs").then(function (res2) {
          var d2 = res2 && res2.data;
          var items = (res2 && res2.ok && d2 && Array.isArray(d2.items)) ? d2.items : [];
          self.auditLog = self._normalizeServerAuditEntries(items);
          self._renderAudit();
          var fallbackText = JSON.stringify({ items: items }, null, 2);
          if (self.auditExportEl) self.auditExportEl.value = fallbackText;
          self._dispatch("audit:export", { format: "json", text: fallbackText });
          self._hook("onAuditExport", ["json", fallbackText]);
          return fallbackText;
        });
      }
      self.auditNotice = (data && data.error) || "Audit JSON export failed";
      self._renderAudit();
      return "";
    });
  }
  var payload = {
    exportedAt: Date.now(),
    headHash: this._auditHead,
    events: deepClone(this.auditLog),
  };
  var text = JSON.stringify(payload, null, 2);
  if (this.auditExportEl) this.auditExportEl.value = text;
  this._dispatch("audit:export", { format: "json", text: text });
  this._hook("onAuditExport", ["json", text]);
  return text;
};

SecurityPanel.prototype.exportAuditCSV = function () {
  var self = this;
  if (this._api) {
    return this._api.get("/api/v1/security/audit/export?format=csv").then(function (res) {
      if (res && res.ok) {
        var text = typeof res.text === "string" ? res.text : "";
        self.auditNotice = "";
        self._renderAudit();
        if (self.auditExportEl) self.auditExportEl.value = text;
        self._dispatch("audit:export", { format: "csv", text: text });
        self._hook("onAuditExport", ["csv", text]);
        return text;
      }
      var data = res && res.data;
      if (res && res.status === 403) {
        self.auditNotice = (data && data.error) || "Admin permission required for global audit export (403); exporting personal audit logs.";
        return self._api.get("/api/v1/audit/logs").then(function (res2) {
          var d2 = res2 && res2.data;
          var entries = self._normalizeServerAuditEntries((res2 && res2.ok && d2 && d2.items) || []);
          self.auditLog = entries;
          self._renderAudit();
          var csv = self._buildLocalAuditCSV(entries);
          if (self.auditExportEl) self.auditExportEl.value = csv;
          self._dispatch("audit:export", { format: "csv", text: csv });
          self._hook("onAuditExport", ["csv", csv]);
          return csv;
        });
      }
      self.auditNotice = (data && data.error) || "Audit CSV export failed";
      self._renderAudit();
      return "";
    });
  }
  var text = this._buildLocalAuditCSV(this.auditLog);
  if (this.auditExportEl) this.auditExportEl.value = text;
  this._dispatch("audit:export", { format: "csv", text: text });
  this._hook("onAuditExport", ["csv", text]);
  return text;
};

SecurityPanel.prototype.exportAudit = function (format) {
  return format === "csv" ? this.exportAuditCSV() : this.exportAuditJSON();
};

SecurityPanel.prototype._renderAudit = function () {
  if (this.auditNoticeEl) {
    this.auditNoticeEl.textContent = this.auditNotice || "";
    this.auditNoticeEl.style.display = this.auditNotice ? "block" : "none";
  }
  if (this.auditVerifyStatusEl) {
    this.auditVerifyStatusEl.textContent = this.auditVerifyStatus || "";
    this.auditVerifyStatusEl.style.display = this.auditVerifyStatus ? "block" : "none";
  }
  if (!this.auditListEl) return;
  clearEl(this.auditListEl);
  var doc = this.doc;
  this.auditLog.forEach(function (e, idx) {
    var row = doc.createElement("div");
    row.className = "v8-audit-row";
    var seq = e.seq !== undefined ? e.seq : (idx + 1);
    row.setAttribute("data-audit-seq", String(seq));
    if (e.hash) row.setAttribute("data-hash", e.hash);
    row.textContent = "#" + seq + " " + e.kind + (e.actor ? " (" + e.actor + ")" : "") +
      (e.hash ? " · " + String(e.hash).slice(0, 12) + "…" : "");
    this.auditListEl.appendChild(row);
  }, this);
};

SecurityPanel.prototype.setupTotp = function () {
  var self = this;
  if (this._api) {
    return this._api.post("/api/v1/security/totp/setup", {}).then(function (res) {
      var data = res && res.data;
      if (!res || !res.ok || !data || data.ok === false) {
        self.totpMessage = (data && data.error) || "Failed to start 2FA setup";
        self._syncTotpUi();
        return { ok: false, status: res ? res.status : 0, error: self.totpMessage };
      }
      self.totpSecret = data.secret || "";
      self.totpOtpAuthUri = data.otpauthUri || "";
      self.totpRecoveryCodes = Array.isArray(data.recoveryCodes) ? data.recoveryCodes.slice() : [];
      self.totpPending = true;
      self.totpEnabled = !!data.enabled;
      self.totpVerified = false;
      self.totpMessage = "Scan the secret in your authenticator app and enter a 6-digit code to activate 2FA. Save your recovery codes now.";
      self._syncTotpUi();
      var result = {
        ok: true,
        pending: true,
        secret: self.totpSecret,
        otpauthUrl: self.totpOtpAuthUri,
        otpauthUri: self.totpOtpAuthUri,
        recoveryCodes: self.totpRecoveryCodes.slice(),
      };
      self._dispatch("auth.2fa.setup", result);
      self._hook("onTotpSetup", [deepClone(result)]);
      return result;
    });
  }
  this.totpSecret = this._randomHex(20).toUpperCase();
  this.totpEnabled = false;
  this.totpPending = true;
  this.totpVerified = false;
  this._syncTotpUi();
  this.logAudit("auth.2fa.setup");
  var result = { secret: this.totpSecret, otpauthUrl: this.buildOtpAuthUrl(this.totpSecret) };
  this._dispatch("auth.2fa.setup", result);
  this._hook("onTotpSetup", [deepClone(result)]);
  return result;
};

SecurityPanel.prototype.buildOtpAuthUrl = function (secret) {
  var s = secret || this.totpSecret;
  return "otpauth://totp/YoYoRemote:user?secret=" + encodeURIComponent(s) + "&issuer=YoYoRemote";
};

SecurityPanel.prototype.computeTotpCode = function (secret, counter) {
  var hex = simpleHashHex(String(secret) + ":" + String(counter));
  var num = 0;
  for (var i = 0; i < hex.length; i += 2) num = (num * 257 + parseInt(hex.slice(i, i + 2), 16)) % 1000000;
  var code = String(num);
  while (code.length < 6) code = "0" + code;
  return code;
};

SecurityPanel.prototype.verifyTotp = function (code) {
  var self = this;
  var entered = String(code || "").replace(/\s/g, "");
  if (this._api) {
    return this._api.post("/api/v1/security/totp/verify", { code: entered }).then(function (res) {
      var data = res && res.data;
      var ok = !!(res && res.ok && data && data.ok !== false && data.verified !== false);
      self.totpVerified = ok;
      if (ok) {
        self.totpEnabled = data.enabled !== undefined ? !!data.enabled : true;
        self.totpPending = !!data.pending;
        self.totpSecret = "";
        self.totpOtpAuthUri = "";
        self.totpRemainingRecoveryCodes = Number(data.remainingRecoveryCodes) || self.totpRecoveryCodes.length;
        self.totpMessage = "2FA enabled and verified.";
        if (self.totpInputEl) self.totpInputEl.value = "";
      } else {
        self.totpMessage = (data && data.error) || "Invalid verification code";
      }
      self._syncTotpUi();
      self._dispatch("auth.2fa.verify", { ok: ok });
      self._hook("onTotpVerify", [ok, entered]);
      if (ok) self.loadAuditLogs().catch(function () {});
      return {
        ok: ok,
        enabled: self.totpEnabled,
        verified: self.totpVerified,
        pending: self.totpPending,
        error: ok ? undefined : self.totpMessage,
      };
    });
  }
  var ok = false;
  if (this.totpSecret && entered.length === 6 && /^[0-9]{6}$/.test(entered)) {
    var counter = Math.floor(Date.now() / 30000);
    for (var delta = -1; delta <= 1 && !ok; delta++) {
      if (this.computeTotpCode(this.totpSecret, counter + delta) === entered) ok = true;
    }
  }
  this.totpVerified = ok;
  if (ok) {
    this.totpEnabled = true;
    this.totpPending = false;
  }
  this._syncTotpUi();
  this.logAudit(ok ? "auth.2fa.verify" : "auth.2fa.fail", { codeLength: entered.length });
  this._dispatch("auth.2fa.verify", { ok: ok });
  this._hook("onTotpVerify", [ok, entered]);
  return { ok: ok, enabled: this.totpEnabled, verified: this.totpVerified };
};

SecurityPanel.prototype.disableTotp = function (credentials) {
  var self = this;
  if (this._api) {
    var payload = {};
    if (credentials && typeof credentials === "object") {
      if (typeof credentials.password === "string" && credentials.password) payload.password = credentials.password;
      if (typeof credentials.code === "string" && credentials.code) payload.code = credentials.code;
      if (typeof credentials.totp === "string" && credentials.totp) payload.totp = credentials.totp;
      if (typeof credentials.recoveryCode === "string" && credentials.recoveryCode) payload.recoveryCode = credentials.recoveryCode;
    } else {
      var raw = String(credentials !== undefined ? credentials : (this.totpDisableInputEl ? this.totpDisableInputEl.value : "")).trim();
      if (raw) {
        payload.password = raw;
        payload.code = raw;
      }
    }
    return this._api.post("/api/v1/security/totp/disable", payload).then(function (res) {
      var data = res && res.data;
      if (res && res.ok && data && data.ok !== false) {
        self.totpEnabled = false;
        self.totpPending = false;
        self.totpVerified = false;
        self.totpSecret = "";
        self.totpOtpAuthUri = "";
        self.totpRecoveryCodes = [];
        self.totpRemainingRecoveryCodes = 0;
        self.totpMessage = "2FA disabled.";
        if (self.totpDisableInputEl) self.totpDisableInputEl.value = "";
        self._syncTotpUi();
        self._dispatch("auth.2fa.disable", { ok: true });
        self.loadAuditLogs().catch(function () {});
        return { ok: true, enabled: false, verified: false, hasSecret: false, disabled: !!data.disabled };
      }
      self.totpMessage = (data && data.error) || "Failed to disable 2FA";
      self._syncTotpUi();
      return { ok: false, status: res ? res.status : 0, error: self.totpMessage, enabled: self.totpEnabled };
    });
  }
  this.totpEnabled = false;
  this.totpPending = false;
  this.totpVerified = false;
  this.totpSecret = "";
  this.totpOtpAuthUri = "";
  this.totpRecoveryCodes = [];
  this._syncTotpUi();
  this.logAudit("auth.2fa.disable");
  return this.getTotpState();
};

SecurityPanel.prototype.getTotpState = function () {
  return {
    enabled: this.totpEnabled,
    verified: this.totpVerified,
    pending: this.totpPending,
    hasSecret: !!this.totpSecret,
  };
};

SecurityPanel.prototype._syncTotpUi = function () {
  if (this.totpStatusEl) {
    this.totpStatusEl.textContent = this.totpEnabled ? "2FA enabled" :
      ((this.totpPending || this.totpSecret) ? "2FA pending verification" : "2FA off");
    this.totpStatusEl.setAttribute("data-totp-enabled", this.totpEnabled ? "true" : "false");
    this.totpStatusEl.setAttribute("data-totp-pending", this.totpPending ? "true" : "false");
  }
  if (this.totpSecretEl) this.totpSecretEl.textContent = this.totpSecret || "";
  if (this.totpUriEl) {
    this.totpUriEl.textContent = this.totpOtpAuthUri || "";
    this.totpUriEl.style.display = this.totpOtpAuthUri ? "block" : "none";
  }
  if (this.totpRecoveryEl) {
    if (this.totpRecoveryCodes && this.totpRecoveryCodes.length) {
      this.totpRecoveryEl.textContent = "Recovery codes (save once): " + this.totpRecoveryCodes.join(", ");
      this.totpRecoveryEl.style.display = "block";
    } else {
      this.totpRecoveryEl.textContent = "";
      this.totpRecoveryEl.style.display = "none";
    }
  }
  if (this.totpMessageEl) {
    this.totpMessageEl.textContent = this.totpMessage || "";
    this.totpMessageEl.style.display = this.totpMessage ? "block" : "none";
  }
  if (this.sessionMessageEl) {
    this.sessionMessageEl.textContent = this.sessionMessage || "";
    this.sessionMessageEl.style.display = this.sessionMessage ? "block" : "none";
  }
  if (this.epochEl) {
    this.epochEl.textContent = "Epoch " + this.epoch;
    this.epochEl.setAttribute("data-epoch", String(this.epoch));
  }
  if (this.sasEl) {
    if (this.sasFingerprint && this.sasFingerprint.code) {
      this.sasEl.textContent = "SAS: " + this.sasFingerprint.code +
        (this.sasFingerprint.hex ? " (" + this.sasFingerprint.hex + ")" : "");
      this.sasEl.setAttribute("data-sas-code", this.sasFingerprint.code);
      if (this.sasFingerprint.hex) this.sasEl.setAttribute("data-sas-hex", this.sasFingerprint.hex);
    } else {
      this.sasEl.textContent = "";
      this.sasEl.removeAttribute("data-sas-code");
      this.sasEl.removeAttribute("data-sas-hex");
    }
  }
};

SecurityPanel.prototype.addIpAllowlist = function (entry) {
  var self = this;
  var value = String(entry || "").trim();
  if (!value) return this._api ? Promise.resolve({ ok: false, error: "empty IP/CIDR" }) : { ok: false, error: "empty IP/CIDR" };
  if (!isValidIpOrCidr(value)) {
    var invalid = { ok: false, error: "invalid IP/CIDR: " + value };
    if (this._api) {
      this.cidrNotice = invalid.error;
      this._renderIpList();
      return Promise.resolve(invalid);
    }
    return invalid;
  }
  if (this._api) {
    var next = this.ipAllowlist.slice();
    if (next.indexOf(value) < 0) next.push(value);
    return this._api.put("/api/v1/security/cidr", { allowlist: next }).then(function (res) {
      var data = res && res.data;
      if (res && res.ok && data && data.ok !== false) {
        self.ipAllowlist = Array.isArray(data.allowlist) ? data.allowlist.slice() : next;
        self.cidrNotice = "";
        self._renderIpList();
        self.loadAuditLogs().catch(function () {});
        return { ok: true, entry: value, allowlist: self.ipAllowlist.slice() };
      }
      if (res && res.status === 403) {
        self.cidrNotice = (data && data.error) || "Admin permission required to modify IP allowlist (403)";
        self._renderIpList();
        return { ok: false, status: 403, error: self.cidrNotice, allowlist: self.ipAllowlist.slice() };
      }
      self.cidrNotice = (data && data.error) || "Failed to update IP allowlist";
      self._renderIpList();
      return { ok: false, status: res ? res.status : 0, error: self.cidrNotice, allowlist: self.ipAllowlist.slice() };
    });
  }
  if (this.ipAllowlist.indexOf(value) < 0) this.ipAllowlist.push(value);
  this._renderIpList();
  this.logAudit("security.ip_allowlist.add", { entry: value });
  return { ok: true, entry: value, allowlist: this.ipAllowlist.slice() };
};

SecurityPanel.prototype.addIp = function (entry) { return this.addIpAllowlist(entry); };

SecurityPanel.prototype.removeIpAllowlist = function (entry) {
  var self = this;
  var value = String(entry || "").trim();
  if (this._api) {
    var next = this.ipAllowlist.filter(function (e) { return e !== value; });
    return this._api.put("/api/v1/security/cidr", { allowlist: next }).then(function (res) {
      var data = res && res.data;
      if (res && res.ok && data && data.ok !== false) {
        self.ipAllowlist = Array.isArray(data.allowlist) ? data.allowlist.slice() : next;
        self.cidrNotice = "";
        self._renderIpList();
        self.loadAuditLogs().catch(function () {});
        return { ok: true, entry: value, allowlist: self.ipAllowlist.slice() };
      }
      if (res && res.status === 403) {
        self.cidrNotice = (data && data.error) || "Admin permission required to modify IP allowlist (403)";
        self._renderIpList();
        return { ok: false, status: 403, error: self.cidrNotice, allowlist: self.ipAllowlist.slice() };
      }
      self.cidrNotice = (data && data.error) || "Failed to update IP allowlist";
      self._renderIpList();
      return { ok: false, status: res ? res.status : 0, error: self.cidrNotice, allowlist: self.ipAllowlist.slice() };
    });
  }
  var before = this.ipAllowlist.length;
  this.ipAllowlist = this.ipAllowlist.filter(function (e) { return e !== value; });
  var removed = this.ipAllowlist.length !== before;
  this._renderIpList();
  if (removed) this.logAudit("security.ip_allowlist.remove", { entry: value });
  return { ok: removed, entry: value, allowlist: this.ipAllowlist.slice() };
};

SecurityPanel.prototype.removeIp = function (entry) { return this.removeIpAllowlist(entry); };

SecurityPanel.prototype.revokeAllSessions = function () {
  var self = this;
  if (!this._api) {
    this.logAudit("sessions.revoke", { all: true });
    return { ok: true, all: true };
  }
  return this._api.post("/api/v1/sessions/revoke", { all: true }).then(function (res) {
    var data = res && res.data;
    if (res && res.ok && data && data.ok !== false) {
      self.sessionMessage = "Revoked " + (Number(data.revoked) || 0) + " session(s).";
      self._syncTotpUi();
      self._dispatch("sessions.revoke", { all: true, revoked: data.revoked });
      if (self._api.onSessionsRevoked) {
        try { self._api.onSessionsRevoked(data); } catch (e) { /* ignore */ }
      }
      return { ok: true, revoked: Number(data.revoked) || 0 };
    }
    self.sessionMessage = (data && data.error) || "Failed to revoke sessions";
    self._syncTotpUi();
    return { ok: false, status: res ? res.status : 0, error: self.sessionMessage };
  });
};

SecurityPanel.prototype.getIpAllowlist = function () { return this.ipAllowlist.slice(); };
SecurityPanel.prototype.listIpAllowlist = SecurityPanel.prototype.getIpAllowlist;

SecurityPanel.prototype.isIpAllowed = function (ip) {
  if (!this.ipAllowlist.length) return true;
  var value = String(ip || "").trim();
  if (!value) return false;
  for (var i = 0; i < this.ipAllowlist.length; i++) {
    if (ipMatchesCidr(value, this.ipAllowlist[i])) return true;
  }
  return false;
};

SecurityPanel.prototype._renderIpList = function () {
  if (this.ipNoticeEl) {
    this.ipNoticeEl.textContent = this.cidrNotice || "";
    this.ipNoticeEl.style.display = this.cidrNotice ? "block" : "none";
  }
  if (!this.ipListEl) return;
  clearEl(this.ipListEl);
  var doc = this.doc;
  var self = this;
  this.ipAllowlist.forEach(function (entry) {
    var li = doc.createElement("li");
    li.className = "v8-ip-item";
    li.setAttribute("data-ip-entry", entry);
    li.textContent = entry + " ";
    var btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "v8-ip-remove";
    btn.setAttribute("data-ip-remove", entry);
    btn.textContent = "Remove";
    btn.addEventListener("click", function () { self.removeIpAllowlist(entry); });
    li.appendChild(btn);
    self.ipListEl.appendChild(li);
  });
};

SecurityPanel.prototype.triggerRekey = function (opts) {
  var o = opts || {};
  this.epoch = Math.max(1, Math.floor(Number(o.epoch) || this.epoch + 1));
  var saltHex = o.saltHex || this._randomHex(16);
  var msg = {
    v: 1, type: "e2ee.rekey", roomId: this.roomId,
    epoch: this.epoch, saltHex: saltHex,
    hkdfInfo: o.hkdfInfo || "yoyoremote-e2ee-v8-epoch-" + this.epoch,
  };
  this._syncTotpUi();
  this._send(msg);
  this._dispatch("e2ee.rekey", msg);
  this.logAudit("session.rekey", { epoch: this.epoch });
  this._hook("onRekey", [deepClone(msg)]);
  return msg;
};

SecurityPanel.prototype.rekey = function (opts) { return this.triggerRekey(opts); };
SecurityPanel.prototype.requestRekey = function (opts) { return this.triggerRekey(opts); };
SecurityPanel.prototype.getEpoch = function () { return this.epoch; };
SecurityPanel.prototype.setEpoch = function (epoch) {
  if (typeof epoch === "number" && Number.isFinite(epoch) && epoch >= 0) {
    this.epoch = Math.floor(epoch);
    this._syncTotpUi();
  }
  return this.epoch;
};
SecurityPanel.prototype.setSasFingerprint = function (sas) {
  this.sasFingerprint = sas && sas.code ? { code: String(sas.code), hex: sas.hex ? String(sas.hex) : "" } : null;
  this._syncTotpUi();
  return this.sasFingerprint ? deepClone(this.sasFingerprint) : null;
};
SecurityPanel.prototype.getSasFingerprint = function () {
  return this.sasFingerprint ? deepClone(this.sasFingerprint) : null;
};

SecurityPanel.prototype.destroy = function () { destroyRoot(this); };

function isValidIpOrCidr(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  var parts = value.trim().split("/");
  if (parts.length > 2) return false;
  var ip = parts[0];
  var prefix = parts.length === 2 ? Number(parts[1]) : null;
  if (parts.length === 2 && (!/^\d+$/.test(parts[1]))) return false;
  if (ip.indexOf(":") >= 0) {
    if (!/^[0-9a-fA-F:]+$/.test(ip)) return false;
    if (prefix !== null && (prefix < 0 || prefix > 128)) return false;
    return true;
  }
  var octets = ip.split(".");
  if (octets.length !== 4) return false;
  for (var i = 0; i < 4; i++) {
    if (!/^\d+$/.test(octets[i])) return false;
    var n = Number(octets[i]);
    if (n < 0 || n > 255) return false;
  }
  if (prefix !== null && (prefix < 0 || prefix > 32)) return false;
  return true;
}

function ipv4ToInt(ip) {
  var parts = String(ip).split(".");
  var out = 0;
  for (var i = 0; i < 4; i++) out = (out * 256 + (Number(parts[i]) || 0)) >>> 0;
  return out >>> 0;
}

function ipMatchesCidr(ip, cidr) {
  var value = String(ip || "").trim();
  var rule = String(cidr || "").trim();
  if (!value || !rule) return false;
  if (rule.indexOf(":") >= 0) {
    return value.toLowerCase() === rule.split("/")[0].toLowerCase();
  }
  var parts = rule.split("/");
  var base = parts[0];
  var prefix = parts.length === 2 ? Number(parts[1]) : 32;
  if (value.indexOf(":") >= 0) return false;
  if (!isValidIpOrCidr(value) || !isValidIpOrCidr(rule)) return false;
  if (prefix === 0) return true;
  var mask = prefix === 32 ? 0xffffffff : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipv4ToInt(value) & mask) === (ipv4ToInt(base) & mask);
}

/* ================================================================== */
/* 7. PluginInspectorUI — Runtime Plugin Inspector & Command Runner    */
/* ================================================================== */

function normalizePluginEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  var id = String(raw.id || "").trim();
  if (!id) return null;
  var perms = Array.isArray(raw.permissions)
    ? raw.permissions.map(function (p) { return String(p); }).filter(Boolean)
    : [];
  return {
    id: id,
    name: String(raw.name || id),
    version: String(raw.version || "0.0.0"),
    state: String(raw.state || "unknown"),
    permissions: perms,
  };
}

function parsePluginCommandArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === "") return {};
  if (typeof rawArgs === "string") {
    var trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      return JSON.parse(trimmed);
    } catch (e) {
      return { raw: trimmed };
    }
  }
  return rawArgs;
}

function formatPluginValue(val) {
  if (val === undefined) return "";
  if (val === null) return "null";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch (e) {
    return String(val);
  }
}

class PluginInspectorUI {
  /**
   * @param {object} [opts]
   * @param {Document} [opts.doc]
   * @param {Element}  [opts.containerEl]
   * @param {Element}  [opts.rootEl]
   * @param {string}   [opts.roomId]
   * @param {(msg:object)=>void} [opts.send]
   * @param {object}   [opts.hooks]  send/onSend/onList/onCommandResult
   */
  constructor(opts) {
    var o = opts || {};
    this.doc = docOf(o);
    this.containerEl = o.containerEl || o.rootEl || null;
    this.hooks = o.hooks || {};
    this._sendFn = typeof o.send === "function"
      ? o.send
      : (typeof this.hooks.send === "function"
        ? this.hooks.send
        : (typeof this.hooks.onSend === "function" ? this.hooks.onSend : null));
    this.roomId = String(o.roomId || "");
    this.plugins = [];
    this.selectedPluginId = "";
    this.lastResult = null;
    this.loading = false;
    this.destroyed = false;

    this._build();
    this._render();
  }

  _hook(name) {
    var fn = this.hooks && this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  }

  _send(msg) {
    try {
      if (this._sendFn) this._sendFn(msg);
    } catch (e) { /* never throw into UI handlers */ }
    return msg;
  }

  setRoomId(roomId) {
    this.roomId = String(roomId || "");
    return this.roomId;
  }

  refresh() {
    this.loading = true;
    var msg = { v: 1, type: "plugin.list", roomId: this.roomId };
    this._send(msg);
    this._render();
    return msg;
  }

  requestList() {
    return this.refresh();
  }

  runCommand(pluginId, command, args) {
    var pid = String(pluginId || "").trim();
    var cmd = String(command || "").trim();
    if (!cmd) {
      return { ok: false, error: "command_required" };
    }
    var parsedArgs = parsePluginCommandArgs(args);
    var msg = {
      v: 1,
      type: "plugin.command",
      roomId: this.roomId,
      pluginId: pid,
      command: cmd,
      args: parsedArgs,
    };
    this._send(msg);
    return { ok: true, msg: msg };
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== "object") return false;
    if (msg.type === "plugin.list.res") {
      this.loading = false;
      var rawList = Array.isArray(msg.plugins) ? msg.plugins : [];
      var normalized = [];
      for (var i = 0; i < rawList.length; i++) {
        var entry = normalizePluginEntry(rawList[i]);
        if (entry) normalized.push(entry);
      }
      this.plugins = normalized;
      if (!this.selectedPluginId && this.plugins.length > 0) {
        this.selectedPluginId = this.plugins[0].id;
      }
      this._hook("onList")(this.getPlugins(), msg);
      this._render();
      return true;
    }
    if (msg.type === "plugin.command.res") {
      var cmdName = String(msg.command || msg.name || "");
      var pluginId = msg.pluginId != null ? String(msg.pluginId) : "";
      var errText = msg.error != null && String(msg.error).trim() ? String(msg.error).trim() : null;
      var ok = msg.ok !== false && !errText;
      var value = msg.value !== undefined ? msg.value : (msg.result !== undefined ? msg.result : undefined);
      this.lastResult = {
        ok: ok,
        pluginId: pluginId,
        command: cmdName,
        value: value,
        error: ok ? null : (errText || "command_failed"),
        results: typeof msg.results === "number" ? msg.results : undefined,
        updatedAt: Date.now(),
      };
      this._hook("onCommandResult")(Object.assign({}, this.lastResult), msg);
      this._render();
      return true;
    }
    return false;
  }

  getPlugins() {
    return this.plugins.map(function (p) {
      return {
        id: p.id,
        name: p.name,
        version: p.version,
        state: p.state,
        permissions: p.permissions.slice(),
      };
    });
  }

  getLastResult() {
    return this.lastResult ? Object.assign({}, this.lastResult) : null;
  }

  getState() {
    return {
      roomId: this.roomId,
      loading: this.loading,
      pluginCount: this.plugins.length,
      plugins: this.getPlugins(),
      selectedPluginId: this.selectedPluginId,
      lastResult: this.getLastResult(),
    };
  }

  destroy() {
    this.destroyed = true;
    if (this.containerEl) clearEl(this.containerEl);
  }

  _build() {
    var doc = this.doc;
    if (!doc || !this.containerEl) return;
    var host = this.containerEl;
    clearEl(host);
    host.setAttribute("data-v8-plugin-inspector", "1");

    var wrap = doc.createElement("div");
    wrap.className = "v8-plugin-inspector";

    var header = doc.createElement("div");
    header.className = "v8-plugin-header";

    var title = doc.createElement("span");
    title.className = "v8-plugin-title";
    title.textContent = "已加载插件";
    header.appendChild(title);

    var self = this;
    this.refreshBtn = makeBtn(doc, "刷新插件", "v8-plugin-refresh-btn", "plugin-refresh", function () {
      self.refresh();
    });
    header.appendChild(this.refreshBtn);
    wrap.appendChild(header);

    this.listEl = doc.createElement("div");
    this.listEl.className = "v8-plugin-list";
    wrap.appendChild(this.listEl);

    var form = doc.createElement("form");
    form.className = "v8-plugin-cmd-form";

    this.pluginInput = makeInput(doc, "text", "v8-plugin-cmd-plugin", {
      placeholder: "插件 ID (可选)",
      "aria-label": "插件 ID",
    });
    this.commandInput = makeInput(doc, "text", "v8-plugin-cmd-name", {
      placeholder: "命令名 (如 plugin.ping)",
      "aria-label": "插件命令",
    });
    this.argsInput = makeInput(doc, "text", "v8-plugin-cmd-args", {
      placeholder: "参数 JSON (可选，如 {\"k\":1})",
      "aria-label": "命令参数",
    });
    this.runBtn = doc.createElement("button");
    this.runBtn.type = "submit";
    this.runBtn.className = "v8-plugin-cmd-run";
    this.runBtn.setAttribute("data-action", "plugin-run-command");
    this.runBtn.textContent = "执行命令";

    form.addEventListener("submit", function (ev) {
      if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
      var pid = self.pluginInput ? self.pluginInput.value : self.selectedPluginId;
      var cmd = self.commandInput ? self.commandInput.value : "";
      var rawArgs = self.argsInput ? self.argsInput.value : "";
      var res = self.runCommand(pid, cmd, rawArgs);
      if (!res.ok && self.resultEl) {
        self.resultEl.setAttribute("data-status", "error");
        self.resultEl.className = "v8-plugin-cmd-result is-error";
        self.resultEl.textContent = "请输入要执行的插件命令";
      }
    });

    form.appendChild(this.pluginInput);
    form.appendChild(this.commandInput);
    form.appendChild(this.argsInput);
    form.appendChild(this.runBtn);
    wrap.appendChild(form);

    this.resultEl = doc.createElement("pre");
    this.resultEl.className = "v8-plugin-cmd-result";
    this.resultEl.setAttribute("data-status", "idle");
    this.resultEl.textContent = "等待执行插件命令…";
    wrap.appendChild(this.resultEl);

    host.appendChild(wrap);
  }

  _render() {
    var doc = this.doc;
    if (!doc || !this.listEl) return;
    var self = this;

    clearEl(this.listEl);
    if (this.plugins.length === 0) {
      var empty = doc.createElement("div");
      empty.className = "v8-plugin-empty";
      empty.textContent = this.loading ? "正在加载插件列表…" : "暂无已加载插件，点击「刷新插件」查询";
      this.listEl.appendChild(empty);
    } else {
      for (var i = 0; i < this.plugins.length; i++) {
        (function (p) {
          var card = doc.createElement("div");
          card.className = "v8-plugin-card";
          card.setAttribute("data-plugin-id", p.id);
          card.setAttribute("data-plugin-state", p.state);

          var head = doc.createElement("div");
          head.className = "v8-plugin-card-head";

          var nameEl = doc.createElement("span");
          nameEl.className = "v8-plugin-name";
          nameEl.textContent = p.name;
          head.appendChild(nameEl);

          var idEl = doc.createElement("span");
          idEl.className = "v8-plugin-id";
          idEl.textContent = p.id;
          head.appendChild(idEl);

          var verEl = doc.createElement("span");
          verEl.className = "v8-plugin-version";
          verEl.textContent = "v" + p.version;
          head.appendChild(verEl);

          var stateEl = doc.createElement("span");
          stateEl.className = "v8-plugin-state is-" + p.state;
          stateEl.textContent = p.state;
          head.appendChild(stateEl);

          card.appendChild(head);

          var permsEl = doc.createElement("div");
          permsEl.className = "v8-plugin-perms";
          if (p.permissions.length > 0) {
            for (var j = 0; j < p.permissions.length; j++) {
              var chip = doc.createElement("span");
              chip.className = "v8-plugin-perm";
              chip.textContent = p.permissions[j];
              permsEl.appendChild(chip);
            }
          } else {
            var none = doc.createElement("span");
            none.className = "v8-plugin-perm is-empty";
            none.textContent = "无特殊权限";
            permsEl.appendChild(none);
          }
          card.appendChild(permsEl);

          var selectBtn = makeBtn(doc, "选中", "v8-plugin-select-btn", "plugin-select", function () {
            self.selectedPluginId = p.id;
            if (self.pluginInput) self.pluginInput.value = p.id;
          });
          selectBtn.setAttribute("data-plugin-id", p.id);
          card.appendChild(selectBtn);

          self.listEl.appendChild(card);
        })(this.plugins[i]);
      }
    }

    if (this.pluginInput && !this.pluginInput.value && this.selectedPluginId) {
      this.pluginInput.value = this.selectedPluginId;
    }

    if (this.resultEl) {
      if (!this.lastResult) {
        this.resultEl.setAttribute("data-status", "idle");
        this.resultEl.className = "v8-plugin-cmd-result";
        this.resultEl.textContent = "等待执行插件命令…";
      } else if (this.lastResult.ok) {
        this.resultEl.setAttribute("data-status", "ok");
        this.resultEl.className = "v8-plugin-cmd-result is-ok";
        var headerLine = "[OK] " + (this.lastResult.command || "command")
          + (this.lastResult.pluginId ? " (" + this.lastResult.pluginId + ")" : "");
        var body = this.lastResult.value !== undefined ? "\n" + formatPluginValue(this.lastResult.value) : "";
        this.resultEl.textContent = headerLine + body;
      } else {
        this.resultEl.setAttribute("data-status", "error");
        this.resultEl.className = "v8-plugin-cmd-result is-error";
        this.resultEl.textContent = "[ERROR] " + (this.lastResult.command || "command")
          + ": " + (this.lastResult.error || "command_failed");
      }
    }
  }
}

/* ================================================================== */
/* Combined ProControlsV8                                              */
/* ================================================================== */

/**
 * Combined facade. Sub-panels are exposed as properties (each fully usable
 * standalone), and every operation is also reachable through shortcut
 * methods so hosts can drive the whole toolkit from one object.
 */
function ProControlsV8(opts) {
  var o = opts || {};
  var self = basePanel(o, docOf(o));
  Object.setPrototypeOf(self, ProControlsV8.prototype);
  var root = mountRoot(self, o, "v8-pro-controls", "data-v8-pro-controls");
  var subOpts = Object.assign({}, o, { rootEl: root || o.rootEl });
  self.mouseModes = new MouseModeSwitcher(subOpts);
  self.hardwareCursor = new HardwareCursorOverlay(subOpts);
  self.cursorOverlay = self.hardwareCursor;
  self.audioMixer = new AudioMixer(subOpts);
  self.processManager = new ProcessManager(subOpts);
  self.hotkeyRemapper = new HotkeyRemapper(subOpts);
  self.securityPanel = new SecurityPanel(subOpts);
  /* Shortcuts */
  self.setMouseMode = function (mode, mopts) { return self.mouseModes.setMode(mode, mopts); };
  self.getMouseMode = function () { return self.mouseModes.getMode(); };
  self.setSensitivity = function (v) { return self.mouseModes.setSensitivity(v); };
  self.applyCursorShape = function (shape) { return self.hardwareCursor.applyShape(shape); };
  self.setCursorPosition = function (x, y) { return self.hardwareCursor.setPosition(x, y); };
  self.setMicEnabled = function (v) { return self.audioMixer.setMicEnabled(v); };
  self.setMasterVolume = function (v) { return self.audioMixer.setMasterGain(v); };
  self.setMicVolume = function (v) { return self.audioMixer.setMicGain(v); };
  self.setProcesses = function (list) { return self.processManager.setProcesses(list); };
  self.killProcess = function (pid, ko) { return self.processManager.killProcess(pid, ko); };
  self.rebindHotkey = function (action, combo) { return self.hotkeyRemapper.rebind(action, combo); };
  self.setupTotp = function () { return self.securityPanel.setupTotp(); };
  self.verifyTotp = function (code) { return self.securityPanel.verifyTotp(code); };
  self.disableTotp = function (cred) { return self.securityPanel.disableTotp(cred); };
  self.addIpAllowlist = function (v) { return self.securityPanel.addIpAllowlist(v); };
  self.triggerRekey = function (ro) { return self.securityPanel.triggerRekey(ro); };
  self.exportAudit = function (format) { return self.securityPanel.exportAudit(format); };
  self.revokeAllSessions = function () { return self.securityPanel.revokeAllSessions(); };
  self.destroy = function () {
    self.destroyed = true;
    [self.mouseModes, self.hardwareCursor, self.audioMixer,
     self.processManager, self.hotkeyRemapper, self.securityPanel].forEach(function (panel) {
      if (panel && typeof panel.destroy === "function") { try { panel.destroy(); } catch (e) { /* ignore */ } }
    });
    destroyRoot(self);
  };
  return self;
}

ProControlsV8.MouseModeSwitcher = MouseModeSwitcher;
ProControlsV8.HardwareCursorOverlay = HardwareCursorOverlay;
ProControlsV8.AudioMixer = AudioMixer;
ProControlsV8.ProcessManager = ProcessManager;
ProControlsV8.HotkeyRemapper = HotkeyRemapper;
ProControlsV8.SecurityPanel = SecurityPanel;
ProControlsV8.PluginInspectorUI = PluginInspectorUI;
ProControlsV8.MOUSE_MODES = V8_MOUSE_MODES;
ProControlsV8.MOUSE_MODE_LABELS = MOUSE_MODE_LABELS;
ProControlsV8.DEFAULT_HOTKEYS = DEFAULT_HOTKEYS;
ProControlsV8.HOTKEY_STORAGE_KEY = HOTKEY_STORAGE_KEY;
ProControlsV8.create = function (opts) { return ProControlsV8(opts); };

function createProControlsV8(opts) { return ProControlsV8(opts); }

var _proControlsApi = {
  ProControlsV8: ProControlsV8,
  MouseModeSwitcher: MouseModeSwitcher,
  HardwareCursorOverlay: HardwareCursorOverlay,
  AudioMixer: AudioMixer,
  ProcessManager: ProcessManager,
  HotkeyRemapper: HotkeyRemapper,
  SecurityPanel: SecurityPanel,
  PluginInspectorUI: PluginInspectorUI,
  MOUSE_MODES: V8_MOUSE_MODES,
  MOUSE_MODE_LABELS: MOUSE_MODE_LABELS,
  DEFAULT_HOTKEYS: DEFAULT_HOTKEYS,
  HOTKEY_ACTION_LABELS: HOTKEY_ACTION_LABELS,
  HOTKEY_STORAGE_KEY: HOTKEY_STORAGE_KEY,
  CURSOR_SYSTEM_NAMES: CURSOR_SYSTEM_NAMES,
  formatHotkeyFromEvent: formatHotkeyFromEvent,
  isValidIpOrCidr: isValidIpOrCidr,
  ipMatchesCidr: ipMatchesCidr,
  createProControlsV8: createProControlsV8,
};

try {
  var _root = rootObj();
  _root.YoYoProControlsV8 = ProControlsV8;
  _root.YoYoProV8 = _proControlsApi;
  _root.PluginInspectorUI = PluginInspectorUI;
} catch (e) { /* non-browser host — ES exports above are the surface */ }



export { ProControlsV8, MouseModeSwitcher, HardwareCursorOverlay, AudioMixer, ProcessManager, HotkeyRemapper, SecurityPanel, PluginInspectorUI, V8_MOUSE_MODES, MOUSE_MODE_LABELS, CURSOR_SYSTEM_NAMES, DEFAULT_HOTKEYS, HOTKEY_ACTION_LABELS, HOTKEY_STORAGE_KEY, formatHotkeyFromEvent, isValidIpOrCidr, ipMatchesCidr, createProControlsV8 };
export default _proControlsApi;
