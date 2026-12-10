/* YoYoRemote controller — v8 Guest Quick-Assist (host card + helper join)
 *
 * Zero-build ES module (no bundler). Exposes:
 *   - GuestAssistUI     host side: formatted 9-digit Device Code (XXX-XXX-XXX),
 *                       temporary/custom PIN toggle + refresh, one-click Copy
 *                       Invite Link, live Incoming Assist Confirmation Modal
 *                       with countdown (Accept View-Only / Accept Full Control /
 *                       Reject), active guest badge with Switch Mode & Cancel.
 *                       Helper side: quick-join form by 9-digit code + PIN
 *                       (zero-account friendly).
 *   - window.YoYoGuestAssistV8
 *
 * Wire shapes mirror packages/protocol/src/v8-types.ts:
 *   assist.info        { deviceId, deviceCode, hostName, platform, pinMode, controlMode?, confirmTimeoutSec?, confirmExpiresAt?, expiresAt? }
 *   assist.refresh     { deviceId, deviceCode, pinMode?, controlMode?, confirmTimeoutSec?, expiresAt? }
 *   assist.join        { deviceCode, pin?, guestId, guestName, requestedMode? }
 *   assist.confirm     { roomId, deviceId, guestId, approved, mode, countdownSec?, reason? }
 *   assist.control_mode{ roomId, deviceId, guestId, mode, previousMode? }
 *   assist.cancel      { roomId?, deviceId, guestId?, reason? }
 * Modes: "view" | "control" | "disabled". Pin modes: "none" | "temporary" | "custom".
 *
 * All DOM mount points are optional: a missing containerEl degrades to a
 * silent state-only component. Names are rendered via textContent only.
 */

/* ------------------------------------------------------------------ */
/* Constants & pure helpers                                           */
/* ------------------------------------------------------------------ */

export const ASSIST_MODES = ["view", "control", "disabled"];
export const ASSIST_PIN_MODES = ["none", "temporary", "custom"];
export const DEVICE_CODE_DIGITS = 9;
export const CUSTOM_PIN_RE = /^\d{4,12}$/; // v8 protocol: custom PIN 4..12 digits

export function normalizeDeviceCode(code) {
  return String(code ?? "").replace(/\D/g, "").slice(0, DEVICE_CODE_DIGITS);
}

export function isValidDeviceCode(code) {
  return normalizeDeviceCode(code).length === DEVICE_CODE_DIGITS;
}

/** "123456789" -> "123-456-XXX" grouping (partial input groups gracefully). */
export function formatDeviceCode(code) {
  const digits = normalizeDeviceCode(code);
  const groups = [];
  for (let i = 0; i < digits.length; i += 3) groups.push(digits.slice(i, i + 3));
  return groups.join("-");
}

export function normalizeAssistMode(mode) {
  const m = String(mode ?? "");
  if (m === "view_only" || m === "viewOnly" || m === "watch") return "view";
  if (m === "full_control" || m === "fullControl" || m === "full") return "control";
  return ASSIST_MODES.includes(m) ? m : "view";
}

export function normalizePinMode(mode) {
  return ASSIST_PIN_MODES.includes(mode) ? mode : "temporary";
}

export function isValidCustomPin(pin) {
  return CUSTOM_PIN_RE.test(String(pin ?? ""));
}

