/* YoYoRemote controller — v3 pro module (flagship web app).
 *
 * Zero bundler, classic browser script. Exposes window.YoYoV3 (also CJS export):
 *   - TunnelPanel   port-forwarding drawer content (端口映射)
 *   - KeymapStudio  keyboard -> coordinate/gamepad binding editor
 *   - QosMonitor    delay root-cause badge + capability badges + codec selector
 *   - SpeedTest     one-click RTT + Mbps throughput
 *   - QrLogin       QR-code login flow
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

  function qs(sel, doc) {
    var d = doc || document;
    return d && typeof d.querySelector === "function" ? d.querySelector(sel) : null;
  }

  function qsa(sel, doc) {
    var d = doc || document;
    if (!d || typeof d.querySelectorAll !== "function") return [];
    return Array.prototype.slice.call(d.querySelectorAll(sel));
  }

  function setText(el, value) {
    if (el) el.textContent = value;
  }

  function on(el, ev, fn) {
    if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
  }

  function fire(el, name, detail) {
    if (!el || typeof el.dispatchEvent !== "function") return;
    var ev = null;
    try {
      ev = new CustomEvent(name, { detail: detail, bubbles: false });
    } catch (e) {
      ev = null;
    }
    if (ev) el.dispatchEvent(ev);
  }

  function readJson(res) {
    return res && typeof res.json === "function"
      ? res.json().catch(function () { return {}; })
      : {};
  }

  function storedToken() {
    try {
      if (typeof localStorage !== "undefined" && localStorage) return localStorage.getItem("yoyo_token") || "";
    } catch (e) { /* ignore */ }
    return "";
  }

  function authHeaders(extra, token) {
    var headers = Object.assign({}, extra || {});
    var tok = token || storedToken();
    if (tok && !headers.Authorization && !headers.authorization) headers.Authorization = "Bearer " + tok;
    return headers;
  }

  function retryAfterSec(res, data) {
    try {
      var raw = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("Retry-After") : null;
      if (raw != null && String(raw).trim() !== "") {
        var n = Number(raw);
        if (isFinite(n)) return Math.max(0, Math.ceil(n));
        var when = Date.parse(raw);
        if (isFinite(when)) return Math.max(0, Math.ceil((when - Date.now()) / 1000));
      }
    } catch (e) { /* ignore */ }
    return data && typeof data.retryAfterMs === "number" ? Math.ceil(data.retryAfterMs / 1000) : null;
  }

  function noteAuthError(res, data) {
    // Test-visible hook, no token logging; app.js owns the toast/login UX.
    try {
      if (typeof CustomEvent !== "undefined" && typeof document !== "undefined" && document.dispatchEvent) {
        document.dispatchEvent(new CustomEvent("yoyo:auth-error", {
          detail: { status: res && res.status, retryAfterSec: retryAfterSec(res, data || {}) },
        }));
      }
    } catch (e) { /* ignore */ }
  }

  function checkedJson(res) {
    var status = res && res.status;
    return readJson(res).then(function (data) {
      if (status === 401 || status === 429) noteAuthError(res, data);
      if (status === 429) {
        data = Object.assign({}, data);
        data.ok = false;
        data.error = data.error || "请求过于频繁，请稍后再试" +
          (retryAfterSec(res, data) != null ? "（约 " + retryAfterSec(res, data) + " 秒后重试）" : "");
      }
      return data;
    });
  }

  function resolveUrl(url) {
    return (typeof window !== "undefined" && typeof window.__yoyoResolveApiUrl === "function")
      ? window.__yoyoResolveApiUrl(url)
      : url;
  }

  function postJson(url, body, token) {
    return fetch(resolveUrl(url), {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }, token),
      body: JSON.stringify(body || {}),
    })
      .then(checkedJson)
      .catch(function () { return { ok: false }; });
  }

  function getJson(url, token) {
    return fetch(resolveUrl(url), { headers: authHeaders({}, token) })
      .then(checkedJson)
      .catch(function () { return { ok: false }; });
  }

  // ---------------------------------------------------------------------------
  // Tunnel (port forwarding) panel — 端口映射
  // ---------------------------------------------------------------------------

  function TunnelPanel(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.tunnels = [];
    this._bind();
  }

  TunnelPanel.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  TunnelPanel.prototype._bind = function () {
    var self = this;
    var doc = this.doc;

    this.drawerEl = byId("drawer-tunnel", doc);
    this.hostInput = byId("tunnel-host", doc);
    this.portInput = byId("tunnel-port", doc);
    this.listEl = byId("tunnel-list", doc);
    this.statusEl = byId("tunnel-status", doc);

    var openBtn = byId("btn-tunnel-open", doc);
    if (openBtn) {
      on(openBtn, "click", function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        var host = self.hostInput ? String(self.hostInput.value || "").trim() : "";
        var port = self.portInput ? String(self.portInput.value || "").trim() : "";
        if (!port) {
          setText(self.statusEl, "请输入目标端口");
          return;
        }
        var target = { host: host || "127.0.0.1", port: Number(port) };
        self._hook("open")(target);
        setText(self.statusEl, "正在建立隧道 " + target.host + ":" + target.port + " …");
      });
    }

    var drawerBtn = byId("drawer-tab-tunnel", doc);
    if (drawerBtn) {
      on(drawerBtn, "click", function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        fire(doc, "tunnel:open", {});
      });
    }
  };

  /** Render active tunnels with live byte counters and 断开 buttons. */
  TunnelPanel.prototype.setTunnels = function (tunnels) {
    this.tunnels = tunnels || [];
    var self = this;
    var list = this.listEl;
    if (!list) return;
    list.textContent = "";
    if (!this.tunnels.length) {
      var empty = this.doc.createElement("p");
      empty.className = "empty";
      empty.textContent = "暂无活动隧道";
      list.appendChild(empty);
      return;
    }
    this.tunnels.forEach(function (t) {
      var row = self.doc.createElement("div");
      row.className = "tunnel-row";

      var label = self.doc.createElement("span");
      label.className = "tunnel-target";
      label.textContent = (t.host || "127.0.0.1") + ":" + (t.port == null ? "?" : t.port);

      var bytes = self.doc.createElement("span");
      bytes.className = "tunnel-bytes";
      bytes.textContent = "↑" + humanSize(t.up || 0) + " ↓" + humanSize(t.down || 0);

      var close = self.doc.createElement("button");
      close.type = "button";
      close.className = "btn small tunnel-close";
      close.textContent = "断开";
      on(close, "click", function () {
        self._hook("close")(t.id);
      });

      row.appendChild(label);
      row.appendChild(bytes);
      row.appendChild(close);
      list.appendChild(row);
    });
    fire(this.doc, "tunnel:update", { tunnels: this.tunnels });
  };

  TunnelPanel.prototype.setStatus = function (msg) {
    setText(this.statusEl, msg);
  };

  function humanSize(bytes) {
    var n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  // ---------------------------------------------------------------------------
  // Keymap Studio — keyboard -> coordinate / gamepad bindings
  // ---------------------------------------------------------------------------

  function KeymapStudio(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.saveEndpoint = opts.saveEndpoint || "/api/v1/keymapping/add";
    this.listEndpoint = opts.listEndpoint || "/api/v1/keymapping/list";
    this.bindings = [];
    this._bind();
  }

  KeymapStudio.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  KeymapStudio.prototype._bind = function () {
    var self = this;
    var doc = this.doc;

    this.openBtn = byId("btn-keymap", doc);
    this.mask = byId("keymap-mask", doc);
    this.modal = byId("keymap-modal", doc);
    this.listEl = byId("keymap-list", doc);
    this.keyInput = byId("keymap-key", doc);
    this.xInput = byId("keymap-x", doc);
    this.yInput = byId("keymap-y", doc);
    this.padInput = byId("keymap-pad", doc);
    this.addBtn = byId("btn-keymap-add", doc);
    this.drawerBtn = byId("drawer-tab-keymap", doc);
    this.syncBtn = byId("btn-keymap-sync", doc);
    this.loadBtn = byId("btn-keymap-load", doc);
    this.closeBtn = byId("btn-keymap-close", doc);

    if (this.openBtn) {
      on(this.openBtn, "click", function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        self.show();
      });
    }
    if (this.drawerBtn) {
      on(this.drawerBtn, "click", function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        self.show();
      });
    }
    if (this.mask) {
      on(this.mask, "click", function (ev) {
        if (ev && ev.target === self.mask) self.hide();
      });
    }
    if (this.closeBtn) on(this.closeBtn, "click", function () { self.hide(); });
    if (this.addBtn) on(this.addBtn, "click", function () { self.addBinding(); });
    if (this.syncBtn) on(this.syncBtn, "click", function () { self.sync(); });
    if (this.loadBtn) on(this.loadBtn, "click", function () { self.load(); });
  };

  KeymapStudio.prototype.show = function () {
    if (this.modal) this.modal.hidden = false;
  };

  KeymapStudio.prototype.hide = function () {
    if (this.modal) this.modal.hidden = true;
  };

  KeymapStudio.prototype.addBinding = function () {
    var key = this.keyInput ? String(this.keyInput.value || "").trim() : "";
    if (!key) return null;
    var binding = {
      key: key,
      x: Number(this.xInput ? this.xInput.value : 0) || 0,
      y: Number(this.yInput ? this.yInput.value : 0) || 0,
      pad: this.padInput ? String(this.padInput.value || "").trim() : "",
    };
    this.bindings.push(binding);
    this.render();
    if (this.keyInput) this.keyInput.value = "";
    return binding;
  };

  KeymapStudio.prototype.removeBinding = function (index) {
    this.bindings.splice(index, 1);
    this.render();
  };

  KeymapStudio.prototype.render = function () {
    var self = this;
    var list = this.listEl;
    if (!list) return;
    list.textContent = "";
    if (!this.bindings.length) {
      var empty = this.doc.createElement("p");
      empty.className = "empty";
      empty.textContent = "暂无键位映射";
      list.appendChild(empty);
      return;
    }
    this.bindings.forEach(function (b, i) {
      var row = self.doc.createElement("div");
      row.className = "keymap-row";

      var label = self.doc.createElement("span");
      label.className = "keymap-label";
      label.textContent = b.key + " → (" + b.x + ", " + b.y + ")" + (b.pad ? " [" + b.pad + "]" : "");

      var del = self.doc.createElement("button");
      del.type = "button";
      del.className = "btn small keymap-remove";
      del.textContent = "删除";
      on(del, "click", function () { self.removeBinding(i); });

      row.appendChild(label);
      row.appendChild(del);
      list.appendChild(row);
    });
  };

  /** Save the binding set to the cloud keymapping store. */
  KeymapStudio.prototype.save = function () {
    var self = this;
    var tok = typeof self._hook("getToken") === "function" ? self._hook("getToken")() : "";
    return fetch(this.saveEndpoint, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }, tok),
      body: JSON.stringify({ name: "云端键位方案", bindings: this.bindings }),
    })
      .then(checkedJson)
      .catch(function () { return { ok: false }; })
      .then(function (data) {
        fire(self.doc, "keymap:save", { bindings: self.bindings, result: data });
        return data;
      });
  };

  /** Load the binding set from the cloud keymapping store. */
  KeymapStudio.prototype.load = function () {
    var self = this;
    var tok = typeof self._hook("getToken") === "function" ? self._hook("getToken")() : "";
    return fetch(this.listEndpoint, { headers: authHeaders({}, tok) })
      .then(checkedJson)
      .catch(function () { return { ok: false }; })
      .then(function (data) {
        var list = data && Array.isArray(data.bindings)
          ? data.bindings
          : (data && Array.isArray(data.keymaps) && data.keymaps[0] && Array.isArray(data.keymaps[0].bindings)
            ? data.keymaps[0].bindings
            : null);
        if (list) {
          self.bindings = list;
          self.render();
        }
        return data;
      });
  };

  /** Push the live binding set to the agent, then persist to the cloud. */
  KeymapStudio.prototype.sync = function () {
    this._hook("sync")(this.bindings);
    return this.save();
  };

  // ---------------------------------------------------------------------------
  // QoS root-cause diagnostics + capability badges + codec selector
  // ---------------------------------------------------------------------------

  function QosMonitor(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.loss = 0;
    this.rttMs = 0;
    this.decodeMs = 0;
    this._bind();
  }

  QosMonitor.prototype._hook = function (name) {
    var fn = this.hooks[name];
    return typeof fn === "function" ? fn : function () {};
  };

  QosMonitor.prototype._bind = function () {
    var self = this;
    this.reasonEl = byId("hud-qos-reason", this.doc);
    this.abilitiesEl = byId("hud-abilities", this.doc);
    this.codecEl = byId("hud-codec-select", this.doc);
    if (this.codecEl) {
      on(this.codecEl, "change", function () {
        self._hook("codec")(self.codecEl.value);
      });
    }
  };

  var REASON_LABELS = {
    healthy: "链路健康",
    high_rtt: "网络高延迟",
    encoder_slow: "编码较慢",
    decoder_slow: "解码较慢",
    packet_loss: "存在丢包",
    relay_congested: "中转拥塞",
  };

  var REASON_TIPS = {
    healthy: "当前链路顺畅，无需调整。",
    high_rtt: "检测到网络延迟高，请尝试切换到更好的网络环境或降低帧率，以改善远程控制体验。",
    encoder_slow: "被控端资源占用较高，导致性能不足。请尝试关闭其他应用或降低画质，以改善远程控制体验。",
    decoder_slow: "控制端资源占用较高，导致性能不足。请尝试关闭其他应用，以改善远程控制体验。",
    packet_loss: "检测到网络丢包，请尝试降低画质或帧率，以改善远程控制体验。",
    relay_congested: "画面卡顿时，使用安全中转通道或切换更近的中转节点可提升流畅度。",
  };

  /** Root-cause label from the latest qos.report; honors delayReason when present. */
  QosMonitor.prototype.update = function (report) {
    if (!report) return;
    if (typeof report.lossRate === "number") this.loss = report.lossRate;
    else if (typeof report.loss === "number") this.loss = report.loss;
    if (typeof report.rttMs === "number") this.rttMs = report.rttMs;
    if (typeof report.decodeMs === "number") this.decodeMs = report.decodeMs;

    var code = report.delayReason && REASON_LABELS[report.delayReason] ? report.delayReason : "healthy";
    if (!report.delayReason) {
      if (this.loss > 0.02) code = "packet_loss";
      else if (this.rttMs > 250) code = "high_rtt";
      else if (this.decodeMs > 25) code = "decoder_slow";
    }
    var label = REASON_LABELS[code] || "链路健康";
    var tip = REASON_TIPS[code] || "";

    if (this.reasonEl) {
      this.reasonEl.textContent = label;
      this.reasonEl.setAttribute("data-reason", label);
      this.reasonEl.setAttribute("data-code", code);
      if (tip) this.reasonEl.setAttribute("title", tip);
    }
    return label;
  };

  /** Render capability badges from capabilities.report. */
  QosMonitor.prototype.setAbilities = function (abilities) {
    var el = this.abilitiesEl;
    if (!el) return;
    el.textContent = "";
    var doc = this.doc;
    var names = Array.isArray(abilities)
      ? abilities
      : Object.keys(abilities || {});
    for (var i = 0; i < names.length; i++) {
      var chip = doc.createElement("span");
      chip.className = "ability-chip";
      chip.textContent = String(names[i]);
      el.appendChild(chip);
    }
  };

  QosMonitor.prototype.setCodec = function (codec) {
    if (this.codecEl && codec) this.codecEl.value = codec;
  };

  // ---------------------------------------------------------------------------
  // Network speed test — real RTT + Mbps
  // ---------------------------------------------------------------------------

  function SpeedTest(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.echoEndpoint = opts.echoEndpoint || "/api/v1/echo_server";
    this.speedEndpoint = opts.speedEndpoint || "/api/v1/network/speed";
    this.button = byId("btn-speed-test", this.doc);
    this.resultEl = byId("speed-result", this.doc);
    this.last = null;
    this._bind();
  }

  SpeedTest.prototype._bind = function () {
    var self = this;
    if (this.button) {
      on(this.button, "click", function () { self.run(); });
    }
  };

  SpeedTest.prototype._probeRtt = function () {
    var t0 = Date.now();
    return getJson(this.echoEndpoint).then(function () {
      return Date.now() - t0;
    });
  };

  SpeedTest.prototype.run = function () {
    var self = this;
    var original = this.button ? this.button.textContent : "";
    setText(this.button, "测速中…");
    var start = Date.now();
    var payload = new Uint8Array(65536);
    var uploadReq = fetch(this.speedEndpoint, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/octet-stream" }),
      body: payload,
    })
      .then(checkedJson)
      .catch(function () { return { ok: false }; });
    return Promise.all([this._probeRtt(), uploadReq]).then(
      function (results) {
        var rtt = results[0];
        var data = results[1] || {};
        var elapsed = Math.max(1, Date.now() - start);
        var bytes = Number(data.receivedBytes || data.size || data.bytes || 0);
        var mbps = typeof data.mbps === "number" && data.mbps > 0
          ? data.mbps
          : (bytes > 0 ? Math.round(((bytes * 8) / elapsed) * 100) / 100 : 0);
        setText(self.button, original || "网络测速");
        var label = "RTT " + rtt + " ms · " + (mbps > 0 ? mbps + " Mbps" : "— Mbps");
        setText(self.resultEl, label);
        self.last = { rtt: rtt, mbps: mbps, bytes: bytes };
        return self.last;
      },
    );
  };

  function setText(el, value) {
    if (el) el.textContent = value;
  }

  // ---------------------------------------------------------------------------
  // QR login flow
  // ---------------------------------------------------------------------------

  function QrLogin(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.apiBase = opts.apiBase || "";
    this.genEndpoint = opts.genEndpoint || "/api/v1/qrcode/gen/login";
    this.statusEndpoint = opts.statusEndpoint || "/api/v1/qrcode/login/status";
    this.toggle = byId("btn-qr-login", this.doc);
    this.panel = byId("qr-login-panel", this.doc);
    this.statusEl = byId("qr-login-status", this.doc);
    this.timer = null;
    this._bind();
  }

  QrLogin.prototype._bind = function () {
    var self = this;
    if (this.toggle) {
      on(this.toggle, "click", function () { self.togglePanel(); });
    }
  };

  QrLogin.prototype.togglePanel = function () {
    if (!this.panel) return;
    if (this.panel.hidden) {
      this.panel.hidden = false;
      this.start();
    } else {
      this.panel.hidden = true;
      this.stop();
    }
  };

  QrLogin.prototype.start = function () {
    var self = this;
    this.stop();
    this.generate();
    this.timer = setInterval(function () { self.poll(); }, 2000);
  };

  QrLogin.prototype.stop = function () {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  };

  QrLogin.prototype.generate = function () {
    var self = this;
    setText(this.statusEl, "正在获取二维码…");
    return postJson(this.apiBase + this.genEndpoint, {}).then(function (data) {
      if (data && (data.qrPayload || data.qr || data.url || data.ticket || data.token)) {
        self.ticket = data.ticket || "";
        setText(self.statusEl, "请使用手机扫码登录");
        self.renderQr(data);
      } else {
        setText(self.statusEl, "二维码暂不可用，请使用账号密码登录");
      }
      return data;
    });
  };

  /** Draw the server-provided QR payload (base64 data URL or raw URL text). */
  QrLogin.prototype.renderQr = function (data) {
    var canvas = byId("qr-login-canvas", this.doc);
    if (!canvas || typeof canvas.getContext !== "function") return;
    var payload = data.qrPayload || data.qr || data.url || data.ticket || data.token || "";
    if (typeof payload !== "string" || !payload) return;
    var ctx;
    try {
      ctx = canvas.getContext("2d");
    } catch (e) {
      return;
    }
    if (!ctx || typeof ctx.clearRect !== "function") return;
    ctx.clearRect(0, 0, canvas.width || 160, canvas.height || 160);
    if (payload.indexOf("data:image") === 0) {
      var img = new Image();
      img.onload = function () {
        try { ctx.drawImage(img, 0, 0, canvas.width, canvas.height); } catch (e) {}
      };
      img.src = payload;
      return;
    }
    // Plain URL: render as a scannable-looking placeholder plus the payload.
    ctx.fillStyle = "#0f172a";
    ctx.font = "11px monospace";
    if (typeof ctx.fillText === "function") ctx.fillText(payload.slice(0, 24), 4, canvas.height / 2);
  };

  QrLogin.prototype.poll = function () {
    var self = this;
    var url = this.apiBase + this.statusEndpoint + (this.ticket ? "?ticket=" + encodeURIComponent(this.ticket) : "");
    return getJson(url).then(function (data) {
      if (!data) return data;
      if (data.status === "confirmed" || data.status === "ok" || data.token) {
        setText(self.statusEl, "登录成功");
        self.stop();
        if (typeof self.hooks.onLogin === "function") self.hooks.onLogin(data);
      } else if (data.status === "expired") {
        setText(self.statusEl, "二维码已过期，正在刷新…");
        self.generate();
      }
      return data;
    });
  };

  var api = {
    TunnelPanel: TunnelPanel,
    KeymapStudio: KeymapStudio,
    QosMonitor: QosMonitor,
    SpeedTest: SpeedTest,
    QrLogin: QrLogin,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.YoYoV3 = api;
})(typeof window !== "undefined" ? window : globalThis);
