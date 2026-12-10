/* YoYoRemote controller — v8 Dynamic Anti-Leak Watermark + Triple-Scale
 * Viewport Zoom/Pan + Mini-Window PiP
 *
 * Zero-build ES module (no bundler). Exposes:
 *   - WatermarkOverlay        non-interactive (pointer-events:none) tiled
 *                             diagonal anti-leak watermark; configurable text,
 *                             opacity, angle, density, color. Consumes the
 *                             `security.watermark.config` control message
 *                             ({text, opacity, density, rotateDeg}) and can
 *                             re-stamp a live HH:MM:SS clock suffix.
 *   - ViewportPipController   Triple-Scale Viewport Zoom/Pan (fit / 100% /
 *                             custom 50%..400% + pan drag + coordinate
 *                             mapping) + Mini-Window PiP toggle.
 *   - window.YoYoViewportV8
 *
 * Wire shape mirrors packages/protocol/src/v8-types.ts:
 *   { v:1, type:"security.watermark.config", roomId, enabled, text?, opacity?, density?, rotateDeg? }
 *
 * Watermark text is rendered via textContent only (never innerHTML) and the
 * overlay never intercepts pointer input. All DOM mount points are optional:
 * missing elements degrade to state-only components that never throw.
 */

/* ------------------------------------------------------------------ */
/* Constants & pure helpers                                           */
/* ------------------------------------------------------------------ */

export const WATERMARK_DEFAULTS = Object.freeze({
  text: "YoYoRemote",
  opacity: 0.12,
  density: 0.5,
  rotateDeg: -24,
  color: "#ffffff",
});

export const WATERMARK_LIMITS = Object.freeze({
  opacity: { min: 0.02, max: 0.6, fallback: 0.12 },
  density: { min: 0, max: 1, fallback: 0.5 },
  rotateDeg: { min: -180, max: 180, fallback: -24 },
});

export const ZOOM_LIMITS = Object.freeze({
  minPct: 50,
  maxPct: 400,
  // Fit scale is viewport-dependent and computed at runtime; the absolute
  // ceiling for a custom zoom is 4x the natural (100%) size.
  maxScale: 4,
});

