/* YoYoRemote controller — v7 QoS 延迟根因浮窗 + 中转节点切换 + 自定义画质面板
 * (1:1 UU Remote 4.50 parity, zero bundler, classic browser script).
 *
 * Exposes window.YoYoQosRelay (also module.exports under Node/CommonJS):
 *   - DELAY_REASON_COPY      6 canonical QoS delayReason codes -> { title, tip, severity }
 *   - DELAY_REASON_CODES     canonical code list (parity with packages/protocol DELAY_REASONS)
 *   - QUALITY_TIERS          UU's 7 quality tiers -> { id, label, fps, bitrateMbps, scale }
 *   - QOS_LIMITS             fps 1..144 / bitrateMbps 1..50 / scale 0.5..1.0
 *   - DelayReasonWindow      live 延迟根因浮窗 (rttMs/encodeMs/decodeMs/lossRate + 一键优化)
 *   - RelayNodeSelector      手动切换中转节点 list (health & score sorted, 强制安全中转)
 *   - CustomQualityPanel     7 档画质 + 自定义 FPS / 码率 / 缩放滑杆
 *
 * All DOM mount points are optional: a missing containerEl degrades to a silent
 * no-op (state-only) component instead of throwing, so headless/DOM-only tests
 * and pages without the markup keep working with zero JS errors.
 */
