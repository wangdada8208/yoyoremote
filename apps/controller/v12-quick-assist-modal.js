/**
 * YoYoRemote v12 — Quick-Assist Modal (UU "请求协助" / "协助他人" parity)
 * Classic browser UMD: window.YoYoQuickAssistModalV12. Zero ESM syntax.
 * Host tab generates a 9-digit temporary code (123 456 789) with a live
 * countdown TTL bar, 1-click copy/share, and an incoming-guest consent
 * banner (guest name + IP, viewOnly / allowClipboard / allowFileTransfer
 * checkboxes — clipboard defaults OFF for safety — plus Accept / Decline /
 * Emergency Revoke). Guest tab takes a paste-friendly 9-digit code that
 * auto-formats as XXX XXX XXX and connects via the quick-assist endpoint.
 */
(function (global, factory) {
  if (typeof module === "object" && module !== null && typeof module.exports === "object") {
    module.exports = factory();
  } else {
    global.YoYoQuickAssistModalV12 = factory();
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var PERMISSION_NAMES = ["viewOnly", "allowClipboard", "allowFileTransfer"];
  var DEFAULT_CODE_TTL_MS = 15 * 60 * 1000;
  var CONNECT_URL = "/api/v1/quick-assist/connect";

  function defaultPermissions() {
    return { viewOnly: true, allowClipboard: false, allowFileTransfer: false };
  }

  function digitsOnly(input) {
    if (input == null) return "";
    return String(input).replace(/[^0-9]/g, "");
  }

  /** Normalize any pasted/typed input to bare 9 digits, or null if not exactly 9. */
  function normalizeCode(input) {
    var d = digitsOnly(input);
    return d.length === 9 ? d : null;
  }

  function parseCode(input) { return normalizeCode(input); }

  function isValidCode(input) { return normalizeCode(input) !== null; }

  /** Format up to 9 digits as space groups: 123 456 789 (partial-safe). */
  function formatCode(input) {
    var d = digitsOnly(input).slice(0, 9);
    var parts = [];
    for (var i = 0; i < d.length; i += 3) parts.push(d.slice(i, i + 3));
    return parts.join(" ");
  }

  function defaultRandom() {
    var g = typeof globalThis !== "undefined" ? globalThis : null;
    if (g && g.crypto && typeof g.crypto.getRandomValues === "function") {
      var arr = new Uint32Array(1);
      g.crypto.getRandomValues(arr);
      return arr[0] / 0x100000000;
    }
    return Math.random();
  }

  function generateCode(random) {
    var rnd = typeof random === "function" ? random : defaultRandom;
    var out = String(1 + Math.floor(rnd() * 9));
    for (var i = 1; i < 9; i++) out += String(Math.floor(rnd() * 10) % 10);
    return out;
  }

  function clamp01(n) {
    if (!isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
  }

  function QuickAssistModalV12(opts) {
    opts = opts || {};
    this._opts = opts;
    this._doc = opts.document || (typeof document !== "undefined" ? document : null);
    this._win = opts.window || (typeof window !== "undefined" ? window : null);
    this._now = typeof opts.now === "function" ? opts.now : function () { return Date.now(); };
    this._setInterval = opts.setInterval || function (fn, ms) { return setInterval(fn, ms); };
    this._clearInterval = opts.clearInterval || function (id) { clearInterval(id); };
    this._fetch = opts.fetch || opts.fetchFn || (this._win && this._win.fetch ? this._win.fetch.bind(this._win) : (typeof fetch !== "undefined" ? fetch : null));
    this._clipboard = opts.clipboard || (this._win && this._win.navigator ? this._win.navigator.clipboard : null) ||
      (typeof navigator !== "undefined" ? navigator.clipboard : null);
    this._random = typeof opts.random === "function" ? opts.random : (typeof opts.rng === "function" ? opts.rng : null);
    this._onAccept = opts.onAccept || opts.onGuestAccepted || null;
    this._onDecline = opts.onDecline || opts.onGuestDeclined || null;
    this._onRevoke = opts.onRevoke || opts.onEmergencyRevoke || null;
    this._onConnect = opts.onConnect || opts.onGuestConnect || null;
    this._onCodeChange = opts.onCodeChange || null;
    this.codeTtlMs = opts.codeTtlMs != null ? opts.codeTtlMs : (opts.ttlMs != null ? opts.ttlMs : DEFAULT_CODE_TTL_MS);
    this._shareBaseUrl = opts.shareBaseUrl || opts.baseUrl || "";
    this._tickMs = opts.tickMs != null ? opts.tickMs : 250;

    this._tab = "host";
    this._code = null; // normalized 9 digits
    this._issuedAt = null;
    this._expiresAt = null;
    this._expired = false;
    this._revoked = false;
    this._timer = null;
    this._pendingGuest = null;
    this._permissions = defaultPermissions();
    this._session = null;
    this._guestCodeInput = "";
    this._lastConnectPromise = null;
    this._root = null;
    if (opts.autoGenerate !== false && opts.generateOnMount !== true) {
      // Host codes are generated lazily on mount()/generateHostCode() so a
      // bare constructor in tests/VM never burns a code unexpectedly.
    }
  }

  QuickAssistModalV12.prototype.generateHostCode = function (nowMs) {
    var now = nowMs != null ? nowMs : this._now();
    this._code = generateCode(this._random);
    this._issuedAt = now;
    this._expiresAt = now + this.codeTtlMs;
    this._expired = false;
    this._revoked = false;
    if (this._onCodeChange) { try { this._onCodeChange(this.getHostCode()); } catch (e) { /* ignore */ } }
    this._startTimer();
    this._render();
    return this.getHostCode();
  };

  QuickAssistModalV12.prototype.getHostCode = function () {
    if (!this._code) return null;
    return { code: this._code, formatted: formatCode(this._code), issuedAt: this._issuedAt, expiresAt: this._expiresAt, ttlMs: this.codeTtlMs };
  };

  QuickAssistModalV12.prototype.getFormattedCode = function () {
    return this._code ? formatCode(this._code) : null;
  };

  QuickAssistModalV12.prototype.getTtlRemainingMs = function (nowMs) {
    if (this._expiresAt == null) return 0;
    var now = nowMs != null ? nowMs : this._now();
    return Math.max(0, this._expiresAt - now);
  };

  QuickAssistModalV12.prototype.getTtlFraction = function (nowMs) {
    if (!this._code || this._expiresAt == null || !this.codeTtlMs) return 0;
    return clamp01(this.getTtlRemainingMs(nowMs) / this.codeTtlMs);
  };

  QuickAssistModalV12.prototype.isExpired = function (nowMs) {
    if (!this._code) return true;
    if (this._expired) return true;
    var now = nowMs != null ? nowMs : this._now();
    return this._expiresAt != null && now >= this._expiresAt;
  };

  QuickAssistModalV12.prototype.isRevoked = function () { return !!this._revoked; };

  QuickAssistModalV12.prototype.tick = function (nowMs) {
    var now = nowMs != null ? nowMs : this._now();
    if (this._code && this._expiresAt != null && now >= this._expiresAt && !this._expired) {
      this._expired = true;
      this._stopTimer();
    }
    this._render();
    return {
      expired: this.isExpired(now),
      revoked: this._revoked,
      remainingMs: this.getTtlRemainingMs(now),
      fraction: this.getTtlFraction(now),
    };
  };

  QuickAssistModalV12.prototype._startTimer = function () {
    if (this._timer != null) return;
    var self = this;
    try {
      this._timer = this._setInterval(function () { self.tick(); }, this._tickMs);
      if (this._timer && typeof this._timer === "object" && typeof this._timer.unref === "function") this._timer.unref();
    } catch (e) { this._timer = null; }
  };

  QuickAssistModalV12.prototype._stopTimer = function () {
    if (this._timer != null) { try { this._clearInterval(this._timer); } catch (e) { /* ignore */ } }
    this._timer = null;
  };

  QuickAssistModalV12.prototype.shareLink = function () {
    if (!this._code) return null;
    var base = this._shareBaseUrl || "";
    if (base && base.charAt(base.length - 1) === "/") base = base.slice(0, -1);
    return base + "/join?code=" + encodeURIComponent(this._code);
  };

  QuickAssistModalV12.prototype.copyText = function (text) {
    var self = this;
    function fallback() {
      // execCommand fallback for non-secure contexts, when a real document exists.
      if (self._doc && self._doc.execCommand && self._doc.body) {
        try {
          var ta = self._doc.createElement("textarea");
          ta.value = text;
          self._doc.body.appendChild(ta);
          ta.select();
          var ok = self._doc.execCommand("copy");
          self._doc.body.removeChild(ta);
          return !!ok;
        } catch (e) { return false; }
      }
      return false;
    }
    if (this._opts.copyText) {
      var r = this._opts.copyText(text);
      if (r && typeof r.then === "function") return r.then(function (v) { return v !== false; }).catch(function () { return fallback(); });
      return Promise.resolve(r !== false ? true : fallback());
    }
    if (this._clipboard && typeof this._clipboard.writeText === "function") {
      var p = this._clipboard.writeText(text);
      if (p && typeof p.then === "function") return p.then(function () { return true; }).catch(function () { return fallback(); });
      return Promise.resolve(true);
    }
    return Promise.resolve(fallback());
  };

  QuickAssistModalV12.prototype.copyCode = function () {
    if (!this._code) return Promise.resolve(false);
    return this.copyText(this.getFormattedCode());
  };

  QuickAssistModalV12.prototype.copyShareLink = function () {
    var link = this.shareLink();
    if (!link) return Promise.resolve(false);
    return this.copyText(link);
  };

  QuickAssistModalV12.prototype.setTab = function (tab) {
    var t = String(tab || "");
    if (t === "请求协助" || t === "host") t = "host";
    else if (t === "协助他人" || t === "guest") t = "guest";
    if (t !== "host" && t !== "guest") throw new Error("INVALID_TAB: " + tab);
    this._tab = t;
    this._render();
    return this._tab;
  };

  QuickAssistModalV12.prototype.getTab = function () { return this._tab; };

  /** Guest tab: format arbitrary pasted input, keep normalized code when complete. */
  QuickAssistModalV12.prototype.setGuestCode = function (raw) {
    var d = digitsOnly(raw).slice(0, 9);
    this._guestCodeInput = formatCode(d);
    this._render();
    return this._guestCodeInput;
  };
  QuickAssistModalV12.prototype.formatGuestInput = QuickAssistModalV12.prototype.setGuestCode;

  QuickAssistModalV12.prototype.getGuestCode = function () {
    return normalizeCode(this._guestCodeInput);
  };

  QuickAssistModalV12.prototype.isGuestCodeComplete = function () { return this.getGuestCode() !== null; };

  QuickAssistModalV12.prototype.connect = function () {
    var code = this.getGuestCode();
    if (!code) return { ok: false, reason: "invalid_code", code: null };
    var payload = { code: code, formatted: formatCode(code), tab: "guest" };
    if (this._onConnect) { try { this._onConnect(payload); } catch (e) { /* ignore */ } }
    if (this._fetch) {
      try {
        var p = this._fetch(CONNECT_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: code }),
        });
        if (p && typeof p.then === "function") {
          this._lastConnectPromise = p.then(function () { return payload; }).catch(function () { return payload; });
        }
      } catch (e2) { /* transport failure surfaces via onConnect consumers */ }
    }
    return { ok: true, code: code, formatted: formatCode(code), url: CONNECT_URL };
  };
  QuickAssistModalV12.prototype.connectAsGuest = QuickAssistModalV12.prototype.connect;

  /**
   * Show the incoming-guest consent banner. Requested permissions never
   * auto-enable clipboard: allowClipboard (and allowFileTransfer) default
   * OFF until the host explicitly ticks them; viewOnly defaults ON.
   */
  QuickAssistModalV12.prototype.showIncomingGuest = function (guest) {
    guest = guest || {};
    this._pendingGuest = {
      guestId: String(guest.guestId != null ? guest.guestId : (guest.id != null ? guest.id : "guest")),
      guestName: String(guest.guestName || guest.name || "Guest"),
      ip: guest.ip != null ? String(guest.ip) : "",
      requestedPermissions: guest.permissions ? Object.assign({}, guest.permissions) : {},
      requestedAt: this._now(),
    };
    this._permissions = defaultPermissions();
    if (guest.permissions && guest.permissions.viewOnly === false) this._permissions.viewOnly = false;
    this._render();
    return this.getPendingGuest();
  };

  QuickAssistModalV12.prototype.getPendingGuest = function () {
    if (!this._pendingGuest) return null;
    return {
      guestId: this._pendingGuest.guestId,
      guestName: this._pendingGuest.guestName,
      ip: this._pendingGuest.ip,
      permissions: Object.assign({}, this._permissions),
      requestedPermissions: Object.assign({}, this._pendingGuest.requestedPermissions),
    };
  };

  QuickAssistModalV12.prototype.hasPendingGuest = function () { return !!this._pendingGuest; };

  QuickAssistModalV12.prototype.getPermissions = function () {
    return Object.assign({}, this._permissions);
  };

  QuickAssistModalV12.prototype.setPermission = function (name, value) {
    if (PERMISSION_NAMES.indexOf(name) < 0) throw new Error("INVALID_PERMISSION: " + name);
    this._permissions[name] = !!value;
    if (this._session && !this._session.revoked) this._session.permissions[name] = !!value;
    this._render();
    return this.getPermissions();
  };

  QuickAssistModalV12.prototype.acceptGuest = function () {
    if (!this._pendingGuest) return { ok: false, reason: "no_pending_guest" };
    if (this._revoked) return { ok: false, reason: "revoked" };
    var session = {
      guestId: this._pendingGuest.guestId,
      guestName: this._pendingGuest.guestName,
      ip: this._pendingGuest.ip,
      code: this._code,
      permissions: Object.assign({}, this._permissions),
      acceptedAt: this._now(),
      revoked: false,
    };
    this._session = session;
    this._pendingGuest = null;
    if (this._onAccept) { try { this._onAccept({ session: this._sessionSnapshot() }); } catch (e) { /* ignore */ } }
    this._render();
    return { ok: true, session: this._sessionSnapshot() };
  };

  QuickAssistModalV12.prototype._sessionSnapshot = function () {
    if (!this._session) return null;
    return {
      guestId: this._session.guestId,
      guestName: this._session.guestName,
      ip: this._session.ip,
      code: this._session.code,
      permissions: Object.assign({}, this._session.permissions),
      acceptedAt: this._session.acceptedAt,
      revoked: !!this._session.revoked,
      revokeReason: this._session.revokeReason || null,
    };
  };

  QuickAssistModalV12.prototype.getSession = function () { return this._sessionSnapshot(); };

  QuickAssistModalV12.prototype.declineGuest = function () {
    if (!this._pendingGuest) return { ok: false, reason: "no_pending_guest" };
    var guest = this.getPendingGuest();
    this._pendingGuest = null;
    if (this._onDecline) { try { this._onDecline({ guest: guest }); } catch (e) { /* ignore */ } }
    this._render();
    return { ok: true, declined: true, guest: guest };
  };

  /** Emergency Revoke: kill a live session (and any pending request) instantly. */
  QuickAssistModalV12.prototype.emergencyRevoke = function (reason) {
    var hadSession = !!this._session;
    var hadPending = !!this._pendingGuest;
    var snapshot = this._sessionSnapshot();
    if (this._session) {
      this._session.revoked = true;
      this._session.revokeReason = reason != null ? String(reason) : "emergency_revoke";
    }
    this._pendingGuest = null;
    this._revoked = true;
    // Invalidate the host code so no new guest can join on it.
    this._expired = true;
    this._code = null;
    this._stopTimer();
    if (this._onRevoke) {
      try { this._onRevoke({ session: snapshot, hadSession: hadSession, hadPending: hadPending, reason: this._session ? this._session.revokeReason : (reason != null ? String(reason) : "emergency_revoke") }); } catch (e) { /* ignore */ }
    }
    this._render();
    return { ok: true, revoked: true, hadSession: hadSession, session: this._sessionSnapshot() };
  };
  QuickAssistModalV12.prototype.revoke = QuickAssistModalV12.prototype.emergencyRevoke;

  QuickAssistModalV12.prototype.getState = function (nowMs) {
    return {
      tab: this._tab,
      code: this._code,
      formattedCode: this.getFormattedCode(),
      expiresAt: this._expiresAt,
      remainingMs: this.getTtlRemainingMs(nowMs),
      ttlFraction: this.getTtlFraction(nowMs),
      expired: this.isExpired(nowMs),
      revoked: this._revoked,
      pendingGuest: this.getPendingGuest(),
      permissions: this.getPermissions(),
      session: this.getSession(),
      guestCode: this.getGuestCode(),
      guestCodeFormatted: this._guestCodeInput,
    };
  };

  function el(doc, tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }

  QuickAssistModalV12.prototype.mount = function (container) {
    var doc = this._doc;
    if (!doc || !container) throw new Error("QuickAssistModalV12.mount requires a DOM document and container");
    var self = this;
    var root = el(doc, "div", "yy12-quick-assist-modal");
    root.setAttribute("data-tab", this._tab);
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", "Quick Assist");

    var tabs = el(doc, "div", "yy12-qa-tabs");
    tabs.setAttribute("data-role", "qa-tabs");
    [["host", "请求协助"], ["guest", "协助他人"]].forEach(function (pair) {
      var b = el(doc, "button", "yy12-qa-tab", pair[1]);
      b.type = "button";
      b.setAttribute("data-tab-btn", pair[0]);
      b.addEventListener("click", function () { self.setTab(pair[0]); });
      tabs.appendChild(b);
    });
    root.appendChild(tabs);

    // Host panel
    var hostPanel = el(doc, "div", "yy12-qa-panel yy12-qa-host-panel");
    hostPanel.setAttribute("data-role", "host-panel");
    hostPanel.setAttribute("data-tab-panel", "host");
    var codeLabel = el(doc, "div", "yy12-qa-code-label", "Temporary assist code");
    hostPanel.appendChild(codeLabel);
    var codeEl = el(doc, "div", "yy12-qa-code", "");
    codeEl.setAttribute("data-role", "host-code");
    hostPanel.appendChild(codeEl);
    var ttlWrap = el(doc, "div", "yy12-ttl-wrap");
    var ttlBar = el(doc, "div", "yy12-ttl-bar");
    ttlBar.setAttribute("data-role", "ttl-bar");
    ttlBar.style.width = "100%";
    ttlWrap.appendChild(ttlBar);
    hostPanel.appendChild(ttlWrap);
    var ttlText = el(doc, "div", "yy12-ttl-text", "");
    ttlText.setAttribute("data-role", "ttl-text");
    hostPanel.appendChild(ttlText);
    var hostActions = el(doc, "div", "yy12-qa-actions");
    var copyBtn = el(doc, "button", "yy12-qa-btn", "Copy code");
    copyBtn.type = "button";
    copyBtn.setAttribute("data-role", "copy-code");
    copyBtn.addEventListener("click", function () { self.copyCode(); });
    hostActions.appendChild(copyBtn);
    var shareBtn = el(doc, "button", "yy12-qa-btn", "Copy share link");
    shareBtn.type = "button";
    shareBtn.setAttribute("data-role", "copy-share");
    shareBtn.addEventListener("click", function () { self.copyShareLink(); });
    hostActions.appendChild(shareBtn);
    var regenBtn = el(doc, "button", "yy12-qa-btn", "New code");
    regenBtn.type = "button";
    regenBtn.setAttribute("data-role", "regenerate-code");
    regenBtn.addEventListener("click", function () { self.generateHostCode(); });
    hostActions.appendChild(regenBtn);
    hostPanel.appendChild(hostActions);
    root.appendChild(hostPanel);

    // Consent banner (inside host flow)
    var banner = el(doc, "div", "yy12-consent-banner");
    banner.setAttribute("data-role", "consent-banner");
    banner.setAttribute("hidden", "");
    var bannerTitle = el(doc, "div", "yy12-consent-title", "Incoming assist request");
    banner.appendChild(bannerTitle);
    var guestInfo = el(doc, "div", "yy12-consent-guest", "");
    guestInfo.setAttribute("data-role", "consent-guest-info");
    banner.appendChild(guestInfo);
    PERMISSION_NAMES.forEach(function (name) {
      var label = el(doc, "label", "yy12-consent-permission");
      var cb = doc.createElement("input");
      cb.type = "checkbox";
      cb.setAttribute("data-permission", name);
      cb.checked = !!self._permissions[name];
      cb.addEventListener("change", function () { self.setPermission(name, cb.checked); });
      label.appendChild(cb);
      label.appendChild(doc.createTextNode(" " + name));
      banner.appendChild(label);
    });
    var bannerActions = el(doc, "div", "yy12-consent-actions");
    var acceptBtn = el(doc, "button", "yy12-qa-btn yy12-accept-btn", "Accept");
    acceptBtn.type = "button";
    acceptBtn.setAttribute("data-role", "consent-accept");
    acceptBtn.addEventListener("click", function () { self.acceptGuest(); });
    bannerActions.appendChild(acceptBtn);
    var declineBtn = el(doc, "button", "yy12-qa-btn yy12-decline-btn", "Decline");
    declineBtn.type = "button";
    declineBtn.setAttribute("data-role", "consent-decline");
    declineBtn.addEventListener("click", function () { self.declineGuest(); });
    bannerActions.appendChild(declineBtn);
    var revokeBtn = el(doc, "button", "yy12-qa-btn yy12-revoke-btn", "Emergency Revoke");
    revokeBtn.type = "button";
    revokeBtn.setAttribute("data-role", "consent-revoke");
    revokeBtn.addEventListener("click", function () { self.emergencyRevoke(); });
    bannerActions.appendChild(revokeBtn);
    banner.appendChild(bannerActions);
    hostPanel.appendChild(banner);

    // Guest panel
    var guestPanel = el(doc, "div", "yy12-qa-panel yy12-qa-guest-panel");
    guestPanel.setAttribute("data-role", "guest-panel");
    guestPanel.setAttribute("data-tab-panel", "guest");
    guestPanel.setAttribute("hidden", "");
    var guestLabel = el(doc, "div", "yy12-qa-code-label", "Enter the 9-digit assist code");
    guestPanel.appendChild(guestLabel);
    var input = doc.createElement("input");
    input.type = "text";
    input.className = "yy12-guest-code-input";
    input.setAttribute("data-role", "guest-code-input");
    input.setAttribute("inputmode", "numeric");
    input.setAttribute("autocomplete", "off");
    input.setAttribute("placeholder", "XXX XXX XXX");
    input.value = this._guestCodeInput;
    input.addEventListener("input", function () {
      var formatted = self.setGuestCode(input.value);
      if (input.value !== formatted) input.value = formatted;
    });
    input.addEventListener("paste", function () {
      // input event fires after paste in browsers; formatting is idempotent.
      setTimeout(function () { input.value = self._guestCodeInput; }, 0);
    });
    guestPanel.appendChild(input);
    var connectBtn = el(doc, "button", "yy12-qa-btn yy12-connect-btn", "Connect");
    connectBtn.type = "button";
    connectBtn.setAttribute("data-role", "guest-connect");
    connectBtn.addEventListener("click", function () { self.connect(); });
    guestPanel.appendChild(connectBtn);
    root.appendChild(guestPanel);

    this._root = root;
    container.appendChild(root);
    if (!this._code && !this._revoked) this.generateHostCode();
    this._render();
    return root;
  };

  QuickAssistModalV12.prototype._render = function () {
    if (!this._root) return;
    var root = this._root;
    root.setAttribute("data-tab", this._tab);
    root.setAttribute("data-revoked", this._revoked ? "true" : "false");
    var q = function (sel) { return root.querySelector(sel); };
    var qa = function (sel) { return root.querySelectorAll(sel); };
    Array.prototype.forEach.call(qa("[data-tab-btn]"), function (b) {
      var active = b.getAttribute("data-tab-btn") === root.getAttribute("data-tab");
      if (active) b.classList.add("yy12-active"); else b.classList.remove("yy12-active");
      b.setAttribute("aria-pressed", active ? "true" : "false");
    });
    Array.prototype.forEach.call(qa("[data-tab-panel]"), function (p) {
      var active = p.getAttribute("data-tab-panel") === root.getAttribute("data-tab");
      if (active) { p.removeAttribute("hidden"); p.classList.add("yy12-active-panel"); }
      else { p.setAttribute("hidden", ""); p.classList.remove("yy12-active-panel"); }
    });
    var codeEl = q('[data-role="host-code"]');
    if (codeEl) codeEl.textContent = this._code ? this.getFormattedCode() : "";
    var bar = q('[data-role="ttl-bar"]');
    if (bar) {
      var frac = this.getTtlFraction();
      bar.style.width = Math.round(frac * 100) + "%";
      bar.setAttribute("data-fraction", String(frac));
    }
    var ttlText = q('[data-role="ttl-text"]');
    if (ttlText) {
      var remain = this.getTtlRemainingMs();
      var secs = Math.ceil(remain / 1000);
      ttlText.textContent = !this._code ? "" : (this.isExpired() ? "Code expired" : "Expires in " + secs + "s");
    }
    var guestInput = q('[data-role="guest-code-input"]');
    if (guestInput && guestInput.value !== this._guestCodeInput) guestInput.value = this._guestCodeInput;
    var banner = q('[data-role="consent-banner"]');
    if (banner) {
      var show = !!this._pendingGuest;
      if (show) { banner.removeAttribute("hidden"); } else { banner.setAttribute("hidden", ""); }
      if (show) banner.classList.add("yy12-visible"); else banner.classList.remove("yy12-visible");
      var info = q('[data-role="consent-guest-info"]');
      if (info && this._pendingGuest) {
        info.textContent = this._pendingGuest.guestName + (this._pendingGuest.ip ? " · " + this._pendingGuest.ip : "");
      }
      var perms = this._permissions;
      Array.prototype.forEach.call(qa("[data-permission]"), function (cb) {
        var name = cb.getAttribute("data-permission");
        cb.checked = !!perms[name];
      });
    }
  };

  QuickAssistModalV12.prototype.destroy = function () {
    this._stopTimer();
    if (this._root && this._root.parentNode) this._root.parentNode.removeChild(this._root);
    this._root = null;
  };

  return {
    QuickAssistModalV12: QuickAssistModalV12,
    PERMISSION_NAMES: PERMISSION_NAMES.slice(),
    DEFAULT_CODE_TTL_MS: DEFAULT_CODE_TTL_MS,
    CONNECT_URL: CONNECT_URL,
    defaultPermissions: defaultPermissions,
    formatCode: formatCode,
    formatAssistCode: formatCode,
    normalizeCode: normalizeCode,
    parseCode: parseCode,
    isValidCode: isValidCode,
    generateCode: generateCode,
  };
});
