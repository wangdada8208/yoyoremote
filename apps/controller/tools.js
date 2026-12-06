/* YoYoRemote controller — v2 pro tooling: Telemetry HUD, Pro Drawers
 * (Multi-monitor / Clipboard / File Transfer / Remote Terminal),
 * Guest Assistance Modal + Confirmation Dialog, Shortcut Macros & Virtual Gamepad.
 *
 * Exposes window.YoYoTools (also module.exports under Node). Zero bundler.
 */
(function (root) {
  "use strict";

  function byId(id, doc) {
    return (doc || document).getElementById(id);
  }

  function humanSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  // ---------------------------------------------------------------------------
  // Telemetry HUD — collapsible overlay with canvas sparklines
  // ---------------------------------------------------------------------------

  function Sparkline(canvas, opts) {
    opts = opts || {};
    this.canvas = canvas;
    this.color = opts.color || "#4ade80";
    this.data = [];
    this.len = 48;
  }

  Sparkline.prototype.push = function (v) {
    if (!isFinite(v)) return;
    this.data.push(v);
    while (this.data.length > this.len) this.data.shift();
    this.draw();
  };

  Sparkline.prototype.draw = function () {
    var cv = this.canvas;
    if (!cv || typeof cv.getContext !== "function") return;
    var ctx;
    try { ctx = cv.getContext("2d"); } catch (e) { return; }
    if (!ctx || typeof ctx.clearRect !== "function" || typeof ctx.beginPath !== "function") return;
    var w = cv.width || 96;
    var h = cv.height || 22;
    ctx.clearRect(0, 0, w, h);
    if (this.data.length < 2) return;
    var lo = this.data[0], hi = this.data[0];
    for (var i = 0; i < this.data.length; i++) {
      if (this.data[i] > hi) hi = this.data[i];
      if (this.data[i] < lo) lo = this.data[i];
    }
    if (hi === lo) hi = lo + 1;
    ctx.beginPath();
    ctx.strokeStyle = this.color;
    ctx.lineWidth = 1.4;
    for (var j = 0; j < this.data.length; j++) {
      var x = (j / (this.len - 1)) * w;
      var y = h - ((this.data[j] - lo) / (hi - lo)) * (h - 2) - 1;
      if (j === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };

  function TelemetryHud(opts) {
    opts = opts || {};
    var doc = opts.doc || document;
    this.root = byId("telemetry-hud", doc);
    this.toggle = byId("hud-toggle", doc);
    this.fpsEl = byId("hud-fps", doc);
    this.rttEl = byId("hud-rtt", doc);
    this.bwEl = byId("hud-bw", doc);
    this.decodeEl = byId("hud-decode", doc);
    this.codecEl = byId("hud-codec", doc);
    this.presetEl = byId("hud-preset", doc);
    this.fpsSlider = byId("hud-fps-slider", doc);
    this.fpsValue = byId("hud-fps-value", doc);
    this.collapsed = true;
    if (this.root) this.root.classList.add("hud-collapsed");

    this.sparks = {
      fps: byId("hud-spark-fps", doc) ? new Sparkline(byId("hud-spark-fps", doc), { color: "#4ade80" }) : null,
      rtt: byId("hud-spark-rtt", doc) ? new Sparkline(byId("hud-spark-rtt", doc), { color: "#60a5fa" }) : null,
      bw: byId("hud-spark-bw", doc) ? new Sparkline(byId("hud-spark-bw", doc), { color: "#f59e0b" }) : null,
      decode: byId("hud-spark-decode", doc) ? new Sparkline(byId("hud-spark-decode", doc), { color: "#f472b6" }) : null,
    };

    var self = this;
    if (this.toggle) {
      this.toggle.addEventListener("click", function () { self.setCollapsed(!self.collapsed); });
    }
    if (this.fpsSlider) {
      this.fpsSlider.addEventListener("input", function () {
        var v = Number(self.fpsSlider.value);
        if (self.fpsValue) self.fpsValue.textContent = v === 0 ? "自动" : String(v);
        if (opts.onFps) opts.onFps(v);
      });
    }
    if (this.presetEl) {
      this.presetEl.addEventListener("change", function () {
        if (opts.onPreset) opts.onPreset(self.presetEl.value);
      });
    }
  }

  TelemetryHud.prototype.setCollapsed = function (collapsed) {
    this.collapsed = !!collapsed;
    if (this.root) this.root.classList.toggle("hud-collapsed", this.collapsed);
    if (this.toggle) this.toggle.setAttribute("aria-expanded", this.collapsed ? "false" : "true");
  };

  TelemetryHud.prototype.update = function (m) {
    if (!m) return;
    if (typeof m.fps === "number") {
      if (this.fpsEl) this.fpsEl.textContent = Math.round(m.fps) + " fps";
      if (this.sparks.fps) this.sparks.fps.push(m.fps);
    }
    if (typeof m.rttMs === "number" && m.rttMs >= 0) {
      if (this.rttEl) this.rttEl.textContent = Math.round(m.rttMs) + " ms";
      if (this.sparks.rtt) this.sparks.rtt.push(m.rttMs);
    }
    if (typeof m.kbps === "number") {
      if (this.bwEl) this.bwEl.textContent = Math.round(m.kbps) + " KB/s";
      if (this.sparks.bw) this.sparks.bw.push(m.kbps);
    }
    if (typeof m.decodeMs === "number") {
      if (this.decodeEl) this.decodeEl.textContent = m.decodeMs.toFixed(1) + " ms";
      if (this.sparks.decode) this.sparks.decode.push(m.decodeMs);
    }
    if (typeof m.codec === "string" && this.codecEl) this.codecEl.textContent = m.codec;
  };

  TelemetryHud.prototype.setPreset = function (preset) {
    if (this.presetEl) this.presetEl.value = preset;
  };

  // ---------------------------------------------------------------------------
  // Session Drawers (Monitor / Clipboard / Files / Terminal)
  // ---------------------------------------------------------------------------

  function Drawers(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.termEl = byId("term-output", this.doc);
    this.termInput = byId("term-input", this.doc);
    this.fileListEl = byId("file-list", this.doc);
    this.clipRemoteEl = byId("clipboard-remote", this.doc);
    this._bind();
  }

  Drawers.prototype._fire = function (name) {
    var fn = this.hooks[name];
    if (typeof fn !== "function") return;
    fn.apply(null, Array.prototype.slice.call(arguments, 1));
  };

  Drawers.prototype.openDrawer = function (id) {
    var doc = this.doc;
    var panel = byId("drawer-" + id, doc);
    if (!panel) return;
    var opening = panel.hidden;
    var panels = doc.querySelectorAll(".drawer-panel");
    for (var i = 0; i < panels.length; i++) panels[i].hidden = true;
    var btns = doc.querySelectorAll("[data-drawer]");
    for (var j = 0; j < btns.length; j++) {
      btns[j].classList.toggle("active", opening && btns[j].getAttribute("data-drawer") === id);
    }
    if (opening) panel.hidden = false;
    this._fire("drawerToggle", id, opening);
  };

  Drawers.prototype.closeAll = function () {
    var panels = this.doc.querySelectorAll(".drawer-panel");
    for (var i = 0; i < panels.length; i++) panels[i].hidden = true;
    var btns = this.doc.querySelectorAll("[data-drawer]");
    for (var j = 0; j < btns.length; j++) btns[j].classList.remove("active");
  };

  Drawers.prototype._bind = function () {
    var self = this;
    var doc = this.doc;

    var btns = doc.querySelectorAll("[data-drawer]");
    for (var i = 0; i < btns.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          self.openDrawer(btn.getAttribute("data-drawer"));
        });
      })(btns[i]);
    }

    var clipSend = byId("btn-clipboard-send", doc);
    var clipInput = byId("clipboard-input", doc);
    var clipSync = byId("chk-clipboard-sync", doc);
    if (clipSend) {
      clipSend.addEventListener("click", function () {
        if (clipInput && clipInput.value) self._fire("clipboardSend", clipInput.value);
      });
    }
    if (clipSync) {
      clipSync.addEventListener("change", function () {
        self._fire("clipboardSync", clipSync.checked);
      });
    }

    var fileRefresh = byId("btn-file-refresh", doc);
    if (fileRefresh) {
      fileRefresh.addEventListener("click", function () {
        var pathEl = byId("file-path", doc);
        self._fire("fileList", pathEl ? pathEl.value : "");
      });
    }
    var fileUpload = byId("btn-file-upload", doc);
    var filePick = byId("file-pick-input", doc);
    if (fileUpload && filePick) {
      fileUpload.addEventListener("click", function () { filePick.click(); });
      filePick.addEventListener("change", function () {
        var list = filePick.files || [];
        for (var k = 0; k < list.length; k++) self._fire("fileUpload", list[k]);
        filePick.value = "";
      });
    }
    var dropZone = byId("file-drop", doc);
    if (dropZone) {
      dropZone.addEventListener("dragover", function (ev) {
        ev.preventDefault();
        dropZone.classList.add("dragover");
      });
      dropZone.addEventListener("dragleave", function () { dropZone.classList.remove("dragover"); });
      dropZone.addEventListener("drop", function (ev) {
        ev.preventDefault();
        dropZone.classList.remove("dragover");
        var files = (ev.dataTransfer && ev.dataTransfer.files) || [];
        for (var k = 0; k < files.length; k++) self._fire("fileUpload", files[k]);
      });
    }

    if (this.termInput) {
      this.termInput.addEventListener("keydown", function (ev) {
        ev.stopPropagation();
        if (ev.key === "Enter") {
          ev.preventDefault();
          self._fire("ptyInput", self.termInput.value + "\n");
          self.termInput.value = "";
        }
      });
    }
  };

  Drawers.prototype.setDisplays = function (displays, currentIndex) {
    var wrap = byId("monitor-pills", this.doc);
    if (!wrap) return;
    wrap.textContent = "";
    var self = this;
    (displays || []).forEach(function (d, i) {
      var idx = typeof d.index === "number" ? d.index : i;
      var pill = self.doc.createElement("button");
      pill.type = "button";
      pill.className = "pill" + (idx === currentIndex ? " active" : "");
      pill.setAttribute("data-display", String(idx));
      pill.textContent = (d.name || "显示器 " + (idx + 1)) + " (" + d.width + "×" + d.height + ")";
      pill.addEventListener("click", function () {
        var all = wrap.querySelectorAll(".pill");
        for (var k = 0; k < all.length; k++) all[k].classList.toggle("active", all[k] === pill);
        self._fire("monitorSelect", idx);
      });
      wrap.appendChild(pill);
    });
  };

  Drawers.prototype.setRemoteClipboard = function (text) {
    if (this.clipRemoteEl) this.clipRemoteEl.textContent = text || "（远端剪贴板为空）";
    var copyBtn = byId("btn-clipboard-copy", this.doc);
    var self = this;
    if (copyBtn) {
      copyBtn.onclick = function () {
        if (text && typeof navigator !== "undefined" && navigator.clipboard) {
          navigator.clipboard.writeText(text).catch(function () {});
        }
        self._fire("clipboardNotify", "远端剪贴板已复制到本机");
      };
    }
  };

  Drawers.prototype.renderFileEntries = function (entries, basePath) {
    if (!this.fileListEl) return;
    this.fileListEl.textContent = "";
    if (!entries || !entries.length) {
      var empty = this.doc.createElement("p");
      empty.className = "empty";
      empty.textContent = "目录为空";
      this.fileListEl.appendChild(empty);
      return;
    }
    var self = this;
    var prefix = basePath ? basePath.replace(/\/+$/, "") + "/" : "";
    for (var i = 0; i < entries.length; i++) {
      (function (e) {
        var row = self.doc.createElement("div");
        row.className = "file-row" + (e.isDir ? " dir" : "");
        var name = self.doc.createElement("span");
        name.className = "file-name";
        name.textContent = (e.isDir ? "📁 " : "📄 ") + e.name;
        var size = self.doc.createElement("span");
        size.className = "file-size";
        size.textContent = e.isDir ? "" : humanSize(e.size);
        row.appendChild(name);
        row.appendChild(size);
        var rel = prefix + e.name;
        if (e.isDir) {
          row.addEventListener("click", function () {
            var pathEl = byId("file-path", self.doc);
            if (pathEl) pathEl.value = rel;
            self._fire("fileList", rel);
          });
        } else {
          var btn = self.doc.createElement("button");
          btn.type = "button";
          btn.className = "btn small";
          btn.textContent = "下载";
          btn.addEventListener("click", function () {
            self._fire("fileDownload", { name: e.name, path: rel, size: e.size });
          });
          row.appendChild(btn);
        }
        self.fileListEl.appendChild(row);
      })(entries[i]);
    }
  };

  Drawers.prototype.updateTransferProgress = function (pct, speedKbps, verified, labelText) {
    var box = byId("transfer-progress", this.doc);
    var fill = byId("transfer-fill", this.doc);
    var label = byId("transfer-label", this.doc);
    var speed = byId("transfer-speed", this.doc);
    var badge = byId("transfer-badge", this.doc);
    if (box) box.hidden = false;
    if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
    if (label) label.textContent = labelText || Math.round(pct) + "%";
    if (speed) speed.textContent = speedKbps ? Math.round(speedKbps) + " KB/s" : "";
    if (badge) badge.hidden = !verified;
  };

  Drawers.prototype.terminalAppend = function (text) {
    if (!this.termEl) return;
    this.termEl.textContent += text;
    this.termEl.scrollTop = this.termEl.scrollHeight;
  };

  Drawers.prototype.terminalClear = function () {
    if (this.termEl) this.termEl.textContent = "";
  };

  // ---------------------------------------------------------------------------
  // Guest Assistance Modal + Incoming Confirmation
  // ---------------------------------------------------------------------------

  function GuestModal(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.hooks = opts.hooks || {};
    this.createBtn = byId("btn-guest", this.doc);
    this.modal = byId("guest-modal", this.doc);
    this.msgEl = byId("guest-msg", this.doc);
    this.confirmBox = byId("guest-confirm", this.doc);
    var self = this;
    if (this.createBtn) {
      this.createBtn.addEventListener("click", function () {
        if (self.hooks.guestCreate) self.hooks.guestCreate();
      });
    }
    var closeBtn = byId("guest-close", this.doc);
    if (closeBtn) closeBtn.addEventListener("click", function () { self.hide(); });
  }

  GuestModal.prototype.show = function () { if (this.modal) this.modal.hidden = false; };
  GuestModal.prototype.hide = function () { if (this.modal) this.modal.hidden = true; };

  GuestModal.prototype.showCreated = function (info) {
    this.show();
    if (this.msgEl) {
      this.msgEl.textContent = "6 位协助码：" + (info.code || "------") + (info.confirmRequired ? "（需本机确认）" : "");
    }
  };

  GuestModal.prototype.askConfirm = function (req, onReply) {
    var box = this.confirmBox;
    if (!box) return;
    var body = box.querySelector(".confirm-body");
    if (body) body.textContent = (req.fromName || req.guestName || "访客") + "（协助码 " + (req.code || "?") + "）请求接入此会话。";
    box.hidden = false;
    var yes = box.querySelector(".confirm-yes");
    var no = box.querySelector(".confirm-no");
    var done = function (approved) {
      box.hidden = true;
      if (yes) yes.onclick = null;
      if (no) no.onclick = null;
      onReply(approved);
    };
    if (yes) yes.onclick = function () { done(true); };
    if (no) no.onclick = function () { done(false); };
  };

  // ---------------------------------------------------------------------------
  // Shortcut Macros + Virtual Gamepad HUD
  // ---------------------------------------------------------------------------

  function Macros(opts) {
    opts = opts || {};
    this.doc = opts.doc || document;
    this.sendShortcut = opts.sendShortcut || function () {};
    this.sendGamepad = opts.sendGamepad || function () {};
    this.menuEl = byId("popover-macro", this.doc);
    this.btn = byId("btn-macro", this.doc);
    this.gamepadBtn = byId("btn-gamepad", this.doc);
    this.overlay = byId("gamepad-overlay", this.doc);
    this.buttonsMask = 0;
    this._bind();
  }

  Macros.prototype._bind = function () {
    var self = this;
    if (this.btn && this.menuEl) {
      this.btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        self.menuEl.hidden = !self.menuEl.hidden;
      });
      this.menuEl.addEventListener("click", function (ev) { ev.stopPropagation(); });
      var items = this.menuEl.querySelectorAll("[data-shortcut]");
      for (var i = 0; i < items.length; i++) {
        (function (item) {
          item.addEventListener("click", function () {
            self.sendShortcut(item.getAttribute("data-shortcut"));
            self.menuEl.hidden = true;
          });
        })(items[i]);
      }
      this.doc.addEventListener("click", function () { self.menuEl.hidden = true; });
    }
    if (this.gamepadBtn && this.overlay) {
      this.gamepadBtn.addEventListener("click", function () {
        self.overlay.hidden = !self.overlay.hidden;
        self.gamepadBtn.classList.toggle("active", !self.overlay.hidden);
      });
      var pads = this.overlay.querySelectorAll("[data-pad-bit]");
      for (var j = 0; j < pads.length; j++) {
        (function (btn) {
          var bit = 1 << Number(btn.getAttribute("data-pad-bit"));
          btn.addEventListener("mousedown", function () {
            self.buttonsMask |= bit;
            self.sendGamepad({ buttons: self.buttonsMask, axes: [0, 0, 0, 0] });
          });
          btn.addEventListener("mouseup", function () {
            self.buttonsMask &= ~bit;
            self.sendGamepad({ buttons: self.buttonsMask, axes: [0, 0, 0, 0] });
          });
        })(pads[j]);
      }
    }
  };

  var api = {
    humanSize: humanSize,
    TelemetryHud: TelemetryHud,
    Drawers: Drawers,
    GuestModal: GuestModal,
    Macros: Macros,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.YoYoTools = api;
})(typeof window !== "undefined" ? window : globalThis);
