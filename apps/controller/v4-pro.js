/* YoYoRemote controller — v4/v5 pro module (flagship web app).
 *
 * Zero bundler, classic browser script. Exposes window.YoYoV4 (also CJS export):
 *   - DISCONNECT_COPY  graded disconnect copy table (zh/en/severity per canonical code)
 *   - PtyMuxPanel      persistent detachable PTY multiplexer switcher (uuyc-mux parity)
 *   - DisconnectBanner graded disconnect severity banner (info/warn/error)
 *   - CodecPolicyCard  codec-policy diagnostics chips (UU streamer-config parity)
 *   - RecordControl    session recording indicator + toggle
 *
 * Every mount point is optional: missing elements are skipped silently, so the
 * DOM-only tests (which eval app.js alone) keep passing with zero JS errors.
 */
(function (root) {
  "use strict";

  function byId(id, doc) {
    var d = doc || document;
    return d && typeof d.getElementById === "function" ? d.getElementById(id) : null;
  }

  function on(el, ev, fn) {
    if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
  }

  // ---------------------------------------------------------------------------
  // Shared graded disconnect copy — mirrors packages/protocol/src/codec-policy.ts
  // DISCONNECT_COPY for all 8 canonical room.ended.reason codes.
  // ---------------------------------------------------------------------------

  var DISCONNECT_COPY = {
    peer_disconnected: {
      zh: "对方已断开连接",
      en: "The other side disconnected",
      severity: "info",
    },
    kicked: {
      zh: "你已被移出会话",
      en: "You were kicked from the session",
      severity: "warn",
    },
    network_lost: {
      zh: "网络连接丢失，正在尝试重连",
      en: "Network lost — attempting to reconnect",
      severity: "warn",
    },
    all_disconnected: {
      zh: "所有连接已断开",
      en: "All connections have been closed",
      severity: "error",
    },
    power_action: {
      zh: "对端设备执行了电源操作，连接已结束",
      en: "The remote device performed a power action; the session ended",
      severity: "info",
    },
    session_replaced: {
      zh: "会话已被新的连接取代",
      en: "This session was replaced by a new one",
      severity: "info",
    },
    ended_by_controller: {
      zh: "控制端结束了本次会话",
      en: "The session was ended by the controlling side",
      severity: "info",
    },
    disconnect_lock: {
      zh: "连接已锁定，会话结束",
      en: "Connection locked; the session ended",
      severity: "warn",
    },
  };

  /** Canonical graded disconnect reasons (UI switch exhaustiveness). */
  var DISCONNECT_REASONS = [
    "peer_disconnected",
    "kicked",
    "network_lost",
    "all_disconnected",
    "power_action",
    "session_replaced",
    "ended_by_controller",
    "disconnect_lock",
  ];

  /**
   * Map raw `room.ended.reason` strings (server/agent dialects) to canonical.
   * Mirrors classifyDisconnectReason() in packages/protocol/src/codec-policy.ts.
   */
  function classifyDisconnectReason(raw) {
    var value = String(raw == null ? "" : raw).trim().toLowerCase();
    if (!value) return "peer_disconnected";
    if (DISCONNECT_REASONS.indexOf(value) !== -1) return value;
    if (value.indexOf("kick") !== -1 || value.indexOf("ban") !== -1) return "kicked";
    if (
      value.indexOf("power:") === 0 ||
      value.indexOf("power") !== -1 ||
      value === "shutdown" ||
      value === "reboot" ||
      value === "sleep" ||
      value === "hibernate"
    ) {
      return "power_action";
    }
    if (
      value.indexOf("replaced") !== -1 ||
      value.indexOf("takeover") !== -1 ||
      value.indexOf("new room") !== -1 ||
      value.indexOf("new_room") !== -1
    ) {
      return "session_replaced";
    }
    if (value.indexOf("lock") !== -1) return "disconnect_lock";
    if ((value.indexOf("end") !== -1 || value.indexOf("close") !== -1) && value.indexOf("controller") !== -1) {
      return "ended_by_controller";
    }
    if (value === "end" || value === "ended" || value === "closed") return "ended_by_controller";
    if (value.indexOf("all") !== -1) return "all_disconnected";
    if (
      value.indexOf("timeout") !== -1 ||
      value.indexOf("network") !== -1 ||
      value === "net" ||
      value.indexOf("lost") !== -1 ||
      value.indexOf("unreachable") !== -1
    ) {
      return "network_lost";
    }
    return "peer_disconnected";
  }

  // ---------------------------------------------------------------------------
  // Small DOM helpers
  // ---------------------------------------------------------------------------

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function formatBytes(bytes) {
    var n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function formatDuration(seconds) {
    var n = Math.max(0, Math.floor(Number(seconds) || 0));
    var h = Math.floor(n / 3600);
    var m = Math.floor((n % 3600) / 60);
    var s = n % 60;
    function pad(x) { return x < 10 ? "0" + x : String(x); }
    return h > 0 ? pad(h) + ":" + pad(m) + ":" + pad(s) : pad(m) + ":" + pad(s);
  }

  // ---------------------------------------------------------------------------
  // Persistent PTY mux panel — 持久 PTY 多路复用切换器
  // ---------------------------------------------------------------------------

  function PtyMuxPanel(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.sessions = [];
    this.listEl = byId("pty-mux-list", this.doc);
    this._bind();
  }

  PtyMuxPanel.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  PtyMuxPanel.prototype._bind = function () {
    var self = this;
    var listBtn = byId("btn-pty-list", this.doc);
    if (listBtn) {
      on(listBtn, "click", function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        self._hook("list")();
      });
    }
    var newBtn = byId("btn-pty-new", this.doc);
    if (newBtn) {
      on(newBtn, "click", function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        self._hook("open")();
      });
    }
  };

  /**
   * Render live & detached PTY rows into #pty-mux-list.
   *
   * Each session (PtyMuxSessionInfo-shaped) becomes a row with:
   *   - name + ptyId label
   *   - status pill: 已连接 (attached) / 后台保活 (detached, background-keepalive)
   *   - scrollback size badge
   *   - 分离 button -> hooks.detach(ptyId)  (attached sessions only)
   *   - 重连 button -> hooks.attach(ptyId)  (detached sessions only)
   *   - 关闭 button -> hooks.close(ptyId)
   */
  PtyMuxPanel.prototype.setSessions = function (sessions) {
    this.sessions = sessions || [];
    var self = this;
    var list = this.listEl;
    if (!list) return;
    list.textContent = "";

    if (!this.sessions.length) {
      var empty = el(this.doc, "p", "empty", "暂无后台会话");
      list.appendChild(empty);
      return;
    }

    this.sessions.forEach(function (s) {
      var row = el(self.doc, "div", "pty-row");
      row.setAttribute("data-pty-id", s.ptyId || "");

      var label = el(self.doc, "span", "pty-name");
      label.textContent = (s.name || "终端") + " #" + (s.ptyId || "?");
      row.appendChild(label);

      // Status pill: attached -> 已连接; detached (background-keepalive) -> 后台保活.
      var pill = el(self.doc, "span", "pty-pill");
      if (s.detached) {
        pill.textContent = "后台保活";
        pill.setAttribute("data-status", "detached");
      } else {
        pill.textContent = "已连接";
        pill.setAttribute("data-status", "attached");
      }
      row.appendChild(pill);

      // Scrollback size badge.
      var badge = el(self.doc, "span", "pty-scrollback");
      badge.textContent = formatBytes(s.scrollbackBytes || 0);
      row.appendChild(badge);

      if (!s.detached) {
        var detach = self.doc.createElement("button");
        detach.type = "button";
        detach.className = "btn small pty-detach";
        detach.textContent = "分离";
        on(detach, "click", function () { self._hook("detach")(s.ptyId); });
        row.appendChild(detach);
      } else {
        var attach = self.doc.createElement("button");
        attach.type = "button";
        attach.className = "btn small pty-attach";
        attach.textContent = "重连";
        on(attach, "click", function () { self._hook("attach")(s.ptyId); });
        row.appendChild(attach);
      }

      var close = self.doc.createElement("button");
      close.type = "button";
      close.className = "btn small pty-close";
      close.textContent = "关闭";
      on(close, "click", function () { self._hook("close")(s.ptyId); });
      row.appendChild(close);

      list.appendChild(row);
    });
  };

  // ---------------------------------------------------------------------------
  // Graded disconnect banner — 分级断连横幅
  // ---------------------------------------------------------------------------

  function DisconnectBanner(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.bannerEl = byId("disconnect-banner", this.doc);
  }

  DisconnectBanner.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  /**
   * Render a graded-severity banner for the given canonical disconnectCode.
   * Unknown / empty codes fall back to peer_disconnected (canonical default).
   * `rawReason` (when non-canonical) is shown as the detail line.
   */
  DisconnectBanner.prototype.show = function (disconnectCode, rawReason) {
    var banner = this.bannerEl;
    if (!banner) return null;

    var canonical = classifyDisconnectReason(disconnectCode);
    var copy = DISCONNECT_COPY[canonical];

    banner.setAttribute("data-severity", copy.severity);
    banner.setAttribute("data-code", canonical);
    banner.hidden = false;
    banner.textContent = "";

    var doc = this.doc;
    var msg = el(doc, "span", "disconnect-message", copy.zh);
    banner.appendChild(msg);

    // Detail line: the raw reason when it differs from the canonical code.
    var rawText = String(rawReason == null ? "" : rawReason).trim();
    var detail = el(doc, "span", "disconnect-detail", rawText);
    if (!rawText || rawText === canonical) {
      detail.hidden = true;
    }
    banner.appendChild(detail);

    var reconnect = doc.createElement("button");
    reconnect.type = "button";
    reconnect.className = "btn small disconnect-reconnect";
    reconnect.textContent = "重新连接";
    var self = this;
    on(reconnect, "click", function () { if (!self.bannerEl || !self.bannerEl.hidden) self._hook("reconnect")(); });
    banner.appendChild(reconnect);

    return canonical;
  };

  /** Hide the banner cleanly (content cleared, hidden attribute set). */
  DisconnectBanner.prototype.hide = function () {
    var banner = this.bannerEl;
    if (!banner) return;
    banner.hidden = true;
    banner.textContent = "";
    banner.removeAttribute("data-severity");
    banner.removeAttribute("data-code");
  };

  // ---------------------------------------------------------------------------
  // Codec policy diagnostics card — 编解码策略诊断卡片
  // ---------------------------------------------------------------------------

  function CodecPolicyCard(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.cardEl = byId("codec-policy-card", this.doc);
  }

  /**
   * Render an evaluateCodecPolicy() decision into crisp chips:
   * preferred codec (tile / h264), H.265 kill switch, software-decoder fuse,
   * decoder ceiling, and every matched rule id as a badge.
   */
  CodecPolicyCard.prototype.render = function (decision) {
    var card = this.cardEl;
    if (!card || !decision) return;
    var doc = this.doc;
    card.textContent = "";

    // Preferred codec chip (tile / h264).
    var codecChip = el(doc, "span", "codec-chip codec-preferred");
    codecChip.textContent = decision.preferredCodec === "tile" ? "tile" : "h264";
    card.appendChild(codecChip);

    // Software decoder fuse chip.
    if (decision.forceSoftwareDecoder) {
      var swChip = el(doc, "span", "codec-chip codec-software");
      swChip.textContent = "SW 解码";
      card.appendChild(swChip);
    }

    // H.265 kill switch chip.
    if (decision.disableH265) {
      var h265Chip = el(doc, "span", "codec-chip codec-h265");
      h265Chip.textContent = "禁用 H.265";
      card.appendChild(h265Chip);
    }

    // Decoder ceiling chip.
    if (decision.maxDecoderCap) {
      var cap = decision.maxDecoderCap;
      var capChip = el(doc, "span", "codec-chip codec-cap");
      var parts = [];
      if (cap.maxWidth && cap.maxHeight) parts.push(cap.maxWidth + "×" + cap.maxHeight);
      if (cap.maxFps) parts.push(cap.maxFps + "fps");
      capChip.textContent = "上限 " + (parts.length ? parts.join("@") : "—");
      card.appendChild(capChip);
    }

    // Matched rule badges.
    var rules = Array.isArray(decision.matchedRules) ? decision.matchedRules : [];
    for (var i = 0; i < rules.length; i++) {
      var badge = el(doc, "span", "codec-chip codec-rule");
      badge.setAttribute("data-rule", String(rules[i]));
      badge.textContent = String(rules[i]);
      card.appendChild(badge);
    }
  };

  // ---------------------------------------------------------------------------
  // Session recording indicator — 会话录制指示器
  // ---------------------------------------------------------------------------

  function RecordControl(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.button = byId("btn-record-toggle", this.doc);
    this.statusEl = byId("record-status", this.doc);
    this.elapsedEl = byId("record-elapsed", this.doc);
    this.bytesEl = byId("record-bytes", this.doc);
    this.recording = false;
    this.startedAt = 0;
    this.timer = null;
    this.lastStats = null;
    this._bind();
  }

  RecordControl.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  RecordControl.prototype._bind = function () {
    var self = this;
    if (this.button) {
      on(this.button, "click", function () { self.toggle(); });
    }
  };

  RecordControl.prototype.toggle = function () {
    this.setRecording(!this.recording);
    return this.recording;
  };

  /**
   * Update recording state: elapsed time + byte counter + active class.
   * `stats` may carry { elapsed | elapsedSeconds | seconds, bytes | bytesWritten }.
   */
  RecordControl.prototype.setRecording = function (on, stats) {
    this.recording = !!on;
    this.startedAt = Date.now();
    if (stats) this.lastStats = stats;

    if (this.recording) this._startTimer();
    else this._stopTimer();

    this._render();

    this._hook(this.recording ? "recordOn" : "recordOff")(this.recording);
  };

  /** External stats refresh without changing state (e.g. poll from the agent). */
  RecordControl.prototype.updateStats = function (stats) {
    if (stats) this.lastStats = stats;
    this._render();
  };

  RecordControl.prototype._startTimer = function () {
    var self = this;
    if (this.timer) return;
    this.timer = setInterval(function () { self._renderElapsed(); }, 1000);
  };

  RecordControl.prototype._stopTimer = function () {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  };

  RecordControl.prototype._elapsedSeconds = function () {
    var stats = this.lastStats || {};
    var raw =
      stats.elapsedSeconds != null ? stats.elapsedSeconds :
      stats.elapsed != null ? stats.elapsed :
      stats.seconds;
    if (Number.isFinite(raw)) return Math.floor(Number(raw));
    return Math.floor((Date.now() - this.startedAt) / 1000);
  };

  RecordControl.prototype._renderElapsed = function () {
    if (this.elapsedEl) this.elapsedEl.textContent = formatDuration(this._elapsedSeconds());
  };

  RecordControl.prototype._render = function () {
    var stats = this.lastStats || {};
    if (this.button) {
      if (this.recording) this.button.classList.add("active");
      else this.button.classList.remove("active");
      this.button.textContent = this.recording ? "停止录制" : "开始录制";
    }
    if (this.statusEl) {
      this.statusEl.textContent = this.recording ? "录制中" : "未录制";
      this.statusEl.setAttribute("data-recording", this.recording ? "on" : "off");
    }
    this._renderElapsed();
    if (this.bytesEl) {
      var raw = stats.bytes != null ? stats.bytes : (stats.bytesWritten != null ? stats.bytesWritten : 0);
      this.bytesEl.textContent = formatBytes(raw);
    }
  };

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  var api = {
    DISCONNECT_COPY: DISCONNECT_COPY,
    DISCONNECT_REASONS: DISCONNECT_REASONS,
    classifyDisconnectReason: classifyDisconnectReason,
    PtyMuxPanel: PtyMuxPanel,
    DisconnectBanner: DisconnectBanner,
    CodecPolicyCard: CodecPolicyCard,
    RecordControl: RecordControl,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.YoYoV4 = api;
})(typeof window !== "undefined" ? window : globalThis);