/** YoYo-worded invite text (clean-room; carries code + link, never a PIN). */
export function buildInviteText({ formattedCode, link, hostName } = {}) {
  const code = formattedCode || "";
  const host = hostName ? `（${hostName}）` : "";
  const parts = [
    `【YoYoRemote 远程协助】请打开 YoYoRemote「开始协助」，输入本机设备码${host}：${code}。`,
  ];
  if (link) parts.push(`点击链接可直接发起协助：${link}`);
  return parts.join("");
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

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/* ================================================================== */
/* GuestAssistUI                                                      */
/* ================================================================== */

export class GuestAssistUI {
  /**
   * @param {object} [opts]
   * @param {Document} [opts.doc]
   * @param {Element}  [opts.containerEl]        host-card + modal + badge mount
   * @param {Element}  [opts.joinContainerEl]    helper quick-join mount (defaults into containerEl)
   * @param {(msg:object)=>void} [opts.send]     outbound sender
   * @param {object}   [opts.hooks]              onSend/onConfirm/onSwitchMode/onCancel/onJoin/onCopy/onRefreshPin/onConfirmTimeout/onError
   * @param {object}   [opts.info]               initial assist.info payload (+ optional pin/joinUrl for display)
   * @param {string}   [opts.joinBase]           base URL for invite links
   * @param {string}   [opts.guestId]            this client's guest id (helper side)
   * @param {() => number} [opts.now]            clock injection for tests
   * @param {object}   [opts.timers]             {setInterval,clearInterval,setTimeout,clearTimeout} injection
   */
  constructor(opts = {}) {
    this.doc = resolveDoc(opts);
    this.containerEl = opts.containerEl || null;
    this.joinContainerEl = opts.joinContainerEl || null;
    this.hooks = opts.hooks || {};
    this._sendFn = typeof opts.send === "function" ? opts.send : null;
    this.joinBase = typeof opts.joinBase === "string" ? opts.joinBase : "";
    this.guestId = String(opts.guestId || "");
    this._now = typeof opts.now === "function" ? opts.now : () => Date.now();
    const timers = opts.timers || {};
    this._setInterval = typeof timers.setInterval === "function"
      ? timers.setInterval
      : (typeof setInterval !== "undefined" ? setInterval : null);
    this._clearInterval = typeof timers.clearInterval === "function"
      ? timers.clearInterval
      : (typeof clearInterval !== "undefined" ? clearInterval : null);

    this.info = null; //            assist.info (+ display-only pin)
    this.pin = ""; //               current temporary PIN (host display only)
    this.customPinSet = false;
    this.pinVisible = false;
    this.pending = null; //         {guestId, guestName, requestedMode, roomId, deviceId, expiresAt, timeoutSec}
    this.activeGuest = null; //     {guestId, guestName, mode, roomId, deviceId}
    this.defaultConfirmTimeoutSec = 60;
    this._timer = null;
    this._lastError = "";

    if (isPlainObject(opts.info)) this.setHostInfo(opts.info, { silent: true });
    this._build();
    this._renderHost();
    this._renderConfirm();
    this._renderGuestBadge();
  }

  _hook(name) {
    const fn = this.hooks[name];
    return typeof fn === "function" ? fn : () => {};
  }

  _send(msg) {
    try {
      if (this._sendFn) this._sendFn(msg);
      else this._hook("onSend")(msg);
    } catch {
      /* sender errors must not break UI handlers */
    }
    return msg;
  }

  /* ---------------- host identity / device code ---------------- */

  setHostInfo(info, opts = {}) {
    if (!isPlainObject(info)) return null;
    const prev = this.info || {};
    this.info = {
      deviceId: String(info.deviceId ?? prev.deviceId ?? ""),
      deviceCode: normalizeDeviceCode(info.deviceCode ?? prev.deviceCode ?? ""),
      hostName: String(info.hostName ?? prev.hostName ?? ""),
      platform: String(info.platform ?? prev.platform ?? ""),
      pinMode: info.pinMode !== undefined ? normalizePinMode(info.pinMode) : prev.pinMode || "temporary",
      controlMode: info.controlMode !== undefined ? normalizeAssistMode(info.controlMode) : prev.controlMode,
      confirmTimeoutSec: Number.isFinite(Number(info.confirmTimeoutSec))
        ? Number(info.confirmTimeoutSec)
        : prev.confirmTimeoutSec,
      confirmExpiresAt: Number(info.confirmExpiresAt) || prev.confirmExpiresAt || null,
      expiresAt: Number(info.expiresAt) || prev.expiresAt || null,
      joinUrl: typeof info.joinUrl === "string" && info.joinUrl ? info.joinUrl : prev.joinUrl || "",
    };
    if (typeof info.pin === "string" && info.pin) this.pin = info.pin;
    if (info.customPinSet !== undefined) this.customPinSet = info.customPinSet === true;
    if (Number.isFinite(Number(this.info.confirmTimeoutSec)))
      this.defaultConfirmTimeoutSec = Number(this.info.confirmTimeoutSec);
    if (!opts.silent) this._renderHost();
    return { ...this.info };
  }

  getInfo() {
    return this.info ? { ...this.info } : null;
  }

  getDeviceCode() {
    return this.info ? this.info.deviceCode : "";
  }

  getFormattedCode() {
    return formatDeviceCode(this.getDeviceCode());
  }

  formatCode(code) {
    return formatDeviceCode(code);
  }

  getPin() {
    return this.pin;
  }

  getPinMode() {
    return this.info ? this.info.pinMode : "temporary";
  }

  setPinVisible(visible) {
    this.pinVisible = visible === true;
    this._renderHost();
    return this.pinVisible;
  }

  isPinVisible() {
    return this.pinVisible;
  }

  /**
   * Toggle temporary/custom/none. Emits assist.refresh so the server
   * re-issues credentials under the new mode; the rendered PIN row
   * follows the mode immediately.
   */
  setPinMode(pinMode) {
    const mode = normalizePinMode(pinMode);
    if (!this.info) this.info = { deviceId: "", deviceCode: "", hostName: "", platform: "", pinMode: mode };
    this.info.pinMode = mode;
    if (this.pinModeSelectEl) this.pinModeSelectEl.value = mode;
    if (mode === "none") this.pin = "";
    const msg = {
      v: 1,
      type: "assist.refresh",
      deviceId: this.info.deviceId,
      deviceCode: this.info.deviceCode,
      pinMode: mode,
    };
    this._send(msg);
    this._renderHost();
    this._hook("onPinModeChange")(mode);
    return mode;
  }

  /**
   * Refresh button: ask the server (via assist.refresh) for a rotated
   * temporary PIN / device code. If the onRefreshPin hook returns a fresh
   * info fragment it is applied immediately; otherwise the next inbound
   * assist.refresh / assist.info message updates the card.
   */
  refreshPin() {
    const deviceId = this.info ? this.info.deviceId : "";
    const deviceCode = this.getDeviceCode();
    const msg = { v: 1, type: "assist.refresh", deviceId, deviceCode, pinMode: this.getPinMode() };
    let fresh = null;
    try {
      fresh = this._hook("onRefreshPin")(msg);
    } catch {
      fresh = null;
    }
    this._send(msg);
    if (isPlainObject(fresh)) this.setHostInfo({ ...fresh, deviceId: fresh.deviceId || deviceId });
    this._hook("onRefresh")(msg);
    this._renderHost();
    return { ok: true, msg };
  }

  /** Apply an inbound assist.refresh (rotated code/PIN) or assist.info. */
  applyRefresh(msg) {
    if (!isPlainObject(msg)) return false;
    const update = { ...msg };
    if (msg.type === "assist.refresh") {
      // assist.refresh carries no readable PIN; the server re-issues via assist.info.
      this.setHostInfo(update);
      return true;
    }
    if (msg.type === "assist.info") {
      this.setHostInfo(update);
      return true;
    }
    return false;
  }

  /* ---------------- invite link / copy ---------------- */

  buildInviteLink() {
    if (this.info && this.info.joinUrl) return this.info.joinUrl;
    const base = this.joinBase || this._defaultJoinBase();
    const code = this.getDeviceCode();
    return code ? `${base}?d=${code}` : base;
  }

  _defaultJoinBase() {
    try {
      const view = this.doc && this.doc.defaultView;
      const origin = view && view.location && view.location.origin;
      if (origin && origin !== "null") return `${origin}/join`;
    } catch {
      /* fall through */
    }
    return "https://yoyoremote.local/join";
  }

  buildInviteText() {
    return buildInviteText({
      formattedCode: this.getFormattedCode(),
      link: this.buildInviteLink(),
      hostName: this.info ? this.info.hostName : "",
    });
  }

  /** One-click copy: clipboard when available, hook always notified. */
  copyInviteLink() {
    const link = this.buildInviteLink();
    const text = this.buildInviteText();
    const clipboard = this._clipboard();
    let copied = false;
    if (clipboard && typeof clipboard.writeText === "function") {
      try {
        const p = clipboard.writeText(text);
        if (p && typeof p.catch === "function") p.catch(() => {});
        copied = true;
      } catch {
        copied = false;
      }
    }
    this._hook("onCopy")(text, link);
    if (this.inviteLinkEl) this.inviteLinkEl.value = link;
    return { ok: true, copied, link, text };
  }

  _clipboard() {
    try {
      const view = this.doc && this.doc.defaultView;
      if (view && view.navigator && view.navigator.clipboard) return view.navigator.clipboard;
    } catch {
      /* ignore */
    }
    if (typeof navigator !== "undefined" && navigator.clipboard) return navigator.clipboard;
    return null;
  }

  /* ---------------- incoming confirmation modal ---------------- */

  /**
   * Show the live confirmation modal for an incoming assist request.
   * Accepts assist.confirm.request / room.confirm.request payloads:
   * { guestId, guestName, requestedMode|mode, roomId, deviceId,
   *   confirmTimeoutSec|confirmTimeoutSeconds|countdownSec, confirmExpiresAt }
   */
  showIncomingConfirm(request) {
    if (!isPlainObject(request)) return null;
    const timeoutSec = this._requestTimeoutSec(request);
    const expiresAt = Number(request.confirmExpiresAt) || this._now() + timeoutSec * 1000;
    this.pending = {
      guestId: String(request.guestId ?? request.guest_id ?? ""),
      guestName: String(request.guestName ?? request.guest_name ?? request.name ?? "Guest"),
      requestedMode: normalizeAssistMode(request.requestedMode ?? request.mode ?? "view"),
      roomId: String(request.roomId ?? request.room_id ?? (this.activeGuest ? this.activeGuest.roomId : "")),
      deviceId: String(request.deviceId ?? (this.info ? this.info.deviceId : "")),
      timeoutSec,
      expiresAt,
    };
    this._startCountdown();
    this._renderConfirm();
    return { ...this.pending };
  }

  _requestTimeoutSec(request) {
    const candidates = [request.confirmTimeoutSec, request.confirmTimeoutSeconds, request.countdownSec, request.timeoutSec];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) return Math.min(3600, Math.round(n));
    }
    if (Number.isFinite(Number(request.confirmExpiresAt))) {
      const remain = Math.round((Number(request.confirmExpiresAt) - this._now()) / 1000);
      if (remain > 0) return remain;
    }
    return this.defaultConfirmTimeoutSec || 60;
  }

  getPending() {
    return this.pending ? { ...this.pending } : null;
  }

  /** Seconds left on the pending confirmation (null when none pending). */
  getCountdownSec() {
    if (!this.pending) return null;
    return Math.max(0, Math.ceil((this.pending.expiresAt - this._now()) / 1000));
  }

  isConfirmVisible() {
    return this.pending !== null;
  }

  accept(mode) {
    if (!this.pending) return { ok: false, error: "no_pending_request" };
    const granted = normalizeAssistMode(mode);
    if (granted === "disabled") return this.reject("rejected");
    return this._decide(true, granted);
  }

  acceptViewOnly() {
    return this.accept("view");
  }

  acceptFullControl() {
    return this.accept("control");
  }

  reject(reason) {
    if (!this.pending) return { ok: false, error: "no_pending_request" };
    return this._decide(false, "disabled", typeof reason === "string" ? reason : "rejected");
  }

  _decide(approved, mode, reason) {
    const pending = this.pending;
    const countdownSec = this.getCountdownSec();
    const msg = {
      v: 1,
      type: "assist.confirm",
      roomId: pending.roomId,
      deviceId: pending.deviceId,
      guestId: pending.guestId,
      approved,
      mode,
    };
    if (typeof countdownSec === "number") msg.countdownSec = countdownSec;
    if (reason) msg.reason = reason;
    this._send(msg);
    this._hook("onConfirm")(msg);
    this._clearPending();
    if (approved) {
      this.activeGuest = {
        guestId: pending.guestId,
        guestName: pending.guestName,
        mode,
        roomId: pending.roomId,
        deviceId: pending.deviceId,
      };
      this._renderGuestBadge();
    }
    this._renderConfirm();
    return { ok: true, msg };
  }

  _clearPending() {
    this.pending = null;
    this._stopCountdown();
  }

  _startCountdown() {
    this._stopCountdown();
    this._tickCountdown();
    if (!this._setInterval) return;
    this._timer = this._setInterval(() => this._tickCountdown(), 250);
  }

  _stopCountdown() {
    if (this._timer != null && this._clearInterval) {
      try {
        this._clearInterval(this._timer);
      } catch {
        /* ignore */
      }
    }
    this._timer = null;
  }

  _tickCountdown() {
    if (!this.pending) {
      this._stopCountdown();
      return;
    }
    const remain = this.getCountdownSec();
    if (this.countdownEl) {
      this.countdownEl.textContent = `${remain}s`;
      setAttr(this.countdownEl, "data-remaining-sec", remain);
    }
    if (this.rejectBtnEl) this.rejectBtnEl.textContent = `Reject (${remain}s)`;
    if (this.confirmModalEl) setAttr(this.confirmModalEl, "data-countdown-sec", remain);
    if (remain <= 0) {
      const expired = { ...this.pending };
      this._clearPending();
      // Host never answered: the request expires as a denial (UU "verification timed out").
      const msg = {
        v: 1,
        type: "assist.confirm",
        roomId: expired.roomId,
        deviceId: expired.deviceId,
        guestId: expired.guestId,
        approved: false,
        mode: "disabled",
        countdownSec: 0,
        reason: "timeout",
      };
      this._send(msg);
      this._hook("onConfirm")(msg);
      this._hook("onConfirmTimeout")(expired);
      this._renderConfirm();
    }
  }

  /* ---------------- active guest badge ---------------- */

  getActiveGuest() {
    return this.activeGuest ? { ...this.activeGuest } : null;
  }

  /** Instant view <-> control flip for the active guest (assist.control_mode). */
  switchMode() {
    if (!this.activeGuest) return { ok: false, error: "no_active_guest" };
    const previousMode = this.activeGuest.mode;
    const mode = previousMode === "control" ? "view" : "control";
    this.activeGuest.mode = mode;
    const msg = {
      v: 1,
      type: "assist.control_mode",
      roomId: this.activeGuest.roomId,
      deviceId: this.activeGuest.deviceId,
      guestId: this.activeGuest.guestId,
      mode,
      previousMode,
    };
    this._send(msg);
    this._hook("onSwitchMode")(mode, previousMode, msg);
    this._renderGuestBadge();
    return { ok: true, msg };
  }

  /** Instantly terminate the active assist + any pending request. */
  cancelAssist(reason) {
    const guest = this.activeGuest;
    const pending = this.pending;
    const guestId = guest ? guest.guestId : pending ? pending.guestId : this.guestId;
    const msg = {
      v: 1,
      type: "assist.cancel",
      deviceId: guest
        ? guest.deviceId
        : pending
          ? pending.deviceId
          : this.info
            ? this.info.deviceId
            : "",
      reason: typeof reason === "string" && reason ? reason : "cancelled_by_host",
    };
    if (guestId) msg.guestId = guestId;
    const roomId = guest ? guest.roomId : pending ? pending.roomId : "";
    if (roomId) msg.roomId = roomId;
    this._send(msg);
    this._hook("onCancel")(msg);
    this.activeGuest = null;
    this._clearPending();
    this._renderGuestBadge();
    this._renderConfirm();
    return { ok: true, msg };
  }

  /* ---------------- helper quick-join ---------------- */

  /**
   * Build (but do not send) an assist.join request. Zero-account friendly:
   * only a 9-digit device code (+ PIN when the host requires one) and a
   * display name are needed — no account, no password.
   */
  buildJoinRequest(input = {}) {
    const deviceCode = normalizeDeviceCode(
      input.deviceCode ?? (this.joinCodeEl ? this.joinCodeEl.value : ""),
    );
    if (deviceCode.length !== DEVICE_CODE_DIGITS) {
      return { ok: false, error: "invalid_device_code", field: "deviceCode" };
    }
    const pinMode = normalizePinMode(input.pinMode ?? (this.info ? this.info.pinMode : undefined) ?? (input.pin ? "custom" : "none"));
    const pin = String(input.pin ?? (this.joinPinEl ? this.joinPinEl.value : "") ?? "");
    if (pinMode === "custom" && pin && !isValidCustomPin(pin)) {
      return { ok: false, error: "invalid_pin", field: "pin" };
    }
    if (pinMode !== "none" && !pin) {
      // Temporary/custom hosts need the PIN; report it without sending.
      return { ok: false, error: "pin_required", field: "pin" };
    }
    const guestName = String(
      input.guestName ?? (this.joinNameEl ? this.joinNameEl.value : "") ?? "",
    ).trim();
    const msg = {
      v: 1,
      type: "assist.join",
      deviceCode,
      guestId: String(input.guestId ?? this.guestId ?? ""),
      guestName: guestName || "Guest",
    };
    if (pin && pinMode !== "none") msg.pin = pin;
    if (input.requestedMode) msg.requestedMode = normalizeAssistMode(input.requestedMode);
    return { ok: true, msg };
  }

  submitJoin(input) {
    const built = this.buildJoinRequest(input || {});
    if (!built.ok) {
      this._lastError = built.error;
      if (this.joinErrorEl) this.joinErrorEl.textContent = this._joinErrorText(built.error);
      this._hook("onError")(built.error, built.field);
      return built;
    }
    this._lastError = "";
    if (this.joinErrorEl) this.joinErrorEl.textContent = "";
    this._send(built.msg);
    this._hook("onJoin")(built.msg);
    return built;
  }

  _joinErrorText(error) {
    switch (error) {
      case "invalid_device_code":
        return "请输入 9 位设备码";
      case "pin_required":
        return "请输入 PIN";
      case "invalid_pin":
        return "PIN 格式不正确（4–12 位数字）";
      default:
        return "无法发起协助请求";
    }
  }

  getLastError() {
    return this._lastError;
  }

  /** Route inbound control messages into the correct sub-module. */
  handleMessage(msg) {
    if (!isPlainObject(msg)) return false;
    switch (msg.type) {
      case "assist.info":
      case "assist.refresh":
        return this.applyRefresh(msg);
      case "assist.confirm.request":
      case "room.confirm.request":
        this.showIncomingConfirm(msg);
        return true;
      case "assist.control_mode": {
        if (this.activeGuest && (!msg.guestId || msg.guestId === this.activeGuest.guestId)) {
          this.activeGuest.mode = normalizeAssistMode(msg.mode);
          this._renderGuestBadge();
        }
        return true;
      }
      case "assist.cancel":
        this.activeGuest = null;
        this._clearPending();
        this._renderGuestBadge();
        this._renderConfirm();
        return true;
      default:
        return false;
    }
  }

  dispose() {
    this._stopCountdown();
  }

  getState() {
    return {
      info: this.info ? { ...this.info } : null,
      formattedCode: this.getFormattedCode(),
      pinMode: this.getPinMode(),
      pinVisible: this.pinVisible,
      pending: this.getPending(),
      countdownSec: this.getCountdownSec(),
      activeGuest: this.getActiveGuest(),
      inviteLink: this.buildInviteLink(),
    };
  }

  /* ---------------- DOM construction ---------------- */

  _build() {
    const doc = this.doc;
    if (!doc) return;
    const host = this.containerEl;
    const joinHost = this.joinContainerEl || this.containerEl;
    if (!host && !joinHost) return;

    if (host) {
      clearChildren(host);
      setAttr(host, "data-guest-assist", "host");
      this._buildHostCard(doc, host);
      this._buildConfirmModal(doc, host);
      this._buildGuestBadge(doc, host);
    }
    if (joinHost) this._buildJoinForm(doc, joinHost);
  }

  _buildHostCard(doc, host) {
    const card = elOf(doc, "div", "guest-host-card");
    if (!card) return;

    const title = elOf(doc, "div", "guest-host-title", "本机设备码");
    if (title) card.appendChild(title);

    this.codeEl = elOf(doc, "div", "guest-device-code", "--- --- ---");
    if (this.codeEl) {
      this.codeEl.setAttribute("data-placeholder", "1");
      card.appendChild(this.codeEl);
    }

    // PIN row: value (masked unless revealed) + eye toggle + refresh.
    const pinRow = elOf(doc, "div", "guest-pin-row");
    this.pinEl = elOf(doc, "span", "guest-pin", "");
    this.pinEyeBtnEl = elOf(doc, "button", "guest-pin-eye", "显示");
    if (this.pinEyeBtnEl) {
      this.pinEyeBtnEl.type = "button";
      this.pinEyeBtnEl.setAttribute("aria-label", "显示/隐藏 PIN");
      on(this.pinEyeBtnEl, "click", () => this.setPinVisible(!this.pinVisible));
    }
    this.pinRefreshBtnEl = elOf(doc, "button", "guest-pin-refresh", "刷新 PIN");
    if (this.pinRefreshBtnEl) {
      this.pinRefreshBtnEl.type = "button";
      on(this.pinRefreshBtnEl, "click", () => this.refreshPin());
    }
    if (pinRow) {
      if (this.pinEl) pinRow.appendChild(this.pinEl);
      if (this.pinEyeBtnEl) pinRow.appendChild(this.pinEyeBtnEl);
      if (this.pinRefreshBtnEl) pinRow.appendChild(this.pinRefreshBtnEl);
      card.appendChild(pinRow);
    }

    // PIN mode toggle: none / temporary / custom.
    const modeLabel = elOf(doc, "label", "guest-pin-mode-label");
    this.pinModeSelectEl = elOf(doc, "select", "guest-pin-mode-select");
    if (this.pinModeSelectEl) {
      this.pinModeSelectEl.setAttribute("aria-label", "PIN 模式");
      const labels = { none: "无需 PIN", temporary: "临时 PIN", custom: "自定义 PIN" };
      for (const mode of ASSIST_PIN_MODES) {
        const opt = elOf(doc, "option", "", labels[mode] || mode);
        if (opt) {
          opt.value = mode;
          this.pinModeSelectEl.appendChild(opt);
        }
      }
      on(this.pinModeSelectEl, "change", () => this.setPinMode(this.pinModeSelectEl.value));
    }
    if (modeLabel && this.pinModeSelectEl) {
      modeLabel.appendChild(elOf(doc, "span", "", "验证方式"));
      modeLabel.appendChild(this.pinModeSelectEl);
      card.appendChild(modeLabel);
    }

    // Copy Invite Link.
    this.inviteLinkEl = elOf(doc, "input", "guest-invite-link");
    if (this.inviteLinkEl) {
      this.inviteLinkEl.type = "text";
      this.inviteLinkEl.readOnly = true;
      this.inviteLinkEl.setAttribute("aria-label", "邀请链接");
      card.appendChild(this.inviteLinkEl);
    }
    this.copyBtnEl = elOf(doc, "button", "guest-copy-invite", "复制邀请链接");
    if (this.copyBtnEl) {
      this.copyBtnEl.type = "button";
      on(this.copyBtnEl, "click", () => this.copyInviteLink());
      card.appendChild(this.copyBtnEl);
    }

    host.appendChild(card);
  }

  _buildConfirmModal(doc, host) {
    this.confirmModalEl = elOf(doc, "div", "guest-confirm-modal");
    if (!this.confirmModalEl) return;
    setAttr(this.confirmModalEl, "data-visible", "false");
    this.confirmModalEl.hidden = true;

    const title = elOf(doc, "div", "guest-confirm-title", "远程协助请求");
    const who = elOf(doc, "div", "guest-confirm-guest", "");
    this.confirmGuestEl = who;
    this.countdownEl = elOf(doc, "div", "guest-confirm-countdown", "");
    if (this.countdownEl) this.countdownEl.setAttribute("role", "timer");

    this.acceptViewBtnEl = elOf(doc, "button", "guest-confirm-accept-view", "Accept View-Only");
    if (this.acceptViewBtnEl) {
      this.acceptViewBtnEl.type = "button";
      on(this.acceptViewBtnEl, "click", () => this.acceptViewOnly());
    }
    this.acceptControlBtnEl = elOf(doc, "button", "guest-confirm-accept-control", "Accept Full Control");
    if (this.acceptControlBtnEl) {
      this.acceptControlBtnEl.type = "button";
      on(this.acceptControlBtnEl, "click", () => this.acceptFullControl());
    }
    this.rejectBtnEl = elOf(doc, "button", "guest-confirm-reject", "Reject");
    if (this.rejectBtnEl) {
      this.rejectBtnEl.type = "button";
      on(this.rejectBtnEl, "click", () => this.reject());
    }

    if (title) this.confirmModalEl.appendChild(title);
    if (who) this.confirmModalEl.appendChild(who);
    if (this.countdownEl) this.confirmModalEl.appendChild(this.countdownEl);
    if (this.acceptViewBtnEl) this.confirmModalEl.appendChild(this.acceptViewBtnEl);
    if (this.acceptControlBtnEl) this.confirmModalEl.appendChild(this.acceptControlBtnEl);
    if (this.rejectBtnEl) this.confirmModalEl.appendChild(this.rejectBtnEl);
    host.appendChild(this.confirmModalEl);
  }

  _buildGuestBadge(doc, host) {
    this.guestBadgeEl = elOf(doc, "div", "guest-active-badge");
    if (!this.guestBadgeEl) return;
    setAttr(this.guestBadgeEl, "data-visible", "false");
    this.guestBadgeEl.hidden = true;

    this.guestBadgeTextEl = elOf(doc, "span", "guest-badge-text", "");
    this.switchModeBtnEl = elOf(doc, "button", "guest-switch-mode", "Switch Mode");
    if (this.switchModeBtnEl) {
      this.switchModeBtnEl.type = "button";
      on(this.switchModeBtnEl, "click", () => this.switchMode());
    }
    this.cancelAssistBtnEl = elOf(doc, "button", "guest-cancel-assist", "Cancel Assist");
    if (this.cancelAssistBtnEl) {
      this.cancelAssistBtnEl.type = "button";
      on(this.cancelAssistBtnEl, "click", () => this.cancelAssist());
    }
    if (this.guestBadgeTextEl) this.guestBadgeEl.appendChild(this.guestBadgeTextEl);
    if (this.switchModeBtnEl) this.guestBadgeEl.appendChild(this.switchModeBtnEl);
    if (this.cancelAssistBtnEl) this.guestBadgeEl.appendChild(this.cancelAssistBtnEl);
    host.appendChild(this.guestBadgeEl);
  }

  _buildJoinForm(doc, joinHost) {
    // When joinHost === containerEl the host card is already there; append after it.
    const form = elOf(doc, "form", "guest-join-form");
    if (!form) return;
    setAttr(form, "data-guest-join", "1");
    if (typeof form.addEventListener === "function") {
      on(form, "submit", (ev) => {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        this.submitJoin();
      });
    }

    this.joinCodeEl = elOf(doc, "input", "guest-join-code");
    if (this.joinCodeEl) {
      this.joinCodeEl.type = "text";
      this.joinCodeEl.inputMode = "numeric";
      this.joinCodeEl.placeholder = "XXX-XXX-XXX";
      this.joinCodeEl.setAttribute("aria-label", "9 位设备码");
      on(this.joinCodeEl, "input", () => {
        this.joinCodeEl.value = formatDeviceCode(this.joinCodeEl.value);
      });
      form.appendChild(this.joinCodeEl);
    }

    this.joinPinEl = elOf(doc, "input", "guest-join-pin");
    if (this.joinPinEl) {
      this.joinPinEl.type = "text";
      this.joinPinEl.inputMode = "numeric";
      this.joinPinEl.placeholder = "PIN（如需要）";
      this.joinPinEl.setAttribute("aria-label", "PIN");
      form.appendChild(this.joinPinEl);
    }

    this.joinNameEl = elOf(doc, "input", "guest-join-name");
    if (this.joinNameEl) {
      this.joinNameEl.type = "text";
      this.joinNameEl.placeholder = "你的名字（无需注册）";
      this.joinNameEl.setAttribute("aria-label", "你的名字");
      form.appendChild(this.joinNameEl);
    }

    const submitBtn = elOf(doc, "button", "guest-join-submit", "快速协助");
    if (submitBtn) {
      // Plain button + explicit click handler: works identically in real
      // browsers and happy-dom, and never double-submits via form submit.
      submitBtn.type = "button";
      on(submitBtn, "click", () => this.submitJoin());
      form.appendChild(submitBtn);
    }

    this.joinErrorEl = elOf(doc, "div", "guest-join-error", "");
    if (this.joinErrorEl) {
      this.joinErrorEl.setAttribute("role", "alert");
      form.appendChild(this.joinErrorEl);
    }

    joinHost.appendChild(form);
  }

  /* ---------------- rendering ---------------- */

  _renderHost() {
    if (!this.info) return;
    const formatted = this.getFormattedCode();
    if (this.codeEl) {
      this.codeEl.textContent = formatted || "--- --- ---";
      this.codeEl.removeAttribute("data-placeholder");
      setAttr(this.codeEl, "data-device-code", this.info.deviceCode);
    }
    if (this.pinModeSelectEl) this.pinModeSelectEl.value = this.info.pinMode;
    if (this.containerEl) setAttr(this.containerEl, "data-pin-mode", this.info.pinMode);

    const pinMode = this.info.pinMode;
    if (this.pinEl) {
      if (pinMode === "none" || !this.pin) {
        this.pinEl.textContent = pinMode === "none" ? "无需 PIN" : "••••••";
      } else {
        this.pinEl.textContent = this.pinVisible ? this.pin : "•".repeat(Math.max(4, this.pin.length));
      }
      setAttr(this.pinEl, "data-pin-mode", pinMode);
    }
    if (this.pinEyeBtnEl) {
      this.pinEyeBtnEl.textContent = this.pinVisible ? "隐藏" : "显示";
      setAttr(this.pinEyeBtnEl, "aria-pressed", this.pinVisible ? "true" : "false");
      this.pinEyeBtnEl.disabled = pinMode === "none" || !this.pin;
    }
    if (this.inviteLinkEl) this.inviteLinkEl.value = this.buildInviteLink();
  }

  _renderConfirm() {
    if (!this.confirmModalEl) return;
    const visible = this.pending !== null;
    setAttr(this.confirmModalEl, "data-visible", visible ? "true" : "false");
    this.confirmModalEl.hidden = !visible;
    if (this.confirmGuestEl) {
      this.confirmGuestEl.textContent = visible
        ? `${this.pending.guestName} 请求远程协助`
        : "";
    }
    if (!visible) {
      if (this.countdownEl) this.countdownEl.textContent = "";
      if (this.rejectBtnEl) this.rejectBtnEl.textContent = "Reject";
    } else {
      this._tickCountdown();
    }
  }

  _renderGuestBadge() {
    if (!this.guestBadgeEl) return;
    const guest = this.activeGuest;
    setAttr(this.guestBadgeEl, "data-visible", guest ? "true" : "false");
    setAttr(this.guestBadgeEl, "data-mode", guest ? guest.mode : "");
    this.guestBadgeEl.hidden = !guest;
    if (this.guestBadgeTextEl) {
      this.guestBadgeTextEl.textContent = guest
        ? `${guest.guestName} · ${guest.mode === "control" ? "Full Control" : "View-Only"}`
        : "";
    }
  }
}

/* ------------------------------------------------------------------ */
/* Namespace export (ES module + window.YoYoGuestAssistV8)            */
/* ------------------------------------------------------------------ */

export const YoYoGuestAssistV8 = {
  GuestAssistUI,
  ASSIST_MODES,
  ASSIST_PIN_MODES,
  DEVICE_CODE_DIGITS,
  CUSTOM_PIN_RE,
  formatDeviceCode,
  normalizeDeviceCode,
  isValidDeviceCode,
  normalizeAssistMode,
  normalizePinMode,
  isValidCustomPin,
  buildInviteText,
};

if (typeof window !== "undefined" && window) {
  window.YoYoGuestAssistV8 = YoYoGuestAssistV8;
}

export default YoYoGuestAssistV8;