export const VIEWPORT_MODES = ["fit", "actual", "custom"];

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Format epoch ms as HH:MM:SS (local time) for the live watermark stamp. */
export function formatClock(timestamp) {
  const d = new Date(Number(timestamp));
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Normalize a security.watermark.config payload (or any partial config)
 * into a complete, clamped config. Null/invalid input yields defaults
 * with enabled=false only when explicitly disabled upstream.
 */
export function normalizeWatermarkConfig(raw) {
  const cfg = isPlainObject(raw) ? raw : {};
  const angleSource = cfg.rotateDeg !== undefined ? cfg.rotateDeg : cfg.angleDeg !== undefined ? cfg.angleDeg : cfg.rotationDeg;
  return {
    enabled: cfg.enabled !== false,
    text: typeof cfg.text === "string" && cfg.text ? cfg.text.slice(0, 128) : WATERMARK_DEFAULTS.text,
    opacity: clampNumber(cfg.opacity, WATERMARK_LIMITS.opacity.min, WATERMARK_LIMITS.opacity.max, WATERMARK_DEFAULTS.opacity),
    density: clampNumber(cfg.density, WATERMARK_LIMITS.density.min, WATERMARK_LIMITS.density.max, WATERMARK_DEFAULTS.density),
    rotateDeg: clampNumber(angleSource, WATERMARK_LIMITS.rotateDeg.min, WATERMARK_LIMITS.rotateDeg.max, WATERMARK_DEFAULTS.rotateDeg),
    color: typeof cfg.color === "string" && cfg.color ? cfg.color : WATERMARK_DEFAULTS.color,
    roomId: typeof cfg.roomId === "string" ? cfg.roomId : "",
  };
}

/**
 * Tile spacing (px) derived from density: density 0 -> sparse 360px grid,
 * density 1 -> dense 140px grid. Text repeats diagonally at rotateDeg.
 */
export function watermarkTileSize(density) {
  const d = clampNumber(density, 0, 1, WATERMARK_DEFAULTS.density);
  return Math.round(360 - 220 * d);
}

/** Number of repeated labels needed to cover a w×h surface at this density. */
export function watermarkTileCount(width, height, density) {
  const tile = watermarkTileSize(density);
  const cols = Math.max(1, Math.ceil(Math.max(0, Number(width) || 0) / tile) + 1);
  const rows = Math.max(1, Math.ceil(Math.max(0, Number(height) || 0) / tile) + 1);
  return { cols, rows, total: cols * rows, tile };
}

/* ------------------------------------------------------------------ */
/* DOM helpers                                                        */
/* ------------------------------------------------------------------ */

function resolveDoc(opts) {
  if (opts && opts.doc) return opts.doc;
  if (typeof document !== "undefined") return document;
  return null;
}

function elOf(doc, tag, className, text) {
  if (!doc || typeof doc.createElement !== "function") return null;
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

function on(el, ev, fn) {
  if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
}

function clearChildren(el) {
  if (!el) return;
  if (typeof el.removeChild === "function") {
    while (el.firstChild) el.removeChild(el.firstChild);
    return;
  }
  el.textContent = "";
}

function setAttr(el, name, value) {
  if (el && typeof el.setAttribute === "function") el.setAttribute(name, String(value));
}

function setStyle(el, prop, value) {
  if (!el || !el.style) return;
  try {
    el.style[prop] = value;
  } catch {
    /* cosmetic only */
  }
}

/* ================================================================== */
/* WatermarkOverlay — tiled diagonal anti-leak overlay                */
/* ================================================================== */

export class WatermarkOverlay {
  /**
   * @param {object} [opts]
   * @param {Document} [opts.doc]
   * @param {Element}  [opts.containerEl]   surface the overlay covers (optional)
   * @param {object}   [opts.config]        initial watermark config (security.watermark.config shape)
   * @param {object}   [opts.hooks]         onConfig/onToggle
   * @param {boolean}  [opts.liveClock]     append a live HH:MM:SS stamp to the text
   * @param {() => number} [opts.now]       clock injection for tests
   * @param {object}   [opts.timers]        timer injection for tests
   * @param {number}   [opts.width]         assumed surface width for tile math when unmounted
   * @param {number}   [opts.height]        assumed surface height for tile math when unmounted
   */
  constructor(opts = {}) {
    this.doc = resolveDoc(opts);
    this.containerEl = opts.containerEl || null;
    this.hooks = opts.hooks || {};
    this.liveClock = opts.liveClock === true;
    this._now = typeof opts.now === "function" ? opts.now : () => Date.now();
    const timers = opts.timers || {};
    this._setInterval = typeof timers.setInterval === "function"
      ? timers.setInterval
      : (typeof setInterval !== "undefined" ? setInterval : null);
    this._clearInterval = typeof timers.clearInterval === "function"
      ? timers.clearInterval
      : (typeof clearInterval !== "undefined" ? clearInterval : null);
    this._surface = {
      width: Number(opts.width) > 0 ? Number(opts.width) : 960,
      height: Number(opts.height) > 0 ? Number(opts.height) : 540,
    };

    this.config = normalizeWatermarkConfig(opts.config || {});
    if (typeof opts.enabled === "boolean") this.config.enabled = opts.enabled;
    this._timer = null;
    this._build();
    this._render();
    if (this.liveClock) this._startClock();
  }

  _hook(name) {
    const fn = this.hooks[name];
    return typeof fn === "function" ? fn : () => {};
  }

  /** Full config with defaults applied (defensive copy). */
  getConfig() {
    return { ...this.config };
  }

  /** Text actually stamped per tile (includes live clock when enabled). */
  getDisplayText() {
    if (!this.liveClock) return this.config.text;
    const stamp = formatClock(this._now());
    return stamp ? `${this.config.text} · ${stamp}` : this.config.text;
  }

  isEnabled() {
    return this.config.enabled === true;
  }

  /**
   * Merge a partial config (security.watermark.config payload). When
   * `enabled` is omitted the current on/off state is preserved — a bare
   * text/opacity update must not silently hide a live watermark.
   */
  applyConfig(partial) {
    if (!isPlainObject(partial)) return this.getConfig();
    const wasEnabled = this.config.enabled;
    const next = normalizeWatermarkConfig({ ...this.config, ...partial, enabled: partial.enabled !== undefined ? partial.enabled : wasEnabled });
    this.config = next;
    this._hook("onConfig")({ ...next });
    this._render();
    return this.getConfig();
  }

  /** Alias: apply an inbound control message. */
  handleMessage(msg) {
    if (!isPlainObject(msg) || msg.type !== "security.watermark.config") return false;
    this.applyConfig(msg);
    return true;
  }

  setEnabled(enabled) {
    this.config.enabled = enabled === true;
    this._hook("onToggle")(this.config.enabled);
    this._render();
    return this.config.enabled;
  }

  toggle() {
    return this.setEnabled(!this.config.enabled);
  }

  setOpacity(opacity) {
    return this.applyConfig({ opacity }).opacity;
  }

  setText(text) {
    return this.applyConfig({ text }).text;
  }

  setDensity(density) {
    return this.applyConfig({ density }).density;
  }

  setAngle(rotateDeg) {
    return this.applyConfig({ rotateDeg }).rotateDeg;
  }

  /** Tile grid for the current surface/density (also used by tests). */
  getTileLayout(width = this._surface.width, height = this._surface.height) {
    return watermarkTileCount(width, height, this.config.density);
  }

  setSurfaceSize(width, height) {
    if (Number(width) > 0) this._surface.width = Number(width);
    if (Number(height) > 0) this._surface.height = Number(height);
    this._render();
    return { ...this._surface };
  }

  _startClock() {
    this._stopClock();
    if (!this._setInterval) return;
    this._timer = this._setInterval(() => this._render(), 1000);
  }

  _stopClock() {
    if (this._timer != null && this._clearInterval) {
      try {
        this._clearInterval(this._timer);
      } catch {
        /* ignore */
      }
    }
    this._timer = null;
  }

  dispose() {
    this._stopClock();
  }

  /* ---------------- DOM ---------------- */

  _build() {
    const doc = this.doc;
    if (!doc || !this.containerEl) return;
    // Ensure the host clips the rotated tile layer.
    setStyle(this.containerEl, "position", this.containerEl.style && this.containerEl.style.position ? this.containerEl.style.position : "relative");
    setStyle(this.containerEl, "overflow", "hidden");

    this.overlayEl = elOf(doc, "div", "yoyo-watermark-overlay");
    if (!this.overlayEl) return;
    setAttr(this.overlayEl, "aria-hidden", "true");
    // Core invariant: the overlay must never capture input.
    setStyle(this.overlayEl, "pointerEvents", "none");
    setStyle(this.overlayEl, "position", "absolute");
    setStyle(this.overlayEl, "inset", "0");
    setStyle(this.overlayEl, "overflow", "hidden");
    setStyle(this.overlayEl, "userSelect", "none");
    this.containerEl.appendChild(this.overlayEl);
  }

  _render() {
    if (!this.overlayEl) return;
    const cfg = this.config;
    setAttr(this.overlayEl, "data-enabled", cfg.enabled ? "true" : "false");
    setAttr(this.overlayEl, "data-opacity", cfg.opacity);
    setAttr(this.overlayEl, "data-density", cfg.density);
    setAttr(this.overlayEl, "data-rotate-deg", cfg.rotateDeg);
    setAttr(this.overlayEl, "data-room-id", cfg.roomId);
    setStyle(this.overlayEl, "opacity", String(cfg.opacity));
    this.overlayEl.hidden = !cfg.enabled;
    clearChildren(this.overlayEl);
    if (!cfg.enabled) return;

    const doc = this.doc;
    const layout = this.getTileLayout();
    const text = this.getDisplayText();
    const layer = elOf(doc, "div", "yoyo-watermark-layer");
    if (!layer) return;
    setStyle(layer, "position", "absolute");
    setStyle(layer, "inset", "-50%");
    setStyle(layer, "transform", `rotate(${cfg.rotateDeg}deg)`);
    setStyle(layer, "display", "grid");
    setStyle(layer, "gridTemplateColumns", `repeat(${layout.cols}, ${layout.tile}px)`);
    setStyle(layer, "gridAutoRows", `${layout.tile}px`);
    setStyle(layer, "pointerEvents", "none");

    for (let i = 0; i < layout.total; i += 1) {
      const tile = elOf(doc, "div", "yoyo-watermark-tile", text);
      if (!tile) continue;
      setStyle(tile, "display", "flex");
      setStyle(tile, "alignItems", "center");
      setStyle(tile, "justifyContent", "center");
      setStyle(tile, "pointerEvents", "none");
      setStyle(tile, "color", cfg.color);
      setStyle(tile, "fontSize", "14px");
      setStyle(tile, "whiteSpace", "nowrap");
      setStyle(tile, "overflow", "hidden");
      layer.appendChild(tile);
    }
    this.overlayEl.appendChild(layer);
  }
}

/* ================================================================== */
/* ViewportPipController — triple-scale zoom/pan + PiP mini-window    */
/* ================================================================== */

export class ViewportPipController {
  /**
   * @param {object} [opts]
   * @param {Document} [opts.doc]
   * @param {Element}  [opts.containerEl]  viewport surface (optional)
   * @param {Element}  [opts.contentEl]    element transformed by zoom/pan (defaults to containerEl)
   * @param {object}   [opts.hooks]        onZoomChange/onPan/onPipToggle/onModeChange
   * @param {() => number} [opts.now]
   * @param {object}   [opts.size]         {width,height} natural content size for fit math
   */
  constructor(opts = {}) {
    this.doc = resolveDoc(opts);
    this.containerEl = opts.containerEl || null;
    this.contentEl = opts.contentEl || opts.containerEl || null;
    this.hooks = opts.hooks || {};
    this._now = typeof opts.now === "function" ? opts.now : () => Date.now();

    this.mode = "fit"; // fit | actual | custom
    this.customPct = 100;
    this.naturalSize = {
      width: isPlainObject(opts.size) && Number(opts.size.width) > 0 ? Number(opts.size.width) : 1920,
      height: isPlainObject(opts.size) && Number(opts.size.height) > 0 ? Number(opts.size.height) : 1080,
    };
    this.viewportSize = { width: this.naturalSize.width, height: this.naturalSize.height };
    this.offsetX = 0;
    this.offsetY = 0;
    this.scale = 1;
    this.panning = false;
    this.pipActive = false;
    this.pipOpacity = 1;
    this.pipPinned = false;
    this._drag = null;
    this._pipWindow = null;
    this._prePipPosition = "";

    this._recomputeScale();
    this._build();
    this._applyTransform();
  }

  _hook(name) {
    const fn = this.hooks[name];
    return typeof fn === "function" ? fn : () => {};
  }

  /* ---------------- triple-scale zoom ---------------- */

  /** Scale that fits natural content into the viewport (never above 1x per axis-matched fit is allowed >1 when source is smaller). */
  fitScale() {
    const vw = this.viewportSize.width || this.naturalSize.width;
    const vh = this.viewportSize.height || this.naturalSize.height;
    const sx = vw / (this.naturalSize.width || vw);
    const sy = vh / (this.naturalSize.height || vh);
    const fit = Math.min(sx, sy);
    return round4(Number.isFinite(fit) && fit > 0 ? fit : 1);
  }

  _recomputeScale() {
    if (this.mode === "fit") this.scale = this.fitScale();
    else if (this.mode === "actual") this.scale = 1;
    else this.scale = round4(clampNumber(this.customPct, ZOOM_LIMITS.minPct, ZOOM_LIMITS.maxPct, 100) / 100);
    return this.scale;
  }

  setViewportSize(width, height) {
    if (Number(width) > 0) this.viewportSize.width = Number(width);
    if (Number(height) > 0) this.viewportSize.height = Number(height);
    if (this.mode === "fit") this._recomputeScale();
    this._clampOffsets();
    this._applyTransform();
    this._syncControls();
    this._hook("onZoomChange")(this.getState());
    return this.getState();
  }

  setNaturalSize(width, height) {
    if (Number(width) > 0) this.naturalSize.width = Number(width);
    if (Number(height) > 0) this.naturalSize.height = Number(height);
    if (this.mode === "fit") this._recomputeScale();
    this._clampOffsets();
    this._applyTransform();
    this._syncControls();
    this._hook("onZoomChange")(this.getState());
    return this.getState();
  }

  setMode(mode) {
    const next = VIEWPORT_MODES.includes(mode) ? mode : "fit";
    this.mode = next;
    this._recomputeScale();
    if (next === "fit") {
      this.offsetX = 0;
      this.offsetY = 0;
    }
    this._clampOffsets();
    this._applyTransform();
    this._syncControls();
    this._hook("onModeChange")(this.mode);
    this._hook("onZoomChange")(this.getState());
    return this.mode;
  }

  getMode() {
    return this.mode;
  }

  /** Fit preset (whole remote screen visible). */
  fit() {
    return this.setMode("fit");
  }

  /** 100% preset: 1 remote pixel == 1 viewport pixel (before CSS scaling). */
  actualSize() {
    return this.setMode("actual");
  }

  /** Custom zoom, 50%..400% of natural size. Switches mode to custom. */
  setZoomPct(pct) {
    const clamped = clampNumber(pct, ZOOM_LIMITS.minPct, ZOOM_LIMITS.maxPct, 100);
    this.customPct = Math.round(clamped);
    this.mode = "custom";
    this._recomputeScale();
    this._clampOffsets();
    this._applyTransform();
    this._syncControls();
    this._hook("onZoomChange")(this.getState());
    return this.customPct;
  }

  /** Wheel-style zoom step around the current scale (clamped 50%..400%). */
  zoomBy(factor) {
    const f = Number(factor);
    if (!Number.isFinite(f) || f <= 0) return this.getZoomPct();
    const currentPct = this.getZoomPct();
    return this.setZoomPct(currentPct * f);
  }

  zoomIn() {
    return this.zoomBy(1.25);
  }

  zoomOut() {
    return this.zoomBy(0.8);
  }

  reset() {
    this.customPct = 100;
    this.offsetX = 0;
    this.offsetY = 0;
    return this.setMode("fit");
  }

  /** Effective zoom as a percentage of natural size (fit may be fractional). */
  getZoomPct() {
    return Math.round(this.scale * 10000) / 100;
  }

  getScale() {
    return this.scale;
  }

  /* ---------------- pan + coordinate mapping ---------------- */

  panBy(dx, dy) {
    const ddx = Number(dx) || 0;
    const ddy = Number(dy) || 0;
    this.offsetX += ddx;
    this.offsetY += ddy;
    this._clampOffsets();
    this._applyTransform();
    this._hook("onPan")(this.offsetX, this.offsetY);
    return { x: this.offsetX, y: this.offsetY };
  }

  panTo(x, y) {
    this.offsetX = Number(x) || 0;
    this.offsetY = Number(y) || 0;
    this._clampOffsets();
    this._applyTransform();
    this._hook("onPan")(this.offsetX, this.offsetY);
    return { x: this.offsetX, y: this.offsetY };
  }

  getOffset() {
    return { x: this.offsetX, y: this.offsetY };
  }

  _clampOffsets() {
    // Content is centered; offsets are clamped so the content center can
    // travel at most half its rendered size away from the viewport center.
    const renderedW = this.naturalSize.width * this.scale;
    const renderedH = this.naturalSize.height * this.scale;
    const maxX = Math.max(0, renderedW / 2);
    const maxY = Math.max(0, renderedH / 2);
    this.offsetX = Math.min(maxX, Math.max(-maxX, this.offsetX || 0));
    this.offsetY = Math.min(maxY, Math.max(-maxY, this.offsetY || 0));
  }

  /**
   * Map a viewport point (relative to the viewport center, px) to remote
   * natural coordinates. This is what input forwarding must use so clicks
   * stay accurate at any zoom/pan — never raw CSS pixels.
   */
  viewportToRemote(x, y) {
    const px = Number(x) || 0;
    const py = Number(y) || 0;
    const scale = this.scale || 1;
    return {
      x: round4(this.naturalSize.width / 2 + (px - this.offsetX) / scale),
      y: round4(this.naturalSize.height / 2 + (py - this.offsetY) / scale),
    };
  }

  /** Inverse of viewportToRemote (remote -> viewport-center-relative px). */
  remoteToViewport(x, y) {
    const scale = this.scale || 1;
    const rx = Number(x) || 0;
    const ry = Number(y) || 0;
    return {
      x: round4((rx - this.naturalSize.width / 2) * scale + this.offsetX),
      y: round4((ry - this.naturalSize.height / 2) * scale + this.offsetY),
    };
  }

  /** Normalized 0..1 remote coordinates for input events. */
  viewportToNormalized(x, y) {
    const remote = this.viewportToRemote(x, y);
    return {
      x: round4(remote.x / (this.naturalSize.width || 1)),
      y: round4(remote.y / (this.naturalSize.height || 1)),
    };
  }

  /* ---------------- drag pan (pointer events) ---------------- */

  beginPan(clientX, clientY) {
    this.panning = true;
    this._drag = { startX: Number(clientX) || 0, startY: Number(clientY) || 0, offsetX: this.offsetX, offsetY: this.offsetY };
    if (this.containerEl) setAttr(this.containerEl, "data-panning", "true");
    return true;
  }

  movePan(clientX, clientY) {
    if (!this.panning || !this._drag) return this.getOffset();
    const dx = (Number(clientX) || 0) - this._drag.startX;
    const dy = (Number(clientY) || 0) - this._drag.startY;
    this.offsetX = this._drag.offsetX + dx;
    this.offsetY = this._drag.offsetY + dy;
    this._clampOffsets();
    this._applyTransform();
    return this.getOffset();
  }

  endPan() {
    this.panning = false;
    this._drag = null;
    if (this.containerEl) setAttr(this.containerEl, "data-panning", "false");
    this._hook("onPan")(this.offsetX, this.offsetY);
    return this.getOffset();
  }

  /* ---------------- PiP mini-window ---------------- */

  /**
   * Toggle the mini-window. When Document PiP is unavailable (happy-dom,
   * Firefox, Safari) the controller falls back to an in-page floating tile
   * state — same API, no throw. Returns {ok, active, pip}.
   */
  togglePip() {
    return this.pipActive ? this.exitPip() : this.enterPip();
  }

  enterPip() {
    if (this.pipActive) return { ok: true, active: true, pip: this.pipActive };
    let pipWindow = null;
    const dpip = this._documentPictureInPicture();
    if (dpip && typeof dpip.requestWindow === "function") {
      try {
        const result = dpip.requestWindow();
        if (result && typeof result.then === "function") {
          return result.then(
            (win) => this._onPipEntered(win),
            () => this._enterFallbackPip(),
          );
        }
        pipWindow = result || null;
      } catch {
        pipWindow = null;
      }
    }
    return this._onPipEntered(pipWindow, !dpip);
  }

  exitPip() {
    if (!this.pipActive) return { ok: true, active: false, pip: false };
    const win = this._pipWindow;
    this.pipActive = false;
    this._pipWindow = null;
    try {
      if (win && typeof win.close === "function") win.close();
    } catch {
      /* ignore */
    }
    if (this.containerEl) {
      setAttr(this.containerEl, "data-pip", "false");
      setStyle(this.containerEl, "position", this._prePipPosition || "");
      setStyle(this.containerEl, "opacity", "");
    }
    this._hook("onPipToggle")(false);
    return { ok: true, active: false, pip: false };
  }

  _documentPictureInPicture() {
    try {
      const view = this.doc && this.doc.defaultView;
      if (view && view.documentPictureInPicture) return view.documentPictureInPicture;
    } catch {
      /* ignore */
    }
    if (typeof document !== "undefined" && document && document.documentPictureInPicture) {
      return document.documentPictureInPicture;
    }
    return null;
  }

  _enterFallbackPip() {
    return this._onPipEntered(null, true);
  }

  _onPipEntered(win, fallback = false) {
    this.pipActive = true;
    this._pipWindow = win || null;
    if (this.containerEl) {
      setAttr(this.containerEl, "data-pip", "true");
      setAttr(this.containerEl, "data-pip-mode", fallback ? "fallback-tile" : "document-pip");
      if (fallback) {
        this._prePipPosition = this.containerEl.style ? this.containerEl.style.position : "";
        setStyle(this.containerEl, "position", "fixed");
        setStyle(this.containerEl, "opacity", String(this.pipOpacity));
      }
    }
    this._syncControls();
    this._hook("onPipToggle")(true);
    return { ok: true, active: true, pip: true, fallback: fallback === true || !win };
  }

  setPipOpacity(opacity) {
    this.pipOpacity = round4(clampNumber(opacity, 0.3, 1, 1));
    if (this.pipActive && this.pipOpacity < 1 && this.containerEl) {
      setStyle(this.containerEl, "opacity", String(this.pipOpacity));
    }
    if (this.pipOpacityEl) this.pipOpacityEl.value = String(Math.round(this.pipOpacity * 100));
    return this.pipOpacity;
  }

  setPipPinned(pinned) {
    this.pipPinned = pinned === true;
    if (this.containerEl) setAttr(this.containerEl, "data-pip-pinned", this.pipPinned ? "true" : "false");
    if (this.pipPinEl) {
      this.pipPinEl.checked = this.pipPinned;
      setAttr(this.pipPinEl, "aria-pressed", this.pipPinned ? "true" : "false");
    }
    return this.pipPinned;
  }

  isPipActive() {
    return this.pipActive;
  }

  /* ---------------- state / DOM ---------------- */

  getState() {
    return {
      mode: this.mode,
      scale: this.scale,
      zoomPct: this.getZoomPct(),
      customPct: this.customPct,
      offsetX: this.offsetX,
      offsetY: this.offsetY,
      panning: this.panning,
      pipActive: this.pipActive,
      pipOpacity: this.pipOpacity,
      pipPinned: this.pipPinned,
      naturalSize: { ...this.naturalSize },
      viewportSize: { ...this.viewportSize },
    };
  }

  _build() {
    const doc = this.doc;
    if (!doc || !this.containerEl) return;
    setAttr(this.containerEl, "data-viewport", "1");

    const toolbar = elOf(doc, "div", "viewport-toolbar");
    if (toolbar) {
      this.fitBtnEl = elOf(doc, "button", "viewport-fit", "Fit");
      if (this.fitBtnEl) {
        this.fitBtnEl.type = "button";
        setAttr(this.fitBtnEl, "data-viewport-mode", "fit");
        on(this.fitBtnEl, "click", () => this.fit());
        toolbar.appendChild(this.fitBtnEl);
      }
      this.actualBtnEl = elOf(doc, "button", "viewport-actual", "100%");
      if (this.actualBtnEl) {
        this.actualBtnEl.type = "button";
        setAttr(this.actualBtnEl, "data-viewport-mode", "actual");
        on(this.actualBtnEl, "click", () => this.actualSize());
        toolbar.appendChild(this.actualBtnEl);
      }

      this.customZoomEl = elOf(doc, "input", "viewport-custom-zoom");
      if (this.customZoomEl) {
        this.customZoomEl.type = "range";
        this.customZoomEl.min = String(ZOOM_LIMITS.minPct);
        this.customZoomEl.max = String(ZOOM_LIMITS.maxPct);
        this.customZoomEl.value = String(this.customPct);
        this.customZoomEl.setAttribute("aria-label", "Custom zoom percent");
        on(this.customZoomEl, "input", () => this.setZoomPct(Number(this.customZoomEl.value)));
        on(this.customZoomEl, "change", () => this.setZoomPct(Number(this.customZoomEl.value)));
        toolbar.appendChild(this.customZoomEl);
      }
      this.zoomReadoutEl = elOf(doc, "span", "viewport-zoom-readout", "");
      if (this.zoomReadoutEl) toolbar.appendChild(this.zoomReadoutEl);

      this.pipToggleEl = elOf(doc, "button", "viewport-pip-toggle", "PiP");
      if (this.pipToggleEl) {
        this.pipToggleEl.type = "button";
        setAttr(this.pipToggleEl, "aria-pressed", "false");
        on(this.pipToggleEl, "click", () => this.togglePip());
        toolbar.appendChild(this.pipToggleEl);
      }
      this.pipPinEl = elOf(doc, "input", "viewport-pip-pin");
      if (this.pipPinEl) {
        this.pipPinEl.type = "checkbox";
        this.pipPinEl.setAttribute("aria-label", "Pin mini window");
        on(this.pipPinEl, "change", () => this.setPipPinned(this.pipPinEl.checked));
        toolbar.appendChild(this.pipPinEl);
      }
      this.pipOpacityEl = elOf(doc, "input", "viewport-pip-opacity");
      if (this.pipOpacityEl) {
        this.pipOpacityEl.type = "range";
        this.pipOpacityEl.min = "30";
        this.pipOpacityEl.max = "100";
        this.pipOpacityEl.value = "100";
        this.pipOpacityEl.setAttribute("aria-label", "Mini window opacity");
        on(this.pipOpacityEl, "input", () => this.setPipOpacity(Number(this.pipOpacityEl.value) / 100));
        toolbar.appendChild(this.pipOpacityEl);
      }

      this.containerEl.appendChild(toolbar);
    }

    // Pan drag on the surface itself (pointer events; happy-dom safe).
    on(this.containerEl, "pointerdown", (ev) => {
      if (!ev) return;
      this.beginPan(ev.clientX, ev.clientY);
    });
    on(this.containerEl, "pointermove", (ev) => {
      if (!ev || !this.panning) return;
      this.movePan(ev.clientX, ev.clientY);
    });
    on(this.containerEl, "pointerup", () => this.endPan());
    on(this.containerEl, "pointercancel", () => this.endPan());
    on(this.containerEl, "wheel", (ev) => {
      if (!ev || !ev.ctrlKey) return;
      if (typeof ev.preventDefault === "function") ev.preventDefault();
      this.zoomBy(ev.deltaY < 0 ? 1.1 : 0.9);
    });

    this._syncControls();
  }

  _syncControls() {
    if (this.containerEl) {
      setAttr(this.containerEl, "data-viewport-mode", this.mode);
      setAttr(this.containerEl, "data-zoom-pct", this.getZoomPct());
      setAttr(this.containerEl, "data-pip", this.pipActive ? "true" : "false");
    }
    if (this.zoomReadoutEl) {
      this.zoomReadoutEl.textContent = `${this.getZoomPct()}%`;
      setAttr(this.zoomReadoutEl, "data-zoom-pct", this.getZoomPct());
    }
    if (this.customZoomEl && this.mode === "custom") {
      this.customZoomEl.value = String(this.customPct);
    }
    if (this.fitBtnEl) setAttr(this.fitBtnEl, "aria-pressed", this.mode === "fit" ? "true" : "false");
    if (this.actualBtnEl) setAttr(this.actualBtnEl, "aria-pressed", this.mode === "actual" ? "true" : "false");
    if (this.pipToggleEl) {
      setAttr(this.pipToggleEl, "aria-pressed", this.pipActive ? "true" : "false");
      this.pipToggleEl.textContent = this.pipActive ? "Exit PiP" : "PiP";
    }
  }

  _applyTransform() {
    this._syncControls();
    const target = this.contentEl;
    if (!target || !target.style) return;
    try {
      target.style.transform = `translate(${this.offsetX}px, ${this.offsetY}px) scale(${this.scale})`;
      target.style.transformOrigin = "center center";
    } catch {
      /* cosmetic only */
    }
  }
}

/* ------------------------------------------------------------------ */
/* Namespace export (ES module + window.YoYoViewportV8)               */
/* ------------------------------------------------------------------ */

export const YoYoViewportV8 = {
  WatermarkOverlay,
  ViewportPipController,
  WATERMARK_DEFAULTS,
  WATERMARK_LIMITS,
  ZOOM_LIMITS,
  VIEWPORT_MODES,
  normalizeWatermarkConfig,
  watermarkTileSize,
  watermarkTileCount,
  formatClock,
};

if (typeof window !== "undefined" && window) {
  window.YoYoViewportV8 = YoYoViewportV8;
}

export default YoYoViewportV8;