(function (root, factory) {
  "use strict";
  var api = null;
  if (typeof module === "object" && module.exports) {
    api = factory();
    module.exports = api;
  }
  if (!api) api = factory();
  if (root) root.YoYoQosRelay = api;
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /* ------------------------------------------------------------------ *
   * Canonical QoS delay-reason copy (UU Remote style, zh + severity)
   * Mirrors packages/protocol/src/qos.ts DelayReason exactly.
   * ------------------------------------------------------------------ */

  var DELAY_REASON_CODES = [
    "healthy",
    "high_rtt",
    "encoder_slow",
    "decoder_slow",
    "packet_loss",
    "relay_congested",
  ];

  var DELAY_REASON_COPY = {
    healthy: {
      title: "链路健康",
      tip: "当前画面流畅，延迟稳定，无需调整",
      severity: "ok",
    },
    high_rtt: {
      title: "网络延迟偏高",
      tip: "建议切换更近的中转节点或切换有线网络",
      severity: "warn",
    },
    encoder_slow: {
      title: "被控端编码过载",
      tip: "建议降低分辨率或帧率（可尝试开启硬件编码）",
      severity: "error",
    },
    decoder_slow: {
      title: "控制端解码偏慢",
      tip: "建议切换 H.264 硬解或降低至高清档位",
      severity: "warn",
    },
    packet_loss: {
      title: "网络存在丢包",
      tip: "建议开启「自动(ABR)」或强制走安全中转通道",
      severity: "error",
    },
    relay_congested: {
      title: "中转节点拥塞",
      tip: "建议在节点列表中切换低负载中转节点",
      severity: "warn",
    },
  };

  /* Unknown / missing reasons degrade to the canonical healthy default so the
   * floating window never renders an empty state. */
  function normalizeDelayReason(reason) {
    var key = String(reason == null ? "" : reason);
    return Object.prototype.hasOwnProperty.call(DELAY_REASON_COPY, key) ? key : "healthy";
  }

  /* ------------------------------------------------------------------ *
   * UU quality tiers — 7 档 (auto / saver / eco / hd / uhd / master / custom)
   * ------------------------------------------------------------------ */

  var QUALITY_TIERS = [
    { id: "auto", label: "自动", fps: 0, bitrateMbps: 0, scale: 0 },
    { id: "saver", label: "极致省流", fps: 5, bitrateMbps: 0.5, scale: 0.5 },
    { id: "eco", label: "流畅", fps: 10, bitrateMbps: 1.5, scale: 0.5 },
    { id: "hd", label: "高清", fps: 15, bitrateMbps: 3, scale: 0.75 },
    { id: "uhd", label: "超清", fps: 30, bitrateMbps: 8, scale: 1 },
    { id: "master", label: "原画", fps: 60, bitrateMbps: 20, scale: 1 },
    { id: "custom", label: "自定义", fps: 30, bitrateMbps: 8, scale: 1 },
  ];

  var QUALITY_TIER_IDS = QUALITY_TIERS.map(function (t) { return t.id; });

  /* Hard clamp bounds shared by the custom sliders and applyCustom(). */
  var QOS_LIMITS = {
    fps: { min: 1, max: 144, fallback: 30 },
    bitrateMbps: { min: 1, max: 50, fallback: 8 },
    scale: { min: 0.5, max: 1, fallback: 1 },
  };

  function clampNumber(value, min, max, fallback) {
    var n = Number(value);
    if (!Number.isFinite(n)) n = Number(fallback);
    if (!Number.isFinite(n)) n = min;
    if (n < min) n = min;
    if (n > max) n = max;
    return n;
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  /* Clamp a custom preset to the safe range. `fps` rounds to a whole frame
   * rate; `bitrateMbps`/`scale` round to 2 decimals to avoid float noise. */
  function clampCustomPreset(preset) {
    var p = preset && typeof preset === "object" ? preset : {};
    var fps = Math.round(clampNumber(p.fps, QOS_LIMITS.fps.min, QOS_LIMITS.fps.max, QOS_LIMITS.fps.fallback));
    var bitrateMbps = round2(clampNumber(p.bitrateMbps, QOS_LIMITS.bitrateMbps.min, QOS_LIMITS.bitrateMbps.max, QOS_LIMITS.bitrateMbps.fallback));
    var scale = round2(clampNumber(p.scale, QOS_LIMITS.scale.min, QOS_LIMITS.scale.max, QOS_LIMITS.scale.fallback));
    return { fps: fps, bitrateMbps: bitrateMbps, scale: scale };
  }

  /* ------------------------------------------------------------------ *
   * Shared DOM helpers
   * ------------------------------------------------------------------ */

  function docOf(opts) {
    if (opts && opts.doc) return opts.doc;
    if (typeof document !== "undefined") return document;
    return null;
  }

  function elOf(doc, tag, className, text) {
    if (!doc || typeof doc.createElement !== "function") return null;
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function on(el, ev, fn) {
    if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
  }

  function clear(el) {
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

  function num(value) {
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function formatMs(value) {
    var n = num(value);
    if (n == null) return "--";
    return Math.round(n) + " ms";
  }

  function formatLoss(value) {
    var n = num(value);
    if (n == null) return "--";
    return (n * 100).toFixed(1) + "%";
  }

  function formatLoad(value) {
    var n = num(value);
    if (n == null) return "0%";
    return Math.round(n <= 1 ? n * 100 : n) + "%";
  }

  function tierSpec(id) {
    for (var i = 0; i < QUALITY_TIERS.length; i++) {
      if (QUALITY_TIERS[i].id === id) return QUALITY_TIERS[i];
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * DelayReasonWindow — 延迟根因浮窗
   * ------------------------------------------------------------------ */

  function DelayReasonWindow(opts) {
    opts = opts || {};
    this.doc = opts.doc || null;
    this.containerEl = opts.containerEl || null;
    this.hooks = opts.hooks || {};
    this.visible = !!opts.visible;
    this.report = null;
    this.delayReason = "healthy";

    this._build();
    if (this.containerEl) {
      if (this.visible) this.show();
      else this.hide();
    }
  }

  DelayReasonWindow.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  /** Build (once) the floating-window skeleton inside containerEl. */
  DelayReasonWindow.prototype._build = function () {
    var doc = this.doc;
    if (!doc || !this.containerEl) return;

    clear(this.containerEl);
    setAttr(this.containerEl, "data-qos-window", "1");
    setAttr(this.containerEl, "data-severity", "ok");

    this.titleEl = elOf(doc, "div", "qos-window-title", "");
    this.tipEl = elOf(doc, "div", "qos-window-tip", "");
    this.metricsEl = elOf(doc, "div", "qos-window-metrics");
    this.actionEl = elOf(doc, "button", "btn small qos-window-action", "一键优化");
    if (this.actionEl) {
      this.actionEl.type = "button";
      var self = this;
      on(this.actionEl, "click", function () {
        self._hook("onOptimize")(self.delayReason);
      });
    }

    if (this.titleEl) this.containerEl.appendChild(this.titleEl);
    if (this.tipEl) this.containerEl.appendChild(this.tipEl);
    if (this.metricsEl) this.containerEl.appendChild(this.metricsEl);
    if (this.actionEl) this.containerEl.appendChild(this.actionEl);
  };

  /**
   * Render a QoS report (agent `qos.report` payload or a bare
   * { delayReason, rttMs, encodeMs, decodeMs, lossRate, fps, bitrateKbps }).
   * Always keeps internal state even when containerEl is missing.
   */
  DelayReasonWindow.prototype.update = function (qosReport) {
    var report = qosReport && typeof qosReport === "object" ? qosReport : {};
    this.report = report;
    this.delayReason = normalizeDelayReason(report.delayReason);
    var copy = DELAY_REASON_COPY[this.delayReason];

    if (this.containerEl) {
      setAttr(this.containerEl, "data-severity", copy.severity);
      setAttr(this.containerEl, "data-delay-reason", this.delayReason);

      if (this.titleEl) this.titleEl.textContent = copy.title;
      if (this.tipEl) this.tipEl.textContent = copy.tip;
      if (this.metricsEl) {
        clear(this.metricsEl);
        var doc = this.doc;
        var rows = [
          ["rttMs", "RTT", formatMs(report.rttMs)],
          ["encodeMs", "编码", formatMs(report.encodeMs)],
          ["decodeMs", "解码", formatMs(report.decodeMs)],
          ["lossRate", "丢包", formatLoss(report.lossRate)],
        ];
        for (var i = 0; i < rows.length; i++) {
          var item = elOf(doc, "span", "qos-metric");
          if (!item) continue;
          setAttr(item, "data-metric", rows[i][0]);
          var label = elOf(doc, "b", "qos-metric-label", rows[i][1]);
          var value = elOf(doc, "span", "qos-metric-value", rows[i][2]);
          setAttr(value, "data-metric-value", rows[i][0]);
          if (label) item.appendChild(label);
          if (value) item.appendChild(value);
          this.metricsEl.appendChild(item);
        }
      }
      if (this.actionEl) setAttr(this.actionEl, "data-delay-reason", this.delayReason);
    }

    return copy.severity;
  };

  DelayReasonWindow.prototype.show = function () {
    this.visible = true;
    if (this.containerEl) {
      this.containerEl.hidden = false;
      if (typeof this.containerEl.removeAttribute === "function") {
        this.containerEl.removeAttribute("hidden");
      }
      if (this.containerEl.classList) this.containerEl.classList.add("active");
    }
    return true;
  };

  DelayReasonWindow.prototype.hide = function () {
    this.visible = false;
    if (this.containerEl) {
      this.containerEl.hidden = true;
      setAttr(this.containerEl, "hidden", "");
      if (this.containerEl.classList) this.containerEl.classList.remove("active");
    }
    return false;
  };

  DelayReasonWindow.prototype.toggle = function (force) {
    var next = typeof force === "boolean" ? force : !this.visible;
    return next ? this.show() : this.hide();
  };

  DelayReasonWindow.prototype.isVisible = function () {
    return this.visible;
  };

  DelayReasonWindow.prototype.destroy = function () {
    this.containerEl = null;
  };

  /* ------------------------------------------------------------------ *
   * RelayNodeSelector — 手动切换中转节点
   * ------------------------------------------------------------------ */

  function RelayNodeSelector(opts) {
    opts = opts || {};
    this.doc = opts.doc || null;
    this.containerEl = opts.containerEl || null;
    this.hooks = opts.hooks || {};
    this.nodes = [];
    this.selectedId = null;
    this.forcedRelay = false;

    this._build();
  }

  RelayNodeSelector.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  RelayNodeSelector.prototype._build = function () {
    var doc = this.doc;
    if (!doc || !this.containerEl) return;

    clear(this.containerEl);
    setAttr(this.containerEl, "data-relay-selector", "1");

    this.listEl = elOf(doc, "div", "relay-node-list");
    this.forcedEl = elOf(doc, "button", "btn small relay-forced-toggle", "强制安全中转");
    if (this.forcedEl) {
      this.forcedEl.type = "button";
      setAttr(this.forcedEl, "aria-pressed", "false");
      var self = this;
      on(this.forcedEl, "click", function () { self.setForcedRelay(!self.forcedRelay); });
    }
    if (this.listEl) this.containerEl.appendChild(this.listEl);
    if (this.forcedEl) this.containerEl.appendChild(this.forcedEl);
  };

  /** Normalise one incoming node record into the internal shape. */
  function normalizeNode(node) {
    var n = node && typeof node === "object" ? node : {};
    var rtt = num(n.rttMs);
    var load = num(n.load);
    return {
      id: n.id == null ? "" : String(n.id),
      region: n.region == null ? "" : String(n.region),
      rttMs: rtt == null ? Infinity : rtt,
      load: load == null ? 0 : load,
      healthy: n.healthy !== false,
    };
  }

  /** Higher is better: unhealthy nodes sink, RTT/load dominate the rest. */
  function nodeScore(node) {
    var rttPenalty = node.rttMs === Infinity ? 1e6 : node.rttMs;
    var score = 1000 - rttPenalty - node.load * 10;
    if (!node.healthy) score -= 5000;
    return score;
  }

  function compareNodes(a, b) {
    if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
    var sa = nodeScore(a);
    var sb = nodeScore(b);
    if (sa !== sb) return sb - sa;
    if (a.rttMs !== b.rttMs) return a.rttMs - b.rttMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  /**
   * Render the node list sorted by health & score. `selectedId` keeps a prior
   * selection when it still exists, otherwise the best-ranked node is active.
   */
  RelayNodeSelector.prototype.setNodes = function (nodes, selectedId) {
    var raw = Array.isArray(nodes) ? nodes : [];
    this.nodes = raw.map(normalizeNode).sort(compareNodes);

    var wanted = selectedId == null ? null : String(selectedId);
    var hasWanted = wanted != null && this.nodes.some(function (n) { return n.id === wanted; });
    this.selectedId = hasWanted ? wanted : (this.nodes.length ? this.nodes[0].id : null);

    if (this.containerEl && this.listEl) {
      clear(this.listEl);
      var doc = this.doc;
      var self = this;
      this.nodes.forEach(function (node) {
        var card = elOf(doc, "div", "relay-node-card");
        if (!card) return;
        setAttr(card, "data-node-id", node.id);
        setAttr(card, "data-region", node.region);
        setAttr(card, "data-healthy", node.healthy ? "1" : "0");
        setAttr(card, "data-selected", node.id === self.selectedId ? "1" : "0");
        setAttr(card, "role", "button");
        setAttr(card, "tabindex", "0");
        if (card.classList) {
          card.classList.toggle("active", node.id === self.selectedId);
          card.classList.toggle("unhealthy", !node.healthy);
        }

        var name = elOf(doc, "span", "relay-node-region", node.region || node.id);
        var rtt = elOf(doc, "span", "relay-node-rtt", formatMs(node.rttMs));
        var load = elOf(doc, "span", "relay-node-load", formatLoad(node.load));
        setAttr(rtt, "data-node-rtt", node.id);
        setAttr(load, "data-node-load", node.id);
        if (name) card.appendChild(name);
        if (rtt) card.appendChild(rtt);
        if (load) card.appendChild(load);

        on(card, "click", function () { self._select(node.id); });
        self.listEl.appendChild(card);
      });

      if (this.forcedEl) setAttr(this.forcedEl, "data-forced", this.forcedRelay ? "1" : "0");
    }

    return this.getState();
  };

  /** Internal: pick a node and notify the host (used by card clicks). */
  RelayNodeSelector.prototype._select = function (id) {
    if (id == null || !this.nodes.some(function (n) { return n.id === String(id); })) return this.getState();
    this.selectedId = String(id);
    this._syncActive();
    this._hook("onSelectNode")(this.selectedId, this.forcedRelay);
    return this.getState();
  };

  RelayNodeSelector.prototype._syncActive = function () {
    if (!this.containerEl || typeof this.containerEl.querySelectorAll !== "function") return;
    var cards = this.containerEl.querySelectorAll("[data-node-id]");
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var active = card.getAttribute("data-node-id") === this.selectedId;
      setAttr(card, "data-selected", active ? "1" : "0");
      if (card.classList) card.classList.toggle("active", active);
    }
  };

  /** Toggle forced-relay (safe route) mode; notifies only with a selection. */
  RelayNodeSelector.prototype.setForcedRelay = function (on) {
    this.forcedRelay = !!on;
    if (this.containerEl && this.forcedEl) {
      setAttr(this.forcedEl, "aria-pressed", this.forcedRelay ? "true" : "false");
      setAttr(this.forcedEl, "data-forced", this.forcedRelay ? "1" : "0");
      if (this.forcedEl.classList) this.forcedEl.classList.toggle("active", this.forcedRelay);
    }
    if (this.selectedId != null) {
      this._hook("onSelectNode")(this.selectedId, this.forcedRelay);
    }
    return this.getState();
  };

  RelayNodeSelector.prototype.getState = function () {
    return {
      selectedId: this.selectedId,
      forcedRelay: this.forcedRelay,
      nodeCount: this.nodes.length,
    };
  };

  /* ------------------------------------------------------------------ *
   * CustomQualityPanel — 自定义画质面板 (7 档 + FPS/码率/缩放)
   * ------------------------------------------------------------------ */

  function CustomQualityPanel(opts) {
    opts = opts || {};
    this.doc = opts.doc || null;
    this.containerEl = opts.containerEl || null;
    this.hooks = opts.hooks || {};
    this.tier = QUALITY_TIER_IDS.indexOf(opts.tier) >= 0 ? opts.tier : "auto";
    this.custom = clampCustomPreset({
      fps: opts.fps != null ? opts.fps : QOS_LIMITS.fps.fallback,
      bitrateMbps: opts.bitrateMbps != null ? opts.bitrateMbps : QOS_LIMITS.bitrateMbps.fallback,
      scale: opts.scale != null ? opts.scale : QOS_LIMITS.scale.fallback,
    });
    this.lastApplied = null;

    this._build();
    this._syncDom();
  }

  CustomQualityPanel.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  CustomQualityPanel.prototype._build = function () {
    var doc = this.doc;
    if (!doc || !this.containerEl) return;

    clear(this.containerEl);
    setAttr(this.containerEl, "data-quality-panel", "1");

    this.tierEl = elOf(doc, "div", "quality-tier-row");
    this.customEl = elOf(doc, "div", "quality-custom-row");
    this.applyEl = elOf(doc, "button", "btn small quality-apply", "应用自定义");
    if (this.applyEl) {
      this.applyEl.type = "button";
      var self = this;
      on(this.applyEl, "click", function () { self.applyCustom(self.readCustom()); });
    }

    if (this.tierEl) this.containerEl.appendChild(this.tierEl);
    if (this.customEl) this.containerEl.appendChild(this.customEl);
    if (this.applyEl) this.containerEl.appendChild(this.applyEl);

    this._renderTiers();
    this._renderCustomControls();
  };

  CustomQualityPanel.prototype._renderTiers = function () {
    var doc = this.doc;
    if (!doc || !this.tierEl) return;
    var self = this;
    QUALITY_TIER_IDS.forEach(function (id) {
      var spec = tierSpec(id);
      var btn = elOf(doc, "button", "quality-tier");
      if (!btn) return;
      btn.type = "button";
      setAttr(btn, "data-tier", id);
      setAttr(btn, "aria-pressed", id === self.tier ? "true" : "false");
      if (btn.classList) btn.classList.toggle("active", id === self.tier);
      btn.textContent = spec ? spec.label : id;
      on(btn, "click", function () { self.selectTier(id); });
      self.tierEl.appendChild(btn);
    });
  };

  CustomQualityPanel.prototype._renderCustomControls = function () {
    var doc = this.doc;
    if (!doc || !this.customEl) return;
    var sliders = [
      ["fps", QOS_LIMITS.fps],
      ["bitrateMbps", QOS_LIMITS.bitrateMbps],
      ["scale", QOS_LIMITS.scale],
    ];
    for (var i = 0; i < sliders.length; i++) {
      var key = sliders[i][0];
      var lim = sliders[i][1];
      var input = elOf(doc, "input");
      if (!input) continue;
      input.type = "range";
      setAttr(input, "data-slider", key);
      setAttr(input, "min", lim.min);
      setAttr(input, "max", lim.max);
      input.value = String(this.custom[key]);
      this.customEl.appendChild(input);
    }
  };

  /** Read the current slider values from the DOM (clamped). */
  CustomQualityPanel.prototype.readCustom = function () {
    if (!this.containerEl || typeof this.containerEl.querySelector !== "function") {
      return { fps: this.custom.fps, bitrateMbps: this.custom.bitrateMbps, scale: this.custom.scale };
    }
    var out = {};
    var keys = ["fps", "bitrateMbps", "scale"];
    for (var i = 0; i < keys.length; i++) {
      var el = this.containerEl.querySelector('[data-slider="' + keys[i] + '"]');
      out[keys[i]] = el && el.value != null ? Number(el.value) : this.custom[keys[i]];
    }
    return clampCustomPreset(out);
  };

  CustomQualityPanel.prototype._syncDom = function () {
    if (!this.containerEl || typeof this.containerEl.querySelectorAll !== "function") return;
    setAttr(this.containerEl, "data-tier", this.tier);
    var tiers = this.containerEl.querySelectorAll("[data-tier]");
    for (var i = 0; i < tiers.length; i++) {
      var btn = tiers[i];
      var active = btn.getAttribute("data-tier") === this.tier;
      setAttr(btn, "aria-pressed", active ? "true" : "false");
      if (btn.classList) btn.classList.toggle("active", active);
    }
    var sliders = this.containerEl.querySelectorAll("[data-slider]");
    for (var j = 0; j < sliders.length; j++) {
      var key = sliders[j].getAttribute("data-slider");
      if (key && this.custom[key] != null) sliders[j].value = String(this.custom[key]);
    }
  };

  /**
   * Clamp + apply a custom preset. Calls hooks.onApplyCustom with
   * { fps, bitrateKbps, scale } (bitrate converted Mbps -> Kbps).
   */
  CustomQualityPanel.prototype.applyCustom = function (preset) {
    var clamped = clampCustomPreset(preset);
    this.custom = clamped;
    this.tier = "custom";
    var payload = {
      fps: clamped.fps,
      bitrateKbps: Math.round(clamped.bitrateMbps * 1000),
      scale: clamped.scale,
    };
    this.lastApplied = payload;
    this._syncDom();
    this._hook("onApplyCustom")(payload);
    return payload;
  };

  /** Validate + select one of UU's 7 tiers. Returns true when applied. */
  CustomQualityPanel.prototype.selectTier = function (tier) {
    var key = String(tier == null ? "" : tier);
    if (QUALITY_TIER_IDS.indexOf(key) < 0) return false;
    this.tier = key;
    this._syncDom();
    this._hook("onSelectTier")(key);
    return true;
  };

  CustomQualityPanel.prototype.getState = function () {
    return {
      tier: this.tier,
      custom: {
        fps: this.custom.fps,
        bitrateMbps: this.custom.bitrateMbps,
        scale: this.custom.scale,
      },
      lastApplied: this.lastApplied,
    };
  };

  /* ------------------------------------------------------------------ *
   * Public API
   * ------------------------------------------------------------------ */

  return {
    DELAY_REASON_CODES: DELAY_REASON_CODES,
    DELAY_REASON_COPY: DELAY_REASON_COPY,
    QUALITY_TIERS: QUALITY_TIERS,
    QUALITY_TIER_IDS: QUALITY_TIER_IDS,
    QOS_LIMITS: QOS_LIMITS,
    normalizeDelayReason: normalizeDelayReason,
    clampCustomPreset: clampCustomPreset,
    DelayReasonWindow: DelayReasonWindow,
    RelayNodeSelector: RelayNodeSelector,
    CustomQualityPanel: CustomQualityPanel,
  };
});