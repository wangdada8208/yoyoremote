/* YoYoRemote controller - v11 Perf HUD Pro.
 *
 * Zero-build classic-script UMD: exposes `window.YoYoPerfHudProV11`
 * and, when present, `module.exports`. No ES-module syntax anywhere
 * in this file, so it parses cleanly as a classic script, under
 * Node `vm`, and when required from CommonJS.
 *
 * PerfHudProV11 surpasses the UU Remote 4.50 status dialog (numbers
 * on demand, no live graph): a compact pill plus a draggable
 * expanded panel with a canvas 5-stage stacked latency waterfall
 * and dual live sparklines (total latency + FPS/bitrate), rolling
 * p50/p95/p99 over a 120-sample ring buffer, 4-way FPS, capability
 * badges (codec/chroma/bit-depth/HDR/transport) and a health
 * verdict engine with a human-readable bottleneck hint.
 *
 * Everything degrades to safe no-ops without platform APIs
 * (headless Node, happy-dom without a 2D canvas), and every
 * environment touchpoint (document, window, container) is
 * injectable via opts so the engine is unit-testable headlessly.
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module !== "undefined" && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YoYoPerfHudProV11 = api;
  }
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  /* ---------------------------------------------------------------- */
  /* Constants                                                        */
  /* ---------------------------------------------------------------- */

  /** Ring buffer capacity (brief-fixed). */
  var CAPACITY = 120;

  /** Stage colours: capture, encode, network, decode, render. */
  var STAGE_COLORS = {
    capture: "#38bdf8",
    encode: "#a78bfa",
    network: "#f59e0b",
    decode: "#34d399",
    render: "#f472b6",
  };

  /** Verdict colours. */
  var VERDICT_COLORS = {
    excellent: "#22c55e",
    good: "#06b6d4",
    degraded: "#f59e0b",
    critical: "#ef4444",
  };

  /** The five waterfall stages, in pipeline order. */
  var STAGES = [
    { key: "capture", name: "Capture", color: STAGE_COLORS.capture },
    { key: "encode", name: "Encode", color: STAGE_COLORS.encode },
    { key: "network", name: "Network", color: STAGE_COLORS.network },
    { key: "decode", name: "Decode", color: STAGE_COLORS.decode },
    { key: "render", name: "Render", color: STAGE_COLORS.render },
  ];

  var TRANSPORT_LABELS = {
    p2p_direct: "Direct P2P",
    turn_relay: "TURN Relay",
    ws_relay: "WS Relay",
  };

  /* ---------------------------------------------------------------- */
  /* Small helpers                                                    */
  /* ---------------------------------------------------------------- */

  function isFiniteNumber(v) {
    return typeof v === "number" && isFinite(v);
  }

  function num(v, dflt) {
    if (isFiniteNumber(v)) return v < 0 ? 0 : v;
    if (typeof v === "string" && v.trim() !== "" && isFiniteNumber(Number(v))) {
      var n = Number(v);
      return n < 0 ? 0 : n;
    }
    return dflt === undefined ? 0 : dflt;
  }

  function firstNum(obj, keys, dflt) {
    for (var i = 0; i < keys.length; i++) {
      if (obj && isFiniteNumber(obj[keys[i]])) return num(obj[keys[i]]);
      if (obj && typeof obj[keys[i]] === "string" && obj[keys[i]].trim() !== "" && isFiniteNumber(Number(obj[keys[i]]))) {
        return num(Number(obj[keys[i]]));
      }
    }
    return dflt === undefined ? 0 : dflt;
  }

  function pick(obj, keys) {
    if (!obj) return undefined;
    for (var i = 0; i < keys.length; i++) {
      if (obj[keys[i]] !== undefined && obj[keys[i]] !== null) return obj[keys[i]];
    }
    return undefined;
  }

  function round1(v) {
    return Math.round(v * 10) / 10;
  }

  function fmtMs(v) {
    return String(Math.round(v));
  }

  /**
   * Nearest-rank percentile over a numeric array.
   * `p` is 0..100. Empty input yields 0.
   */
  function percentile(values, p) {
    if (!values || values.length === 0) return 0;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var rank = Math.ceil((p / 100) * sorted.length);
    if (rank < 1) rank = 1;
    if (rank > sorted.length) rank = sorted.length;
    return sorted[rank - 1];
  }

  function normalizeCodec(raw, fallback) {
    if (typeof raw !== "string" || raw.trim() === "") return fallback || "H.264";
    var s = raw.trim();
    var low = s.toLowerCase().replace(/[-_]/g, "");
    if (low === "h264" || low === "avc" || low === "h.264") return "H.264";
    if (low === "h265" || low === "hevc" || low === "h.265") return "H.265";
    if (low === "av1") return "AV1";
    if (low === "vp9") return "VP9";
    if (low === "vp8") return "VP8";
    return s;
  }

  function normalizeChroma(raw, fallback) {
    if (raw === 444 || raw === "444") return "4:4:4";
    if (raw === 420 || raw === "420") return "4:2:0";
    if (typeof raw === "string" && (raw === "4:4:4" || raw === "4:2:0")) return raw;
    return fallback || "4:4:4";
  }

  function normalizeBitDepth(raw, fallback) {
    if (raw === 10 || raw === "10") return 10;
    if (raw === 8 || raw === "8") return 8;
    return fallback || 8;
  }

  function normalizeTransport(raw, fallback) {
    if (typeof raw !== "string" || raw.trim() === "") return fallback || "p2p_direct";
    var low = raw.trim().toLowerCase();
    if (low === "p2p_direct" || low === "p2p_stun" || low === "webrtc_dc" || low === "quic_dc" || low === "p2p" || low === "direct" || low === "lan" || low === "direct_p2p") return "p2p_direct";
    if (low === "turn_relay" || low === "turn" || low === "relay" || low === "turnrelay") return "turn_relay";
    if (low === "ws_relay" || low === "ws" || low === "websocket" || low === "wsrelay") return "ws_relay";
    if (TRANSPORT_LABELS[raw]) return raw;
    return fallback || "p2p_direct";
  }

  function transportLabel(t) {
    return TRANSPORT_LABELS[t] || TRANSPORT_LABELS.p2p_direct;
  }

  /* ---------------------------------------------------------------- */
  /* Sample normalisation                                             */
  /* ---------------------------------------------------------------- */

  function stageNum(stages, key, fallback) {
    if (!stages || !stages[key]) return fallback;
    return firstNum(stages[key], ["avgMs", "p50Ms", "ms"], fallback);
  }

  function normalizeSample(qos, prevBadges, now) {
    var q = qos || {};
    var st = q.stages && typeof q.stages === "object" ? q.stages : null;
    var captureMs = pick(q, ["captureMs", "capture_ms", "captureDelayMs"]) !== undefined
      ? firstNum(q, ["captureMs", "capture_ms", "captureDelayMs"], 0)
      : stageNum(st, "capture", 0);
    var encodeMs = pick(q, ["encodeMs", "encode_ms", "encodeDelayMs"]) !== undefined
      ? firstNum(q, ["encodeMs", "encode_ms", "encodeDelayMs"], 0)
      : stageNum(st, "encode", 0);
    var pacerMs = pick(q, ["pacerMs", "pacer_ms", "pacerDelayMs"]) !== undefined
      ? firstNum(q, ["pacerMs", "pacer_ms", "pacerDelayMs"], 0)
      : stageNum(st, "pacer", 0);
    var networkMs = pick(q, ["networkMs", "network_ms", "transportMs", "frameNetworkLatencyMs"]) !== undefined
      ? firstNum(q, ["networkMs", "network_ms", "transportMs", "frameNetworkLatencyMs"], 0)
      : stageNum(st, "network", 0);
    var decodeMs = pick(q, ["decodeMs", "decode_ms", "decodeDelayMs"]) !== undefined
      ? firstNum(q, ["decodeMs", "decode_ms", "decodeDelayMs"], 0)
      : stageNum(st, "decode", 0);
    var renderMs = pick(q, ["renderMs", "render_ms", "renderDelayMs"]) !== undefined
      ? firstNum(q, ["renderMs", "render_ms", "renderDelayMs"], 0)
      : stageNum(st, "render", 0);
    var stageSum = captureMs + encodeMs + pacerMs + networkMs + decodeMs + renderMs;
    var totalMs;
    if (pick(q, ["totalMs", "total_ms", "frameTotalDelayMs", "latencyMs", "totalDelayMs"]) !== undefined) {
      totalMs = firstNum(q, ["totalMs", "total_ms", "frameTotalDelayMs", "latencyMs", "totalDelayMs"], stageSum);
    } else if (q.total && typeof q.total === "object") {
      totalMs = firstNum(q.total, ["avgMs", "p50Ms", "ms"], stageSum);
    } else {
      totalMs = stageSum;
    }

    var fpsObj = q.fps && typeof q.fps === "object" ? q.fps : null;
    var captureFps = pick(q, ["captureFps", "capture_fps"]) !== undefined
      ? firstNum(q, ["captureFps", "capture_fps"], 0)
      : firstNum(fpsObj, ["capture"], 0);
    var encodeFps = pick(q, ["encodeFps", "encode_fps"]) !== undefined
      ? firstNum(q, ["encodeFps", "encode_fps"], 0)
      : firstNum(fpsObj, ["encode"], 0);
    var recvFps = pick(q, ["recvFps", "receiveFps", "receivedFps", "recv_fps"]) !== undefined
      ? firstNum(q, ["recvFps", "receiveFps", "receivedFps", "recv_fps"], 0)
      : firstNum(fpsObj, ["recv", "receive"], 0);
    var renderFps = pick(q, ["renderFps", "render_fps"]) !== undefined
      ? firstNum(q, ["renderFps", "render_fps"], 0)
      : firstNum(fpsObj, ["render"], 0);

    var bitrateMbps = pick(q, ["bitrateMbps", "bitrate_mbps", "bitrate"]) !== undefined
      ? firstNum(q, ["bitrateMbps", "bitrate_mbps", "bitrate"], 0)
      : (isFiniteNumber(q.bitrateBps) ? num(q.bitrateBps) / 1e6 : 0);

    var fecObj = q.fec && typeof q.fec === "object" ? q.fec : null;
    var fecRecoveredPct = pick(q, ["fecRecoveredPct", "fecPct", "fecRecoveredPercent"]) !== undefined
      ? firstNum(q, ["fecRecoveredPct", "fecPct", "fecRecoveredPercent"], 0)
      : (fecObj
        ? (isFiniteNumber(fecObj.recoveredPct)
          ? num(fecObj.recoveredPct)
          : ((num(fecObj.recovered) + num(fecObj.lost)) > 0
            ? (num(fecObj.recovered) / (num(fecObj.recovered) + num(fecObj.lost))) * 100
            : 0))
        : 0);

    var badges = prevBadges || {};
    var codec = normalizeCodec(pick(q, ["codec", "codecName"]), badges.codec || "H.264");
    var chroma = normalizeChroma(pick(q, ["chroma", "chromaSampling", "chroma_subsampling"]), badges.chroma || "4:4:4");
    var rawBitDepth = pick(q, ["bitDepth", "bit_depth"]);
    if (rawBitDepth === undefined && isFiniteNumber(q.bitDepthMinus8)) {
      rawBitDepth = q.bitDepthMinus8 + 8;
    }
    var bitDepth = normalizeBitDepth(rawBitDepth, badges.bitDepth || 8);
    var hdrRaw = pick(q, ["hdr", "hdrEnable", "hdr_enable"]);
    var hdr = hdrRaw !== undefined ? !!hdrRaw : !!badges.hdr;
    var transport = normalizeTransport(pick(q, ["transport", "transportMode"]), badges.transport || "p2p_direct");

    return {
      captureMs: captureMs,
      encodeMs: encodeMs,
      pacerMs: pacerMs,
      networkMs: networkMs,
      decodeMs: decodeMs,
      renderMs: renderMs,
      totalMs: totalMs,
      captureFps: captureFps,
      encodeFps: encodeFps,
      recvFps: recvFps,
      renderFps: renderFps,
      bitrateMbps: bitrateMbps,
      lossPct: firstNum(q, ["lossPct", "loss_pct", "packetLossPct", "packetLossRatePct"], 0),
      fecRecoveredPct: fecRecoveredPct,
      jitterMs: firstNum(q, ["jitterMs", "jitter_ms", "jitter"], 0),
      pliRecoveryMs: firstNum(q, ["pliRecoveryMs", "pliRecovery", "pli_recovery_ms"], 0),
      codec: codec,
      chroma: chroma,
      bitDepth: bitDepth,
      hdr: hdr,
      transport: transport,
      timestamp: pick(q, ["timestamp"]) !== undefined ? pick(q, ["timestamp"]) : now,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Ring buffer                                                      */
  /* ---------------------------------------------------------------- */

  function RingBuffer(capacity) {
    this.capacity = Math.max(1, Math.min(CAPACITY, capacity || CAPACITY));
    if (!capacity) this.capacity = CAPACITY;
    this._buf = new Array(this.capacity);
    this._head = 0; /* next write slot */
    this._count = 0;
  }
  RingBuffer.prototype.push = function (item) {
    this._buf[this._head] = item;
    this._head = (this._head + 1) % this.capacity;
    if (this._count < this.capacity) this._count++;
    return item;
  };
  RingBuffer.prototype.size = function () { return this._count; };
  RingBuffer.prototype.clear = function () {
    this._buf = new Array(this.capacity);
    this._head = 0;
    this._count = 0;
  };
  RingBuffer.prototype.toArray = function () {
    var out = [];
    var start = (this._head - this._count + this.capacity) % this.capacity;
    for (var i = 0; i < this._count; i++) {
      out.push(this._buf[(start + i) % this.capacity]);
    }
    return out;
  };
  RingBuffer.prototype.latest = function () {
    if (this._count === 0) return null;
    return this._buf[(this._head - 1 + this.capacity) % this.capacity];
  };

  /* ---------------------------------------------------------------- */
  /* PerfHudProV11                                                    */
  /* ---------------------------------------------------------------- */

  function PerfHudProV11(opts) {
    if (!(this instanceof PerfHudProV11)) return new PerfHudProV11(opts);
    var o = opts || {};
    this._doc = o.doc || o.document || null;
    this._win = o.win || o.window || null;
    if (!this._win && this._doc && this._doc.defaultView) this._win = this._doc.defaultView;
    this._containerEl = o.containerEl || o.container || o.rootEl || o.el || null;
    this._onSample = typeof o.onSample === "function" ? o.onSample : null;
    this._now = typeof o.now === "function" ? o.now : function () { return Date.now(); };
    this.capacity = o.capacity ? Math.max(1, Math.min(CAPACITY, o.capacity)) : CAPACITY;
    this._ring = new RingBuffer(this.capacity);
    this._expanded = false;
    this._destroyed = false;
    this._dragging = null;
    this._lastKeyEvent = null;
    this._badges = { codec: "H.264", chroma: "4:4:4", bitDepth: 8, hdr: false, transport: "p2p_direct" };

    /* DOM handles (filled by _mount when a document is available). */
    this._rootEl = null;
    this._pillEl = null;
    this._pillTextEl = null;
    this._dotEl = null;
    this._panelEl = null;
    this._headerEl = null;
    this._canvasEl = null;
    this._verdictEl = null;
    this._hintEl = null;
    this._badgesEl = null;
    this._statsEl = null;
    this._stagesEl = null;
    this._toggleBtnEl = null;

    this._boundKeyDown = null;
    this._boundDragMove = null;
    this._boundDragUp = null;

    if (this._doc) this._mount();
    this._updateDom();
  }

  PerfHudProV11.prototype._mount = function () {
    var doc = this._doc;
    if (!doc || typeof doc.createElement !== "function") return;
    var root = doc.createElement("div");
    root.className = "yoyo-perf-hud-pro-v11";
    root.setAttribute("data-testid", "yoyo-perf-hud-pro-v11");
    root.setAttribute("data-expanded", "false");
    root.style.position = "fixed";
    root.style.right = "12px";
    root.style.bottom = "12px";
    root.style.zIndex = "9999";

    /* Compact pill (the capsule toggle button). */
    var pill = doc.createElement("button");
    pill.className = "yoyo-perf-pill";
    pill.setAttribute("type", "button");
    pill.setAttribute("data-testid", "yoyo-perf-pill");
    pill.setAttribute("aria-expanded", "false");
    pill.title = "Perf HUD Pro - click or Ctrl+Shift+O";
    var dot = doc.createElement("span");
    dot.className = "yoyo-perf-dot";
    dot.style.display = "inline-block";
    dot.style.width = "8px";
    dot.style.height = "8px";
    dot.style.borderRadius = "50%";
    dot.style.background = VERDICT_COLORS.excellent;
    dot.style.marginRight = "6px";
    var pillText = doc.createElement("span");
    pillText.className = "yoyo-perf-pill-text";
    pillText.textContent = this._pillText();
    pill.appendChild(dot);
    pill.appendChild(pillText);
    var self = this;
    pill.addEventListener("click", function () { self.toggleExpanded(); });

    /* Expanded pro panel. */
    var panel = doc.createElement("section");
    panel.className = "yoyo-perf-panel";
    panel.setAttribute("data-testid", "yoyo-perf-panel");
    panel.setAttribute("aria-label", "Perf HUD Pro panel");
    panel.hidden = true;
    panel.style.display = "none";
    panel.style.position = "fixed";
    panel.style.right = "12px";
    panel.style.bottom = "52px";
    panel.style.width = "580px";
    panel.style.maxWidth = "92vw";
    panel.style.background = "rgba(10,14,22,0.92)";
    panel.style.color = "#e5eef7";
    panel.style.border = "1px solid rgba(148,197,255,0.35)";
    panel.style.borderRadius = "12px";
    panel.style.padding = "0";
    panel.style.fontFamily = "system-ui, sans-serif";
    panel.style.fontSize = "12px";

    var header = doc.createElement("div");
    header.className = "yoyo-perf-header";
    header.setAttribute("data-testid", "yoyo-perf-header");
    header.style.cursor = "move";
    header.style.padding = "8px 10px";
    header.style.borderBottom = "1px solid rgba(148,197,255,0.25)";
    header.style.fontWeight = "600";
    var title = doc.createElement("span");
    title.textContent = "Perf HUD Pro";
    title.style.marginRight = "8px";
    var toggleBtn = doc.createElement("button");
    toggleBtn.className = "yoyo-perf-toggle";
    toggleBtn.setAttribute("type", "button");
    toggleBtn.setAttribute("data-testid", "yoyo-perf-toggle");
    toggleBtn.textContent = "Collapse (Ctrl+Shift+O)";
    toggleBtn.addEventListener("click", function () { self.toggleExpanded(false); });
    header.appendChild(title);
    header.appendChild(toggleBtn);

    var canvas = null;
    try {
      canvas = doc.createElement("canvas");
    } catch (e) {
      canvas = null;
    }
    if (canvas) {
      canvas.className = "yoyo-perf-canvas";
      canvas.setAttribute("data-testid", "yoyo-perf-canvas");
      canvas.width = 560;
      canvas.height = 220;
      canvas.style.width = "100%";
      canvas.style.display = "block";
    }

    var verdict = doc.createElement("div");
    verdict.className = "yoyo-perf-verdict";
    verdict.setAttribute("data-testid", "yoyo-perf-verdict");
    verdict.style.padding = "6px 10px 0";
    verdict.style.fontWeight = "600";

    var hint = doc.createElement("div");
    hint.className = "yoyo-perf-hint";
    hint.setAttribute("data-testid", "yoyo-perf-hint");
    hint.style.padding = "2px 10px 0";
    hint.style.color = "#9fb6cc";

    var badges = doc.createElement("div");
    badges.className = "yoyo-perf-badges";
    badges.setAttribute("data-testid", "yoyo-perf-badges");
    badges.style.padding = "6px 10px 0";

    var stats = doc.createElement("div");
    stats.className = "yoyo-perf-stats";
    stats.setAttribute("data-testid", "yoyo-perf-stats");
    stats.style.padding = "6px 10px 0";
    stats.style.lineHeight = "1.5";

    var stages = doc.createElement("div");
    stages.className = "yoyo-perf-stages";
    stages.setAttribute("data-testid", "yoyo-perf-stages");
    stages.style.padding = "6px 10px 10px";
    stages.style.lineHeight = "1.5";

    panel.appendChild(header);
    if (canvas) panel.appendChild(canvas);
    panel.appendChild(verdict);
    panel.appendChild(hint);
    panel.appendChild(badges);
    panel.appendChild(stats);
    panel.appendChild(stages);

    root.appendChild(pill);
    root.appendChild(panel);
    this._rootEl = root;
    this._pillEl = pill;
    this._pillTextEl = pillText;
    this._dotEl = dot;
    this._panelEl = panel;
    this._headerEl = header;
    this._canvasEl = canvas;
    this._verdictEl = verdict;
    this._hintEl = hint;
    this._badgesEl = badges;
    this._statsEl = stats;
    this._stagesEl = stages;
    this._toggleBtnEl = toggleBtn;

    /* Draggable panel via its header. */
    var onDragStart = function (ev) { self._onDragStart(ev); };
    header.addEventListener("pointerdown", onDragStart);
    header.addEventListener("mousedown", onDragStart);

    /* Keyboard toggle: Ctrl+Shift+O. */
    this._boundKeyDown = function (ev) { self.handleKeyDown(ev); };
    if (this._win && typeof this._win.addEventListener === "function") {
      this._win.addEventListener("keydown", this._boundKeyDown);
    }
    if (this._doc && typeof this._doc.addEventListener === "function") {
      this._doc.addEventListener("keydown", this._boundKeyDown);
    }

    var host = this._containerEl;
    if (!host && doc.body) host = doc.body;
    if (host && typeof host.appendChild === "function") host.appendChild(root);
  };

  /* ---------------- sampling / ring buffer ---------------- */

  PerfHudProV11.prototype.pushSample = function (qos) {
    if (this._destroyed) return null;
    if (!qos || typeof qos !== "object") return null;
    var sample = normalizeSample(qos, this._badges, this._now());
    this._badges = {
      codec: sample.codec,
      chroma: sample.chroma,
      bitDepth: sample.bitDepth,
      hdr: sample.hdr,
      transport: sample.transport,
    };
    /* Deep-clone so later caller mutation cannot corrupt history. */
    var stored = {
      captureMs: sample.captureMs, encodeMs: sample.encodeMs,
      pacerMs: sample.pacerMs, networkMs: sample.networkMs,
      decodeMs: sample.decodeMs, renderMs: sample.renderMs,
      totalMs: sample.totalMs,
      captureFps: sample.captureFps, encodeFps: sample.encodeFps,
      recvFps: sample.recvFps, renderFps: sample.renderFps,
      bitrateMbps: sample.bitrateMbps, lossPct: sample.lossPct,
      fecRecoveredPct: sample.fecRecoveredPct, jitterMs: sample.jitterMs,
      pliRecoveryMs: sample.pliRecoveryMs,
      codec: sample.codec, chroma: sample.chroma,
      bitDepth: sample.bitDepth, hdr: sample.hdr,
      transport: sample.transport, timestamp: sample.timestamp,
    };
    this._ring.push(stored);
    this._updateDom();
    if (this._onSample) {
      try { this._onSample(stored); } catch (e) { /* listener faults never break sampling */ }
    }
    return stored;
  };

  PerfHudProV11.prototype.handleMessage = function (msg) {
    if (!msg || typeof msg !== "object" || this._destroyed) return false;
    if (msg.type === "media.qos.stats") {
      this.pushSample(msg);
      return true;
    }
    if (msg.type === "media.color.config") {
      this._badges = {
        codec: normalizeCodec(pick(msg, ["codec", "codecName"]), this._badges.codec),
        chroma: normalizeChroma(pick(msg, ["chroma", "chromaSampling"]), this._badges.chroma),
        bitDepth: normalizeBitDepth(
          isFiniteNumber(msg.bitDepthMinus8) ? msg.bitDepthMinus8 + 8 : pick(msg, ["bitDepth", "bit_depth"]),
          this._badges.bitDepth
        ),
        hdr: pick(msg, ["hdr", "hdrEnable"]) !== undefined ? !!pick(msg, ["hdr", "hdrEnable"]) : this._badges.hdr,
        transport: normalizeTransport(pick(msg, ["transport"]), this._badges.transport),
      };
      this._updateDom();
      return true;
    }
    return false;
  };

  PerfHudProV11.prototype.getSamples = function () {
    return this._ring.toArray().slice();
  };

  PerfHudProV11.prototype.getLatest = function () {
    return this._ring.latest();
  };
  PerfHudProV11.prototype.latest = PerfHudProV11.prototype.getLatest;

  PerfHudProV11.prototype.size = function () { return this._ring.size(); };
  PerfHudProV11.prototype.sampleCount = function () { return this._ring.size(); };
  PerfHudProV11.prototype.clear = function () {
    this._ring.clear();
    this._updateDom();
  };

  PerfHudProV11.prototype.getBadges = function () {
    var latest = this._ring.latest();
    var b = latest ? {
      codec: latest.codec, chroma: latest.chroma, bitDepth: latest.bitDepth,
      hdr: latest.hdr, transport: latest.transport,
    } : {
      codec: this._badges.codec, chroma: this._badges.chroma,
      bitDepth: this._badges.bitDepth, hdr: this._badges.hdr,
      transport: this._badges.transport,
    };
    b.codecLabel = b.codec;
    b.transportLabel = transportLabel(b.transport);
    b.bitDepthLabel = String(b.bitDepth) + "-bit";
    b.hdrLabel = b.hdr ? "HDR" : "SDR";
    return b;
  };
  PerfHudProV11.prototype.capabilityBadges = PerfHudProV11.prototype.getBadges;

  /* ---------------- percentiles / rolling stats ---------------- */

  PerfHudProV11.prototype._values = function (field) {
    var samples = this._ring.toArray();
    var out = [];
    for (var i = 0; i < samples.length; i++) {
      var v = samples[i][field];
      if (isFiniteNumber(v)) out.push(v);
    }
    return out;
  };

  PerfHudProV11.prototype.getPercentile = function (field, p) {
    return percentile(this._values(field || "totalMs"), p);
  };

  PerfHudProV11.prototype.getPercentiles = function (field) {
    var values = this._values(field || "totalMs");
    if (values.length === 0) {
      return { p50: 0, p95: 0, p99: 0, avg: 0, min: 0, max: 0, count: 0 };
    }
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var sum = 0;
    for (var i = 0; i < sorted.length; i++) sum += sorted[i];
    return {
      p50: percentile(values, 50),
      p95: percentile(values, 95),
      p99: percentile(values, 99),
      avg: sum / sorted.length,
      min: sorted[0],
      max: sorted[sorted.length - 1],
      count: sorted.length,
    };
  };
  PerfHudProV11.prototype.percentilesFor = PerfHudProV11.prototype.getPercentiles;
  PerfHudProV11.prototype.statsFor = PerfHudProV11.prototype.getPercentiles;

  PerfHudProV11.prototype.getStats = function () {
    var latest = this._ring.latest();
    return {
      count: this._ring.size(),
      capacity: this.capacity,
      totalMs: this.getPercentiles("totalMs"),
      captureMs: this.getPercentiles("captureMs"),
      encodeMs: this.getPercentiles("encodeMs"),
      pacerMs: this.getPercentiles("pacerMs"),
      networkMs: this.getPercentiles("networkMs"),
      decodeMs: this.getPercentiles("decodeMs"),
      renderMs: this.getPercentiles("renderMs"),
      jitterMs: this.getPercentiles("jitterMs"),
      lossPct: this.getPercentiles("lossPct"),
      bitrateMbps: this.getPercentiles("bitrateMbps"),
      captureFps: this.getPercentiles("captureFps"),
      encodeFps: this.getPercentiles("encodeFps"),
      recvFps: this.getPercentiles("recvFps"),
      renderFps: this.getPercentiles("renderFps"),
      latest: latest,
      badges: this.getBadges(),
      verdict: this.getVerdict(),
      waterfall: this.getWaterfall(),
    };
  };
  PerfHudProV11.prototype.getRollingStats = PerfHudProV11.prototype.getStats;

  /* ---------------- waterfall ---------------- */

  PerfHudProV11.prototype.getWaterfall = function (sample) {
    var s = sample || this._ring.latest();
    var base = s || {
      captureMs: 0, encodeMs: 0, pacerMs: 0, networkMs: 0,
      decodeMs: 0, renderMs: 0, totalMs: 0,
    };
    var raw = {
      capture: num(base.captureMs),
      encode: num(base.encodeMs),
      network: num(base.pacerMs) + num(base.networkMs),
      decode: num(base.decodeMs),
      render: num(base.renderMs),
    };
    var sum = raw.capture + raw.encode + raw.network + raw.decode + raw.render;
    var stages = STAGES.map(function (st) {
      var ms = raw[st.key];
      return {
        key: st.key,
        name: st.name,
        ms: ms,
        pct: sum > 0 ? (ms / sum) * 100 : 0,
        color: st.color,
      };
    });
    return { stages: stages, sumMs: sum, totalMs: num(base.totalMs) || sum };
  };

  /* ---------------- verdict engine ---------------- */

  PerfHudProV11.prototype.getVerdict = function () {
    var latest = this._ring.latest();
    if (!latest) {
      return {
        verdict: "excellent", level: "excellent", label: "Excellent",
        color: VERDICT_COLORS.excellent,
        hint: "No samples yet", bottleneck: "No samples yet",
      };
    }
    var pct = this.getPercentiles("totalMs");
    var total = Math.max(num(latest.totalMs), pct.p95);
    var jitter = num(latest.jitterMs);
    var loss = num(latest.lossPct);
    var renderFps = num(latest.renderFps);
    var pli = num(latest.pliRecoveryMs);

    var verdict;
    if (total >= 100 || loss >= 8 || jitter >= 25 || pli >= 300 || (renderFps > 0 && renderFps < 24)) {
      verdict = "critical";
    } else if (total >= 50 || loss >= 3 || jitter >= 15 || (renderFps > 0 && renderFps < 45)) {
      verdict = "degraded";
    } else if (total >= 28 || loss >= 1 || jitter >= 8 || (renderFps > 0 && renderFps < 58)) {
      verdict = "good";
    } else {
      verdict = "excellent";
    }

    var wf = this.getWaterfall(latest);
    var hint;
    if (jitter >= 15) {
      hint = "Network jitter (" + fmtMs(jitter) + "ms)";
    } else if (loss >= 5) {
      hint = "Packet loss (" + String(round1(loss)) + "%)";
    } else if (pli >= 200) {
      hint = "PLI recovery (" + fmtMs(pli) + "ms)";
    } else {
      var top = null;
      for (var i = 0; i < wf.stages.length; i++) {
        if (!top || wf.stages[i].ms > top.ms) top = wf.stages[i];
      }
      if (top && top.ms >= 8) {
        if (top.key === "decode") {
          hint = "Decode lag (" + fmtMs(top.ms) + "ms)";
        } else {
          hint = top.name + " bottleneck (" + fmtMs(top.ms) + "ms)";
        }
      } else {
        hint = "No bottleneck - healthy pipeline";
      }
    }

    return {
      verdict: verdict,
      level: verdict,
      label: verdict.charAt(0).toUpperCase() + verdict.slice(1),
      color: VERDICT_COLORS[verdict],
      hint: hint,
      bottleneck: hint,
      totalMs: total,
      p95Ms: pct.p95,
    };
  };
  PerfHudProV11.prototype.computeVerdict = PerfHudProV11.prototype.getVerdict;
  PerfHudProV11.prototype.health = PerfHudProV11.prototype.getVerdict;

  /* ---------------- pill text ---------------- */

  PerfHudProV11.prototype._pillText = function () {
    var latest = this._ring.latest();
    var b = this.getBadges();
    if (!latest) {
      return "\u2014 ms \u00B7 \u2014 FPS \u00B7 " + b.codec + " " + b.chroma + " \u00B7 " + b.transportLabel;
    }
    return fmtMs(latest.totalMs) + "ms \u00B7 " + fmtMs(latest.renderFps) + " FPS \u00B7 " +
      b.codec + " " + b.chroma + " \u00B7 " + b.transportLabel;
  };
  PerfHudProV11.prototype.getPillText = PerfHudProV11.prototype._pillText;
  PerfHudProV11.prototype.compactText = PerfHudProV11.prototype._pillText;

  /* ---------------- expanded / toggle / keyboard ---------------- */

  PerfHudProV11.prototype.isExpanded = function () { return !!this._expanded; };

  PerfHudProV11.prototype.setExpanded = function (expanded) {
    this._expanded = !!expanded;
    if (this._rootEl) this._rootEl.setAttribute("data-expanded", this._expanded ? "true" : "false");
    if (this._pillEl) this._pillEl.setAttribute("aria-expanded", this._expanded ? "true" : "false");
    if (this._panelEl) {
      this._panelEl.hidden = !this._expanded;
      this._panelEl.style.display = this._expanded ? "block" : "none";
    }
    if (this._expanded) {
      this._updateDom();
      if (this._canvasEl) this.renderGraph(this._canvasEl);
    }
    return this._expanded;
  };

  PerfHudProV11.prototype.toggleExpanded = function (force) {
    if (force !== undefined) return this.setExpanded(force);
    return this.setExpanded(!this._expanded);
  };
  PerfHudProV11.prototype.toggle = PerfHudProV11.prototype.toggleExpanded;

  PerfHudProV11.prototype.handleKeyDown = function (ev) {
    if (!ev || this._destroyed) return false;
    /* The same event object may reach both win and doc listeners. */
    if (this._lastKeyEvent === ev) return false;
    var key = String(ev.key || "").toLowerCase();
    var code = String(ev.code || "");
    var isO = key === "o" || code === "KeyO";
    if (isO && ev.ctrlKey && ev.shiftKey) {
      this._lastKeyEvent = ev;
      if (typeof ev.preventDefault === "function") ev.preventDefault();
      this.toggleExpanded();
      return true;
    }
    return false;
  };

  /* ---------------- dragging ---------------- */

  PerfHudProV11.prototype._onDragStart = function (ev) {
    if (!ev || !this._panelEl || this._dragging) return;
    var currentLeft = 0;
    var currentTop = 0;
    try {
      var rect = (typeof this._panelEl.getBoundingClientRect === "function")
        ? this._panelEl.getBoundingClientRect() : null;
      if (rect && isFiniteNumber(rect.left)) currentLeft = rect.left;
      if (rect && isFiniteNumber(rect.top)) currentTop = rect.top;
    } catch (e) { /* headless rects may throw; fall through to styles */ }
    var styleLeft = parseFloat((this._panelEl.style && this._panelEl.style.left) || "");
    var styleTop = parseFloat((this._panelEl.style && this._panelEl.style.top) || "");
    if (isFiniteNumber(styleLeft)) currentLeft = styleLeft;
    if (isFiniteNumber(styleTop)) currentTop = styleTop;
    var clientX = num(ev.clientX);
    var clientY = num(ev.clientY);
    this._dragging = { offsetX: clientX - currentLeft, offsetY: clientY - currentTop };
    var self = this;
    if (!this._boundDragMove) {
      this._boundDragMove = function (e) { self._onDragMove(e); };
      this._boundDragUp = function () { self._onDragEnd(); };
    }
    var targets = [];
    if (this._doc && typeof this._doc.addEventListener === "function") targets.push(this._doc);
    if (this._win && typeof this._win.addEventListener === "function" && this._win !== this._doc) targets.push(this._win);
    for (var i = 0; i < targets.length; i++) {
      targets[i].addEventListener("pointermove", this._boundDragMove);
      targets[i].addEventListener("mousemove", this._boundDragMove);
      targets[i].addEventListener("pointerup", this._boundDragUp);
      targets[i].addEventListener("mouseup", this._boundDragUp);
    }
  };

  PerfHudProV11.prototype._onDragMove = function (ev) {
    if (!this._dragging || !this._panelEl || !ev) return;
    var left = num(ev.clientX) - this._dragging.offsetX;
    var top = num(ev.clientY) - this._dragging.offsetY;
    if (left < 0) left = 0;
    if (top < 0) top = 0;
    this._panelEl.style.left = String(Math.round(left)) + "px";
    this._panelEl.style.top = String(Math.round(top)) + "px";
    this._panelEl.style.right = "auto";
    this._panelEl.style.bottom = "auto";
  };

  PerfHudProV11.prototype._onDragEnd = function () {
    if (!this._dragging) return;
    this._dragging = null;
    var targets = [];
    if (this._doc && typeof this._doc.removeEventListener === "function") targets.push(this._doc);
    if (this._win && typeof this._win.removeEventListener === "function" && this._win !== this._doc) targets.push(this._win);
    for (var i = 0; i < targets.length; i++) {
      if (this._boundDragMove) {
        targets[i].removeEventListener("pointermove", this._boundDragMove);
        targets[i].removeEventListener("mousemove", this._boundDragMove);
      }
      if (this._boundDragUp) {
        targets[i].removeEventListener("pointerup", this._boundDragUp);
        targets[i].removeEventListener("mouseup", this._boundDragUp);
      }
    }
  };

  /* ---------------- canvas renderer ---------------- */

  PerfHudProV11.prototype.renderGraph = function (canvas) {
    if (!canvas || typeof canvas.getContext !== "function") return false;
    var ctx = null;
    try {
      ctx = canvas.getContext("2d");
    } catch (e) {
      return false;
    }
    if (!ctx) return false; /* headless / happy-dom without 2D canvas */

    var width = num(canvas.width, 560) || 560;
    var height = num(canvas.height, 220) || 220;
    function call(name, args) {
      if (typeof ctx[name] === "function") {
        try { return ctx[name].apply(ctx, args || []); } catch (e) { return undefined; }
      }
      return undefined;
    }

    /* Background. */
    ctx.fillStyle = "#0b1220";
    call("fillRect", [0, 0, width, height]);

    var pad = 10;
    var availW = Math.max(10, width - pad * 2);
    var wf = this.getWaterfall();
    var pct = this.getPercentiles("totalMs");

    /* (a) 5-stage stacked latency waterfall bar. */
    var barY = 12;
    var barH = 26;
    ctx.font = "11px system-ui, sans-serif";
    ctx.fillStyle = "#cfe3f5";
    call("fillText", ["Latency waterfall (5-stage) p50 " + fmtMs(pct.p50) + "ms p95 " + fmtMs(pct.p95) + "ms p99 " + fmtMs(pct.p99) + "ms", pad, barY - 2 < 10 ? 10 : barY - 2]);
    barY = 18;
    var x = pad;
    var labelY = barY + barH + 14;
    for (var i = 0; i < wf.stages.length; i++) {
      var st = wf.stages[i];
      var segW = wf.sumMs > 0 ? (st.ms / wf.sumMs) * availW : 0;
      if (segW > 0) {
        ctx.fillStyle = st.color;
        call("fillRect", [x, barY, segW, barH]);
      }
      ctx.fillStyle = st.color;
      call("fillText", [st.name + " " + fmtMs(st.ms) + "ms", x, labelY]);
      x += segW;
    }
    if (wf.sumMs <= 0) {
      ctx.fillStyle = "#5b7186";
      call("fillRect", [pad, barY, availW, barH]);
      call("fillText", ["No samples yet", pad, labelY]);
    }

    /* (b1) Total-latency sparkline. */
    var samples = this._ring.toArray();
    var latTop = labelY + 16;
    var latH = 52;
    var latBottom = latTop + latH;
    ctx.strokeStyle = "rgba(148,197,255,0.35)";
    ctx.fillStyle = "#9fb6cc";
    call("strokeRect", [pad, latTop, availW, latH]);
    call("fillText", ["Total latency ms", pad, latTop - 4]);
    this._drawSparkline(ctx, samples, "totalMs", pad, latTop, availW, latH, "#f59e0b", 150);

    /* (b2) Dual FPS / bitrate sparkline. */
    var fpsTop = latBottom + 26;
    var fpsH = Math.max(20, height - fpsTop - 18);
    var fpsBottom = fpsTop + fpsH;
    ctx.strokeStyle = "rgba(148,197,255,0.35)";
    ctx.fillStyle = "#9fb6cc";
    call("strokeRect", [pad, fpsTop, availW, fpsH]);
    call("fillText", ["FPS / bitrate", pad, fpsTop - 4]);
    this._drawSparkline(ctx, samples, "renderFps", pad, fpsTop, availW, fpsH, "#22d3ee", 120);
    this._drawSparkline(ctx, samples, "bitrateMbps", pad, fpsTop, availW, fpsH, "#34d399", 50);

    void fpsBottom;
    return true;
  };
  PerfHudProV11.prototype.drawGraph = PerfHudProV11.prototype.renderGraph;
  PerfHudProV11.prototype.renderCanvas = PerfHudProV11.prototype.renderGraph;

  PerfHudProV11.prototype._drawSparkline = function (ctx, samples, field, x0, y0, w, h, color, maxScale) {
    if (!samples || samples.length === 0 || typeof ctx.beginPath !== "function") return;
    var scale = maxScale;
    var max = 0;
    var i;
    for (i = 0; i < samples.length; i++) {
      var v = num(samples[i][field]);
      if (v > max) max = v;
    }
    if (max > scale) scale = max;
    if (scale <= 0) scale = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    try { ctx.beginPath(); } catch (e) { return; }
    for (i = 0; i < samples.length; i++) {
      var px = samples.length === 1 ? x0 : x0 + (i / (samples.length - 1)) * w;
      var py = y0 + h - (num(samples[i][field]) / scale) * h;
      if (i === 0) {
        if (typeof ctx.moveTo === "function") ctx.moveTo(px, py);
      } else if (typeof ctx.lineTo === "function") {
        ctx.lineTo(px, py);
      }
    }
    if (typeof ctx.stroke === "function") {
      try { ctx.stroke(); } catch (e) { /* mock/partial contexts */ }
    }
  };

  /* ---------------- DOM update ---------------- */

  PerfHudProV11.prototype._updateDom = function () {
    if (!this._rootEl) return;
    var latest = this._ring.latest();
    var verdict = this.getVerdict();
    var badges = this.getBadges();
    var pct = this.getPercentiles("totalMs");
    if (this._pillTextEl) this._pillTextEl.textContent = this._pillText();
    if (this._dotEl) this._dotEl.style.background = verdict.color;
    if (this._rootEl) this._rootEl.setAttribute("data-verdict", verdict.verdict);

    if (this._verdictEl) {
      this._verdictEl.textContent = "Verdict: " + verdict.label;
      this._verdictEl.style.color = verdict.color;
      this._verdictEl.setAttribute("data-verdict", verdict.verdict);
    }
    if (this._hintEl) this._hintEl.textContent = verdict.hint;

    if (this._badgesEl) {
      var badgeParts = [
        badges.codec,
        badges.chroma,
        badges.bitDepthLabel + (badges.hdr ? " HDR" : " SDR"),
        badges.transportLabel,
      ];
      this._badgesEl.textContent = badgeParts.join(" · ");
      this._badgesEl.setAttribute("data-codec", badges.codec);
      this._badgesEl.setAttribute("data-chroma", badges.chroma);
      this._badgesEl.setAttribute("data-bit-depth", String(badges.bitDepth));
      this._badgesEl.setAttribute("data-hdr", badges.hdr ? "true" : "false");
      this._badgesEl.setAttribute("data-transport", badges.transport);
    }

    if (this._statsEl && latest) {
      var fpsPct = this.getPercentiles("renderFps");
      this._statsEl.textContent =
        "Latency p50 " + fmtMs(pct.p50) + "ms · p95 " + fmtMs(pct.p95) + "ms · p99 " + fmtMs(pct.p99) + "ms" +
        " | Capture " + fmtMs(latest.captureFps) + " FPS · Encode " + fmtMs(latest.encodeFps) +
        " FPS · Recv " + fmtMs(latest.recvFps) + " FPS · Render " + fmtMs(latest.renderFps) +
        " FPS (p50 " + fmtMs(fpsPct.p50) + ")" +
        " | Bitrate " + round1(latest.bitrateMbps) + " Mbps · Loss " + round1(latest.lossPct) +
        "% · FEC recovered " + round1(latest.fecRecoveredPct) + "% · Jitter " + fmtMs(latest.jitterMs) +
        "ms · PLI recovery " + fmtMs(latest.pliRecoveryMs) + "ms" +
        " | Samples " + this._ring.size() + "/" + this.capacity;
    } else if (this._statsEl) {
      this._statsEl.textContent = "No samples yet";
    }

    if (this._stagesEl) {
      var wf = this.getWaterfall();
      var parts = [];
      for (var i = 0; i < wf.stages.length; i++) {
        parts.push(wf.stages[i].name + " " + fmtMs(wf.stages[i].ms) + "ms (" + round1(wf.stages[i].pct) + "%)");
      }
      this._stagesEl.textContent = parts.join(" · ");
    }

    if (this._expanded && this._canvasEl) {
      this.renderGraph(this._canvasEl);
    }
  };
  PerfHudProV11.prototype.update = PerfHudProV11.prototype._updateDom;
  PerfHudProV11.prototype.render = PerfHudProV11.prototype._updateDom;

  PerfHudProV11.prototype.getRootEl = function () { return this._rootEl; };
  PerfHudProV11.prototype.getPanelEl = function () { return this._panelEl; };
  PerfHudProV11.prototype.getPillEl = function () { return this._pillEl; };
  PerfHudProV11.prototype.getCanvasEl = function () { return this._canvasEl; };

  PerfHudProV11.prototype.destroy = function () {
    this._destroyed = true;
    this._onDragEnd();
    if (this._boundKeyDown) {
      if (this._win && typeof this._win.removeEventListener === "function") {
        this._win.removeEventListener("keydown", this._boundKeyDown);
      }
      if (this._doc && typeof this._doc.removeEventListener === "function") {
        this._doc.removeEventListener("keydown", this._boundKeyDown);
      }
    }
    if (this._rootEl && this._rootEl.parentNode && typeof this._rootEl.parentNode.removeChild === "function") {
      try { this._rootEl.parentNode.removeChild(this._rootEl); } catch (e) { /* detached already */ }
    }
    this._rootEl = null;
  };

  function createPerfHudProV11(opts) {
    return new PerfHudProV11(opts);
  }

  return {
    PerfHudProV11: PerfHudProV11,
    PerfHudPro: PerfHudProV11,
    RingBuffer: RingBuffer,
    createPerfHudProV11: createPerfHudProV11,
    create: createPerfHudProV11,
    CAPACITY: CAPACITY,
    RING_CAPACITY: CAPACITY,
    STAGES: STAGES,
    STAGE_COLORS: STAGE_COLORS,
    VERDICT_COLORS: VERDICT_COLORS,
    TRANSPORT_LABELS: TRANSPORT_LABELS,
    percentile: percentile,
    transportLabel: transportLabel,
    normalizeSample: function (qos) { return normalizeSample(qos, null, Date.now()); },
  };
});
