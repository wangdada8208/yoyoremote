/* YoYoRemote v6 — UU Remote 1:1 Parity Whiteboard Annotation Engine
 * Supports real-time incremental streaming AND deferred whole-stroke delivery,
 * multi-color pens, stroke widths, undo, clear, normalized [0,1] coordinates,
 * and remote peer stroke rendering. Zero-bundler IIFE + CommonJS export.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  }
  if (root) {
    root.YoYoAnnotate = factory();
  }
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const COLORS = ["#ff4d4f", "#fadb14", "#52c41a", "#00c8ff", "#ffffff"];
  const WIDTHS = [2, 4, 8];
  const COPY = {
    enabled: "已开启批注功能，再次点击以退出",
    disabled: "已退出批注功能",
    modeRealtime: "批注：实时绘制（增量下发）",
    modeDeferred: "批注：延迟绘制（整笔下发）",
  };

  function clamp01(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }

  let strokeSeq = 0;
  function nextStrokeId(author) {
    strokeSeq += 1;
    return `${author || "local"}-${Date.now().toString(36)}-${strokeSeq}`;
  }

  class AnnotationBoard {
    constructor(opts = {}) {
      this.doc = opts.doc || (typeof document !== "undefined" ? document : null);
      this.canvas = opts.canvas || null;
      this.toolbar = opts.toolbar || null;
      this.hooks = opts.hooks || {};
      this.author = opts.author || "local";

      this.enabled = false;
      this.mode = opts.mode === "deferred" ? "deferred" : "realtime";
      this.color = COLORS.includes(opts.color) ? opts.color : COLORS[0];
      this.width = WIDTHS.includes(opts.width) ? opts.width : 4;
      this.strokes = [];
      this._activeStroke = null;
      this._pendingBatch = [];
      this._listeners = [];

      this._syncDomState();
      this._bindCanvasPointerEvents();
      this._bindToolbarControls();
    }

    _listen(el, type, fn) {
      if (!el || typeof el.addEventListener !== "function") return;
      el.addEventListener(type, fn);
      this._listeners.push({ el, type, fn });
    }

    _syncDomState() {
      if (this.canvas) {
        if (this.canvas.style) {
          this.canvas.style.pointerEvents = this.enabled ? "auto" : "none";
          this.canvas.style.cursor = this.enabled ? "crosshair" : "default";
        }
        if (this.canvas.classList) {
          this.canvas.classList.toggle("active", this.enabled);
          this.canvas.classList.toggle("hidden", !this.enabled && this.strokes.length === 0);
        }
        if (typeof this.canvas.setAttribute === "function") {
          this.canvas.setAttribute("data-annotate-enabled", this.enabled ? "1" : "0");
          this.canvas.setAttribute("data-annotate-mode", this.mode);
        }
      }
      if (this.toolbar) {
        if (this.toolbar.classList) {
          this.toolbar.classList.toggle("hidden", !this.enabled);
          this.toolbar.classList.toggle("active", this.enabled);
        }
        if (typeof this.toolbar.querySelectorAll === "function") {
          const colorBtns = this.toolbar.querySelectorAll("[data-annotate-color]");
          for (const btn of colorBtns) {
            const c = btn.getAttribute("data-annotate-color");
            if (btn.classList) btn.classList.toggle("active", c === this.color);
          }
          const widthBtns = this.toolbar.querySelectorAll("[data-annotate-width]");
          for (const btn of widthBtns) {
            const w = Number(btn.getAttribute("data-annotate-width"));
            if (btn.classList) btn.classList.toggle("active", w === this.width);
          }
          const modeBtns = this.toolbar.querySelectorAll("[data-annotate-mode]");
          for (const btn of modeBtns) {
            const m = btn.getAttribute("data-annotate-mode");
            if (btn.classList) btn.classList.toggle("active", m === this.mode);
          }
        }
      }
    }

    _bindCanvasPointerEvents() {
      if (!this.canvas) return;
      const toNormalized = (e) => {
        const rect = typeof this.canvas.getBoundingClientRect === "function"
          ? this.canvas.getBoundingClientRect()
          : { left: 0, top: 0, width: this.canvas.width || 1, height: this.canvas.height || 1 };
        const w = rect.width > 0 ? rect.width : (this.canvas.width || 1);
        const h = rect.height > 0 ? rect.height : (this.canvas.height || 1);
        const cx = typeof e.clientX === "number" ? e.clientX : 0;
        const cy = typeof e.clientY === "number" ? e.clientY : 0;
        return {
          nx: clamp01((cx - (rect.left || 0)) / w),
          ny: clamp01((cy - (rect.top || 0)) / h),
        };
      };

      this._listen(this.canvas, "pointerdown", (e) => {
        if (!this.enabled) return;
        if (typeof e.preventDefault === "function") e.preventDefault();
        if (typeof this.canvas.setPointerCapture === "function" && e.pointerId != null) {
          try { this.canvas.setPointerCapture(e.pointerId); } catch {}
        }
        const { nx, ny } = toNormalized(e);
        this.beginStroke(nx, ny);
      });

      this._listen(this.canvas, "pointermove", (e) => {
        if (!this.enabled || !this._activeStroke) return;
        if (typeof e.preventDefault === "function") e.preventDefault();
        const { nx, ny } = toNormalized(e);
        this.appendPoint(nx, ny);
      });

      const finish = (e) => {
        if (!this._activeStroke) return;
        if (typeof e.preventDefault === "function") e.preventDefault();
        this.endStroke();
      };
      this._listen(this.canvas, "pointerup", finish);
      this._listen(this.canvas, "pointercancel", finish);
    }

    _bindToolbarControls() {
      if (!this.toolbar || typeof this.toolbar.querySelectorAll !== "function") return;
      for (const btn of this.toolbar.querySelectorAll("[data-annotate-color]")) {
        this._listen(btn, "click", () => {
          const hex = btn.getAttribute("data-annotate-color");
          if (hex) this.setColor(hex);
        });
      }
      for (const btn of this.toolbar.querySelectorAll("[data-annotate-width]")) {
        this._listen(btn, "click", () => {
          const px = Number(btn.getAttribute("data-annotate-width"));
          if (Number.isFinite(px)) this.setWidth(px);
        });
      }
      for (const btn of this.toolbar.querySelectorAll("[data-annotate-mode]")) {
        this._listen(btn, "click", () => {
          const m = btn.getAttribute("data-annotate-mode");
          if (m === "realtime" || m === "deferred") this.setMode(m);
        });
      }
      const undoBtn = this.toolbar.querySelector("#btn-annotate-undo");
      if (undoBtn) this._listen(undoBtn, "click", () => this.undo());
      const clearBtn = this.toolbar.querySelector("#btn-annotate-clear");
      if (clearBtn) this._listen(clearBtn, "click", () => this.clearAll(true));
    }

    setEnabled(on) {
      const next = Boolean(on);
      this.enabled = next;
      if (!next && this._activeStroke) {
        this.endStroke();
      }
      this._syncDomState();
      const copy = next ? COPY.enabled : COPY.disabled;
      if (typeof this.hooks.onToggle === "function") {
        this.hooks.onToggle(next, copy);
      }
      if (typeof this.hooks.sendMode === "function") {
        this.hooks.sendMode({ enabled: next, mode: this.mode });
      }
      return copy;
    }

    setMode(mode) {
      const next = mode === "deferred" ? "deferred" : "realtime";
      this.mode = next;
      this._syncDomState();
      const copy = next === "realtime" ? COPY.modeRealtime : COPY.modeDeferred;
      if (typeof this.hooks.onModeChange === "function") {
        this.hooks.onModeChange(next, copy);
      }
      if (typeof this.hooks.sendMode === "function") {
        this.hooks.sendMode({ enabled: this.enabled, mode: next });
      }
      return copy;
    }

    setColor(hex) {
      if (typeof hex === "string" && hex.trim()) {
        this.color = hex.trim();
        this._syncDomState();
      }
      return this.color;
    }

    setWidth(px) {
      const n = Number(px);
      if (Number.isFinite(n) && n > 0 && n <= 48) {
        this.width = n;
        this._syncDomState();
      }
      return this.width;
    }

    beginStroke(nx, ny) {
      const pt = { x: clamp01(nx), y: clamp01(ny) };
      const stroke = {
        strokeId: nextStrokeId(this.author),
        color: this.color,
        width: this.width,
        points: [pt],
        author: this.author,
      };
      this._activeStroke = stroke;
      this._pendingBatch = [pt];
      this.strokes.push(stroke);
      this.redraw();

      if (this.mode === "realtime" && typeof this.hooks.sendStroke === "function") {
        this.hooks.sendStroke({
          strokeId: stroke.strokeId,
          color: stroke.color,
          width: stroke.width,
          points: [pt],
          done: false,
          mode: "realtime",
        });
        this._pendingBatch = [];
      }
      return stroke;
    }

    appendPoint(nx, ny) {
      if (!this._activeStroke) return null;
      const pt = { x: clamp01(nx), y: clamp01(ny) };
      this._activeStroke.points.push(pt);
      this._pendingBatch.push(pt);
      this.redraw();

      if (this.mode === "realtime" && typeof this.hooks.sendStroke === "function") {
        const delta = this._pendingBatch.slice();
        this._pendingBatch = [];
        this.hooks.sendStroke({
          strokeId: this._activeStroke.strokeId,
          color: this._activeStroke.color,
          width: this._activeStroke.width,
          points: delta,
          done: false,
          mode: "realtime",
        });
      }
      return pt;
    }

    endStroke() {
      const stroke = this._activeStroke;
      if (!stroke) return null;
      this._activeStroke = null;
      const remaining = this._pendingBatch.slice();
      this._pendingBatch = [];
      this.redraw();

      if (typeof this.hooks.sendStroke === "function") {
        if (this.mode === "deferred") {
          this.hooks.sendStroke({
            strokeId: stroke.strokeId,
            color: stroke.color,
            width: stroke.width,
            points: stroke.points.slice(),
            done: true,
            mode: "deferred",
          });
        } else {
          this.hooks.sendStroke({
            strokeId: stroke.strokeId,
            color: stroke.color,
            width: stroke.width,
            points: remaining,
            done: true,
            mode: "realtime",
          });
        }
      }
      return stroke;
    }

    applyRemoteStroke(msg) {
      if (!msg || !msg.strokeId) return null;
      const incomingPoints = Array.isArray(msg.points)
        ? msg.points.map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) }))
        : [];
      let existing = this.strokes.find((s) => s.strokeId === msg.strokeId);
      if (existing) {
        if (incomingPoints.length > 0) {
          existing.points.push(...incomingPoints);
        }
        if (msg.color) existing.color = msg.color;
        if (Number.isFinite(Number(msg.width))) existing.width = Number(msg.width);
      } else {
        existing = {
          strokeId: String(msg.strokeId),
          color: msg.color || COLORS[0],
          width: Number.isFinite(Number(msg.width)) ? Number(msg.width) : 4,
          points: incomingPoints,
          author: msg.author || "remote",
        };
        this.strokes.push(existing);
      }
      this._syncDomState();
      this.redraw();
      return existing;
    }

    applyRemoteClear(msg) {
      if (msg && msg.strokeId) {
        const idx = this.strokes.findIndex((s) => s.strokeId === msg.strokeId);
        if (idx >= 0) this.strokes.splice(idx, 1);
      } else {
        this.strokes = [];
      }
      this._syncDomState();
      this.redraw();
    }

    undo() {
      for (let i = this.strokes.length - 1; i >= 0; i--) {
        if (this.strokes[i].author === this.author) {
          const [removed] = this.strokes.splice(i, 1);
          this._syncDomState();
          this.redraw();
          if (typeof this.hooks.sendClear === "function") {
            this.hooks.sendClear({ strokeId: removed.strokeId });
          }
          return removed;
        }
      }
      return null;
    }

    clearAll(emit = true) {
      this._activeStroke = null;
      this._pendingBatch = [];
      this.strokes = [];
      this._syncDomState();
      this.redraw();
      if (emit && typeof this.hooks.sendClear === "function") {
        this.hooks.sendClear({});
      }
    }

    redraw() {
      if (!this.canvas || typeof this.canvas.getContext !== "function") return;
      let ctx = null;
      try {
        ctx = this.canvas.getContext("2d");
      } catch {
        return;
      }
      if (!ctx) return;

      const w = Number(this.canvas.width) || 1;
      const h = Number(this.canvas.height) || 1;
      if (typeof ctx.clearRect === "function") {
        ctx.clearRect(0, 0, w, h);
      }

      for (const stroke of this.strokes) {
        if (!stroke.points || stroke.points.length === 0) continue;
        if (typeof ctx.save === "function") ctx.save();
        ctx.strokeStyle = stroke.color || COLORS[0];
        ctx.fillStyle = stroke.color || COLORS[0];
        ctx.lineWidth = stroke.width || 4;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        if (stroke.points.length === 1) {
          const p0 = stroke.points[0];
          if (typeof ctx.beginPath === "function") ctx.beginPath();
          if (typeof ctx.arc === "function") {
            ctx.arc(p0.x * w, p0.y * h, Math.max(1, (stroke.width || 4) / 2), 0, Math.PI * 2);
          }
          if (typeof ctx.fill === "function") ctx.fill();
        } else {
          if (typeof ctx.beginPath === "function") ctx.beginPath();
          const p0 = stroke.points[0];
          if (typeof ctx.moveTo === "function") ctx.moveTo(p0.x * w, p0.y * h);
          for (let i = 1; i < stroke.points.length; i++) {
            const p = stroke.points[i];
            if (typeof ctx.lineTo === "function") ctx.lineTo(p.x * w, p.y * h);
          }
          if (typeof ctx.stroke === "function") ctx.stroke();
        }

        if (typeof ctx.restore === "function") ctx.restore();
      }
    }

    destroy() {
      for (const { el, type, fn } of this._listeners) {
        if (el && typeof el.removeEventListener === "function") {
          el.removeEventListener(type, fn);
        }
      }
      this._listeners = [];
    }
  }

  return {
    COLORS,
    WIDTHS,
    COPY,
    AnnotationBoard,
  };
});
