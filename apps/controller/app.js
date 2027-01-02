/* YoYoRemote controller web UI.
 *
 * Login (REST) -> WebSocket /ws/controller -> device list -> remote session.
 * Control plane: JSON messages. Media plane: binary frames with a 32-byte
 * big-endian header (see packages/protocol/src/frame.ts):
 *
 *   0  magic "YRM1" | 4 version | 5 type | 6 flags(u16) | 8 seq(u32)
 *   12 timestamp(u32) | 16 roomIdHash(u32) | 20 width(u32) | 24 height(u32)
 *   28 payloadLen(u32) | 32.. RGBA payload
 */
"use strict";

const $ = (sel) => document.querySelector(sel);

const els = {
  viewLogin: $("#view-login"),
  viewDevices: $("#view-devices"),
  viewSession: $("#view-session"),
  loginForm: $("#login-form"),
  loginServerWrap: $("#login-server-wrap"),
  loginServerUrl: $("#login-server-url"),
  loginUsername: $("#login-username"),
  loginPassword: $("#login-password"),
  loginTotpWrap: $("#login-totp-wrap"),
  loginTotp: $("#login-totp"),
  loginError: $("#login-error"),
  whoami: $("#whoami"),
  meAvatar: $("#me-avatar"),
  meUsername: $("#me-username"),
  whoamiAvatar: $("#whoami-avatar"),
  btnLogout: $("#btn-logout"),
  deviceCount: $("#device-count"),
  deviceList: $("#device-list"),
  deviceGroups: $("#device-groups"),
  btnNewGroup: $("#btn-new-group"),
  btnRefreshGroups: $("#btn-refresh-groups"),
  connectCodeInput: $("#connect-code-input"),
  btnConnectCode: $("#btn-connect-code"),
  sessionDeviceName: $("#session-device-name"),
  sessionState: $("#session-state"),
  netQuality: $("#net-quality"),
  netQualityText: $("#net-quality-text"),
  sessionDuration: $("#session-duration"),
  statsFps: $("#stats-fps"),
  statsLatency: $("#stats-latency"),
  btnStatsToggle: $("#btn-stats-toggle"),
  statsPanel: $("#stats-panel"),
  panelFps: $("#panel-fps"),
  panelLatency: $("#panel-latency"),
  panelBitrate: $("#panel-bitrate"),
  panelResolution: $("#panel-resolution"),
  chkStats: $("#chk-stats"),
  btnFullscreen: $("#btn-fullscreen"),
  btnSessionBack: $("#btn-session-back"),
  btnEndSession: $("#btn-end-session"),
  btnEndSessionBottom: $("#btn-end-session-bottom"),
  canvasWrap: $("#canvas-wrap"),
  canvas: $("#remote-canvas"),
  imeProxy: $("#ime-proxy-input"),
  overlay: $("#session-overlay"),
  btnControlCenter: $("#btn-control-center"),
  popoverControl: $("#popover-control"),
  qualitySelect: $("#quality-select"),
  displayModeSeg: $("#display-mode-seg"),
  btnMore: $("#btn-more"),
  popoverMore: $("#popover-more"),
  btnKeyboard: $("#btn-keyboard"),
  btnMouse: $("#btn-mouse"),
  btnAudio: $("#btn-audio"),
  btnMic: $("#btn-mic"),
  btnPrivacy: $("#btn-privacy"),
  btnLock: $("#btn-lock"),
  btnPower: $("#btn-power"),
  popoverPower: $("#popover-power"),
  itemViewOnly: $("#item-view-only"),
  confirmModal: $("#confirm-modal"),
  confirmTitle: $("#confirm-title"),
  confirmMsg: $("#confirm-msg"),
  confirmOk: $("#confirm-ok"),
  confirmCancel: $("#confirm-cancel"),
  toast: $("#toast"),
  badgeTransport: $("#badge-transport"),
  badgeE2ee: $("#badge-e2ee"),
  badgeMembers: $("#badge-members"),
  chkPointerLock: $("#chk-pointer-lock"),
  chkTranslateModifiers: $("#chk-translate-modifiers"),
  itemOpenFiles: $("#item-open-files"),
  itemOpenTerminal: $("#item-open-terminal"),
  itemOpenClipboard: $("#item-open-clipboard"),
  itemOpenMonitor: $("#item-open-monitor"),
  itemOpenTunnel: $("#item-open-tunnel"),
  itemOpenKeymap: $("#item-open-keymap"),
  itemNetworkSpeed: $("#item-network-speed"),
  btnSpeedTest: $("#btn-speed-test"),
  speedResult: $("#speed-result"),
};

const state = {
  token: localStorage.getItem("yoyo_token") || "",
  username: localStorage.getItem("yoyo_user") || "",
  ws: null,
  roomId: null,
  devices: [],
  ctx: els.canvas.getContext("2d", { alpha: false }),
  canvasW: 0,
  canvasH: 0,
  fpsWindow: [],
  byteWindow: [],
  lastRtt: -1,
  lastDecodeMs: 0,
  lastCodec: "RGBA",
  inputSeq: 0,
  clipSeq: 0,
  ptyId: null,
  clipboardAutoSync: true,
  inputEnabled: { keyboard: true, mouse: true },
  hostPlatform: null,
  clientPlatform:
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/i.test(String(navigator.platform || navigator.userAgent || ""))
      ? "darwin"
      : typeof navigator !== "undefined" && /Win/i.test(String(navigator.platform || navigator.userAgent || ""))
        ? "win32"
        : "linux",
  translateModifiers: true,
  imeComposing: false,
  imeLastCommitted: "",
  imeLastCommitTs: 0,
  // 会话工具栏命令状态（对齐 UU 远程会话工具条）
  viewOnly: false,
  audioOn: false,
  micOn: false,
  privacyOn: false,
  sessionStart: 0,
  timerId: null,
  feedbackTimer: null,
  toastId: null,
  e2ee: null,
  memberId: null,
  memberRole: null,
  members: [],
  _binarySendQueue: Promise.resolve(),
  _binarySendPending: 0,
  decoder: null,
  rtc: null,
  hud: null,
  drawers: null,
  guestModal: null,
  macros: null,
  downloads: new Map(),
  // v3 modules (window.YoYoV3)
  v3: null,
  groups: [],
  activeGroup: "",
  tunnels: [],
  activeTunnel: "",
  // v8 studios (window.YoYo*V8) — bound lazily by bindV8Features(); every
  // consumer must null-check so absent modules degrade silently (happy-dom).
  v8: null,
  // v9 media/P2P (WebCodecs HW decode + WebRTC P2P + telemetry HUD) —
  // bound lazily by bindV9Features(); every consumer must null-check so
  // absent modules degrade silently (happy-dom).
  v9: null,
  // v10 (Opus audio/mic + WebGL2 renderer + mobile gamepad/touch/gyro) —
  // bound lazily by bindV10Features(); see the v10 section below.
  v10: null,
  // v11 flagship (session capsule + Perf HUD Pro + multi-monitor/PiP +
  // drop/paste + touch gamepad studio/pen) — bound lazily by
  // bindV11Features(); see the v11 section below. Also exposed live as
  // window.__yoyoV11 for inspection/E2E.
  v11: null,
  // v12 live device wall + quick-assist modal — bound lazily by
  // bindV12Features(); see the v12 section below. Also exposed live as
  // window.__yoyoV12 ({ deviceWall, quickAssist, thumbnailsReceived }).
  v12: null,
};

// ---------------------------------------------------------------------------
// views / panes / toast
// ---------------------------------------------------------------------------

function showView(name) {
  els.viewLogin.hidden = name !== "login";
  els.viewDevices.hidden = name !== "devices";
  els.viewSession.hidden = name !== "session";
}

function showPane(name) {
  for (const item of document.querySelectorAll(".nav-item")) {
    item.classList.toggle("active", item.dataset.pane === name);
  }
  for (const pane of document.querySelectorAll(".pane")) {
    pane.hidden = pane.id !== `pane-${name}`;
  }
}

function setOverlay(text) {
  els.overlay.textContent = text;
  els.overlay.hidden = !text;
}

// v3-pro.js reports 401/429 through this event (it has no toast access).
if (typeof document !== "undefined" && document && typeof document.addEventListener === "function") {
  document.addEventListener("yoyo:auth-error", (ev) => {
    const d = ev && ev.detail;
    if (!d) return;
    if (d.status === 401) forceLogin("登录已失效，请重新登录");
    else if (d.status === 429) toast(d.retryAfterSec != null ? `请求过于频繁，请稍后再试（约 ${d.retryAfterSec} 秒后重试）` : "请求过于频繁，请稍后再试");
  });
}

function toast(msg) {
  if (!els.toast) return;
  els.toast.textContent = msg;
  els.toast.hidden = false;
  if (state.toastId) clearTimeout(state.toastId);
  state.toastId = setTimeout(() => {
    els.toast.hidden = true;
    state.toastId = null;
  }, 1800);
}

// ---------------------------------------------------------------------------
// session clock + network quality
// ---------------------------------------------------------------------------

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function tickSession() {
  if (state.roomId) {
    els.sessionDuration.textContent = fmtDuration(Date.now() - state.sessionStart);
    sessionTimer = setTimeout(tickSession, 1000);
    state.timerId = sessionTimer;
  } else {
    sessionTimer = null;
    state.timerId = null;
  }
}

function updateNetQuality() {
  const el = els.netQuality;
  el.classList.remove("good", "normal", "bad");
  if (state.lastRtt < 0) {
    els.netQualityText.textContent = "--";
    return;
  }
  const rtt = Math.round(state.lastRtt);
  let label;
  if (state.lastRtt < 150) {
    label = "优";
    el.classList.add("good");
  } else if (state.lastRtt < 400) {
    label = "一般";
    el.classList.add("normal");
  } else {
    label = "弱";
    el.classList.add("bad");
  }
  els.netQualityText.textContent = `${label} ${rtt}ms`;
}

// ---------------------------------------------------------------------------
// stats panel
// ---------------------------------------------------------------------------

function updateStatsPanel() {
  const fps = state.fpsWindow.length;
  const now = performance.now();
  while (state.byteWindow.length && now - state.byteWindow[0].t > 1000) state.byteWindow.shift();
  const bytes = state.byteWindow.reduce((sum, b) => sum + b.bytes, 0);
  els.panelFps.textContent = `${fps} fps`;
  els.panelLatency.textContent = state.lastRtt >= 0 ? `${Math.round(state.lastRtt)} ms` : "-- ms";
  els.panelBitrate.textContent = `${Math.round((bytes * 8) / 1000)} kbps`;
  els.panelResolution.textContent = state.canvasW ? `${state.canvasW}×${state.canvasH}` : "--";
}

function setStatsPanel(open) {
  els.statsPanel.hidden = !open;
  els.chkStats.checked = open;
}

// ---------------------------------------------------------------------------
// auth / device list
// ---------------------------------------------------------------------------

/** True for /api paths that must carry the bearer token when one exists. */
function isApiPath(path) {
  return typeof path === "string" && (path === "/api" || path.startsWith("/api/"));
}

/** Attach Authorization to /api requests when a token exists (login/register excluded: no token yet). */
function authHeaders(extra) {
  const headers = Object.assign({}, extra || {});
  if (state.token && !headers.Authorization && !headers.authorization) {
    headers.Authorization = "Bearer " + state.token;
  }
  return headers;
}

/** Parse Retry-After (delta-seconds or HTTP-date) into seconds, or null. */
function parseRetryAfterSec(res) {
  try {
    const raw = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("Retry-After") : null;
    if (!raw) return null;
    const secs = Number(raw);
    if (Number.isFinite(secs)) return Math.max(0, Math.ceil(secs));
    const when = Date.parse(raw);
    if (Number.isFinite(when)) return Math.max(0, Math.ceil((when - Date.now()) / 1000));
  } catch {}
  return null;
}

/** Human message for rate-limit / lockout responses (429, Retry-After, retryAfterMs). */
function rateLimitMessage(res, data) {
  const retrySec = parseRetryAfterSec(res) ??
    (data && typeof data.retryAfterMs === "number" ? Math.ceil(data.retryAfterMs / 1000) : null) ??
    (data && typeof data.retryAfterSec === "number" ? data.retryAfterSec : null);
  const locked = data && (data.locked || /LOCKED|lockout/i.test(String(data.error || data.code || "")));
  const base = locked ? "登录已锁定，请稍后再试" : "请求过于频繁，请稍后再试";
  return retrySec != null ? `${base}（约 ${retrySec} 秒后重试）` : base;
}

/**
 * Central auth-error handling: 401 -> clear token + back to login;
 * 429 -> toast with Retry-After. Returns true when handled (caller stops).
 * Never logs tokens. Safe before login view exists (happy-dom tests).
 */
function handleAuthError(res, data) {
  if (!res) return false;
  if (res.status === 401 && state.token) {
    forceLogin("登录已失效，请重新登录");
    return true;
  }
  if (res.status === 429) {
    toast(rateLimitMessage(res, data));
    return true;
  }
  return false;
}

function forceLogin(message) {
  try { localStorage.removeItem("yoyo_token"); } catch {}
  try { localStorage.removeItem("yoyo_user"); } catch {}
  state.token = "";
  state.username = "";
  try { if (state.ws) state.ws.close(); } catch {}
  state.ws = null;
  showView("login");
  if (els.loginTotp) els.loginTotp.value = "";
  if (els.loginTotpWrap) els.loginTotpWrap.hidden = true;
  if (els.loginError) {
    els.loginError.textContent = message || "登录失效，请重新登录";
    els.loginError.hidden = false;
  }
}

function isNativeShellOrigin() {
  try {
    if (typeof window !== "undefined" && window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform()) {
      return true;
    }
    if (typeof location !== "undefined" && (location.protocol === "capacitor:" || location.protocol === "ionic:" || location.protocol === "file:")) {
      return true;
    }
  } catch {}
  return false;
}

function defaultNativeServerUrl() {
  try {
    if (typeof window !== "undefined" && typeof window.YOYO_DEFAULT_SERVER === "string" && window.YOYO_DEFAULT_SERVER.trim()) {
      return window.YOYO_DEFAULT_SERVER.trim().replace(/\/+$/, "");
    }
    const meta = typeof document !== "undefined" ? document.querySelector('meta[name="yoyo-default-server"]') : null;
    if (meta && meta.content && meta.content.trim()) return meta.content.trim().replace(/\/+$/, "");
  } catch {}
  // Self-hosted first: never hardcode a personal server URL in public builds.
  return "";
}

function getServerBaseUrl() {
  try {
    const saved = (localStorage.getItem("yoyo_server_url") || "").trim().replace(/\/+$/, "");
    if (saved && /^https?:\/\//i.test(saved)) return saved;
  } catch {}
  if (isNativeShellOrigin()) return defaultNativeServerUrl();
  return "";
}

function resolveApiUrl(path) {
  if (typeof path !== "string") return path;
  if (/^https?:\/\//i.test(path)) return path;
  const base = getServerBaseUrl();
  if (!base) return path;
  return base + (path.startsWith("/") ? path : "/" + path);
}

function resolveWsControllerUrl(token) {
  const base = getServerBaseUrl();
  if (base) {
    const wsBase = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    return `${wsBase}/ws/controller?token=${encodeURIComponent(token)}`;
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/ws/controller?token=${encodeURIComponent(token)}`;
}

if (typeof window !== "undefined") {
  window.__yoyoResolveApiUrl = resolveApiUrl;
  window.__yoyoGetServerBaseUrl = getServerBaseUrl;
}

(function initServerUrlField() {
  if (!els.loginServerWrap || !els.loginServerUrl) return;
  const native = isNativeShellOrigin();
  const current = getServerBaseUrl();
  if (native || current) {
    els.loginServerWrap.hidden = false;
    els.loginServerUrl.required = native;
    els.loginServerUrl.value = current || "";
  }
})();

/** Authenticated fetch wrapper: every /api/* call sends Authorization when a token exists. */
async function authFetch(path, init) {
  const opts = init ? Object.assign({}, init) : {};
  if (isApiPath(path)) opts.headers = authHeaders(opts.headers);
  const res = await fetch(resolveApiUrl(path), opts);
  if (res && (res.status === 401 || res.status === 429)) {
    // Clone-free peek: callers re-read json via res.clone() where available.
    const peek = res.clone && typeof res.clone === "function" ? res.clone() : res;
    const data = peek && typeof peek.json === "function" ? await peek.json().catch(() => ({})) : {};
    handleAuthError(res, data);
  }
  return res;
}

async function api(path, body) {
  const res = await authFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 429) throw new Error(rateLimitMessage(res, data));
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function doLogin(register) {
  els.loginError.hidden = true;
  if (els.loginServerUrl && !els.loginServerWrap?.hidden) {
    const rawSrv = els.loginServerUrl.value.trim().replace(/\/+$/, "");
    if (rawSrv) {
      if (!/^https?:\/\//i.test(rawSrv)) {
        els.loginError.textContent = "服务器地址需以 https:// 或 http:// 开头";
        els.loginError.hidden = false;
        return;
      }
      try { localStorage.setItem("yoyo_server_url", rawSrv); } catch {}
    } else if (isNativeShellOrigin()) {
      els.loginError.textContent = "请先输入您的自建 YoYoRemote 服务器地址（例如 https://remote.example.com）";
      els.loginError.hidden = false;
      return;
    } else {
      try { localStorage.removeItem("yoyo_server_url"); } catch {}
    }
  }
  const username = els.loginUsername.value.trim();
  const password = els.loginPassword.value;
  if (!username || !password) {
    els.loginError.textContent = "请输入用户名和密码";
    els.loginError.hidden = false;
    return;
  }
  try {
    if (register) {
      if (els.loginTotp) els.loginTotp.value = "";
      if (els.loginTotpWrap) els.loginTotpWrap.hidden = true;
      await api("/api/register", { username, password });
    }
    const loginPayload = { username, password };
    if (els.loginTotp && !els.loginTotpWrap?.hidden) {
      const totp = els.loginTotp.value.trim();
      if (totp) loginPayload.totp = totp;
    }
    const data = await api("/api/login", loginPayload);
    if (els.loginTotp) els.loginTotp.value = "";
    if (els.loginTotpWrap) els.loginTotpWrap.hidden = true;
    state.token = data.token;
    state.username = data.username;
    localStorage.setItem("yoyo_token", data.token);
    localStorage.setItem("yoyo_user", data.username);
    enterApp();
  } catch (err) {
    if (err && err.data && err.data.totpRequired) {
      if (els.loginTotpWrap) els.loginTotpWrap.hidden = false;
      if (els.loginTotp) {
        els.loginTotp.focus();
        if (typeof els.loginTotp.select === "function") els.loginTotp.select();
      }
    }
    els.loginError.textContent = err.message;
    els.loginError.hidden = false;
  }
}

function enterApp() {
  els.whoami.textContent = state.username;
  els.meUsername.textContent = state.username;
  els.meAvatar.textContent = state.username.slice(0, 1).toUpperCase();
  if (els.whoamiAvatar) els.whoamiAvatar.textContent = state.username.slice(0, 1).toUpperCase();
  showView("devices");
  showPane("devices");
  connectWs();
  // v12: bind now that login state/token exist (quick-assist create
  // registration is token-gated inside bindV12QuickAssist()).
  try { bindV12Features(); } catch {}
  try { state.v8?.pro?.securityPanel?.refreshFromServer?.(); } catch {}
}

// ---------------------------------------------------------------------------
// websocket
// ---------------------------------------------------------------------------

function connectWs() {
  const ws = new WebSocket(resolveWsControllerUrl(state.token));
  ws.binaryType = "arraybuffer"; // media frames arrive as ArrayBuffer, not Blob
  state.ws = ws;

  ws.onopen = () => {
    ws.send(JSON.stringify({ v: 1, type: "login", token: state.token }));
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data === "string") {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleControl(msg);
    } else {
      // v10 telemetry: WS-relay binary frames (P2P frames bump p2pFramesReceived).
      try { noteV10Frame("ws"); } catch {}
      handleFrame(ev.data);
    }
  };

  ws.onclose = () => {
    // Stale-socket guard: connectWs() runs again after a drop, so a
    // previous socket's late close must never end the (new) session or
    // spawn a second reconnect loop. ICE failover never reaches here:
    // it flips the client to the WS relay and leaves this socket (and
    // state.roomId) untouched.
    if (ws !== state.ws) return;
    if (state.roomId) endSessionLocal("远程控制已断开");
    setTimeout(() => {
      if (state.token && els.viewLogin.hidden) connectWs();
    }, 2000);
  };
}

function handleControl(msg) {
  switch (msg.type) {
    case "auth.ok":
      break; // devices message follows
    case "auth.fail":
      forceLogin(msg.reason || "登录失效，请重新登录");
      break;
    case "devices":
      state.devices = msg.items || [];
      if (Array.isArray(msg.groups) && msg.groups.length) state.groups = msg.groups;
      renderDevices();
      break;
    case "device.status":
      upsertDevice(msg.device);
      break;
    case "session.ready":
    case "session.started":
      onSessionStarted(msg.room || msg.session || msg);
      break;
    case "room.joined":
      state.memberId = typeof msg.memberId === "string" && msg.memberId ? msg.memberId : null;
      state.memberRole = msg.role === "viewer" || msg.role === "controller" ? msg.role : null;
      onSessionStarted(msg.room);
      break;
    case "room.ended":
      if (state.v4Disconnect && typeof state.v4Disconnect.show === "function") {
        state.v4Disconnect.show(msg.disconnectCode || msg.reason || "peer_disconnected", msg.reason || "");
      }
      if (!state.roomId || msg.roomId === state.roomId) endSessionLocal(msg.reason || "会话已结束");
      break;
    case "stats":
      if (typeof msg.fps === "number") els.statsFps.textContent = `${msg.fps.toFixed(1)} fps`;
      break;
    case "input.ack":
      if (typeof msg.rttMs === "number" && msg.rttMs >= 0) {
        state.lastRtt = msg.rttMs;
        els.statsLatency.textContent = `${Math.round(msg.rttMs)} ms`;
        updateNetQuality();
        updateStatsPanel();
      }
      break;
    case "room.command.ack":
      onCommandAck(msg.command, msg.applied);
      break;
    case "qos.report":
      if (state.v3Qos && typeof state.v3Qos.update === "function") {
        try {
          state.v3Qos.update(msg);
        } catch (err) {
          console.warn("[v3] qos update failed:", err);
        }
      }
      if (state.v7DelayWindow && typeof state.v7DelayWindow.update === "function") {
        try {
          state.v7DelayWindow.update(msg);
        } catch {}
      }
      break;
    case "capabilities.report":
      if (typeof msg.platform === "string" && msg.platform) {
        state.hostPlatform = msg.platform;
      }
      if (state.v3Qos && typeof state.v3Qos.setAbilities === "function") {
        try {
          state.v3Qos.setAbilities(msg.abilities || msg);
          try { routeV11Message(msg); } catch {}
        } catch (err) {
          console.warn("[v3] capabilities update failed:", err);
        }
      }
      if (state.v4CodecCard && typeof state.v4CodecCard.render === "function" && msg.policyDecision) {
        try {
          state.v4CodecCard.render(msg.policyDecision);
        } catch (err) {
          console.warn("[v4] codec policy render failed:", err);
        }
      }
      break;
    case "codec.changed":
      if (msg.codec) state.codec = msg.codec;
      if (state.v3Qos && typeof state.v3Qos.setCodec === "function") {
        try {
          state.v3Qos.setCodec(msg.codec);
        } catch (err) {
          console.warn("[v3] codec badge update failed:", err);
        }
      }
      break;
    // --- v2 control messages ---
    case "e2ee.ack":
      if (state.e2ee && typeof state.e2ee.onAck === "function") {
        state.e2ee.onAck(msg).then((ok) => {
          if (ok) {
            state._e2eePendingEpoch = typeof state.e2ee.epoch === "number" ? state.e2ee.epoch : 0;
            if (els.badgeE2ee) els.badgeE2ee.hidden = false;
            if (state.rtc) state.rtc.setE2ee(true);
            updateE2eeSecurityUi();
            toast("零知识 E2EE 端到端加密已激活");
          }
        });
      }
      break;
    case "e2ee.room_key":
      if (state.e2ee && typeof state.e2ee.applyRoomKeyUpdate === "function") {
        const targetE2ee = state.e2ee;
        targetE2ee.applyRoomKeyUpdate(msg).then((ok) => {
          if (ok && state.e2ee === targetE2ee) {
            state._e2eePendingEpoch = typeof targetE2ee.epoch === "number" ? targetE2ee.epoch : 0;
            if (els.badgeE2ee) els.badgeE2ee.hidden = false;
            updateE2eeSecurityUi();
          }
        });
      }
      break;
    case "display.info":
      if (state.drawers) state.drawers.setDisplays(msg.displays || [], msg.current ?? 0);
      try { routeV11Message(msg); } catch {}
      break;
    case "clipboard.sync":
      if (state.drawers) state.drawers.setRemoteClipboard(msg.text || "");
      if (state.v7ClipHistory && typeof msg.text === "string" && msg.text.length > 0) {
        state.v7ClipHistory.push({ kind: "text", text: msg.text, label: msg.text.slice(0, 80) });
      }
      break;
    case "clipboard.image": {
      const imgEl = document.getElementById("clipboard-remote-img");
      if (imgEl && typeof msg.base64 === "string" && msg.base64.length > 0) {
        const mime = msg.mime === "image/jpeg" || msg.mime === "image/webp" ? msg.mime : "image/png";
        imgEl.src = `data:${mime};base64,${msg.base64}`;
        imgEl.hidden = false;
        toast("已识别远端图片剪贴板内容");
        if (state.v7ClipHistory) {
          state.v7ClipHistory.push({ kind: "image", mime, base64: msg.base64, sha256: msg.sha256, label: `图片 (${mime})` });
        }
      }
      break;
    }
    case "clipboard.files": {
      if (state.v7ClipHistory && Array.isArray(msg.files) && msg.files.length > 0) {
        const label = msg.files.map((f) => f.name).join(", ");
        state.v7ClipHistory.push({ kind: "file", files: msg.files, sha256: msg.sha256, label });
      }
      break;
    }
    case "file.status": {
      state.activeTransferId = msg.transferId || state.activeTransferId;
      const pauseBtn = document.getElementById("btn-transfer-pause");
      const resumeBtn = document.getElementById("btn-transfer-resume");
      if (pauseBtn) pauseBtn.hidden = Boolean(msg.paused);
      if (resumeBtn) resumeBtn.hidden = !msg.paused;
      if (state.drawers && typeof msg.percent === "number") {
        state.drawers.setTransferProgress(msg.percent, msg.paused ? "已暂停" : "", false);
      }
      break;
    }
    case "record.status": {
      if (state.v4Record) {
        const stats = {
          elapsedSeconds: Math.floor((msg.durationMs || 0) / 1000),
          bytes: msg.totalBytes || 0,
          frames: msg.frameCount || 0,
        };
        if (state.v4Record.recording !== Boolean(msg.recording) && typeof state.v4Record.setRecording === "function") {
          state.v4Record.setRecording(Boolean(msg.recording), stats);
        } else if (typeof state.v4Record.updateStats === "function") {
          state.v4Record.updateStats(stats);
        }
      }
      if (!msg.recording && msg.sha256) {
        toast(`录像已保存（${msg.frameCount} 帧 · SHA-256 ${String(msg.sha256).slice(0, 12)}…）`);
      }
      break;
    }
    case "file.list.res":
      if (state.drawers) state.drawers.renderFileEntries(msg.entries || [], $("#file-path")?.value || "");
      break;
    case "file.accept":
      onFileAccepted(msg);
      break;
    case "file.complete":
      onFileCompleted(msg);
      break;
    case "file.error":
      toast(`文件传输失败：${msg.message || msg.code}`);
      break;
    case "pty.opened":
      state.ptyId = msg.ptyId;
      if (state.drawers) state.drawers.terminalAppend(`[PTY 已连接: ${msg.ptyId}${msg.reattached ? " (已重连)" : ""}]\n`);
      break;
    case "pty.sessions":
      if (state.v4PtyMux && typeof state.v4PtyMux.setSessions === "function") {
        state.v4PtyMux.setSessions(msg.sessions || []);
      }
      break;
    case "pty.data":
      if (typeof msg.data === "string") {
        const decoded = b64ToUtf8(msg.data);
        if (state.drawers) state.drawers.terminalAppend(decoded);
        if (state.v8 && state.v8.terminalMux && typeof state.v8.terminalMux.appendOutput === "function") {
          state.v8.terminalMux.appendOutput(msg.paneId || state.v8.terminalMux.activePaneId, decoded);
        }
      }
      break;
    // --- v3 pro: tunnel + keymap control messages ---
    case "tunnel.open":
      if (window.YoYoV3 && window.YoYoV3.onTunnelOpen) window.YoYoV3.onTunnelOpen(msg);
      break;
    case "tunnel.close":
      if (window.YoYoV3 && window.YoYoV3.onTunnelClose) window.YoYoV3.onTunnelClose(msg);
      break;
    case "tunnel.data":
      if (window.YoYoV3 && window.YoYoV3.onTunnelData) window.YoYoV3.onTunnelData(msg);
      break;
    case "tunnel.list":
      if (window.YoYoV3 && window.YoYoV3.onTunnelList) window.YoYoV3.onTunnelList(msg);
      break;
    case "keymap.sync":
      if (window.YoYoV3 && window.YoYoV3.onKeymapSync) window.YoYoV3.onKeymapSync(msg);
      break;
    case "pty.close":
      if (state.ptyId === msg.ptyId) state.ptyId = null;
      if (state.drawers) state.drawers.terminalAppend("\n[终端已关闭]\n");
      break;
    case "guest.created":
      if (state.guestModal) state.guestModal.showCreated(msg);
      break;
    case "room.confirm.request":
      if (state.guestModal) {
        state.guestModal.askConfirm(msg, (approved) => {
          send({ v: 1, type: "room.confirm.reply", roomId: state.roomId, guestId: msg.guestId, approved });
        });
      }
      break;
    case "room.members":
      if (Array.isArray(msg.members)) {
        state.members = msg.members;
        if (els.badgeMembers) {
          els.badgeMembers.hidden = msg.members.length <= 1;
          els.badgeMembers.textContent = `${msg.members.length} 人在房`;
        }
        const prevRole = state.memberRole;
        const selfMember = state.memberId ? msg.members.find((m) => m && m.id === state.memberId) : null;
        if (selfMember && (selfMember.role === "controller" || selfMember.role === "viewer")) {
          state.memberRole = selfMember.role;
        }
        if (prevRole === "viewer" && state.memberRole === "controller" && state.roomId) {
          startV9WebRtc();
        }
      }
      break;
    case "annotate.stroke":
      if (state.v6Annotate && typeof state.v6Annotate.applyRemoteStroke === "function") {
        state.v6Annotate.applyRemoteStroke(msg);
      }
      break;
    case "annotate.clear":
      if (state.v6Annotate && typeof state.v6Annotate.applyRemoteClear === "function") {
        state.v6Annotate.applyRemoteClear(msg);
      }
      break;
    case "display.virtual.state": {
      state.superScreenActive = Boolean(msg.active);
      const ssBtn = document.getElementById("btn-superscreen");
      if (ssBtn) ssBtn.classList.toggle("active", state.superScreenActive);
      toast(
        state.superScreenActive
          ? `超级屏已开启（${msg.width}×${msg.height}@${msg.fps}fps${msg.physicalOff ? " · 已熄灭物理屏" : ""}）`
          : msg.message || "已关闭超级屏并恢复物理显示器",
      );
      break;
    }
    case "host.unlock.ack": {
      const fb = document.getElementById("unlock-feedback");
      if (fb) fb.textContent = msg.message || (msg.ok ? "验证成功将解锁被控端" : "密码错误，请重新输入");
      toast(msg.message || (msg.ok ? "验证成功将解锁被控端" : "密码错误，请重新输入"));
      if (msg.unlocked) {
        const modal = document.getElementById("unlock-modal");
        if (modal) modal.hidden = true;
      }
      break;
    }
    case "input.mode": {
      if (typeof msg.rotationDeg === "number") {
        state.rotationDeg = msg.rotationDeg;
        if (els.canvas) els.canvas.style.transform = msg.rotationDeg ? `rotate(${msg.rotationDeg}deg)` : "";
      }
      const ns = document.getElementById("chk-natural-scroll");
      if (ns && typeof msg.naturalScroll === "boolean") ns.checked = msg.naturalScroll;
      const tm = document.getElementById("chk-tablet-mode");
      if (tm && typeof msg.tabletMode === "boolean") tm.checked = msg.tabletMode;
      const sm = document.getElementById("chk-smart-mouse");
      if (sm && typeof msg.smartMouse === "boolean") sm.checked = msg.smartMouse;
      break;
    }
    case "chat.message": {
      if (state.v7Chat && typeof state.v7Chat.receiveMessage === "function") {
        state.v7Chat.receiveMessage({
          msgId: msg.msgId,
          sender: msg.senderName || msg.sender || "远端",
          text: msg.text || "",
          timestampMs: msg.timestamp || Date.now(),
        });
      }
      break;
    }
    case "diag.latency": {
      if (state.v7DelayWindow && typeof state.v7DelayWindow.update === "function") {
        const reasonMap = {
          healthy: "healthy",
          host_cpu_encode: "encoder_slow",
          host_gpu_capture: "encoder_slow",
          client_decode: "decoder_slow",
          local_wifi: "packet_loss",
          isp_congestion: "high_rtt",
          relay_overload: "relay_congested",
        };
        state.v7DelayWindow.update({
          delayReason: reasonMap[msg.rootCause] || "healthy",
          rttMs: msg.totalRttMs,
          encodeMs: msg.encodeMs,
          decodeMs: msg.decodeMs,
          lossRate: typeof msg.lossPct === "number" ? msg.lossPct / 100 : 0,
          fps: msg.fps,
          bitrateKbps: msg.bitrateKbps,
        });
      }
      break;
    }
    case "relay.nodes": {
      if (state.v7RelaySelector && Array.isArray(msg.nodes)) {
        state.v7RelaySelector.setNodes(
          msg.nodes.map((n) => ({
            id: n.id,
            region: n.region || n.label || n.id,
            rttMs: n.rttMs,
            load: typeof n.loadPct === "number" ? n.loadPct / 100 : 0,
            healthy: n.available !== false,
          })),
          msg.currentNodeId,
        );
      }
      break;
    }
    case "relay.switch.ack": {
      if (msg.message) toast(msg.message);
      break;
    }
    case "ability.report": {
      state.v7AbilityReport = msg;
      const abEl = document.getElementById("hud-abilities");
      if (abEl && typeof msg.totalCount === "number") {
        abEl.setAttribute("data-ability-count", `${msg.supportedCount}/${msg.totalCount}`);
      }
      break;
    }
    case "gamepad.rumble": {
      try {
        if (state.v10 && state.v10.gamepad) {
          const gp = state.v10.gamepad;
          if (typeof gp.handleRumble === "function") gp.handleRumble(msg);
          else if (typeof gp.applyRumble === "function") gp.applyRumble(msg);
          else if (typeof gp.rumble === "function") gp.rumble(msg.padIndex || 0, msg);
          break;
        }
        const pads = typeof navigator !== "undefined" && navigator.getGamepads ? navigator.getGamepads() : [];
        const pad = pads && pads[msg.padIndex || 0];
        if (pad && pad.vibrationActuator && typeof pad.vibrationActuator.playEffect === "function") {
          pad.vibrationActuator.playEffect("dual-rumble", {
            startDelay: msg.startDelayMs || 0,
            duration: msg.durationMs || 200,
            strongMagnitude: msg.strongMagnitude || 0.5,
            weakMagnitude: msg.weakMagnitude || 0.5,
          });
        }
      } catch {}
      break;
    }
    case "agent.health": {
      state.v7LastAgentHealth = msg;
      break;
    }
    case "agent.update.status": {
      state.v7LastUpdateStatus = msg;
      if (msg.message) toast(`[更新:${msg.stage}] ${msg.message}`);
      break;
    }
    case "error": {
      const errText = `${msg.code || ""} ${msg.message || ""} ${msg.reason || ""}`;
      if (/VIEW_ONLY|VIEWONLY/i.test(errText) || /观看|只读/.test(errText) && msg.code === "VIEW_ONLY") {
        toast("当前为观看模式（VIEW_ONLY）：无法发送输入或控制指令");
        break;
      }
      if (/RATE_LIMIT|TOO_MANY|LOCKED|lockout/i.test(errText) || msg.status === 429 || msg.retryAfterMs != null || msg.retryAfterSec != null) {
        toast(rateLimitMessage({ status: 429, headers: null }, msg));
        break;
      }
      if (msg.code === "DEVICE_BUSY" && state.lastJoinDeviceId) {
        const tm = document.getElementById("takeover-modal");
        const tmsg = document.getElementById("takeover-msg");
        if (tmsg) tmsg.textContent = msg.message || "当前设备正在被控中，接管设备后可进行远控";
        if (tm) tm.hidden = false;
      }
      toast(msg.message || msg.code || "操作失败");
      break;
    }
    // --- v8 studio routing (fs.* / pty.layout / assist.* / fleet / keymap /
    //     proc / audio mixer / cursor / watermark / rekey) ---
    case "fs.list.res":
    case "fs.op.res":
    case "pty.layout.sync":
    case "app.catalog.report":
    case "app.pin":
    case "app.launch.ack":
    case "app.action.ack":
    case "plugin.list.res":
    case "plugin.command.res":
    case "fleet.job.status":
    case "fleet.device.update":
    case "fleet.thumb":
    case "assist.info":
    case "assist.refresh":
    case "assist.confirm.request":
    case "assist.control_mode":
    case "assist.cancel":
    case "keymap.profile.sync":
    case "proc.list.res":
    case "audio.mixer.set":
    case "audio.mic.state":
    case "cursor.shape.meta":
    case "security.watermark.config":
    case "e2ee.rekey":
    case "e2ee.rekey.ack":
      routeV8Message(msg);
      // v12 additionally consumes assist.* consent requests (see routeV12Message).
      try { routeV12Message(msg); } catch {}
      break;
    // --- v9 routing: WebRTC P2P signaling (rtc.*) + HW media reports +
    //     glass-to-glass samples + native host telemetry (host.*). Falls
    //     back to the legacy YoYoRtc transport when v9 is unbound. ---
    case "rtc.ice.config":
    case "rtc.turn.credentials":
    case "rtc.offer":
    case "rtc.answer":
    case "rtc.candidate":
    case "rtc.standby.offer":
    case "rtc.standby.answer":
    case "rtc.standby.candidate":
    case "rtc.ice":
    case "rtc.state":
    case "rtc.stats":
    case "rtc.failover":
    case "media.hw.report":
    case "media.pipeline.switch":
    case "media.hdr.config":
    case "media.g2g.sample":
    case "host.service.status":
    case "host.driver.status":
    case "host.permissions.report":
      if (!routeV9Message(msg) && state.rtc && typeof state.rtc.handleSignal === "function") {
        try {
          state.rtc.handleSignal(msg);
        } catch {}
      }
      break;
    default:
      // v12 routing first: device.thumbnail live pushes + quick-assist
      // consent lifecycle (no-op returning false for every other type).
      try { if (routeV12Message(msg)) break; } catch {}
      // v11 flagship routing: media.qos.stats / media.color.config /
      // media.quirks.report / privacy.curtain.state / healthd.status /
      // session.window.list.res / clip.* -> Perf HUD Pro, capsule,
      // multi-monitor and drop/paste widgets (see routeV11Message).
      if (routeV11Message(msg)) break;
      if (state.rtc && state.rtc.handleSignal(msg)) break;
      break;
  }
}

// ---------------------------------------------------------------------------
// device list
// ---------------------------------------------------------------------------

function initDeviceGroupsBar() {
  if (!els.deviceGroups) return;
  els.deviceGroups.addEventListener("click", (ev) => {
    const target = ev.target.closest?.(".group-pill");
    if (!target) return;
    if (target.dataset.action === "new-group") {
      const name = (window.prompt?.("新分组名称") || "").trim() || `分组 ${state.groups.length + 1}`;
      createGroup(name);
      toast(`已创建分组「${name}」`);
    }
  });
}

function groupLabel(id) {
  const g = state.groups.find((x) => x.id === id);
  return g ? g.name : "未分组";
}

function setDeviceGroup(device, groupId) {
  device.group = groupId;
  renderDevices();
}

function createGroup(name) {
  const id = `g${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  state.groups.push({ id, name });
  renderDevices();
  return id;
}

/** Load custom groups from /api/v1/device/groups/of/my (best effort). */
async function loadDeviceGroups() {
  try {
    if (!state.token) return;
    const res = await authFetch("/api/v1/device/groups/of/my");
    if (!state.token) return;
    const data = await res.json().catch(() => ({}));
    const groups = Array.isArray(data) ? data : data.groups || [];
    if (groups.length) {
      state.groups = groups.map((g) => ({ id: String(g.id ?? g.name), name: String(g.name ?? g.id ?? g.name) }));
      renderDevices();
    }
  } catch {
    /* offline or endpoint missing: keep locally created groups */
  }
}

/** Persist one device preference via PATCH /api/v1/device/:id/preferences. */
function saveDevicePreference(device, key, value) {
  device.preferences = { ...(device.preferences || {}), [key]: value };
  api(`/api/v1/device/${device.id}/preferences`, { [key]: value }).catch(() => {
    toast("偏好已本地保存（服务端未确认）");
  });
}

function renderDevices() {
  const list = els.deviceList;
  els.deviceCount.textContent = String(state.devices.length);
  list.innerHTML = "";
  // v12: keep the live thumbnail wall in sync with the device list
  // (no-op until bindV12Features() has constructed the wall).
  syncV12DeviceWall();
  renderDeviceGroups();
  const visible = state.activeGroup
    ? state.devices.filter((d) => (d.group || "ungrouped") === state.activeGroup)
    : state.devices;
  if (!visible.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "暂无设备。启动被控端后会自动出现在这里。";
    list.appendChild(p);
    return;
  }
  for (const d of visible) {
    const card = document.createElement("div");
    card.className = "device-card";

    const icon = document.createElement("div");
    icon.className = "device-icon";
    icon.textContent = d.os === "windows" ? "🪟" : d.os === "macos" ? "🍎" : "🐧";

    const info = document.createElement("div");
    info.className = "device-info";
    const name = document.createElement("div");
    name.className = "device-name";
    name.textContent = d.name;
    const meta = document.createElement("div");
    meta.className = "device-meta";
    meta.textContent = `${d.os} · 验证码 ${d.pairingCode || "------"}`;
    info.append(name, meta);

    const status = document.createElement("span");
    status.className = `status ${d.online ? "online" : "offline"}`;
    const dot = document.createElement("span");
    dot.className = "dot";
    status.append(dot, document.createTextNode(d.online ? "在线" : "离线"));

    const btn = document.createElement("button");
    btn.className = "btn primary small";
    btn.textContent = "远程控制";
    btn.disabled = !d.online;
    btn.addEventListener("click", () => {
      state.lastJoinDeviceId = d.id;
      send({ v: 1, type: "room.join", deviceId: d.id });
    });

    const actions = document.createElement("div");
    actions.className = "device-actions";

    const group = document.createElement("select");
    group.className = "device-group";
    group.title = "设备分组";
    const groups = [["ungrouped", "未分组"]].concat(state.groups.map((g) => [g.id, g.name]));
    for (const [gid, gname] of groups) {
      const opt = document.createElement("option");
      opt.value = gid;
      opt.textContent = gname;
      group.appendChild(opt);
    }
    group.value = d.group || "ungrouped";
    group.addEventListener("change", () => {
      d.group = group.value === "ungrouped" ? "" : group.value;
      send({ v: 1, type: "device.group", deviceId: d.id, group: d.group });
      renderDevices();
    });
    actions.append(group);

    if (!d.online) {
      const wol = document.createElement("button");
      wol.className = "btn small wol";
      wol.textContent = "WoL 唤醒";
      wol.title = d.mac ? `通过 MAC ${d.mac} 唤醒` : "设备缺少 MAC 地址";
      wol.addEventListener("click", () => {
        if (!d.mac) { toast("该设备没有 MAC 地址，无法 WoL 唤醒"); return; }
        api(`/api/v1/device/${d.id}/wol`, { mac: d.mac })
          .then(() => toast(`已发送 WoL 唤醒包：${d.mac}`))
          .catch(() => toast("WoL 唤醒失败：服务端未响应"));
      });
      actions.append(wol);
    }

    const pref = document.createElement("button");
    pref.className = "btn small pref";
    const locked = !!(d.preferences && d.preferences.disconnectLock);
    pref.textContent = locked ? "解除断开保护" : "设备偏好";
    pref.title = locked
      ? "取消 disconnectLock 偏好"
      : "切换 disconnectLock：远端断开时锁定本端会话";
    pref.addEventListener("click", () => {
      saveDevicePreference(d, "disconnectLock", !locked);
      toast(`设备 ${d.name} 断开保护已${locked ? "解除" : "开启"}`);
    });
    actions.append(pref);

    card.append(icon, info, status, btn, actions);
    list.appendChild(card);
  }
}

function upsertDevice(device) {
  const idx = state.devices.findIndex((d) => d.id === device.id);
  if (idx >= 0) state.devices[idx] = { ...state.devices[idx], ...device };
  else state.devices.push(device);
  renderDevices();
}

/** Group pills: 全部 + one per group + a "+ 新建分组" inline action. */
function renderDeviceGroups() {
  if (!els.deviceGroups) return;
  els.deviceGroups.innerHTML = "";
  const all = document.createElement("button");
  all.type = "button";
  all.className = "group-pill" + (state.activeGroup === "" ? " active" : "");
  all.textContent = "全部";
  all.addEventListener("click", () => {
    state.activeGroup = "";
    renderDevices();
  });
  els.deviceGroups.appendChild(all);

  for (const g of state.groups) {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "group-pill" + (state.activeGroup === g.id ? " active" : "");
    pill.textContent = g.name;
    pill.addEventListener("click", () => {
      state.activeGroup = g.id;
      renderDevices();
    });
    els.deviceGroups.appendChild(pill);
  }

  const add = document.createElement("button");
  add.type = "button";
  add.className = "group-pill add";
  add.textContent = "+ 新建分组";
  add.addEventListener("click", () => {
    const name = `分组 ${state.groups.length + 1}`;
    createGroup(name);
    toast(`已创建「${name}」`);
  });
  els.deviceGroups.appendChild(add);
}


// ---------------------------------------------------------------------------
// session
// ---------------------------------------------------------------------------

let sessionTimer = null;
let sessionStart = 0;

function isActiveController() {
  return state.memberRole !== "viewer";
}

function onSessionStarted(session) {
  if (!session || !session.roomId) return;
  const isSameActiveRoom = Boolean(state.roomId && state.roomId === session.roomId);
  if (isSameActiveRoom) {
    if (session.deviceName && els.sessionDeviceName) {
      els.sessionDeviceName.textContent = session.deviceName;
    }
    const nextW = typeof session.width === "number" && session.width > 0 ? session.width : state.canvasW || 1280;
    const nextH = typeof session.height === "number" && session.height > 0 ? session.height : state.canvasH || 720;
    state.canvasW = nextW;
    state.canvasH = nextH;
    if (els.canvas) {
      els.canvas.width = state.canvasW;
      els.canvas.height = state.canvasH;
    }
    syncV10WebGl2CanvasSize(state.canvasW, state.canvasH);
    if (state.v8 && state.v8.viewport && typeof state.v8.viewport.setNaturalSize === "function") {
      try {
        state.v8.viewport.setNaturalSize(state.canvasW, state.canvasH);
      } catch {}
    }
    updateStatsPanel();
    return;
  }
  state.roomId = session.roomId;
  showView("session");
  els.sessionDeviceName.textContent = session.deviceName || "设备";
  els.sessionState.classList.add("live");
  setOverlay("");
  state.canvasW = session.width || 1280;
  state.canvasH = session.height || 720;
  els.canvas.width = state.canvasW;
  els.canvas.height = state.canvasH;
  syncV10WebGl2CanvasSize(state.canvasW, state.canvasH);
  state.fpsWindow = [];
  state.byteWindow = [];
  sessionStart = Date.now();
  state.sessionStart = sessionStart;
  resetToolbar();
  initV2SessionTools(session.roomId);
  // v10: (re)bind feature modules for this room and auto-start the real
  // UDP WebRTC P2P offer only for the active controller (viewers stay on WS relay).
  try { bindV10Features(); } catch (err) { console.warn("[v10] bind failed:", err); }
  try { enableV10WebGl2Renderer(); } catch (err) { console.warn("[v10] WebGL2 enable failed:", err); }
  if (isActiveController()) {
    try { startV10AutoP2p(); } catch (err) { console.warn("[v10] auto P2P failed:", err); }
  }
  // v11: (re)bind flagship capsule/HUD/multi-mon/touch widgets for this room.
  try { bindV11Features(); } catch (err) { console.warn("[v11] bind failed:", err); }
  // v12: (re)bind live device wall + quick-assist modal for this session.
  try { bindV12Features(); } catch {}
  if (!sessionTimer) sessionTimer = setTimeout(tickSession, 1000);
  updateStatsPanel();
}

/** 会话开始时把工具栏命令状态复位（观看模式/声音/麦克风/隐私屏均默认关）。 */
function resetToolbar() {
  state.viewOnly = false;
  state.audioOn = false;
  state.micOn = false;
  state.privacyOn = false;
  state.inputEnabled.keyboard = true;
  state.inputEnabled.mouse = true;
  els.btnKeyboard.classList.add("active");
  els.btnMouse.classList.add("active");
  els.btnAudio.classList.remove("active");
  els.btnMic.classList.remove("active");
  els.btnPrivacy.classList.remove("active");
  if (els.itemViewOnly) els.itemViewOnly.classList.remove("on");
  els.popoverPower.hidden = true;
  els.confirmModal.hidden = true;
}

function endSessionLocal(reason) {
  state.roomId = null;
  state.hostPlatform = null;
  state.imeComposing = false;
  state.imeLastCommitted = "";
  state.imeLastCommitTs = 0;
  if (els.imeProxy) {
    els.imeProxy.value = "";
    try { els.imeProxy.blur(); } catch {}
  }
  state.memberId = null;
  state.memberRole = null;
  state.members = [];
  state._p2pStartedRoom = null;
  state._p2pStartingRoom = null;
  els.sessionState.classList.remove("live");
  els.statsFps.textContent = "-- fps";
  els.statsLatency.textContent = "-- ms";
  els.netQuality.classList.remove("good", "normal", "bad");
  els.netQualityText.textContent = "--";
  els.sessionDuration.textContent = "00:00";
  if (sessionTimer) {
    clearTimeout(sessionTimer);
    sessionTimer = null;
  }
  if (state.feedbackTimer) {
    clearInterval(state.feedbackTimer);
    state.feedbackTimer = null;
  }
  if (state.rtc) state.rtc.close();
  teardownV10Session();
  try { teardownV11Session(); } catch {}
  if (state.v9) {
    try {
      if (state.v9.webrtc && typeof state.v9.webrtc.close === "function") state.v9.webrtc.close();
    } catch {}
    try {
      if (state.v9.webcodecs && typeof state.v9.webcodecs.destroy === "function") state.v9.webcodecs.destroy();
    } catch {}
    state.v9.webcodecs = null;
    state.v9._webrtcStartedRoom = null;
    state.v9._webcodecsCodec = null;
    updateV9Pill(null);
  }
  if (state.drawers) state.drawers.closeAll();
  if (els.badgeE2ee) {
    els.badgeE2ee.hidden = true;
    els.badgeE2ee.title = "零知识端到端加密已启用";
    els.badgeE2ee.removeAttribute("data-sas-code");
    els.badgeE2ee.removeAttribute("data-sas-hex");
    els.badgeE2ee.removeAttribute("data-e2ee-epoch");
  }
  if (els.badgeMembers) els.badgeMembers.hidden = true;
  state.e2ee = null;
  state._e2eePendingEpoch = 0;
  state._binarySendQueue = Promise.resolve();
  state._binarySendPending = 0;
  if (state.v8 && state.v8.pro && state.v8.pro.securityPanel && typeof state.v8.pro.securityPanel.setSasFingerprint === "function") {
    try { state.v8.pro.securityPanel.setSasFingerprint(null); } catch {}
  }
  state.ptyId = null;
  setOverlay(reason || "会话已结束");
  setTimeout(() => {
    if (!state.roomId) showView("devices");
  }, 1200);
}

// ---------------------------------------------------------------------------
// media plane: binary frames (v1 RGBA + v2 TILE_DIFF / JPEG / E2EE / FILE_CHUNK)
// ---------------------------------------------------------------------------

function recordFrameMetrics(wireBytes, decodeMs, codecLabel) {
  const now = performance.now();
  state.fpsWindow.push(now);
  while (state.fpsWindow.length && now - state.fpsWindow[0] > 1000) state.fpsWindow.shift();
  state.byteWindow.push({ t: now, bytes: wireBytes });
  state.lastDecodeMs = decodeMs;
  state.lastCodec = codecLabel || state.lastCodec;
  // v10 telemetry: count decoded video frames + last codec/size live.
  try { noteV10Frame(state._v10FrameSource || "ws", state.lastCodec); } catch {}
  // v11 telemetry: feed local decode/FPS/RTT stats into Perf HUD Pro +
  // the capsule telemetry pill (throttled inside noteV11LocalSample).
  try { noteV11LocalSample(false); } catch {}
  els.statsFps.textContent = `${state.fpsWindow.length} fps`;
  updateStatsPanel();
  if (state.hud) {
    const bytes = state.byteWindow.reduce((sum, b) => sum + b.bytes, 0);
    state.hud.update({
      fps: state.fpsWindow.length,
      rttMs: state.lastRtt,
      kbps: bytes / 1024,
      decodeMs,
      codec: state.lastCodec,
    });
  }
}

function inflateTileFallback(x, y, w, h, bytes) {
  if (typeof DecompressionStream !== "function") return;
  const run = (fmt) => {
    const ds = new DecompressionStream(fmt);
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    return new Response(ds.readable).arrayBuffer();
  };
  run("deflate-raw")
    .catch(() => run("deflate"))
    .then((ab) => {
      const expected = w * h * 4;
      if (ab.byteLength === expected) {
        state.ctx.putImageData(new ImageData(new Uint8ClampedArray(ab), w, h), x, y);
        relayFrameToPopouts({ codec: "TILE-Z" });
      }
    })
    .catch(() => {});
}

function handleFrame(buf) {
  if (!state.roomId) return;
  if (state.decoder) {
    state.decoder.feed(buf);
    return;
  }
  const t0 = performance.now();
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.byteLength < 32) return;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (view.getUint32(0, false) !== 0x59524d31) return; // "YRM1"
  if (view.getUint8(4) !== 1) return;
  const type = view.getUint8(5);
  const width = view.getUint32(20, false);
  const height = view.getUint32(24, false);
  const payloadLen = view.getUint32(28, false);
  if (u8.byteLength < 32 + payloadLen) return;

  if (type === 1) {
    // VIDEO_RGBA
    if (width && height && (state.canvasW !== width || state.canvasH !== height)) {
      state.canvasW = width;
      state.canvasH = height;
      els.canvas.width = width;
      els.canvas.height = height;
      syncV10WebGl2CanvasSize(width, height);
    }
    const imageData = new ImageData(new Uint8ClampedArray(u8.buffer, u8.byteOffset + 32, payloadLen), width, height);
    state.ctx.putImageData(imageData, 0, 0);
    recordFrameMetrics(u8.byteLength, performance.now() - t0, "RGBA");
    relayFrameToPopouts({ codec: "RGBA" });
  } else if (type === 2) {
    // VIDEO_TILE_DIFF (13-byte big-endian tile header)
    if (width && height && (state.canvasW !== width || state.canvasH !== height)) {
      state.canvasW = width;
      state.canvasH = height;
      els.canvas.width = width;
      els.canvas.height = height;
      syncV10WebGl2CanvasSize(width, height);
    }
    const payload = u8.subarray(32, 32 + payloadLen);
    if (payload.byteLength < 2) return;
    const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const tileCount = pv.getUint16(0, false);
    let off = 2;
    for (let i = 0; i < tileCount; i++) {
      if (payload.byteLength < off + 13) break;
      const x = pv.getUint16(off, false);
      const y = pv.getUint16(off + 2, false);
      const tw = pv.getUint16(off + 4, false);
      const th = pv.getUint16(off + 6, false);
      const codec = pv.getUint8(off + 8);
      const dataLen = pv.getUint32(off + 9, false);
      off += 13;
      if (payload.byteLength < off + dataLen) break;
      const bytes = payload.subarray(off, off + dataLen);
      off += dataLen;
      if (codec === 1) {
        inflateTileFallback(x, y, tw, th, bytes);
      } else if (bytes.byteLength === tw * th * 4) {
        state.ctx.putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength), tw, th), x, y);
      }
    }
    recordFrameMetrics(u8.byteLength, performance.now() - t0, "TILE-Z");
    relayFrameToPopouts({ codec: "TILE-Z" });
  }
}

// ---------------------------------------------------------------------------
// v2 session tooling initialization (decoder, E2EE, RTC, HUD, drawers, files)
// ---------------------------------------------------------------------------

function b64ToUtf8(b64) {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return b64;
  }
}

function utf8ToB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fnv1aHash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function initV2SessionTools(roomId) {
  if (window.YoYoDecoder) {
    state._e2eePendingEpoch = 0;
    state.e2ee = new window.YoYoDecoder.E2eeSession();
    state.decoder = new window.YoYoDecoder.FrameDecoder({
      canvas: els.canvas,
      e2ee: state.e2ee,
      onDecoded: (frame, decodeMs, wireBytes, codecLabel) => {
        if (frame.width && frame.height) {
          state.canvasW = frame.width;
          state.canvasH = frame.height;
        }
        recordFrameMetrics(wireBytes, decodeMs, codecLabel);
        relayFrameToPopouts({ codec: codecLabel });
      },
      onFileChunk: onDownloadChunk,
      // v8 binary planes (FrameType 9-13): cursor shapes drive the hardware
      // cursor overlay, codec frames update the HUD badge, media feedback is
      // surfaced (and echoed as QoS stats), mic Opus is dropped here because
      // AUDIO_MIC_OPUS is controller->agent traffic, never inbound playback.
      onCursorShape: (cursor) => {
        if (state.v8 && state.v8.pro && typeof state.v8.pro.applyCursorShape === "function") {
          try {
            state.v8.pro.applyCursorShape(cursor);
          } catch {}
        }
      },
      onVideoCodecFrame: (info) => {
        // v9: hand H.264/H.265/AV1 access units (FrameTypes 4/9/10) to
        // the WebCodecs HW pipeline when bound (see routeVideoCodecFrameToV9).
        let handled = false;
        try {
          handled = routeVideoCodecFrameToV9(info) === true;
        } catch {}
        if (info && info.codec) {
          state.v8LastCodec = info.codec;
          if (state.hud && typeof state.hud.update === "function") {
            try {
              state.hud.update({ codec: info.codec, width: info.width, height: info.height });
            } catch {}
          }
        }
        return handled;
      },
      onMediaFeedback: (fb) => {
        state.v8LastMediaFeedback = fb;
        if (
          fb &&
          window.YoYoDecoder &&
          fb.kind === window.YoYoDecoder.MediaFeedbackKind.FEC_REPAIR &&
          state.decoder &&
          typeof state.decoder.recoverFromFecRepair === "function"
        ) {
          try {
            state.decoder.recoverFromFecRepair(fb);
          } catch {}
        }
      },
      onNackNeeded: (seqs) => {
        if (!state.roomId || !Array.isArray(seqs) || seqs.length === 0) return;
        send({
          v: 1,
          type: "media.nack",
          roomId: state.roomId,
          seqs,
        });
      },
      onPliNeeded: (info) => {
        if (!state.roomId) return;
        send({
          v: 1,
          type: "media.pli",
          roomId: state.roomId,
          seq: info && typeof info.seq === "number" ? info.seq : undefined,
        });
      },
      onTunnelChunk: (chunk) => {
        if (window.YoYoV3 && window.YoYoV3.onTunnelChunk) window.YoYoV3.onTunnelChunk(chunk);
      },
      onAudioChunk: (chunk) => {
        if (window.YoYoV3 && window.YoYoV3.onAudioChunk) window.YoYoV3.onAudioChunk(chunk);
      },
      // v10: AUDIO_OPUS (5) frames route to OpusAudioPlayerV10 first
      // (decoder.js falls back to its legacy player when unavailable).
      onAudioOpus: (frame) => {
        try { routeAudioOpusToV10(frame); } catch {}
      },
    });
    if (window.YoYoDecoder.cryptoAvailable) {
      state.e2ee.init().then((hello) => {
        if (hello && state.roomId === roomId) {
          send({ v: 1, type: "e2ee.hello", roomId, pubKey: hello.pubKey, sessionId: hello.sessionId });
        }
      });
    }
  }
  // Unified WebRTC: legacy rtc.js startup is retired so v9-webrtc-client.js
  // is the single browser WebRTC client (emitting one rtc.offer with
  // yoyo-media and yoyo-ctrl channels, and falling back gracefully to WS
  // relay when RTCPeerConnection is absent or both P2P and TURN fail).
  if (state.rtc) {
    try { state.rtc.close(); } catch {}
    state.rtc = null;
  }

  send({ v: 1, type: "display.list", roomId });

  // v8: keep studio roomIds in sync (file/mux/keymap/pro read roomId from
  // their constructor opts or a roomId field that send() re-stamps anyway).
  sendV8RoomId();
  // v9: keep WebRTC/HUD roomIds in sync and (re)start P2P negotiation only for the active controller.
  bindV9Features();
  sendV9RoomId();
  if (isActiveController()) {
    startV9WebRtc();
  }
  negotiateV9WebCodecs(roomId);
  // v10: bind Opus/WebGL2/mobile pieces for this room (auto P2P starts in
  // onSessionStarted via startV10AutoP2p()).
  try { bindV10Features(); } catch {}
  try { enableV10WebGl2Renderer(); } catch {}

  if (state.feedbackTimer) clearInterval(state.feedbackTimer);
  state.feedbackTimer = setInterval(() => {
    if (!state.roomId) return;
    const lossStats =
      state.decoder && typeof state.decoder.consumeLossStats === "function"
        ? state.decoder.consumeLossStats()
        : { lossRate: 0, lostPackets: 0, totalPackets: 0 };
    send({
      v: 1,
      type: "media.feedback",
      roomId: state.roomId,
      rttMs: state.lastRtt >= 0 ? state.lastRtt : 10,
      lossRate: lossStats.lossRate,
      lostPackets: lossStats.lostPackets,
      totalPackets: lossStats.totalPackets,
      decodeMs: state.lastDecodeMs,
      fps: state.fpsWindow.length,
    });
  }, 500);
}

const pendingUploads = new Map();

function startFileUpload(file) {
  if (!state.roomId || !file) return;
  const transferId = `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = ($("#file-path")?.value || "").replace(/\/+$/, "");
  const targetPath = dir ? `${dir}/${file.name}` : file.name;
  pendingUploads.set(transferId, { file, startedAt: Date.now() });
  send({
    v: 1,
    type: "file.offer",
    roomId: state.roomId,
    transferId,
    name: file.name,
    path: targetPath,
    direction: "upload",
    size: file.size,
  });
}

function onFileAccepted(msg) {
  const up = pendingUploads.get(msg.transferId);
  if (!up || !state.roomId || !state.ws) return;
  const CHUNK = 64 * 1024;
  up.file.arrayBuffer().then((ab) => {
    const u8 = new Uint8Array(ab);
    const tidHash = fnv1aHash(msg.transferId);
    const rHash = fnv1aHash(state.roomId);
    let seq = 0;
    for (let off = 0; off < u8.length || (u8.length === 0 && off === 0); off += CHUNK) {
      const end = Math.min(u8.length, off + CHUNK);
      const slice = u8.subarray(off, end);
      const isLast = end >= u8.length;
      const payload = new Uint8Array(10 + slice.length);
      const pv = new DataView(payload.buffer);
      pv.setUint32(0, Math.floor(off / 0x100000000) >>> 0, false);
      pv.setUint32(4, off >>> 0, false);
      pv.setUint16(8, isLast ? 1 : 0, false);
      payload.set(slice, 10);

      const frame = new Uint8Array(32 + payload.length);
      const fv = new DataView(frame.buffer);
      fv.setUint32(0, 0x59524d31, false);
      fv.setUint8(4, 1);
      fv.setUint8(5, 6); // FILE_CHUNK
      fv.setUint16(6, isLast ? 1 : 0, false);
      fv.setUint32(8, seq++, false);
      fv.setUint32(12, Date.now() >>> 0, false);
      fv.setUint32(16, rHash, false);
      fv.setUint32(20, tidHash, false);
      fv.setUint32(24, CHUNK, false);
      fv.setUint32(28, payload.length, false);
      frame.set(payload, 32);
      sendBinaryOrdered(frame);
      if (state.drawers) {
        const pct = u8.length ? (end / u8.length) * 100 : 100;
        state.drawers.updateTransferProgress(pct, 0, false, `${up.file.name} ${Math.round(pct)}%`);
      }
      if (isLast) break;
    }
  });
}

function onDownloadChunk(chunk) {
  const dl = state.downloads.get(chunk.transferIdHash);
  if (!dl) return;
  dl.parts.push(new Uint8Array(chunk.data));
  dl.received += chunk.data.byteLength;
  if (state.drawers) {
    const pct = dl.size ? (dl.received / dl.size) * 100 : 100;
    state.drawers.updateTransferProgress(pct, 0, chunk.last, `${dl.name} ${Math.round(pct)}%`);
  }
  if (chunk.last && typeof Blob === "function" && typeof URL !== "undefined" && URL.createObjectURL) {
    const blob = new Blob(dl.parts);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = dl.name;
    a.click();
    state.downloads.delete(chunk.transferIdHash);
  }
}

function onFileCompleted(msg) {
  pendingUploads.delete(msg.transferId);
  if (state.drawers) state.drawers.updateTransferProgress(100, 0, true, "传输完成");
  toast("文件传输完成（SHA-256 校验通过）");
}

// ---------------------------------------------------------------------------
// input forwarding (control plane)
// ---------------------------------------------------------------------------

function canvasToRemote(ev) {
  const rect = els.canvas.getBoundingClientRect();
  const rw = rect.width > 0 ? rect.width : state.canvasW || 1;
  const rh = rect.height > 0 ? rect.height : state.canvasH || 1;
  let nx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rw));
  let ny = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rh));
  if (state.rotationDeg && window.YoYoUU && window.YoYoUU.ScreenRotator && typeof window.YoYoUU.ScreenRotator.mapPointToRemote === "function") {
    const mapped = window.YoYoUU.ScreenRotator.mapPointToRemote(nx, ny, state.rotationDeg);
    nx = mapped.x;
    ny = mapped.y;
  }
  return {
    x: Math.round(nx * state.canvasW),
    y: Math.round(ny * state.canvasH),
    nx,
    ny,
  };
}

function sendInput(event) {
  if (isPopoutViewerMode()) {
    forwardPopoutInput(event);
    return;
  }
  if (!state.roomId || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.viewOnly) return; // 观看模式：本地拦截，不发送任何输入
  send({ v: 1, type: "input", roomId: state.roomId, seq: ++state.inputSeq, event });
}

els.canvas.addEventListener("mousemove", (ev) => {
  if (!state.inputEnabled.mouse) return;
  const { x, y } = canvasToRemote(ev);
  sendInput({ kind: "mouse.move", x, y });
});

els.canvas.addEventListener("mousedown", (ev) => {
  ev.preventDefault();
  if ((state.roomId || isPopoutViewerMode()) && state.inputEnabled.keyboard && !state.viewOnly && els.imeProxy) {
    try {
      els.imeProxy.focus({ preventScroll: true });
    } catch {
      try { els.imeProxy.focus(); } catch {}
    }
  }
  if (!state.inputEnabled.mouse) return;
  const { x, y } = canvasToRemote(ev);
  sendInput({ kind: "mouse.down", button: ev.button, x, y });
});

window.addEventListener("mouseup", (ev) => {
  if (!state.inputEnabled.mouse) return;
  const { x, y } = canvasToRemote(ev);
  sendInput({ kind: "mouse.up", button: ev.button, x, y });
});

els.canvas.addEventListener(
  "wheel",
  (ev) => {
    ev.preventDefault();
    if (!state.inputEnabled.mouse) return;
    const { x, y } = canvasToRemote(ev);
    const delta =
      state.v6Trackpad && typeof state.v6Trackpad.transformScroll === "function"
        ? state.v6Trackpad.transformScroll(ev.deltaX, ev.deltaY)
        : { dx: ev.deltaX, dy: ev.deltaY };
    sendInput({ kind: "mouse.wheel", deltaX: delta.dx, deltaY: delta.dy, x, y });
  },
  { passive: false },
);

// v7: Apple Pencil / Surface Pen / Wacom stylus pressure & tilt forwarding
for (const [evtName, phase] of [
  ["pointerdown", "down"],
  ["pointermove", "move"],
  ["pointerup", "up"],
]) {
  els.canvas.addEventListener(evtName, (ev) => {
    if (ev.pointerType !== "pen" || !state.roomId || state.viewOnly || !state.inputEnabled.mouse) return;
    const { nx, ny } = canvasToRemote(ev);
    send({
      v: 1,
      type: "input.stylus",
      roomId: state.roomId,
      phase: phase === "move" && ev.buttons === 0 ? "hover" : phase,
      x: nx,
      y: ny,
      pressure: typeof ev.pressure === "number" ? Math.max(0, Math.min(1, ev.pressure)) : 0.5,
      tiltX: typeof ev.tiltX === "number" ? Math.max(-90, Math.min(90, ev.tiltX)) : 0,
      tiltY: typeof ev.tiltY === "number" ? Math.max(-90, Math.min(90, ev.tiltY)) : 0,
      barrelButton: (ev.buttons & 2) !== 0,
      eraser: (ev.buttons & 32) !== 0,
    });
  });
}

els.canvas.addEventListener("contextmenu", (ev) => ev.preventDefault());

function isDisconnectChord(ev) {
  return Boolean(ev && ev.key === "Escape" && ev.ctrlKey && ev.shiftKey && ev.altKey && !ev.metaKey);
}

function shouldTranslateMetaToCtrl(clientPlatform, hostPlatform, translateModifiers) {
  return (
    Boolean(translateModifiers) &&
    clientPlatform === "darwin" &&
    (hostPlatform === "win32" || hostPlatform === "linux")
  );
}

function translateKeyEventForHost(ev, opts) {
  const cfg = opts || state;
  const mapMeta = shouldTranslateMetaToCtrl(cfg.clientPlatform, cfg.hostPlatform, cfg.translateModifiers);
  let code = ev.code;
  let key = ev.key;
  const modifiers = {
    ctrl: Boolean(ev.ctrlKey),
    shift: Boolean(ev.shiftKey),
    alt: Boolean(ev.altKey),
    meta: Boolean(ev.metaKey),
  };
  if (mapMeta) {
    if (code === "MetaLeft") code = "ControlLeft";
    else if (code === "MetaRight") code = "ControlRight";
    if (key === "Meta") key = "Control";
    if (modifiers.meta) {
      modifiers.ctrl = true;
      modifiers.meta = false;
    }
  }
  return { code, key, modifiers };
}

function isImeIntermediateKeyEvent(ev) {
  return Boolean(ev && (ev.isComposing || state.imeComposing || ev.key === "Process" || ev.keyCode === 229));
}

function sendUnicodeText(text) {
  if (typeof text !== "string" || text.length === 0) return false;
  if ((!state.roomId && !isPopoutViewerMode()) || !state.inputEnabled.keyboard || state.viewOnly) return false;
  sendInput({ kind: "text.input", text });
  return true;
}

if (els.imeProxy) {
  els.imeProxy.addEventListener("compositionstart", () => {
    state.imeComposing = true;
  });
  els.imeProxy.addEventListener("compositionupdate", () => {
    state.imeComposing = true;
  });
  els.imeProxy.addEventListener("compositionend", (ev) => {
    state.imeComposing = false;
    const text =
      typeof ev.data === "string" && ev.data.length > 0
        ? ev.data
        : typeof els.imeProxy.value === "string"
          ? els.imeProxy.value
          : "";
    els.imeProxy.value = "";
    if (text.length > 0) {
      state.imeLastCommitted = text;
      state.imeLastCommitTs = Date.now();
      sendUnicodeText(text);
    }
  });
  els.imeProxy.addEventListener("input", (ev) => {
    if (ev.isComposing || state.imeComposing) return;
    const val =
      typeof els.imeProxy.value === "string" && els.imeProxy.value.length > 0
        ? els.imeProxy.value
        : typeof ev.data === "string"
          ? ev.data
          : "";
    els.imeProxy.value = "";
    if (!val) return;
    if (val === state.imeLastCommitted && Date.now() - state.imeLastCommitTs < 100) {
      state.imeLastCommitted = "";
      return;
    }
    // Non-ASCII direct input (e.g. dead keys, accented characters, emoji, direct IME commit)
    if (/[^\x00-\x7f]/.test(val)) {
      sendUnicodeText(val);
    }
  });
}

window.addEventListener("keydown", (ev) => {
  const isImeTarget = Boolean(els.imeProxy && ev.target === els.imeProxy);
  const tag = ev.target && ev.target.tagName;
  if (!isImeTarget && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")) return;
  if (isDisconnectChord(ev) && state.roomId) {
    ev.preventDefault();
    endSession();
    return;
  }
  if ((!state.roomId && !isPopoutViewerMode()) || !state.inputEnabled.keyboard || state.viewOnly) return;
  if (isImeIntermediateKeyEvent(ev)) return;
  if (
    isImeTarget &&
    !ev.ctrlKey &&
    !ev.metaKey &&
    typeof ev.key === "string" &&
    ev.key.length > 0 &&
    /[^\x00-\x7f]/.test(ev.key)
  ) {
    return;
  }
  const translated = translateKeyEventForHost(ev);
  sendInput({
    kind: "key.down",
    code: translated.code,
    key: translated.key,
    modifiers: translated.modifiers,
  });
  if (["Escape", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab"].includes(ev.code)) {
    ev.preventDefault();
  }
});

window.addEventListener("keyup", (ev) => {
  const isImeTarget = Boolean(els.imeProxy && ev.target === els.imeProxy);
  const tag = ev.target && ev.target.tagName;
  if (!isImeTarget && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")) return;
  if ((!state.roomId && !isPopoutViewerMode()) || !state.inputEnabled.keyboard || state.viewOnly) return;
  if (isImeIntermediateKeyEvent(ev)) return;
  if (
    isImeTarget &&
    !ev.ctrlKey &&
    !ev.metaKey &&
    typeof ev.key === "string" &&
    ev.key.length > 0 &&
    /[^\x00-\x7f]/.test(ev.key)
  ) {
    return;
  }
  const translated = translateKeyEventForHost(ev);
  sendInput({
    kind: "key.up",
    code: translated.code,
    key: translated.key,
    modifiers: translated.modifiers,
  });
});

if (typeof window !== "undefined") {
  window.__yoyoInputHelpers = {
    isDisconnectChord,
    shouldTranslateMetaToCtrl,
    translateKeyEventForHost,
    isImeIntermediateKeyEvent,
    sendUnicodeText,
  };
}

function send(msg) {
  // v10: prefer the yoyo-ctrl SCTP channel for input/control JSON when it
  // is open; fall back to the WS relay transparently (zero-downtime).
  if (msg && typeof msg === "object" && isV10ControlMessage(msg)) {
    try {
      const client = (state.v10 && state.v10.webrtc) || (state.v9 && state.v9.webrtc);
      const ctrl = client && (client.ctrlChannel || (client.dataChannels && client.dataChannels.ctrl));
      if (client && ctrl && ctrl.readyState === "open" && typeof client.sendControl === "function") {
        if (client.sendControl(msg) === true) return;
      }
    } catch {}
  }
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

function transmitBinaryRaw(u8, preferWebRtc) {
  try {
    if (preferWebRtc) {
      const client = (state.v10 && state.v10.webrtc) || (state.v9 && state.v9.webrtc) || null;
      const mediaCh = client && (client.mediaChannel || (client.dataChannels && client.dataChannels.media));
      if (client && mediaCh && mediaCh.readyState === "open" && typeof client.sendMedia === "function") {
        if (client.sendMedia(u8) === true) return true;
      }
    }
    const OPEN = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    if (state.ws && state.ws.readyState === OPEN) {
      state.ws.send(u8);
      return true;
    }
  } catch {}
  return false;
}

function isUnwrappedYrm1Frame(u8) {
  if (!u8 || u8.byteLength < 32) return false;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, false) !== 0x59524d31) return false;
  if (dv.getUint8(4) !== 1) return false;
  return dv.getUint8(5) !== 7; // FrameType.E2EE_WRAPPED
}

/**
 * Ordered outbound binary transport helper for controller -> agent frames
 * (FILE_CHUNK, AUDIO_MIC_OPUS, TUNNEL_DATA, MEDIA_FEEDBACK).
 * Encrypts YRM1 frames via state.e2ee.wrap() through a FIFO promise queue so
 * async Web Crypto calls strictly preserve chunk order.
 */
function sendBinaryOrdered(data, opts) {
  const preferWebRtc = !!(opts && opts.preferWebRtc);
  const src =
    data instanceof Uint8Array
      ? data
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
  const targetE2ee = state.e2ee;
  const shouldWrap = !!(
    targetE2ee &&
    targetE2ee.ready &&
    typeof targetE2ee.wrap === "function" &&
    isUnwrappedYrm1Frame(src)
  );
  if (!shouldWrap && !state._binarySendPending) {
    return transmitBinaryRaw(src, preferWebRtc);
  }
  const copy = new Uint8Array(src.byteLength);
  copy.set(src);
  const targetRoomId = state.roomId;
  state._binarySendPending = (state._binarySendPending || 0) + 1;
  const prev = state._binarySendQueue || Promise.resolve();
  const next = prev
    .then(() => {
      if (targetRoomId && state.roomId !== targetRoomId) return false;
      if (shouldWrap) {
        if (state.e2ee !== targetE2ee || !targetE2ee.ready) return false;
        return targetE2ee.wrap(copy).then((wrapped) => {
          if (!wrapped) return false;
          if (targetRoomId && state.roomId !== targetRoomId) return false;
          return transmitBinaryRaw(wrapped, preferWebRtc);
        });
      }
      return transmitBinaryRaw(copy, preferWebRtc);
    })
    .catch(() => false)
    .finally(() => {
      if (state._binarySendPending > 0) state._binarySendPending--;
    });
  state._binarySendQueue = next;
  return true;
}

function endSession() {
  if (state.roomId) send({ v: 1, type: "room.end", roomId: state.roomId });
  endSessionLocal("已结束远程");
}

// ---------------------------------------------------------------------------
// room commands (session toolbar) + confirm modal
// ---------------------------------------------------------------------------

const COMMAND_LABELS = {
  view_only: "观看模式",
  mute: "声音",
  mic: "麦克风",
  privacy_screen: "隐私屏",
  lock: "锁屏",
  power: "电源操作",
};

function sendCommand(command) {
  if (!state.roomId) return;
  send({ v: 1, type: "room.command", roomId: state.roomId, command });
}

/** 自定义确认弹窗（替代 window.confirm，UI 测试禁止 alert/confirm） */
function confirmAction({ title = "提示", message, okText = "确定", onOk }) {
  els.confirmTitle.textContent = title;
  els.confirmMsg.textContent = message;
  els.confirmOk.textContent = okText;
  els.confirmModal.hidden = false;
  const close = () => {
    els.confirmModal.hidden = true;
    els.confirmOk.removeEventListener("click", onConfirm);
    els.confirmCancel.removeEventListener("click", close);
  };
  const onConfirm = () => {
    close();
    onOk();
  };
  els.confirmOk.addEventListener("click", onConfirm);
  els.confirmCancel.addEventListener("click", close);
}

/** 远端确认后的 UI 状态同步（room.command.ack） */
function onCommandAck(command, applied) {
  if (!applied) {
    toast(`${COMMAND_LABELS[command.kind] || "操作"}失败：远端未接受`);
    return;
  }
  switch (command.kind) {
    case "view_only":
      state.viewOnly = command.on;
      if (command.on && els.imeProxy) {
        els.imeProxy.value = "";
        try { els.imeProxy.blur(); } catch {}
      }
      els.btnKeyboard.classList.toggle("active", !command.on);
      els.btnMouse.classList.toggle("active", !command.on);
      if (els.itemViewOnly) els.itemViewOnly.classList.toggle("on", command.on);
      toast(command.on ? "已进入观看模式（不发送键鼠输入）" : "已退出观看模式");
      break;
    case "mute":
      state.audioOn = !command.on;
      els.btnAudio.classList.toggle("active", state.audioOn);
      toast(state.audioOn ? "远端声音已开启" : "远端声音已静音");
      break;
    case "mic":
      state.micOn = command.on;
      els.btnMic.classList.toggle("active", state.micOn);
      toast(state.micOn ? "麦克风已开启" : "麦克风已关闭");
      break;
    case "privacy_screen":
      state.privacyOn = command.on;
      els.btnPrivacy.classList.toggle("active", state.privacyOn);
      toast(state.privacyOn ? "隐私屏已开启（远端屏幕熄灭）" : "隐私屏已关闭");
      break;
    case "lock":
      toast("已发送锁屏指令");
      break;
    case "power":
      toast("远端电源指令已接受");
      break;
  }
}

// ---------------------------------------------------------------------------
// session toolbar wiring
// ---------------------------------------------------------------------------

els.btnEndSession.addEventListener("click", endSession);
els.btnEndSessionBottom.addEventListener("click", endSession);
els.btnSessionBack.addEventListener("click", endSession);

els.btnFullscreen.addEventListener("click", () => {
  const next = !document.fullscreenElement;
  if (document.fullscreenElement) document.exitFullscreen();
  else els.canvasWrap.requestFullscreen?.();
  syncDesktopShellFullscreenLock(next);
});

document.addEventListener("fullscreenchange", () => {
  const on = Boolean(document.fullscreenElement);
  els.btnFullscreen.textContent = on ? "退出全屏" : "全屏";
  for (const b of els.displayModeSeg.querySelectorAll(".seg-btn")) {
    b.classList.toggle("active", b.dataset.mode === (on ? "fullscreen" : "fit"));
  }
  syncDesktopShellFullscreenLock(on);
});

for (const b of els.displayModeSeg.querySelectorAll(".seg-btn")) {
  b.addEventListener("click", () => {
    for (const other of els.displayModeSeg.querySelectorAll(".seg-btn")) {
      other.classList.toggle("active", other === b);
    }
    if (b.dataset.mode === "fullscreen") {
      if (!document.fullscreenElement) els.canvasWrap.requestFullscreen?.();
      syncDesktopShellFullscreenLock(true);
    } else if (document.fullscreenElement) {
      document.exitFullscreen();
      syncDesktopShellFullscreenLock(false);
    } else {
      syncDesktopShellFullscreenLock(false);
    }
  });
}

els.btnControlCenter.addEventListener("click", (ev) => {
  ev.stopPropagation();
  els.popoverMore.hidden = true;
  els.popoverPower.hidden = true;
  els.popoverControl.hidden = !els.popoverControl.hidden;
});

els.btnMore.addEventListener("click", (ev) => {
  ev.stopPropagation();
  els.popoverControl.hidden = true;
  els.popoverPower.hidden = true;
  els.popoverMore.hidden = !els.popoverMore.hidden;
});

for (const pop of [els.popoverControl, els.popoverMore, els.popoverPower]) {
  pop.addEventListener("click", (ev) => ev.stopPropagation());
}

document.addEventListener("click", () => {
  els.popoverControl.hidden = true;
  els.popoverMore.hidden = true;
  els.popoverPower.hidden = true;
});

els.qualitySelect.addEventListener("change", () => {
  if (state.roomId) {
    send({ v: 1, type: "room.quality", roomId: state.roomId, quality: els.qualitySelect.value });
  }
});

els.chkStats.addEventListener("change", () => setStatsPanel(els.chkStats.checked));
els.btnStatsToggle.addEventListener("click", () => setStatsPanel(els.statsPanel.hidden));

els.btnKeyboard.addEventListener("click", () => {
  state.inputEnabled.keyboard = !state.inputEnabled.keyboard;
  els.btnKeyboard.classList.toggle("active", state.inputEnabled.keyboard);
  toast(state.inputEnabled.keyboard ? "键盘输入已开启" : "键盘输入已关闭");
});

els.btnMouse.addEventListener("click", () => {
  state.inputEnabled.mouse = !state.inputEnabled.mouse;
  els.btnMouse.classList.toggle("active", state.inputEnabled.mouse);
  toast(state.inputEnabled.mouse ? "鼠标控制已开启" : "鼠标控制已关闭");
});

const taskMgrBtn = document.getElementById("btn-taskmgr");
if (taskMgrBtn) {
  taskMgrBtn.addEventListener("click", () => {
    if (!state.roomId) return;
    send({ v: 1, type: "input.shortcut", roomId: state.roomId, shortcut: "task_mgr" });
    toast("已发送任务管理器快捷键");
  });
}

if (els.chkPointerLock) {
  els.chkPointerLock.addEventListener("change", () => {
    if (els.chkPointerLock.checked) els.canvas.requestPointerLock?.();
    else document.exitPointerLock?.();
  });
}

if (els.chkTranslateModifiers) {
  els.chkTranslateModifiers.checked = state.translateModifiers;
  els.chkTranslateModifiers.addEventListener("change", () => {
    state.translateModifiers = Boolean(els.chkTranslateModifiers.checked);
    toast(state.translateModifiers ? "已开启跨系统修饰键映射 (Cmd → Ctrl)" : "已切换为原始修饰键模式");
  });
}

// Mount v2 pro UI modules when loaded (browser / v2 UI tests)
if (window.YoYoTools) {
  state.hud = new window.YoYoTools.TelemetryHud({
    onPreset: (preset) => {
      els.qualitySelect.value = preset;
      if (state.roomId) send({ v: 1, type: "room.quality", roomId: state.roomId, quality: preset });
    },
    onFps: (targetFps) => {
      if (state.roomId) {
        send({
          v: 1,
          type: "media.feedback",
          roomId: state.roomId,
          rttMs: state.lastRtt >= 0 ? state.lastRtt : 10,
          lossRate: 0,
          decodeMs: state.lastDecodeMs,
          fps: state.fpsWindow.length,
          ...(targetFps > 0 ? { targetFps } : {}),
        });
      }
    },
  });
  state.drawers = new window.YoYoTools.Drawers({
    hooks: {
      drawerToggle: (id, open) => {
        if (!open || !state.roomId) return;
        if (id === "monitor") send({ v: 1, type: "display.list", roomId: state.roomId });
        if (id === "files") send({ v: 1, type: "file.list.req", roomId: state.roomId, path: $("#file-path")?.value || "", transferId: `ls-${Date.now()}` });
        if (id === "terminal" && !state.ptyId) send({ v: 1, type: "pty.open", roomId: state.roomId, cols: 80, rows: 24 });
        // v8 studios: refresh the dual-pane remote listing and re-sync the
        // fleet wall / remoteapp dock from the live device list on open.
        if (id === "fs-v8" && state.v8 && state.v8.fileManager && typeof state.v8.fileManager.refresh === "function") {
          try {
            state.v8.fileManager.refresh();
          } catch {}
        }
        if (id === "fleet-v8" && state.v8) {
          if (state.v8.fleetWall && typeof state.v8.fleetWall.setDevices === "function") {
            try {
              state.v8.fleetWall.setDevices(state.devices || []);
            } catch {}
          }
          if (state.v8.remoteAppDock && typeof state.v8.remoteAppDock.setRoomId === "function" && state.roomId) {
            try {
              state.v8.remoteAppDock.setRoomId(state.roomId);
            } catch {}
          }
        }
        if (id === "plugins-v8" && state.v8) {
          bindV8PluginInspector();
          if (state.v8.pluginInspector) {
            if (typeof state.v8.pluginInspector.setRoomId === "function" && state.roomId) {
              try { state.v8.pluginInspector.setRoomId(state.roomId); } catch {}
            }
            if (state.roomId && typeof state.v8.pluginInspector.refresh === "function") {
              try { state.v8.pluginInspector.refresh(); } catch {}
            }
          }
        }
      },
      monitorSelect: (index) => {
        if (state.roomId) send({ v: 1, type: "display.select", roomId: state.roomId, index });
      },
      clipboardSend: (text) => {
        if (state.roomId) {
          send({ v: 1, type: "clipboard.sync", roomId: state.roomId, direction: "to_agent", text, seq: ++state.clipSeq });
          toast("已发送到远端剪贴板");
        }
      },
      clipboardSync: (on) => { state.clipboardAutoSync = on; },
      clipboardNotify: (msg) => toast(msg),
      fileList: (path) => {
        if (state.roomId) send({ v: 1, type: "file.list.req", roomId: state.roomId, path, transferId: `ls-${Date.now()}` });
      },
      fileUpload: (file) => startFileUpload(file),
      fileDownload: (entry) => {
        if (!state.roomId) return;
        const transferId = `dl-${Date.now().toString(36)}`;
        state.downloads.set(fnv1aHash(transferId), { name: entry.name, size: entry.size, parts: [], received: 0 });
        send({ v: 1, type: "file.offer", roomId: state.roomId, transferId, name: entry.name, path: entry.path, direction: "download", size: entry.size });
      },
      ptyInput: (text) => {
        if (state.roomId && state.ptyId) {
          send({ v: 1, type: "pty.data", roomId: state.roomId, ptyId: state.ptyId, data: utf8ToB64(text) });
        }
      },
    },
  });
  state.guestModal = new window.YoYoTools.GuestModal({
    hooks: {
      guestCreate: () => {
        if (state.roomId) send({ v: 1, type: "guest.create", roomId: state.roomId, confirmRequired: true });
      },
    },
  });
  state.macros = new window.YoYoTools.Macros({
    sendShortcut: (shortcut) => {
      if (state.roomId) {
        send({ v: 1, type: "input.shortcut", roomId: state.roomId, shortcut });
        toast(`已发送快捷键：${shortcut}`);
      }
    },
    sendGamepad: (pad) => {
      if (state.roomId) send({ v: 1, type: "gamepad.state", roomId: state.roomId, buttons: pad.buttons, axes: pad.axes });
    },
  });
  if (els.itemOpenFiles) els.itemOpenFiles.addEventListener("click", () => { els.popoverMore.hidden = true; state.drawers.openDrawer("files"); });
  if (els.itemOpenTerminal) els.itemOpenTerminal.addEventListener("click", () => { els.popoverMore.hidden = true; state.drawers.openDrawer("terminal"); });
  if (els.itemOpenClipboard) els.itemOpenClipboard.addEventListener("click", () => { els.popoverMore.hidden = true; state.drawers.openDrawer("clipboard"); });
  if (els.itemOpenMonitor) els.itemOpenMonitor.addEventListener("click", () => { els.popoverMore.hidden = true; state.drawers.openDrawer("monitor"); });
  const itemOpenPlugins = document.getElementById("item-open-plugins");
  if (itemOpenPlugins) itemOpenPlugins.addEventListener("click", () => { if (els.popoverMore) els.popoverMore.hidden = true; openDrawer("plugins-v8"); });
}

/**
 * Open a session drawer by name (v3: 端口映射 tunnel drawer, keymap modal, …).
 * Falls back to a no-op when the v2 drawer registry is unavailable.
 */
function openDrawer(name) {
  if (state.drawers && typeof state.drawers.openDrawer === "function") {
    state.drawers.openDrawer(name);
    return;
  }
  const panel = document.getElementById(`drawer-${name}`);
  if (panel) panel.hidden = false;
}

// 隐私屏：切换远端显示器熄灭
els.btnPrivacy.addEventListener("click", () => {
  const next = !state.privacyOn;
  if (state.roomId) {
    sendCommand({ kind: "privacy_screen", on: next });
  }
  syncDesktopShellPrivacyCurtain(next);
});

// 锁屏：一次性指令
els.btnLock.addEventListener("click", () => {
  confirmAction({
    title: "锁屏",
    message: "确定要锁定远端电脑屏幕吗？远端需要重新输入密码才能继续使用。",
    onOk: () => sendCommand({ kind: "lock" }),
  });
});

// 电源菜单：关机 / 重启 / 睡眠 / 定时关机
els.btnPower.addEventListener("click", (ev) => {
  ev.stopPropagation();
  els.popoverControl.hidden = true;
  els.popoverMore.hidden = true;
  els.popoverPower.hidden = !els.popoverPower.hidden;
});

els.popoverPower.addEventListener("click", (ev) => ev.stopPropagation());

for (const item of els.popoverPower.querySelectorAll("[data-power]")) {
  item.addEventListener("click", () => {
    const action = item.dataset.power;
    const after = item.dataset.after ? Number(item.dataset.after) : undefined;
    els.popoverPower.hidden = true;
    const names = { shutdown: "关机", restart: "重启", sleep: "睡眠" };
    let message;
    if (after !== undefined) {
      const h = Math.floor(after / 60);
      const m = after % 60;
      message = `定时关机已启动，将在${String(h).padStart(2, "0")}小时${String(m).padStart(2, "0")}分钟后自动关机`;
    } else {
      message = `确定要${names[action]}吗？`;
    }
    confirmAction({
      title: after !== undefined ? "定时关机" : `${names[action]}远端电脑`,
      message,
      okText: "确定",
      onOk: () => sendCommand({ kind: "power", action, ...(after !== undefined ? { afterMinutes: after } : {}) }),
    });
  });
}

// 声音开关（远端声音转发：静音/恢复）
els.btnAudio.addEventListener("click", () => {
  sendCommand({ kind: "mute", on: state.audioOn });
  // v10: resume the Opus player context on the user gesture (autoplay policy).
  try { if (state.v10 && state.v10.audioPlayer && typeof state.v10.audioPlayer.resume === "function") state.v10.audioPlayer.resume(); } catch {}
});

// 麦克风开关
els.btnMic.addEventListener("click", () => {
  sendCommand({ kind: "mic", on: !state.micOn });
  // v10: start/stop local Opus mic capture (emits AUDIO_MIC_OPUS frames).
  try { toggleV10MicCapture(!state.micOn); } catch {}
});

for (const item of document.querySelectorAll(".pop-item")) {
  item.addEventListener("click", () => {
    if (item.dataset.soon) {
      toast(`${item.dataset.soon}：即将上线`);
    }
  });
}

// 观看模式：远端只收画面，不接收键鼠输入
els.itemViewOnly.addEventListener("click", () => {
  sendCommand({ kind: "view_only", on: !state.viewOnly });
});

// ---------------------------------------------------------------------------
// login view / navigation wiring
// ---------------------------------------------------------------------------

els.loginForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  doLogin(false);
});
$("#btn-register").addEventListener("click", () => doLogin(true));
els.btnLogout.addEventListener("click", async () => {
  const token = state.token;
  // Ask the server to revoke first (V13-12), then clear local state even
  // if the revoke call fails (offline) — the token must not linger.
  if (token) {
    try {
      await fetch(resolveApiUrl("/api/logout"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: "{}",
      }).catch(() => {});
    } catch {}
  }
  localStorage.removeItem("yoyo_token");
  localStorage.removeItem("yoyo_user");
  state.token = "";
  state.username = "";
  state.ws?.close();
  state.ws = null;
  showView("login");
});

els.btnConnectCode.addEventListener("click", () => {
  const code = els.connectCodeInput.value.trim();
  if (!/^\d{6}$/.test(code)) {
    toast("请输入 6 位数字验证码");
    return;
  }
  send({ v: 1, type: "room.join", code });
  setOverlay("正在连接设备…");
  showView("session");
});

for (const item of document.querySelectorAll(".nav-item")) {
  item.addEventListener("click", () => {
    if (!item.disabled) showPane(item.dataset.pane);
  });
}

// ---------------------------------------------------------------------------
// v3 features — port forwarding (端口映射), keymap studio, QoS diagnostics,
// network speed test, device groups & quick actions, QR login.
//
// Everything is optional: `window.YoYoV3` is only loaded in the browser, and
// each mount point is null-guarded so the DOM-only tests (which eval app.js
// alone, without v3-pro.js) keep passing with zero JS errors.
// ---------------------------------------------------------------------------

const v3 = window.YoYoV3 || null;

function v3Qs(sel, doc) {
  const d = doc || document;
  return d && typeof d.querySelector === "function" ? d.querySelector(sel) : null;
}

function v3On(el, ev, fn) {
  if (el && typeof el.addEventListener === "function") el.addEventListener(ev, fn);
}

// --- 端口映射 (port forwarding) drawer ------------------------------------

function bindTunnelPanel() {
  const btn = v3Qs("#btn-tunnel-open");
  const hostInput = v3Qs("#tunnel-host");
  const portInput = v3Qs("#tunnel-port");
  const list = v3Qs("#tunnel-list");
  const status = v3Qs("#tunnel-status");
  v3On(btn, "click", () => {
    const host = hostInput ? String(hostInput.value || "").trim() : "127.0.0.1";
    const port = Number(portInput ? portInput.value : 0) || 0;
    if (!port) {
      if (status) status.textContent = "请输入目标端口";
      return;
    }
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      if (status) status.textContent = "未连接服务端";
      return;
    }
    const id = `tun-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    state.tunnels.push({ id, host, port, bytesIn: 0, bytesOut: 0, open: true });
    if (status) status.textContent = `正在建立隧道 ${host}:${port} …`;
    send({ v: 1, type: "tunnel.open", roomId: state.roomId, tunnelId: id, targetHost: host, targetPort: port });
    renderTunnels();
  });
  v3On(list, "click", (ev) => {
    const btn = ev.target && ev.target.closest && ev.target.closest("[data-tunnel-close]");
    if (!btn) return;
    const id = btn.getAttribute("data-tunnel-close");
    const item = state.tunnels.find((t) => t.id === id);
    if (item) item.open = false;
    send({ v: 1, type: "tunnel.close", roomId: state.roomId, tunnelId: id });
    renderTunnels();
  });
}

function renderTunnels() {
  const list = v3Qs("#tunnel-list");
  if (!list) return;
  list.innerHTML = "";
  if (!state.tunnels.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "暂无活动隧道";
    list.appendChild(p);
    return;
  }
  for (const t of state.tunnels) {
    const row = document.createElement("div");
    row.className = "tunnel-row";
    const label = document.createElement("span");
    label.className = "tunnel-target";
    label.textContent = `${t.host}:${t.port}`;
    const bytes = document.createElement("span");
    bytes.className = "tunnel-bytes";
    bytes.textContent = `↑${t.bytesOut} B  ↓${t.bytesIn} B`;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn small";
    close.textContent = "断开";
    close.setAttribute("data-tunnel-close", t.id);
    row.append(label, bytes, close);
    list.appendChild(row);
  }
}

// --- 网络测速 ---------------------------------------------------------------

async function runSpeedTest() {
  const out = els.speedResult;
  const btn = els.btnSpeedTest;
  if (btn) btn.disabled = true;
  if (out) out.textContent = "测速中…";
  const sample = 64 * 1024;
  try {
    const t0 = performance.now();
    await authFetch("/api/v1/echo_server");
    const rtt = Math.max(1, Math.round(performance.now() - t0));
    const res = await authFetch("/api/v1/network/speed", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(sample),
    });
    const data = await res.json();
    const bytes = Number(data.receivedBytes || sample);
    const mbps = typeof data.mbps === "number" ? data.mbps : 0;
    if (out) {
      out.textContent = `RTT ${rtt} ms · ${mbps.toFixed(1)} Mbps（${Math.round(bytes / 1024)} KB）`;
    }
    return { rtt, mbps };
  } catch (err) {
    if (out) out.textContent = "测速失败：网络不可达";
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// --- 扫码登录 ---------------------------------------------------------------

function bindQrLogin() {
  const btn = v3Qs("#btn-qr-login");
  const panel = v3Qs("#qr-login-panel");
  const status = v3Qs("#qr-login-status");
  const canvas = v3Qs("#qr-login-canvas");
  if (!btn || !panel) return;
  let timer = null;
  let currentTicket = "";
  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
  const setStatus = (text) => { if (status) status.textContent = text; };
  const drawQr = (data) => {
    const payload = data && (data.qrPayload || data.qr || data.url || data.ticket || data.token);
    if (!canvas || !payload) return;
    const ctx = canvas.getContext && canvas.getContext("2d");
    if (!ctx || typeof ctx.clearRect !== "function") return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (typeof payload === "string" && payload.indexOf("data:image") === 0) {
      const img = new Image();
      img.onload = () => {
        try { ctx.drawImage(img, 0, 0, canvas.width, canvas.height); } catch (e) {}
      };
      img.src = payload;
      return;
    }
    ctx.fillStyle = "#0f172a";
    ctx.font = "11px monospace";
    if (typeof ctx.fillText === "function") ctx.fillText(String(payload).slice(0, 22), 4, Math.floor(canvas.height / 2));
  };
  const generateQr = () => {
    setStatus("正在获取登录二维码…");
    api("/api/v1/qrcode/gen/login", {})
      .then((data) => {
        if (!data || data.ok === false) {
          setStatus("二维码暂不可用，请使用账号密码登录");
          return;
        }
        currentTicket = data.ticket || "";
        setStatus("请使用手机扫码登录");
        drawQr(data);
      })
      .catch(() => setStatus("二维码获取失败，请重试"));
  };
  const pollLogin = () => {
    if (!currentTicket) return;
    authFetch(`/api/v1/qrcode/login/status?ticket=${encodeURIComponent(currentTicket)}`)
      .then((r) => r.json())
      .then((data) => {
        if (!data) return;
        if (data.ok && data.token) {
          stop();
          setStatus("扫码成功，正在登录…");
          state.token = data.token;
          if (data.username) state.username = data.username;
          localStorage.setItem("yoyo_token", data.token);
          if (data.username) localStorage.setItem("yoyo_user", data.username);
          enterApp();
        } else if (data.status === "expired" || data.expired) {
          setStatus("二维码已过期，正在刷新…");
          generateQr();
        }
      })
      .catch(() => {});
  };
  btn.addEventListener("click", () => {
    const hidden = panel.hasAttribute("hidden");
    if (hidden) {
      panel.removeAttribute("hidden");
      generateQr();
      stop();
      timer = setInterval(pollLogin, 2000);
    } else {
      panel.setAttribute("hidden", "");
      stop();
    }
  });
}

function bindV3Features() {
  bindTunnelPanel();
  bindQrLogin();
  v3On(els.btnSpeedTest, "click", runSpeedTest);
  v3On(els.itemNetworkSpeed, "click", runSpeedTest);
  v3On(els.itemOpenTunnel, "click", () => {
    if (els.popoverMore) els.popoverMore.hidden = true;
    openDrawer("tunnel");
  });
  v3On(els.itemOpenKeymap, "click", () => {
    if (els.popoverMore) els.popoverMore.hidden = true;
    if (state.v3Keymap && typeof state.v3Keymap.show === "function") state.v3Keymap.show();
    else openDrawer("keymap");
  });
  if (v3) {
    if (typeof v3.KeymapStudio === "function") {
      try {
        state.v3Keymap = new v3.KeymapStudio({
          doc: document,
          hooks: {
            getToken: () => state.token,
            sync: (bindings) => {
              if (!state.roomId) return;
              const norm = (bindings || []).map((b) => ({
                key: String(b.key || ""),
                action: b.pad ? "gamepad" : "tap",
                ...(typeof b.x === "number" ? { x: b.x } : {}),
                ...(typeof b.y === "number" ? { y: b.y } : {}),
              }));
              send({
                v: 1,
                type: "keymap.sync",
                roomId: state.roomId,
                profile: { id: "studio", name: "键位方案", bindings: norm, updatedAt: Date.now() },
              });
            },
          },
        });
      } catch (err) {
        console.warn("[v3] keymap studio unavailable:", err);
      }
    }
    if (typeof v3.QosMonitor === "function") {
      try {
        state.v3Qos = new v3.QosMonitor({
          doc: document,
          hooks: {
            codec: (codec) => {
              if (state.roomId && (codec === "tile" || codec === "h264" || codec === "jpeg")) {
                send({ v: 1, type: "codec.select", roomId: state.roomId, codec });
              }
            },
          },
        });
      } catch (err) {
        console.warn("[v3] qos monitor unavailable:", err);
      }
    }
  }
  const v4 = window.YoYoV4 || null;
  if (v4) {
    if (typeof v4.PtyMuxPanel === "function") {
      try {
        state.v4PtyMux = new v4.PtyMuxPanel({
          doc: document,
          hooks: {
            list: () => { if (state.roomId) send({ v: 1, type: "pty.list", roomId: state.roomId }); },
            open: () => { if (state.roomId) send({ v: 1, type: "pty.open", roomId: state.roomId, cols: 80, rows: 24 }); },
            detach: (ptyId) => { if (state.roomId) send({ v: 1, type: "pty.detach", roomId: state.roomId, ptyId }); },
            attach: (ptyId) => { if (state.roomId) send({ v: 1, type: "pty.attach", roomId: state.roomId, ptyId }); },
            close: (ptyId) => { if (state.roomId) send({ v: 1, type: "pty.close", roomId: state.roomId, ptyId }); },
          },
        });
      } catch (err) {
        console.warn("[v4] pty mux panel unavailable:", err);
      }
    }
    if (typeof v4.DisconnectBanner === "function") {
      try {
        state.v4Disconnect = new v4.DisconnectBanner({ doc: document, hooks: {} });
      } catch (err) {
        console.warn("[v4] disconnect banner unavailable:", err);
      }
    }
    if (typeof v4.CodecPolicyCard === "function") {
      try {
        state.v4CodecCard = new v4.CodecPolicyCard({ doc: document });
      } catch (err) {
        console.warn("[v4] codec policy card unavailable:", err);
      }
    }
    if (typeof v4.RecordControl === "function") {
      try {
        state.v4Record = new v4.RecordControl({
          doc: document,
          hooks: {
            recordOn: () => {
              if (state.roomId) send({ v: 1, type: "record.control", roomId: state.roomId, action: "start" });
            },
            recordOff: () => {
              if (state.roomId) send({ v: 1, type: "record.control", roomId: state.roomId, action: "stop" });
            },
          },
        });
      } catch (err) {
        console.warn("[v4] record control unavailable:", err);
      }
    }
  }
  const pauseBtn = document.getElementById("btn-transfer-pause");
  const resumeBtn = document.getElementById("btn-transfer-resume");
  if (pauseBtn) {
    pauseBtn.addEventListener("click", () => {
      if (state.roomId && state.activeTransferId) {
        send({ v: 1, type: "file.pause", roomId: state.roomId, transferId: state.activeTransferId });
      }
    });
  }
  if (resumeBtn) {
    resumeBtn.addEventListener("click", () => {
      if (state.roomId && state.activeTransferId) {
        send({ v: 1, type: "file.resume", roomId: state.roomId, transferId: state.activeTransferId });
      }
    });
  }
}

function bindV6Features() {
  state.superScreenActive = false;
  state.rotationDeg = 0;

  // 1. Whiteboard annotation engine (realtime incremental & deferred whole-stroke)
  if (window.YoYoAnnotate && typeof window.YoYoAnnotate.AnnotationBoard === "function") {
    try {
      state.v6Annotate = new window.YoYoAnnotate.AnnotationBoard({
        doc: document,
        canvas: document.getElementById("annotate-canvas"),
        toolbar: document.getElementById("annotate-toolbar"),
        hooks: {
          onToggle: (on, copy) => {
            const btn = document.getElementById("btn-annotate");
            if (btn) btn.classList.toggle("active", Boolean(on));
            if (copy) toast(copy);
          },
          onModeChange: (_mode, copy) => {
            if (copy) toast(copy);
          },
          sendMode: (payload) => {
            if (state.roomId) send({ v: 1, type: "annotate.mode", roomId: state.roomId, ...payload });
          },
          sendStroke: (payload) => {
            if (state.roomId) send({ v: 1, type: "annotate.stroke", roomId: state.roomId, ...payload });
          },
          sendClear: (payload) => {
            if (state.roomId) send({ v: 1, type: "annotate.clear", roomId: state.roomId, ...payload });
          },
        },
      });
    } catch (err) {
      console.warn("[v6] annotation board unavailable:", err);
    }
  }

  const annotateBtn = document.getElementById("btn-annotate");
  if (annotateBtn) {
    annotateBtn.addEventListener("click", () => {
      if (!state.v6Annotate) return;
      state.v6Annotate.setEnabled(!state.v6Annotate.enabled);
    });
  }

  // 2. SuperScreen virtual display toggle
  const ssBtn = document.getElementById("btn-superscreen");
  if (ssBtn) {
    ssBtn.addEventListener("click", () => {
      if (!state.roomId) return;
      const next = !state.superScreenActive;
      send({
        v: 1,
        type: "display.virtual",
        roomId: state.roomId,
        enabled: next,
        width: 1920,
        height: 1080,
        fps: 60,
        turnOffPhysical: true,
      });
    });
  }

  // 3. Screen rotation (0 -> 90 -> 180 -> 270 -> 0 via ScreenRotator)
  const rotBtn = document.getElementById("btn-rotate");
  if (rotBtn) {
    rotBtn.addEventListener("click", () => {
      const nextDeg =
        window.YoYoUU && window.YoYoUU.ScreenRotator && typeof window.YoYoUU.ScreenRotator.rotateNext === "function"
          ? window.YoYoUU.ScreenRotator.rotateNext(state.rotationDeg || 0)
          : ((state.rotationDeg || 0) + 90) % 360;
      state.rotationDeg = nextDeg;
      if (els.canvas) els.canvas.style.transform = state.rotationDeg ? `rotate(${state.rotationDeg}deg)` : "";
      // v10: mirror the rotation into the WebGL2 renderer when enabled
      // (GPU UV rotation; the CSS transform above stays the 2D fallback).
      try {
        const r = state.v10 && state.v10.renderer;
        if (r && typeof r.setRotation === "function") r.setRotation(state.rotationDeg);
      } catch {}
      if (state.roomId) {
        send({ v: 1, type: "input.mode", roomId: state.roomId, rotationDeg: state.rotationDeg });
      }
      toast(`画面旋转 ${state.rotationDeg}°`);
    });
  }

  // 3b. UU UX Toolkit: VirtualKeyboard, TouchTrackpad, FloatingToolbar, RecordingPlayer
  if (window.YoYoUU) {
    if (typeof window.YoYoUU.VirtualKeyboard === "function") {
      try {
        state.v6VirtualKeyboard = new window.YoYoUU.VirtualKeyboard({
          doc: document,
          containerEl: document.getElementById("vkb-panel"),
          hooks: {
            sendKey: (ev) => {
              if (!state.roomId || state.viewOnly) return;
              send({ v: 1, type: "input", roomId: state.roomId, seq: ++state.inputSeq, event: ev });
            },
          },
        });
      } catch (err) {
        console.warn("[v6] virtual keyboard unavailable:", err);
      }
    }
    const vkbBtn = document.getElementById("btn-vkb");
    if (vkbBtn && state.v6VirtualKeyboard) {
      vkbBtn.addEventListener("click", () => {
        const visible = state.v6VirtualKeyboard.toggle();
        vkbBtn.classList.toggle("active", Boolean(visible));
      });
    }

    if (typeof window.YoYoUU.TouchTrackpad === "function") {
      try {
        state.v6Trackpad = new window.YoYoUU.TouchTrackpad({
          doc: document,
          padEl: document.getElementById("trackpad-panel"),
          hooks: {
            sendTouch: (payload) => {
              if (state.roomId) send({ v: 1, type: "input.touch", roomId: state.roomId, ...payload });
            },
          },
        });
      } catch (err) {
        console.warn("[v6] touch trackpad unavailable:", err);
      }
    }
    const tpBtn = document.getElementById("btn-trackpad");
    const tpPanel = document.getElementById("trackpad-panel");
    if (tpBtn && tpPanel) {
      tpBtn.addEventListener("click", () => {
        tpPanel.hidden = !tpPanel.hidden;
        tpBtn.classList.toggle("active", !tpPanel.hidden);
      });
    }
    document.getElementById("btn-trackpad-left")?.addEventListener("click", () => {
      state.v6Trackpad?.emitGesture("tap", 0.5, 0.5);
    });
    document.getElementById("btn-trackpad-right")?.addEventListener("click", () => {
      state.v6Trackpad?.emitGesture("long_press", 0.5, 0.5);
    });

    if (typeof window.YoYoUU.FloatingToolbar === "function") {
      try {
        state.v6FloatingToolbar = new window.YoYoUU.FloatingToolbar({
          doc: document,
          toolbarEl: document.getElementById("session-toolbar"),
          pillEl: document.getElementById("uu-floating-pill"),
          autoHideMs: 4000,
        });
        state.v6FloatingToolbar.setAutoHide(false);
      } catch (err) {
        console.warn("[v6] floating toolbar unavailable:", err);
      }
    }

    if (typeof window.YoYoUU.RecordingPlayer === "function") {
      try {
        state.v6RecordingPlayer = new window.YoYoUU.RecordingPlayer({
          onFrame: (bytes) => {
            if (state.decoder && typeof state.decoder.decode === "function") {
              try { state.decoder.decode(bytes); } catch {}
            }
          },
        });
      } catch (err) {
        console.warn("[v6] recording player unavailable:", err);
      }
    }
  }

  // 4. Input modes (natural scroll, tablet mode, smart mouse) & custom privacy curtain
  const sendInputMode = () => {
    const tabletChk = document.getElementById("chk-tablet-mode");
    const natChk = document.getElementById("chk-natural-scroll");
    if (state.v6Trackpad) {
      if (natChk) state.v6Trackpad.setNaturalScroll(Boolean(natChk.checked));
      if (tabletChk) {
        const res = state.v6Trackpad.setTabletMode(Boolean(tabletChk.checked));
        if (!res.ok) {
          tabletChk.checked = false;
          toast(res.message);
          return;
        }
      }
    }
    if (!state.roomId) return;
    send({
      v: 1,
      type: "input.mode",
      roomId: state.roomId,
      naturalScroll: Boolean(natChk?.checked),
      tabletMode: Boolean(tabletChk?.checked),
      smartMouse: Boolean(document.getElementById("chk-smart-mouse")?.checked),
      rotationDeg: state.rotationDeg || 0,
    });
  };
  for (const id of ["chk-natural-scroll", "chk-tablet-mode", "chk-smart-mouse"]) {
    document.getElementById(id)?.addEventListener("change", sendInputMode);
  }
  const sendPrivacyConfig = () => {
    if (!state.roomId) return;
    send({
      v: 1,
      type: "privacy.config",
      roomId: state.roomId,
      enabled: Boolean(state.privacyOn),
      text: document.getElementById("privacy-custom-text")?.value || "已开启隐私屏，正在远控中",
      muteHostAudio: Boolean(document.getElementById("chk-privacy-mute-host")?.checked),
    });
  };
  document.getElementById("chk-privacy-mute-host")?.addEventListener("change", sendPrivacyConfig);
  document.getElementById("privacy-custom-text")?.addEventListener("change", sendPrivacyConfig);

  // 5. Cancel scheduled power
  document.getElementById("item-power-cancel")?.addEventListener("click", () => {
    if (!state.roomId) return;
    send({ v: 1, type: "power.cancel", roomId: state.roomId });
    const pop = document.getElementById("popover-power");
    if (pop) pop.hidden = true;
  });

  // 6. Host unlock PIN modal
  const unlockModal = document.getElementById("unlock-modal");
  const unlockInput = document.getElementById("unlock-pin-input");
  const unlockFeedback = document.getElementById("unlock-feedback");
  document.getElementById("btn-unlock-host")?.addEventListener("click", () => {
    if (unlockFeedback) unlockFeedback.textContent = "";
    if (unlockInput) unlockInput.value = "";
    if (unlockModal) unlockModal.hidden = false;
  });
  document.getElementById("btn-unlock-cancel")?.addEventListener("click", () => {
    if (unlockModal) unlockModal.hidden = true;
  });
  document.getElementById("btn-unlock-submit")?.addEventListener("click", () => {
    if (!state.roomId) return;
    const credential = unlockInput ? unlockInput.value : "";
    send({ v: 1, type: "host.unlock", roomId: state.roomId, credential });
  });

  // 7. Takeover conflict modal
  const takeoverModal = document.getElementById("takeover-modal");
  document.getElementById("btn-takeover-cancel")?.addEventListener("click", () => {
    if (takeoverModal) takeoverModal.hidden = true;
  });
  document.getElementById("btn-takeover-confirm")?.addEventListener("click", () => {
    if (takeoverModal) takeoverModal.hidden = true;
    if (state.lastJoinDeviceId) {
      send({ v: 1, type: "room.join", deviceId: state.lastJoinDeviceId, takeover: true });
    }
  });
  document.getElementById("btn-takeover-view")?.addEventListener("click", () => {
    if (takeoverModal) takeoverModal.hidden = true;
    if (state.lastJoinDeviceId) {
      send({ v: 1, type: "room.join", deviceId: state.lastJoinDeviceId, joinExisting: true });
    }
  });

  // 8. PWA Service Worker registration (browser-only, safe in happy-dom)
  if (typeof navigator !== "undefined" && navigator.serviceWorker && typeof location !== "undefined" && /^https?:$/.test(location.protocol)) {
    try {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    } catch {}
  }
}

function bindV7Features() {
  // 1. In-session collaboration chat + multi-entry clipboard history
  if (window.YoYoCollab) {
    if (typeof window.YoYoCollab.SessionChatPanel === "function") {
      try {
        state.v7Chat = new window.YoYoCollab.SessionChatPanel({
          doc: document,
          listEl: document.getElementById("chat-list"),
          inputEl: document.getElementById("chat-input"),
          sendBtnEl: document.getElementById("btn-chat-send"),
          badgeEl: document.getElementById("chat-unread-badge"),
          selfName: state.username || "主控端",
          open: false,
          hooks: {
            sendChat: (payload) => {
              if (!state.roomId) return;
              send({
                v: 1,
                type: "chat.message",
                roomId: state.roomId,
                msgId: payload.msgId,
                senderId: state.username || "controller",
                senderName: payload.sender || state.username || "主控端",
                senderRole: "controller",
                text: payload.text,
                timestamp: payload.timestampMs || Date.now(),
              });
            },
          },
        });
      } catch (err) {
        console.warn("[v7] SessionChatPanel unavailable:", err);
      }
    }

    if (typeof window.YoYoCollab.ClipboardHistory === "function") {
      try {
        state.v7ClipHistory = new window.YoYoCollab.ClipboardHistory({
          doc: document,
          listEl: document.getElementById("clipboard-history-list"),
          hooks: {
            onResend: (entry) => {
              if (!state.roomId || !entry) return;
              if (entry.kind === "text" && entry.text) {
                send({ v: 1, type: "clipboard.sync", roomId: state.roomId, direction: "to_agent", text: entry.text });
                toast("已重发历史文本到远端剪贴板");
              } else if (entry.kind === "image" && entry.base64) {
                send({
                  v: 1,
                  type: "clipboard.image",
                  roomId: state.roomId,
                  direction: "to_agent",
                  mime: entry.mime || "image/png",
                  base64: entry.base64,
                  sha256: entry.sha256 || "",
                });
                toast("已重发历史图片到远端剪贴板");
              }
            },
          },
        });
      } catch (err) {
        console.warn("[v7] ClipboardHistory unavailable:", err);
      }
    }
  }

  // 2. Interactive .yrmrec Replay Modal Controller
  if (window.YoYoReplayUI && typeof window.YoYoReplayUI.ReplayModalController === "function") {
    try {
      state.v7ReplayModal = new window.YoYoReplayUI.ReplayModalController({
        doc: document,
        modalEl: document.getElementById("replay-modal"),
        player: state.v6RecordingPlayer || null,
      });
    } catch (err) {
      console.warn("[v7] ReplayModalController unavailable:", err);
    }
  }
  document.getElementById("btn-replay")?.addEventListener("click", () => {
    const modal = document.getElementById("replay-modal");
    if (modal) modal.hidden = false;
  });
  document.getElementById("replay-file-input")?.addEventListener("change", async (ev) => {
    const file = ev.target && ev.target.files && ev.target.files[0];
    if (!file || !state.v7ReplayModal) return;
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const res = await state.v7ReplayModal.loadBuffer(buf, { fileName: file.name });
      if (!res || !res.ok) toast(`录像加载失败: ${res?.error || "格式无效"}`);
    } catch (err) {
      toast(`录像读取失败: ${err?.message || err}`);
    }
  });

  // 3. DelayReasonWindow + RelayNodeSelector + 7-tier CustomQualityPanel
  if (window.YoYoQosRelay) {
    if (typeof window.YoYoQosRelay.DelayReasonWindow === "function") {
      try {
        state.v7DelayWindow = new window.YoYoQosRelay.DelayReasonWindow({
          doc: document,
          containerEl: document.getElementById("v7-delay-window"),
          visible: true,
          hooks: {
            onOptimize: (reason) => {
              if (!state.roomId) return;
              if (reason === "high_rtt" || reason === "relay_congested") {
                send({ v: 1, type: "relay.nodes", roomId: state.roomId });
                toast("正在拉取低延迟中转节点…");
              } else {
                send({ v: 1, type: "room.quality", roomId: state.roomId, quality: "auto" });
                toast("已切换为自动(ABR)智能优化画质");
              }
            },
          },
        });
      } catch (err) {
        console.warn("[v7] DelayReasonWindow unavailable:", err);
      }
    }

    if (typeof window.YoYoQosRelay.RelayNodeSelector === "function") {
      try {
        state.v7RelaySelector = new window.YoYoQosRelay.RelayNodeSelector({
          doc: document,
          containerEl: document.getElementById("v7-relay-selector"),
          hooks: {
            onSelectNode: (targetNodeId) => {
              if (!state.roomId) return;
              send({ v: 1, type: "relay.switch", roomId: state.roomId, targetNodeId, reason: "manual" });
            },
          },
        });
      } catch (err) {
        console.warn("[v7] RelayNodeSelector unavailable:", err);
      }
    }

    if (typeof window.YoYoQosRelay.CustomQualityPanel === "function") {
      try {
        state.v7QualityPanel = new window.YoYoQosRelay.CustomQualityPanel({
          doc: document,
          containerEl: document.getElementById("v7-quality-panel"),
          hooks: {
            onSelectTier: (tier) => {
              if (!state.roomId) return;
              const mappedTier = tier === "eco" ? "smooth" : tier === "custom" ? "esports144" : tier;
              send({ v: 1, type: "quality.custom", roomId: state.roomId, tier: mappedTier });
            },
            onApplyCustom: (preset) => {
              if (!state.roomId) return;
              send({
                v: 1,
                type: "quality.custom",
                roomId: state.roomId,
                tier: preset.fps >= 120 ? "esports144" : "master",
                fps: preset.fps,
                bitrateKbps: preset.bitrateKbps,
                scale: preset.scale,
                lowLatencyMode: preset.fps >= 90,
              });
              toast(`已应用自定义画质: ${preset.fps}fps / ${(preset.bitrateKbps / 1000).toFixed(1)}Mbps`);
            },
          },
        });
      } catch (err) {
        console.warn("[v7] CustomQualityPanel unavailable:", err);
      }
    }
  }

  // Sync drawer tab transitions for v7 chat unread badge & relay node fetch
  const tabs = document.getElementById("drawer-tabs");
  if (tabs) {
    tabs.addEventListener("click", (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest("[data-drawer]") : null;
      if (!btn) return;
      const which = btn.getAttribute("data-drawer");
      if (state.v7Chat) {
        const panel = document.getElementById("drawer-chat");
        state.v7Chat.setOpen(which === "chat" && panel ? !panel.hidden : false);
      }
      if (which === "qos" && state.roomId) {
        send({ v: 1, type: "relay.nodes", roomId: state.roomId });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// v8 studios wiring (Wave 2C)
// ---------------------------------------------------------------------------
//
// Loading contract (see index.html):
//  - UMD classics (defer): window.YoYoBridge, window.YoYoFileManagerV8,
//    window.YoYoTerminalMuxV8 — globals set before DOMContentLoaded.
//  - ES modules (type="module", deferred by spec): window.YoYoFleetWallV8,
//    window.YoYoGuestAssistV8, window.YoYoViewportV8,
//    window.YoYoKeymapStudioV8, window.YoYoProControlsV8 / YoYoProV8 —
//    globals appear AFTER this classic app.js has already run.
// Therefore bindV8Features() is invoked immediately (captures what is ready)
// AND re-invoked on DOMContentLoaded + a short poll until every expected
// global has appeared (bounded; also re-runs on window load). Each studio is
// constructed at most once; missing globals/DOM degrade silently, which is
// what keeps happy-dom runs (no module execution) at zero JS errors.

/** Refresh E2EE badge tooltip and SecurityPanel with current epoch and SAS safety code. */
function updateE2eeSecurityUi() {
  const e2ee = state.e2ee;
  if (!e2ee || !e2ee.ready) return;
  const epoch = typeof e2ee.epoch === "number" ? e2ee.epoch : 0;
  if (els.badgeE2ee) {
    els.badgeE2ee.hidden = false;
    els.badgeE2ee.setAttribute("data-e2ee-epoch", String(epoch));
  }
  const secPanel = state.v8 && state.v8.pro && state.v8.pro.securityPanel;
  if (secPanel && typeof secPanel.setEpoch === "function") {
    try { secPanel.setEpoch(epoch); } catch {}
  }
  if (typeof e2ee.computeSasFingerprint === "function") {
    e2ee.computeSasFingerprint().then((sas) => {
      if (!sas || state.e2ee !== e2ee) return;
      if (els.badgeE2ee) {
        els.badgeE2ee.hidden = false;
        els.badgeE2ee.title = `零知识端到端加密已启用 · Epoch ${e2ee.epoch ?? epoch} · SAS 安全码 ${sas.code} (${sas.hex})`;
        els.badgeE2ee.setAttribute("data-sas-code", sas.code);
        els.badgeE2ee.setAttribute("data-sas-hex", sas.hex);
        els.badgeE2ee.setAttribute("data-e2ee-epoch", String(e2ee.epoch ?? epoch));
      }
      const panel = state.v8 && state.v8.pro && state.v8.pro.securityPanel;
      if (panel && typeof panel.setSasFingerprint === "function") {
        try { panel.setSasFingerprint(sas); } catch {}
      }
    }).catch(() => {});
  }
}

/** Ratchet the active controller E2eeSession in place, or start a fresh e2ee.hello if none exists. */
function applyControllerE2eeRekey(msg, opts) {
  const silent = !!(opts && opts.silent);
  const epoch = typeof msg.epoch === "number" && Number.isFinite(msg.epoch) ? Math.floor(msg.epoch) : 0;
  if (state.e2ee && state.e2ee.ready && typeof state.e2ee.rekey === "function") {
    const currentEpoch = typeof state.e2ee.epoch === "number" ? state.e2ee.epoch : 0;
    const pendingEpoch = typeof state._e2eePendingEpoch === "number" ? state._e2eePendingEpoch : 0;
    if (epoch <= Math.max(currentEpoch, pendingEpoch)) {
      if (els.badgeE2ee) els.badgeE2ee.hidden = false;
      return;
    }
    state._e2eePendingEpoch = epoch;
    const targetE2ee = state.e2ee;
    targetE2ee.rekey(epoch, msg.saltHex || "", msg.hkdfInfo).then((res) => {
      if (state.e2ee !== targetE2ee) return;
      if (els.badgeE2ee) els.badgeE2ee.hidden = false;
      updateE2eeSecurityUi();
      if (!silent) toast(`E2EE 已轮换到 epoch ${res.epoch}`);
    }).catch((err) => {
      if (state._e2eePendingEpoch === epoch) state._e2eePendingEpoch = currentEpoch;
      console.warn("[e2ee] rekey failed:", err);
      if (!silent) toast(`E2EE 轮换失败: ${err && err.message ? err.message : err}`);
    });
    return;
  }
  if (!state.e2ee && window.YoYoDecoder && window.YoYoDecoder.cryptoAvailable && state.roomId) {
    const roomId = state.roomId;
    state._e2eePendingEpoch = 0;
    state.e2ee = new window.YoYoDecoder.E2eeSession();
    if (state.decoder) state.decoder.e2ee = state.e2ee;
    state.e2ee.init().then((hello) => {
      if (hello && state.roomId === roomId) {
        send({ v: 1, type: "e2ee.hello", roomId, pubKey: hello.pubKey, sessionId: hello.sessionId });
      }
    });
    if (!silent) toast("E2EE 会话未建立，已发起新握手");
  }
}

/** Outbound bridge for every v8 studio: stamp roomId, then use the live WS. */
function sendV8(msg) {
  if (!msg || typeof msg !== "object") return;
  if (state.roomId && msg.roomId == null) msg.roomId = state.roomId;
  if (msg.type === "e2ee.rekey") {
    applyControllerE2eeRekey(msg, { silent: true });
  }
  send(msg);
}

/** Keep studio-internal roomIds aligned with the active session room. */
function sendV8RoomId() {
  const v8 = state.v8;
  if (!v8 || !state.roomId) return;
  const targets = [v8.fileManager, v8.terminalMux, v8.keymapStudio, v8.remoteAppDock, v8.pluginInspector];
  for (const t of targets) {
    if (t) {
      try {
        t.roomId = state.roomId;
      } catch {}
    }
  }
  if (v8.pro) {
    for (const panel of [v8.pro.mouseModes, v8.pro.hardwareCursor, v8.pro.audioMixer, v8.pro.processManager, v8.pro.securityPanel]) {
      if (panel) {
        try {
          panel.roomId = state.roomId;
        } catch {}
      }
    }
  }
  if (v8.viewport && typeof v8.viewport.setNaturalSize === "function" && (state.canvasW || state.canvasH)) {
    try {
      v8.viewport.setNaturalSize(state.canvasW, state.canvasH);
    } catch {}
  }
}

/** Returned handles are stored on state.v8; routeV8Message() dispatches here. */
function routeV8Message(msg) {
  const v8 = state.v8;
  if (!v8 || !msg || typeof msg.type !== "string") return;
  try {
    switch (msg.type) {
      case "fs.list.res":
      case "fs.op.res":
        if (v8.fileManager && typeof v8.fileManager.handleMessage === "function") v8.fileManager.handleMessage(msg);
        break;
      case "pty.layout.sync":
        if (v8.terminalMux && typeof v8.terminalMux.handleMessage === "function") v8.terminalMux.handleMessage(msg);
        break;
      case "app.catalog.report":
      case "app.pin":
        if (v8.remoteAppDock && typeof v8.remoteAppDock.handleMessage === "function") v8.remoteAppDock.handleMessage(msg);
        break;
      case "app.launch.ack": {
        if (v8.remoteAppDock && typeof v8.remoteAppDock.handleMessage === "function") v8.remoteAppDock.handleMessage(msg);
        const appInfo = v8.remoteAppDock && typeof v8.remoteAppDock.getApp === "function" ? v8.remoteAppDock.getApp(msg.appId) : null;
        const appLabel = (appInfo && appInfo.name) || msg.appId || "远端应用";
        if (msg.ok !== false && !msg.error) {
          const pidText = typeof msg.pid === "number" && msg.pid > 0 ? ` (PID ${msg.pid})` : "";
          toast(`远端应用 ${appLabel} 已启动${pidText}`);
        } else {
          toast(`远端应用 ${appLabel} 启动失败：${msg.error || msg.state || "未知错误"}`);
        }
        break;
      }
      case "app.action.ack": {
        if (v8.remoteAppDock && typeof v8.remoteAppDock.handleMessage === "function") v8.remoteAppDock.handleMessage(msg);
        const appInfo = v8.remoteAppDock && typeof v8.remoteAppDock.getApp === "function" ? v8.remoteAppDock.getApp(msg.appId) : null;
        const appLabel = (appInfo && appInfo.name) || msg.appId || "远端应用";
        const actionLabel = msg.action || "操作";
        if (msg.ok !== false && !msg.error) {
          toast(`远端应用 ${appLabel} ${actionLabel} 成功`);
        } else {
          toast(`远端应用 ${appLabel} ${actionLabel} 失败：${msg.error || msg.state || "未知错误"}`);
        }
        break;
      }
      case "plugin.list.res":
      case "plugin.command.res":
        if (!v8.pluginInspector) bindV8PluginInspector();
        if (v8.pluginInspector && typeof v8.pluginInspector.handleMessage === "function") {
          v8.pluginInspector.handleMessage(msg);
        }
        if (msg.type === "plugin.command.res" && (msg.ok === false || msg.error)) {
          toast(`插件命令 ${msg.command || msg.name || ""} 失败：${msg.error || "执行错误"}`);
        }
        break;
      case "fleet.job.status":
      case "fleet.device.update":
      case "fleet.thumb":
        if (v8.fleetWall && typeof v8.fleetWall.handleMessage === "function") v8.fleetWall.handleMessage(msg);
        break;
      case "assist.info":
      case "assist.refresh":
      case "assist.confirm.request":
      case "assist.control_mode":
      case "assist.cancel":
        // room.confirm.request keeps its legacy GuestModal path above; the
        // v8 assist studio additionally consumes assist.* confirmations.
        if (v8.guestAssist && typeof v8.guestAssist.handleMessage === "function") v8.guestAssist.handleMessage(msg);
        break;
      case "keymap.profile.sync":
        if (v8.keymapStudio && typeof v8.keymapStudio.setProfile === "function") v8.keymapStudio.setProfile(msg);
        break;
      case "security.watermark.config":
        if (v8.watermark && typeof v8.watermark.handleMessage === "function") v8.watermark.handleMessage(msg);
        break;
      case "cursor.shape.meta":
        if (v8.pro && typeof v8.pro.applyCursorShape === "function") v8.pro.applyCursorShape(msg);
        break;
      case "proc.list.res":
        if (v8.pro && typeof v8.pro.setProcesses === "function") v8.pro.setProcesses(msg.processes || msg.entries || []);
        break;
      case "audio.mixer.set":
      case "audio.mic.state": {
        const mixer = v8.pro && v8.pro.audioMixer;
        if (mixer) {
          if (typeof msg.masterGain === "number" && typeof mixer.setMasterGain === "function") mixer.setMasterGain(msg.masterGain);
          if (typeof msg.micGain === "number" && typeof mixer.setMicGain === "function") mixer.setMicGain(msg.micGain);
          if (typeof msg.aecEnabled === "boolean" && typeof mixer.setAecEnabled === "function") mixer.setAecEnabled(msg.aecEnabled);
          if (typeof msg.vadThreshold === "number" && typeof mixer.setVadThreshold === "function") mixer.setVadThreshold(msg.vadThreshold);
          if (typeof msg.micMute === "boolean" && typeof mixer.setMicMuted === "function") mixer.setMicMuted(msg.micMute);
          if (typeof msg.enabled === "boolean" && typeof mixer.setMicEnabled === "function") mixer.setMicEnabled(msg.enabled);
        }
        break;
      }
      case "e2ee.rekey":
        applyControllerE2eeRekey(msg);
        break;
      case "e2ee.rekey.ack":
        if (msg.ok) {
          if (state.e2ee && state.e2ee.ready) updateE2eeSecurityUi();
          toast(`E2EE epoch ${msg.epoch ?? ""} 轮换确认`);
        } else if (msg.message) {
          toast(msg.message);
        }
        break;
      default:
        break;
    }
  } catch (err) {
    console.warn("[v8] message routing failed:", err);
  }
}

function bindV8Bridge() {
  const v8 = state.v8;
  if (!v8 || v8.bridge) return;
  const Bridge = window.YoYoBridge;
  if (!Bridge || typeof Bridge !== "function") return;
  try {
    // YoYoBridge is the native-webview postMessage bridge (strict origin,
    // capability allowlist). In a plain browser controller there is no
    // native host peer, so it is constructed defensively with the page
    // origin as the pinned target and never allowed to break boot: a
    // missing/invalid origin throws by design and is swallowed here.
    const origin = typeof location !== "undefined" && location.origin ? location.origin : null;
    if (!origin || origin === "null") return;
    v8.bridge = new Bridge({ targetOrigin: origin });
    if (typeof v8.bridge.on === "function") {
      v8.bridge.on("session.roomId", (params) => {
        if (params && typeof params.roomId === "string" && params.roomId) state.roomId = params.roomId;
      });
    }
  } catch (err) {
    console.warn("[v8] YoYoBridge unavailable:", err);
  }
}

function bindV8FileManager() {
  const v8 = state.v8;
  if (!v8 || v8.fileManager) return;
  const api = window.YoYoFileManagerV8;
  const Ctor = api && api.RemoteFileManagerUI;
  const rootEl = document.getElementById("v8-file-manager-root");
  if (typeof Ctor !== "function" || !rootEl) return;
  try {
    v8.fileManager = new Ctor({
      doc: document,
      containerEl: rootEl,
      roomId: state.roomId || "room-1",
      send: sendV8,
    });
  } catch (err) {
    console.warn("[v8] RemoteFileManagerUI unavailable:", err);
  }
}

function bindV8TerminalMux() {
  const v8 = state.v8;
  if (!v8 || v8.terminalMux) return;
  const api = window.YoYoTerminalMuxV8;
  const Ctor = api && api.TerminalMuxUI;
  const rootEl = document.getElementById("v8-terminal-mux-root");
  if (typeof Ctor !== "function" || !rootEl) return;
  try {
    v8.terminalMux = new Ctor({
      doc: document,
      containerEl: rootEl,
      roomId: state.roomId || "room-1",
      send: sendV8,
    });
  } catch (err) {
    console.warn("[v8] TerminalMuxUI unavailable:", err);
  }
}

function bindV8FleetWall() {
  const v8 = state.v8;
  if (!v8 || v8.fleetWall) return;
  const api = window.YoYoFleetWallV8;
  const Ctor = api && api.FleetWallUI;
  const rootEl = document.getElementById("v8-fleet-wall-root");
  if (typeof Ctor !== "function" || !rootEl) return;
  try {
    v8.fleetWall = new Ctor({
      doc: document,
      containerEl: rootEl,
      send: sendV8,
    });
    if (typeof v8.fleetWall.setDevices === "function") v8.fleetWall.setDevices(state.devices || []);
  } catch (err) {
    console.warn("[v8] FleetWallUI unavailable:", err);
  }
}

function bindV8RemoteAppDock() {
  const v8 = state.v8;
  if (!v8 || v8.remoteAppDock) return;
  const api = window.YoYoFleetWallV8;
  const Ctor = api && api.RemoteAppDockUI;
  const rootEl = document.getElementById("v8-remoteapp-dock-root");
  if (typeof Ctor !== "function" || !rootEl) return;
  try {
    v8.remoteAppDock = new Ctor({
      doc: document,
      containerEl: rootEl,
      roomId: state.roomId || "",
      deviceId: (state.devices && state.devices[0] && state.devices[0].id) || "",
      send: sendV8,
    });
  } catch (err) {
    console.warn("[v8] RemoteAppDockUI unavailable:", err);
  }
}

function bindV8GuestAssist() {
  const v8 = state.v8;
  if (!v8 || v8.guestAssist) return;
  const api = window.YoYoGuestAssistV8;
  const Ctor = api && api.GuestAssistUI;
  const rootEl = document.getElementById("v8-guest-assist-root");
  if (typeof Ctor !== "function" || !rootEl) return;
  try {
    v8.guestAssist = new Ctor({
      doc: document,
      containerEl: rootEl,
      send: sendV8,
    });
  } catch (err) {
    console.warn("[v8] GuestAssistUI unavailable:", err);
  }
}

function bindV8WatermarkAndViewport() {
  const v8 = state.v8;
  if (!v8) return;
  const api = window.YoYoViewportV8;
  if (!api) return;

  if (!v8.watermark && typeof api.WatermarkOverlay === "function") {
    const wmRoot = document.getElementById("v8-watermark-layer");
    if (wmRoot) {
      try {
        v8.watermark = new api.WatermarkOverlay({
          doc: document,
          containerEl: wmRoot,
          liveClock: true,
        });
      } catch (err) {
        console.warn("[v8] WatermarkOverlay unavailable:", err);
      }
    }
  }

  if (!v8.viewport && typeof api.ViewportPipController === "function") {
    const wrapEl = document.getElementById("canvas-wrap");
    if (wrapEl) {
      try {
        v8.viewport = new api.ViewportPipController({
          doc: document,
          containerEl: wrapEl,
          contentEl: wrapEl,
          size: { width: state.canvasW || 1920, height: state.canvasH || 1080 },
          hooks: {
            onZoomChange: () => {
              const r = document.getElementById("v8-zoom-readout");
              if (r && v8.viewport && typeof v8.viewport.getZoomPct === "function") {
                r.textContent = `${v8.viewport.getZoomPct()}%`;
              }
            },
          },
        });
        bindV8ViewportControls();
      } catch (err) {
        console.warn("[v8] ViewportPipController unavailable:", err);
      }
    }
  }
}

/** Static PiP/Zoom buttons in index.html drive the viewport controller. */
function bindV8ViewportControls() {
  const v8 = state.v8;
  if (!v8 || !v8.viewport || v8._viewportControlsBound) return;
  const vp = v8.viewport;
  const readout = document.getElementById("v8-zoom-readout");
  const syncReadout = () => {
    if (readout && typeof vp.getZoomPct === "function") readout.textContent = `${vp.getZoomPct()}%`;
  };
  document.getElementById("btn-v8-zoom-fit")?.addEventListener("click", () => {
    if (typeof vp.fit === "function") vp.fit();
    syncReadout();
  });
  document.getElementById("btn-v8-zoom-actual")?.addEventListener("click", () => {
    if (typeof vp.actualSize === "function") vp.actualSize();
    else if (typeof vp.setMode === "function") vp.setMode("actual");
    syncReadout();
  });
  document.getElementById("btn-v8-zoom-in")?.addEventListener("click", () => {
    if (typeof vp.zoomIn === "function") vp.zoomIn();
    else if (typeof vp.zoomBy === "function") vp.zoomBy(1.25);
    syncReadout();
  });
  document.getElementById("btn-v8-zoom-out")?.addEventListener("click", () => {
    if (typeof vp.zoomOut === "function") vp.zoomOut();
    else if (typeof vp.zoomBy === "function") vp.zoomBy(0.8);
    syncReadout();
  });
  document.getElementById("btn-v8-pip")?.addEventListener("click", () => {
    if (typeof vp.togglePip === "function") vp.togglePip();
    else if (typeof vp.enterPip === "function") vp.enterPip();
  });
  v8._viewportControlsBound = true;
  syncReadout();
}

function bindV8KeymapStudio() {
  const v8 = state.v8;
  if (!v8 || v8.keymapStudio) return;
  const api = window.YoYoKeymapV8 || window.YoYoKeymapStudioV8;
  const rootEl = document.getElementById("v8-keymap-studio-root");
  if (!api || !rootEl) return;
  try {
    const opts = {
      doc: document,
      containerEl: rootEl,
      stageEl: rootEl,
      roomId: state.roomId || "room",
      hooks: { send: sendV8 },
    };
    if (typeof api.createKeymapStudioV2 === "function") {
      v8.keymapStudio = api.createKeymapStudioV2(opts);
    } else if (typeof api.KeymapStudioV2 === "function") {
      v8.keymapStudio = new api.KeymapStudioV2(opts);
    }
  } catch (err) {
    console.warn("[v8] KeymapStudioV2 unavailable:", err);
  }
}

function createSecurityApiClient() {
  const request = async (path, init) => {
    const reqOpts = init ? Object.assign({}, init) : {};
    reqOpts.headers = authHeaders(reqOpts.headers);
    const res = await fetch(resolveApiUrl(path), reqOpts);
    const contentType = res && res.headers && typeof res.headers.get === "function"
      ? (res.headers.get("content-type") || "")
      : "";
    const isJson = contentType.includes("application/json");
    const text = res && typeof res.text === "function" ? await res.text() : "";
    let data = null;
    if (isJson || text.trim().startsWith("{") || text.trim().startsWith("[")) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (res && res.status === 429) {
      handleAuthError(res, data || {});
    } else if (res && res.status === 401 && data && data.error === "未登录或 token 已过期") {
      handleAuthError(res, data);
    }
    return { ok: Boolean(res && res.ok), status: res ? res.status : 0, data, text, headers: res && res.headers };
  };
  return {
    request,
    get: (path) => request(path, { method: "GET" }),
    post: (path, body) => request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }),
    put: (path, body) => request(path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }),
    isAuthenticated: () => Boolean(state.token),
    onSessionsRevoked: () => {
      forceLogin("已吊销全部会话，请重新登录");
    },
  };
}

function bindV8ProControls() {
  const v8 = state.v8;
  if (!v8 || v8.pro) return;
  const api = window.YoYoProV8 || window.YoYoProControlsV8;
  const rootEl = document.getElementById("v8-pro-controls-root");
  if (!api || !rootEl) return;
  try {
    const opts = {
      doc: document,
      rootEl,
      containerEl: rootEl,
      cursorLayerEl: document.getElementById("v8-cursor-layer"),
      roomId: state.roomId || "room",
      api: createSecurityApiClient(),
      hooks: { send: sendV8 },
    };
    if (typeof api.createProControlsV8 === "function") {
      v8.pro = api.createProControlsV8(opts);
    } else if (typeof api.ProControlsV8 === "function") {
      v8.pro = new api.ProControlsV8(opts);
    }
    if (state.e2ee && state.e2ee.ready) updateE2eeSecurityUi();
  } catch (err) {
    console.warn("[v8] ProControlsV8 unavailable:", err);
  }
}

function bindV8PluginInspector() {
  const v8 = state.v8;
  if (!v8 || v8.pluginInspector) return;
  const api = window.YoYoProV8 || window.YoYoProControlsV8;
  const Ctor = window.PluginInspectorUI || (api && api.PluginInspectorUI);
  const rootEl = document.getElementById("v8-plugin-inspector-root");
  if (typeof Ctor !== "function" || !rootEl) return;
  try {
    v8.pluginInspector = new Ctor({
      doc: document,
      containerEl: rootEl,
      roomId: state.roomId || "",
      send: sendV8,
    });
  } catch (err) {
    console.warn("[v8] PluginInspectorUI unavailable:", err);
  }
}

function v8AllBound() {
  const v8 = state.v8;
  if (!v8) return false;
  return Boolean(
    v8.fileManager && v8.terminalMux && v8.fleetWall && v8.remoteAppDock &&
      v8.guestAssist && v8.watermark && v8.viewport && v8.keymapStudio && v8.pro && v8.pluginInspector,
  );
}

/**
 * Idempotent v8 binder. Safe to call repeatedly: each studio constructs at
 * most once, and absent globals (module still loading, or happy-dom where
 * module scripts never execute) are skipped silently.
 */
function bindV8Features() {
  if (!state.v8) {
    state.v8 = {
      bridge: null,
      fileManager: null,
      terminalMux: null,
      fleetWall: null,
      remoteAppDock: null,
      guestAssist: null,
      watermark: null,
      viewport: null,
      keymapStudio: null,
      pro: null,
      pluginInspector: null,
      _viewportControlsBound: false,
    };
  }
  bindV8Bridge();
  bindV8FileManager();
  bindV8TerminalMux();
  bindV8FleetWall();
  bindV8RemoteAppDock();
  bindV8GuestAssist();
  bindV8WatermarkAndViewport();
  bindV8KeymapStudio();
  bindV8ProControls();
  bindV8PluginInspector();
  sendV8RoomId();
  // Bounded catch-up poll for ES-module globals that land after app.js.
  if (!v8AllBound() && !state.v8._pollTimer) {
    let attempts = 0;
    const poll = () => {
      attempts += 1;
      bindV8Features();
      if (v8AllBound() || attempts >= 20) {
        state.v8._pollTimer = null;
        return;
      }
      state.v8._pollTimer = setTimeout(poll, 250);
    };
    state.v8._pollTimer = setTimeout(poll, 250);
  }
}
// ---------------------------------------------------------------------------
// v9 WebCodecs HW decode + WebRTC P2P + Media/P2P HUD wiring (Wave 2C)
// ---------------------------------------------------------------------------
//
// Loading contract (see index.html): v9-webcodecs.js / v9-webrtc-client.js /
// v9-media-p2p-ui.js are classic UMD scripts loaded with `defer`, so their
// globals (window.YoYoWebCodecsV9 / YoYoWebRtcV9 / YoYoMediaP2pV9) land
// AFTER this classic app.js has executed. bindV9Features() therefore runs
// immediately (captures whatever is already present), again on
// DOMContentLoaded, and on a short bounded poll until every global has
// appeared. Each piece constructs at most once per session; absent
// globals/DOM degrade silently so the WS-relay + decoder.js paths (v1-v8)
// keep working untouched.

/** Outbound bridge for v9 pieces: stamp v/roomId when absent, then WS. */
function sendV9(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.v == null) msg.v = 1;
  if (state.roomId && msg.roomId == null) msg.roomId = state.roomId;
  send(msg);
}

/** Binary/string relay sender for the WebRTC client's hot-failover standby. */
function sendV9Relay(data) {
  try {
    if (!state.ws) return false;
    const OPEN = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    if (state.ws.readyState !== OPEN) return false;
    if (typeof data === "string") state.ws.send(data);
    else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return sendBinaryOrdered(data);
    else state.ws.send(JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

function ensureV9State() {
  if (!state.v9) {
    state.v9 = {
      webcodecs: null,
      webrtc: null,
      hud: null,
      pipeline: null,
      lastWebCodecsStats: null,
      _pollTimer: null,
      _webrtcStartedRoom: null,
      _webcodecsCodec: null,
    };
  }
  return state.v9;
}

/** Keep WebRTC client + HUD roomIds aligned with the active session room. */
function sendV9RoomId() {
  const v9 = state.v9;
  if (!v9 || !state.roomId) return;
  try {
    if (v9.webrtc) {
      if (typeof v9.webrtc.setRoomId === "function") v9.webrtc.setRoomId(state.roomId);
      else v9.webrtc.roomId = state.roomId;
    }
  } catch {}
  try {
    if (state.v9.hud) state.v9.hud.roomId = state.roomId;
  } catch {}
}

/** Compact P2P path badge (#v9-p2p-pill) in the session HUD bar. */
function updateV9Pill(msg) {
  try {
    const pill = document.getElementById("v9-p2p-pill");
    if (!pill) return;
    const v9 = state.v9 || {};
    let path =
      (msg && (msg.activePath || msg.toPath)) ||
      (v9.webrtc && v9.webrtc.activePath) ||
      (v9.hud && v9.hud.activePath) ||
      "ws_relay";
    if (msg && msg.transport === "p2p" && !msg.activePath) path = "p2p_direct";
    else if (msg && msg.transport === "relay" && !msg.activePath) path = "ws_relay";
    const api = window.YoYoMediaP2pV9;
    const label =
      api && typeof api.pathLabelFor === "function" ? api.pathLabelFor(path) : String(path);
    const tone =
      api && typeof api.pathToneFor === "function"
        ? api.pathToneFor(path)
        : path === "ws_relay"
          ? "warn"
          : "ok";
    pill.textContent = label;
    pill.setAttribute("data-active-path", path);
    pill.setAttribute("data-path-tone", tone);
    pill.className = `v9-pill is-${tone}`;
    if (msg && typeof msg.rttMs === "number") {
      pill.title = `${label} · RTT ${Math.round(msg.rttMs)} ms`;
    }
  } catch {}
}

/**
 * WebCodecs hardware decode pipeline on the session canvas. PLI requests
 * (onNeedKeyframe: seq-gap / awaiting-keyframe / decode-error) go back to
 * the agent as `media.pli` over the control socket.
 */
function bindV9WebCodecs() {
  const v9 = state.v9;
  if (!v9 || v9.webcodecs) return;
  const api = window.YoYoWebCodecsV9;
  const Ctor = api && api.WebCodecsPipeline;
  if (typeof Ctor !== "function") return;
  try {
    const pipeline = new Ctor({
      canvas: els.canvas || document.getElementById("remote-canvas"),
      onNeedKeyframe: (reason, info) => {
        sendV9({
          type: "media.pli",
          reason: typeof reason === "string" && reason ? reason : "need-keyframe",
          seq: info && typeof info.seq === "number" ? info.seq : undefined,
          codec: info && typeof info.codec === "string" ? info.codec : undefined,
        });
      },
      onFrame: (stats) => {
        try {
          v9.lastWebCodecsStats = stats;
          // v10 telemetry: decoded video frame dims from the HW pipeline.
          if (stats && stats.width && stats.height) {
            syncV10Telemetry({ lastFrameWidth: stats.width, lastFrameHeight: stats.height });
          }
          if (typeof stats.decodedFrames === "number") {
            syncV10Telemetry({ decodedVideoFrames: stats.decodedFrames });
          }
          relayFrameToPopouts({ codec: stats && typeof stats.codec === "string" ? stats.codec : undefined });
        } catch {}
      },
      onError: (err, stage) => {
        console.warn(`[v9] WebCodecs ${stage || "decode"} failed:`, err);
      },
      onStatus: () => {},
      // v10: when the WebGL2 renderer is enabled, hand each decoded
      // VideoFrame to it BEFORE the pipeline closes it (zero-copy path).
      // Return false when inactive/unavailable so WebCodecsPipeline falls
      // back to Canvas2D drawImage on #remote-canvas.
      onGlFrame: (frame) => {
        const v10 = state.v10;
        const r = v10 && v10.renderer;
        if (r && v10.rendererActive && r.backend === "webgl2" && typeof r.renderVideoFrame === "function") {
          const fw = (frame && (frame.displayWidth || frame.codedWidth || frame.width)) || 0;
          const fh = (frame && (frame.displayHeight || frame.codedHeight || frame.height)) || 0;
          if (fw > 0 && fh > 0) syncV10WebGl2CanvasSize(fw, fh);
          return r.renderVideoFrame(frame);
        }
        return false;
      },
    });
    // Brief-facing alias: the pipeline's feed method is decode(frame).
    if (pipeline && typeof pipeline.decodeFrame !== "function" && typeof pipeline.decode === "function") {
      pipeline.decodeFrame = (frame) => pipeline.decode(frame);
    }
    v9.webcodecs = pipeline;
  } catch (err) {
    console.warn("[v9] WebCodecsPipeline unavailable:", err);
  }
}

/**
 * Probe browser WebCodecs decoder support on room join and send
 * `media.codec.offer` automatically when at least one codec is supported.
 * Omitted when WebCodecs is unavailable or reports no supported codecs so
 * the agent keeps its default / tile fallback intact.
 */
function negotiateV9WebCodecs(roomId) {
  const api = window.YoYoWebCodecsV9;
  if (
    !roomId ||
    !api ||
    typeof api.probeWebCodecsSupport !== "function" ||
    typeof api.codecOfferFromReport !== "function"
  ) {
    return;
  }
  Promise.resolve()
    .then(() => api.probeWebCodecsSupport())
    .then((report) => {
      if (!report || state.roomId !== roomId) return;
      if (state.v9) state.v9.webcodecsReport = report;
      const offer = api.codecOfferFromReport(report, roomId);
      if (offer && Array.isArray(offer.codecs) && offer.codecs.length > 0) {
        send(offer);
      }
    })
    .catch(() => {
      /* WebCodecs probe is best-effort; agent keeps default/tile fallback */
    });
}

/** Codec family ("h264" | "h265" | "av1") for a decoder.js codec frame. */
function v9CodecNameFromInfo(info) {
  if (!info) return null;
  if (info.type === 4) return "h264";
  if (info.type === 9) return "h265";
  if (info.type === 10) return "av1";
  const raw = String(info.codec || "").toLowerCase();
  if (raw.includes("av1")) return "av1";
  if (raw.includes("265") || raw.includes("hvc") || raw.includes("hev")) return "h265";
  if (raw.includes("264") || raw.includes("avc")) return "h264";
  return null;
}

/**
 * Derive the active WebCodecs color/codec profile and cache key from
 * the current codec family + negotiated v11 `media.color.config` state.
 */
function v9ActiveColorProfile(codecName, overrideCfg) {
  const v11 = state.v11 || null;
  const colorCfg = overrideCfg || (v11 && v11.lastColorConfig) || null;
  const rawChroma =
    (colorCfg && (colorCfg.chromaSampling || colorCfg.chroma)) ||
    (v11 && v11.chromaSampling) ||
    "420";
  const chromaStr = String(rawChroma).replace(/:/g, "").trim();
  const chromaSampling = chromaStr === "444" ? "444" : chromaStr === "422" ? "422" : "420";
  const hdrMode =
    overrideCfg
      ? hdrModeFromColorConfig(overrideCfg)
      : v11 && typeof v11.hdrMode === "number"
        ? v11.hdrMode
        : hdrModeFromColorConfig(colorCfg);
  const transfer = hdrMode === 2 ? "hlg" : hdrMode === 1 ? "pq_hdr10" : "sdr";
  let bitDepthMinus8 = 0;
  if (colorCfg && typeof colorCfg.bitDepthMinus8 === "number" && isFinite(colorCfg.bitDepthMinus8)) {
    bitDepthMinus8 = Math.max(0, Math.floor(colorCfg.bitDepthMinus8));
  } else if (v11 && typeof v11.bitDepthMinus8 === "number" && isFinite(v11.bitDepthMinus8)) {
    bitDepthMinus8 = Math.max(0, Math.floor(v11.bitDepthMinus8));
  } else if (hdrMode !== 0 && (codecName === "h265" || codecName === "av1")) {
    bitDepthMinus8 = 2;
  }
  const rawPrimaries =
    (colorCfg && (colorCfg.colorPrimaries || colorCfg.colorEncoding || colorCfg.primaries)) || "";
  const colorPrimaries =
    String(rawPrimaries).toLowerCase().indexOf("bt2020") === 0 || hdrMode !== 0 ? "bt2020" : "bt709";
  const fullRange = Boolean(colorCfg && colorCfg.fullRange === true);
  const bitDepth = 8 + bitDepthMinus8;
  const key = `${codecName || ""}|${bitDepth}|${chromaSampling}|${transfer}|${colorPrimaries}|${fullRange ? "full" : "limited"}`;
  return {
    codec: codecName || null,
    bitDepthMinus8,
    bitDepth,
    chromaSampling,
    hdrMode,
    transfer,
    colorPrimaries,
    fullRange,
    key,
  };
}

/**
 * Feed one decoder.js onVideoCodecFrame access unit (FrameTypes 4/9/10)
 * into the WebCodecs HW pipeline. Reconfigures the decoder when a keyframe
 * arrives for a new codec, bit depth, chroma sampling, or HDR transfer;
 * silently no-ops until bound.
 */
function routeVideoCodecFrameToV9(info) {
  try {
    if (!state.v9 || !state.v9.webcodecs || !info) return false;
    const webcodecs = state.v9.webcodecs;
    if (webcodecs.available === false) return false;
    const name = v9CodecNameFromInfo(info);
    const type =
      info.type === 4 || info.type === 9 || info.type === 10
        ? info.type
        : name === "h264"
          ? 4
          : name === "h265"
            ? 9
            : name === "av1"
              ? 10
              : undefined;
    const frame = {
      type,
      codec: name || undefined,
      seq: typeof info.seq === "number" ? info.seq : undefined,
      width: info.width || 0,
      height: info.height || 0,
      keyframe: info.keyframe === true,
      payload: info.payload,
    };
    const profile = name ? v9ActiveColorProfile(name) : null;
    if (
      frame.keyframe &&
      name &&
      profile &&
      typeof webcodecs.configure === "function" &&
      state.v9._webcodecsCodec !== profile.key
    ) {
      const api = typeof window !== "undefined" ? window.YoYoWebCodecsV9 : null;
      const codecString =
        api && typeof api.resolveCodecStringForProfile === "function"
          ? api.resolveCodecStringForProfile({
              codec: name,
              bitDepthMinus8: profile.bitDepthMinus8,
              chromaSampling: profile.chromaSampling,
              hdr: profile.hdrMode !== 0,
            })
          : undefined;
      const colorSpace =
        api && typeof api.colorSpaceForHdrConfig === "function"
          ? api.colorSpaceForHdrConfig({
              enabled: profile.hdrMode !== 0,
              transfer: profile.transfer,
              colorPrimaries: profile.colorPrimaries,
              fullRange: profile.fullRange,
            })
          : undefined;
      try {
        webcodecs.configure({
          codec: name,
          codecString,
          bitDepthMinus8: profile.bitDepthMinus8,
          chromaSampling: profile.chromaSampling,
          hdr: profile.hdrMode !== 0,
          colorSpace,
          width: frame.width,
          height: frame.height,
        });
      } catch {}
      state.v9._webcodecsCodec = profile.key;
    }
    if (typeof webcodecs.decodeFrame === "function") webcodecs.decodeFrame(frame);
    else if (typeof webcodecs.decode === "function") webcodecs.decode(frame);
    else return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Dual-DataChannel WebRTC P2P client. Signaling (rtc.offer/answer/
 * candidate/state/stats/failover) rides the WS control socket through
 * sendV9; when P2P dies the client hot-fails-over to the always-warm WS
 * relay standby (make-before-break, wsRelaySend below). Media-plane
 * frames arriving over the P2P data channel reuse the normal frame path.
 */
/** The single shared P2P client (v9 and v10 paths adopt the same instance). */
function getP2pClient() {
  return (state.v10 && state.v10.webrtc) || (state.v9 && state.v9.webrtc) || null;
}

/** True iff `client` already holds a live PC for `roomId` (any non-terminal
 *  state). A live client must never be torn down and re-offered: that was
 *  the triple-offer churn (v9 start + v10 startOffer + poll retries in
 *  ~230ms, three ICE ufrags, answers landing on wrong-generation PCs). */
function p2pLiveForRoom(client, roomId) {
  if (!client || !roomId) return false;
  const pc = client.pc || client._pc || null;
  if (!pc) return false;
  let room = client._pcRoomId || client.roomId || "";
  if (!room && typeof client._room === "function") {
    try { room = client._room() || ""; } catch {}
  }
  if (room && room !== roomId) return false;
  const st = client.state || "";
  return !(st === "failed" || st === "disconnected" || st === "closed" || st === "idle" || st === "relay_fallback");
}

/**
 * Single-owner P2P startup: exactly ONE offer per room join.
 * Both legacy entry points (bindV9WebRtc/startV9WebRtc and
 * startV10AutoP2p) funnel here. The first caller claims the room
 * (`_p2pStartingRoom`), fetches+applies the server ICE config, then
 * calls client.start(room) once — the client itself is also idempotent
 * per room+PC generation (v9-webrtc-client.js). Later callers for the
 * same room are no-ops while the claim lives; the claim is released
 * only when the session ends, so an ICE failure mid-session can never
 * trigger a restart loop — the client hot-fails-over to the WS relay
 * and the session (state.roomId + control WS) stays up.
 */
async function startP2pOnce(reason) {
  const room = state.roomId;
  if (!room || !isActiveController()) return false;
  let client = getP2pClient();
  if (!client) {
    if (typeof RTCPeerConnection !== "function") return false;
    try { bindV9WebRtc(); } catch {}
    client = getP2pClient();
    if (!client && typeof getOrCreateV10WebRtcClient === "function") {
      try { client = getOrCreateV10WebRtcClient(); } catch {}
    }
    if (!client) return false;
  }
  try { ensureV9State(); } catch {}
  try { ensureV10State(); } catch {}
  if (state.v9 && !state.v9.webrtc) state.v9.webrtc = client;
  if (state.v10 && !state.v10.webrtc) state.v10.webrtc = client;
  // Live telemetry even when start() is a no-op below (adopted client).
  try { chainV10Telemetry(client); } catch {}
  try { syncV10Telemetry({}); } catch {}
  const markStarted = () => {
    state._p2pStartedRoom = room;
    if (state.v9) state.v9._webrtcStartedRoom = room;
    if (state.v10) state.v10._autoP2pStartedRoom = room;
  };
  if (p2pLiveForRoom(client, room)) {
    markStarted();
    try { syncV10Telemetry({}); } catch {}
    return true;
  }
  if (state._p2pStartedRoom === room || state._p2pStartingRoom === room) {
    // Already claimed for this room. Even if the PC has since failed,
    // do NOT restart here: the WS relay carries the session (no offer
    // churn, no WS close, state.roomId untouched).
    try { syncV10Telemetry({}); } catch {}
    return true;
  }
  state._p2pStartingRoom = room;
  try {
    try {
      await Promise.race([
        fetchV10IceConfig(room, client),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch {}
    if (state.roomId !== room) return false;
    if (p2pLiveForRoom(client, room)) {
      markStarted();
      return true;
    }
    if (typeof client.start === "function") client.start(room);
    else if (typeof client.startOffer === "function") client.startOffer(room);
    else return false;
    markStarted();
    try { syncV10Telemetry({ webrtcState: client.state || "gathering" }); } catch {}
    return true;
  } catch (err) {
    console.warn("[v10] auto P2P start failed:", err);
    return false;
  } finally {
    if (state._p2pStartingRoom === room) state._p2pStartingRoom = null;
  }
}

function bindV9WebRtc() {
  const v9 = state.v9;
  if (!v9 || v9.webrtc) return;
  // Adopt the v10-created client instead of constructing a second one:
  // two clients for one room is what produced competing offers.
  if (state.v10 && state.v10.webrtc) {
    v9.webrtc = state.v10.webrtc;
    try { chainV10Telemetry(v9.webrtc); } catch {}
    startV9WebRtc();
    return;
  }
  const api = window.YoYoWebRtcV9;
  const Ctor = api && api.WebRtcP2pClient;
  if (typeof Ctor !== "function") return;
  try {
    v9.webrtc = new Ctor({
      getSocket: () => state.ws,
      getRoomId: () => state.roomId || "",
      roomId: state.roomId || "",
      enableTurnStandby: true,
      sendSignal: (msg) => {
        sendV9(msg);
        return true;
      },
      wsRelaySend: (data) => sendV9Relay(data),
      onBadge: (badge) => updateV9Pill(badge),
      onState: (msg) => updateV9Pill(msg),
      onStats: (msg) => updateV9Pill(msg),
      onFailover: (msg) => {
        updateV9Pill(msg);
        // ICE failure ONLY flips media to the WS relay. This handler must
        // never end the session, close the control WS, or clear
        // state.roomId — the session stays live on the relay.
        // Hot-failover fallback: when the client reports a failover onto
        // the WS relay, keep the warm standby pinned there; when it
        // reports recovery onto P2P, mirror the new active path.
        try {
          const client = state.v9 && state.v9.webrtc;
          const to = msg && (msg.toPath || msg.activePath);
          if (client && to === "ws_relay" && typeof client.failoverToWsRelay === "function") {
            client.failoverToWsRelay((msg && msg.reason) || "hot-failover");
          }
        } catch {}
      },
      onMedia: (data) => {
        try {
          handleFrame(data);
        } catch {}
      },
      onControl: (data) => {
        try {
          const msg = typeof data === "string" ? JSON.parse(data) : data;
          if (msg && typeof msg.type === "string") handleControl(msg);
        } catch {}
      },
      onMessage: () => {},
    });
    // v10 telemetry rides this client too (chained, never replaced).
    try { chainV10Telemetry(v9.webrtc); } catch {}
    startV9WebRtc();
  } catch (err) {
    console.warn("[v9] WebRtcP2pClient unavailable:", err);
  }
}

/** Start (once per room) the P2P offerer for the active session.
 *  Delegates to the single-owner starter shared with the v10 auto-P2P
 *  path: whichever path fires first claims the room and starts the
 *  shared client exactly once; every later call for the same room is
 *  a no-op (live client or existing claim), so v9+v10 can never emit
 *  competing offers for one room join. */
function startV9WebRtc() {
  const v9 = state.v9;
  if (!v9 || !v9.webrtc || !state.roomId || !isActiveController()) return;
  if (v9._webrtcStartedRoom === state.roomId) return;
  if (state._p2pStartedRoom === state.roomId || state._p2pStartingRoom === state.roomId) {
    v9._webrtcStartedRoom = state.roomId;
    return;
  }
  try {
    const started = startP2pOnce("v9");
    if (started && typeof started.catch === "function") {
      started.catch((err) => console.warn("[v9] WebRtcP2pClient start failed:", err));
    }
  } catch (err) {
    console.warn("[v9] WebRtcP2pClient start failed:", err);
  }
}

/** Pro telemetry HUD (P2P path / HW encoders / G2G waterfall / host health). */
function bindV9Hud() {
  const v9 = state.v9;
  if (!v9 || v9.hud) return;
  const api = window.YoYoMediaP2pV9;
  const Ctor = api && api.MediaP2pHudV9;
  const rootEl = document.getElementById("v9-media-p2p-root");
  if (typeof Ctor !== "function" || !rootEl) return;
  try {
    v9.hud = new Ctor({
      doc: document,
      containerEl: rootEl,
      roomId: state.roomId || "",
      send: sendV9,
    });
    updateV9Pill(null);
  } catch (err) {
    console.warn("[v9] MediaP2pHudV9 unavailable:", err);
  }
}

/**
 * Dispatch one inbound v9 control message: rtc.* signaling into the
 * WebRTC client, telemetry into the HUD (plus HDR/pipeline side-effects
 * on the WebCodecs pipeline), and every path into the HUD pill badge.
 * Returns true when either consumer handled the message.
 */
function routeV9Message(msg) {
  if (!msg || typeof msg.type !== "string") return false;
  const v9 = state.v9;
  if (!v9 || (!v9.webrtc && !v9.hud)) return false;
  let handled = false;
  try {
    if (v9.webrtc && typeof v9.webrtc.handleSignal === "function" && msg.type.startsWith("rtc.")) {
      handled = v9.webrtc.handleSignal(msg) || handled;
    }
  } catch (err) {
    console.warn("[v9] WebRTC signaling failed:", err);
  }
  // v10: legacy rtc.ice (+ rtc.answer/candidate) also route to v10 client.
  try {
    if ((msg.type === "rtc.ice" || msg.type === "rtc.answer" || msg.type === "rtc.candidate") &&
        routeV10RtcSignal(msg)) {
      handled = true;
    }
  } catch {}
  try {
    if (v9.hud && typeof v9.hud.handleMessage === "function") {
      handled = v9.hud.handleMessage(msg) || handled;
    }
  } catch (err) {
    console.warn("[v9] HUD update failed:", err);
  }
  try {
    if (msg.type === "media.pipeline.switch") {
      v9.pipeline = msg;
      // Force a WebCodecs reconfigure on the next keyframe of the new codec.
      v9._webcodecsCodec = null;
    }
    if (msg.type === "media.hdr.config") {
      if (v9.webcodecs) {
        const wc = v9.webcodecs;
        if (typeof wc.applyHdrConfig === "function") wc.applyHdrConfig(msg);
        else if (typeof wc.setHdrConfig === "function") wc.setHdrConfig(msg);
      }
      v9._webcodecsCodec = null;
      enableV10WebGl2Renderer({ hdrMode: hdrModeFromColorConfig(msg) });
    }
  } catch {}
  updateV9Pill(msg);
  return handled;
}

function v9AllBound() {
  const v9 = state.v9;
  return Boolean(v9 && v9.webcodecs && v9.webrtc && v9.hud);
}

/**
 * Idempotent v9 binder. Safe to call repeatedly: each piece constructs at
 * most once, and absent globals (deferred scripts still loading, or
 * happy-dom where deferred scripts never execute) are skipped silently.
 */
function bindV9Features() {
  ensureV9State();
  bindV9WebCodecs();
  bindV9WebRtc();
  bindV9Hud();
  sendV9RoomId();
  startV9WebRtc();
  updateV9Pill(null);
  // Bounded catch-up poll for deferred globals that land after app.js.
  if (!v9AllBound() && !state.v9._pollTimer) {
    let attempts = 0;
    const poll = () => {
      attempts += 1;
      bindV9Features();
      if (v9AllBound() || attempts >= 20) {
        state.v9._pollTimer = null;
        return;
      }
      state.v9._pollTimer = setTimeout(poll, 250);
    };
    state.v9._pollTimer = setTimeout(poll, 250);
  }
}

// ---------------------------------------------------------------------------
// v10 Opus audio/mic + WebGL2 HDR renderer + mobile gamepad/touch/gyro
// + auto real-UDP WebRTC P2P (window.__yoyoV10 live telemetry)
// ---------------------------------------------------------------------------
//
// Loading contract (see index.html): v10-audio-opus.js /
// v10-webgl2-renderer.js / v10-mobile-gamepad.js are classic UMD scripts
// loaded BEFORE app.js, so their globals (window.YoYoAudioOpusV10 /
// YoYoWebGl2V10 / YoYoMobileGamepadV10) are normally present already;
// bindV10Features() still runs lazily + on DOMContentLoaded + bounded
// poll so happy-dom (which never fetches scripts) degrades silently.
// Every piece is null-checked: absent WebCodecs/AudioContext/gamepads
// simply leave the v1-v9 WS-relay + decoder.js paths untouched.

function ensureV10State() {
  if (!state.v10) {
    state.v10 = {
      audioPlayer: null,
      micCapture: null,
      renderer: null,
      rendererCanvas: null,
      gamepad: null,
      touch: null,
      gyro: null,
      mobileEngine: null,
      webrtc: null,
      _pollTimer: null,
      _autoP2pStartedRoom: null,
      _autoP2pStartingRoom: null,
      _webrtcState: "new",
      _lastCodec: "RGBA",
    };
  }
  return state.v10;
}

function isV10ControlMessage(msg) {
  if (!msg || typeof msg.type !== "string") return false;
  const t = msg.type;
  return (
    t === "input" || t.startsWith("input.") ||
    t === "mouse.wheel" || t === "gamepad.state" || t === "gyro.aim" ||
    t === "zoom" || t === "shortcut" || t === "gesture"
  );
}

function ensureYoyoV10Telemetry() {
  try {
    const w = typeof window !== "undefined" ? window : globalThis;
    if (!w.__yoyoV10 || typeof w.__yoyoV10 !== "object") {
      w.__yoyoV10 = {
        webrtcState: "new",
        mediaChannelOpen: false,
        ctrlChannelOpen: false,
        p2pFramesReceived: 0,
        wsFramesReceived: 0,
        decodedVideoFrames: 0,
        decodedAudioFrames: 0,
        lastFrameWidth: 0,
        lastFrameHeight: 0,
        lastCodec: "RGBA",
        rendererBackend: "canvas2d",
        activeTransport: "ws_relay",
      };
    }
    return w.__yoyoV10;
  } catch {
    return null;
  }
}

function syncV10Telemetry(patch) {
  try {
    const t = ensureYoyoV10Telemetry();
    if (!t) return;
    if (patch && typeof patch === "object") {
      for (const k of Object.keys(patch)) t[k] = patch[k];
    }
    const v10 = state.v10 || {};
    const client = v10.webrtc || (state.v9 && state.v9.webrtc) || null;
    const mediaCh = client && (client.mediaChannel || (client.dataChannels && client.dataChannels.media));
    const ctrlCh = client && (client.ctrlChannel || (client.dataChannels && client.dataChannels.ctrl));
    t.webrtcState = (client && client.state) || v10._webrtcState || "new";
    t.mediaChannelOpen = Boolean(mediaCh && mediaCh.readyState === "open");
    t.ctrlChannelOpen = Boolean(ctrlCh && ctrlCh.readyState === "open");
    if (client && typeof client.activePath === "string") t.activeTransport = client.activePath;
    else if (state.v9 && state.v9.webrtc && typeof state.v9.webrtc.activePath === "string") t.activeTransport = state.v9.webrtc.activePath;
    if (v10.audioPlayer && typeof v10.audioPlayer.getStats === "function") {
      try {
        const s = v10.audioPlayer.getStats();
        const decoded = s && (s.decodedFrames ?? s.scheduledFrames ?? s.framesDecoded);
        if (typeof decoded === "number") t.decodedAudioFrames = decoded;
      } catch {}
    }
    if (v10.renderer && typeof v10.renderer.getStats === "function") {
      try {
        const rs = v10.renderer.getStats();
        if (rs && typeof rs.backend === "string") t.rendererBackend = rs.backend;
        if (rs && typeof rs.framesRendered === "number") t.decodedVideoFrames = Math.max(t.decodedVideoFrames || 0, rs.framesRendered);
      } catch {}
    }
    if (typeof state.canvasW === "number" && state.canvasW > 0) t.lastFrameWidth = state.canvasW;
    if (typeof state.canvasH === "number" && state.canvasH > 0) t.lastFrameHeight = state.canvasH;
    if (typeof state.lastCodec === "string" && state.lastCodec) t.lastCodec = state.lastCodec;
    else if (typeof v10._lastCodec === "string" && v10._lastCodec) t.lastCodec = v10._lastCodec;
  } catch {}
}

function noteV10Frame(source, codecLabel) {
  try {
    const t = ensureYoyoV10Telemetry();
    if (!t) return;
    if (source === "p2p") t.p2pFramesReceived = (t.p2pFramesReceived || 0) + 1;
    else t.wsFramesReceived = (t.wsFramesReceived || 0) + 1;
    t.decodedVideoFrames = (t.decodedVideoFrames || 0) + 1;
    if (codecLabel) {
      t.lastCodec = codecLabel;
      if (state.v10) state.v10._lastCodec = codecLabel;
    }
    if (state.canvasW > 0) t.lastFrameWidth = state.canvasW;
    if (state.canvasH > 0) t.lastFrameHeight = state.canvasH;
    t.activeTransport = source === "p2p" ? t.activeTransport : "ws_relay";
  } catch {}
}

function bumpV10AudioTelemetry() {
  try {
    const t = ensureYoyoV10Telemetry();
    if (t) t.decodedAudioFrames = (t.decodedAudioFrames || 0) + 1;
  } catch {}
}

/** Inbound AUDIO_OPUS (5) frames: real Opus decode when bound. */
function routeAudioOpusToV10(frame) {
  try {
    bumpV10AudioTelemetry();
    const v10 = state.v10;
    if (v10 && v10.audioPlayer) {
      v10.audioPlayer.play(frame);
      return true;
    }
    if (state.decoder && typeof state.decoder._ensureOpusPlayer === "function") {
      const p = state.decoder._ensureOpusPlayer();
      if (p) { p.play(frame); return true; }
    }
  } catch {}
  return false;
}

/** Mic toggle -> OpusMicCaptureV10 (AUDIO_MIC_OPUS (13) uplink frames). */
function toggleV10MicCapture(on) {
  try {
    const v10 = ensureV10State();
    const mic = v10.micCapture;
    if (!mic) return false;
    if (on) {
      const p = mic.start && mic.start();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } else if (typeof mic.stop === "function") {
      mic.stop();
    }
    return true;
  } catch {
    return false;
  }
}

function bindV10Audio() {
  const v10 = state.v10;
  if (!v10 || v10.audioPlayer) return;
  const api = typeof window !== "undefined" ? window.YoYoAudioOpusV10 : null;
  const PlayerCtor = api && api.OpusAudioPlayerV10;
  if (typeof PlayerCtor !== "function") return;
  try {
    v10.audioPlayer = new PlayerCtor({
      roomId: state.roomId || "",
      onError: () => {},
      onDecoded: () => bumpV10AudioTelemetry(),
    });
    try { v10.audioPlayer.init && v10.audioPlayer.init().catch(() => {}); } catch {}
  } catch (err) {
    console.warn("[v10] OpusAudioPlayerV10 unavailable:", err);
    v10.audioPlayer = null;
  }
  const MicCtor = api && api.OpusMicCaptureV10;
  if (typeof MicCtor === "function" && !v10.micCapture) {
    try {
      v10.micCapture = new MicCtor({
        roomId: state.roomId || "",
        onMicFrame: (frame) => sendV10MicFrame(frame),
        onError: () => {},
      });
    } catch (err) {
      console.warn("[v10] OpusMicCaptureV10 unavailable:", err);
      v10.micCapture = null;
    }
  }
}

/** AUDIO_MIC_OPUS uplink: prefer yoyo-media, else WS binary (never JSON). */
function sendV10MicFrame(frame) {
  try {
    const u8 = frame instanceof Uint8Array ? frame : new Uint8Array(frame.buffer || frame);
    sendBinaryOrdered(u8, { preferWebRtc: true });
  } catch {}
}

/** Keep #v10-webgl2-canvas backing dimensions and GL viewport synced with #remote-canvas. */
function syncV10WebGl2CanvasSize(width, height) {
  try {
    const v10 = state.v10;
    const mainCanvas = els.canvas || (typeof document !== "undefined" ? document.getElementById("remote-canvas") : null);
    const w = width > 0 ? Math.floor(width) : (mainCanvas && mainCanvas.width) || state.canvasW || 1280;
    const h = height > 0 ? Math.floor(height) : (mainCanvas && mainCanvas.height) || state.canvasH || 720;
    if (mainCanvas && width > 0 && height > 0) {
      if (mainCanvas.width !== w) mainCanvas.width = w;
      if (mainCanvas.height !== h) mainCanvas.height = h;
      state.canvasW = w;
      state.canvasH = h;
    }
    if (v10 && v10.rendererCanvas) {
      if (v10.rendererCanvas.width !== w || v10.rendererCanvas.height !== h) {
        if (v10.renderer && typeof v10.renderer.resize === "function") {
          v10.renderer.resize(w, h);
        } else {
          v10.rendererCanvas.width = w;
          v10.rendererCanvas.height = h;
        }
      }
    }
  } catch {}
}

function setRemoteCanvasWebGl2Hidden(hidden) {
  try {
    const mainCanvas = els.canvas || (typeof document !== "undefined" ? document.getElementById("remote-canvas") : null);
    if (!mainCanvas) return;
    if (mainCanvas.classList) {
      if (hidden) mainCanvas.classList.add("v10-webgl2-hidden");
      else mainCanvas.classList.remove("v10-webgl2-hidden");
    }
    if (mainCanvas.style) {
      mainCanvas.style.opacity = hidden ? "0" : "";
    }
  } catch {}
}

/**
 * WebGL2 renderer on a DEDICATED overlay canvas (created lazily, hidden
 * until enableV10WebGl2Renderer()). The main #remote-canvas stays
 * 2D-compatible (getContext('2d') + getImageData keep working headless
 * and in happy-dom) and remains the primary pointer event target; enabling
 * WebGL2 overlays #v10-webgl2-canvas with pointer-events: none and hides
 * #remote-canvas visually via opacity: 0.
 */
function bindV10WebGl2() {
  const v10 = state.v10;
  if (!v10 || v10.renderer) return;
  const api = typeof window !== "undefined" ? window.YoYoWebGl2V10 : null;
  const Ctor = api && api.WebGl2VideoRenderer;
  if (typeof Ctor !== "function") return;
  try {
    const mainCanvas = els.canvas || (typeof document !== "undefined" ? document.getElementById("remote-canvas") : null);
    let canvas = document.getElementById("v10-webgl2-canvas");
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.id = "v10-webgl2-canvas";
      canvas.width = (mainCanvas && mainCanvas.width) || 1280;
      canvas.height = (mainCanvas && mainCanvas.height) || 720;
      canvas.style.display = "none";
      canvas.style.pointerEvents = "none";
      if (mainCanvas && mainCanvas.parentNode) mainCanvas.parentNode.insertBefore(canvas, mainCanvas.nextSibling);
    } else if (canvas.style) {
      canvas.style.pointerEvents = "none";
    }
    v10.rendererCanvas = canvas;
    v10.renderer = new Ctor(canvas, {
      rotation: state.rotationDeg || 0,
      sharpness: 0.5,
      hdrMode: 0,
    });
    syncV10Telemetry({ rendererBackend: v10.renderer.backend || "none" });
  } catch (err) {
    console.warn("[v10] WebGl2VideoRenderer unavailable:", err);
    v10.renderer = null;
  }
}

/** Map a media.color.config or media.hdr.config payload to WebGl2VideoRenderer hdrMode (0=SDR, 1=HDR10/PQ, 2=HLG). */
function hdrModeFromColorConfig(msg) {
  if (!msg || typeof msg !== "object") return 0;
  if (msg.hdr === false || msg.enabled === false) return 0;
  const raw = msg.hdrMode !== undefined ? msg.hdrMode : (msg.transfer ?? msg.mode ?? msg.colorTrc);
  if (typeof raw === "number" && (raw === 0 || raw === 1 || raw === 2)) return raw;
  if (typeof raw === "string") {
    const s = raw.toLowerCase().replace(/[\s_-]+/g, "");
    if (s === "hlg" || s === "hybridloggamma" || s === "aribstdb67") return 2;
    if (s === "pq" || s === "hdr10" || s === "pqhdr10" || s === "st2084" || s === "smpte2084" || s === "2084") return 1;
    if (s === "sdr" || s === "bt709" || s === "bt601" || s === "off" || s === "none") return 0;
  }
  if (msg.hdr === true || msg.enabled === true) return 1;
  return 0;
}

function enableV10WebGl2Renderer(opts) {
  try {
    bindV10WebGl2();
    const v10 = state.v10;
    if (!v10 || !v10.renderer || v10.renderer.backend !== "webgl2") {
      if (v10) v10.rendererActive = false;
      if (v10 && v10.rendererCanvas && v10.rendererCanvas.style) {
        v10.rendererCanvas.style.display = "none";
      }
      setRemoteCanvasWebGl2Hidden(false);
      syncV10Telemetry({ rendererBackend: (v10 && v10.renderer && v10.renderer.backend) || "canvas2d" });
      return false;
    }
    const o = opts || {};
    if (typeof v10.renderer.setHdrMode === "function" && o.hdrMode !== undefined) v10.renderer.setHdrMode(o.hdrMode);
    if (typeof v10.renderer.setSharpness === "function" && o.sharpness !== undefined) v10.renderer.setSharpness(o.sharpness);
    if (typeof v10.renderer.setRotation === "function") v10.renderer.setRotation(state.rotationDeg || 0);
    syncV10WebGl2CanvasSize();
    v10.rendererActive = true;
    if (v10.rendererCanvas && v10.rendererCanvas.style) {
      v10.rendererCanvas.style.pointerEvents = "none";
      v10.rendererCanvas.style.display = "";
    }
    setRemoteCanvasWebGl2Hidden(true);
    syncV10Telemetry({ rendererBackend: v10.renderer.backend || "webgl2" });
    return true;
  } catch {
    return false;
  }
}

function disableV10WebGl2Renderer() {
  try {
    const v10 = state.v10;
    if (v10) v10.rendererActive = false;
    if (v10 && v10.rendererCanvas && v10.rendererCanvas.style) v10.rendererCanvas.style.display = "none";
    setRemoteCanvasWebGl2Hidden(false);
    syncV10Telemetry({ rendererBackend: "canvas2d" });
  } catch {}
}

function bindV10Mobile() {
  const v10 = state.v10;
  if (!v10) return;
  const api = typeof window !== "undefined" ? window.YoYoMobileGamepadV10 : null;
  if (!api) return;
  const sendCtl = (msg) => {
    try { send(msg); } catch {}
  };
  // Physical gamepad bridge (120 Hz poll, delta-deduped gamepad.state).
  if (typeof api.GamepadBridgeV10 === "function" && !v10.gamepad) {
    try {
      v10.gamepad = new api.GamepadBridgeV10({
        roomId: state.roomId || "",
        onGamepadState: (msg) => sendCtl(msg),
      });
      if (typeof navigator !== "undefined" && typeof navigator.getGamepads === "function") {
        try { v10.gamepad.start(); } catch {}
      }
    } catch (err) {
      console.warn("[v10] GamepadBridgeV10 unavailable:", err);
      v10.gamepad = null;
    }
  }
  // Touch gestures on the session canvas (guarded: happy-dom has no
  // Touch constructor, attach() simply no-ops there).
  if (typeof api.MobileTouchGestureV10 === "function" && !v10.touch) {
    try {
      v10.touch = new api.MobileTouchGestureV10({
        roomId: state.roomId || "",
        onEvent: (evt) => routeV10TouchEvent(evt),
      });
      if (els.canvas && typeof v10.touch.attach === "function") {
        try { v10.touch.attach(els.canvas); } catch {}
      }
    } catch (err) {
      console.warn("[v10] MobileTouchGestureV10 unavailable:", err);
      v10.touch = null;
    }
  }
  // Gyro aim (deviceorientation; inert unless the permission flow grants).
  if (typeof api.GyroAimControllerV10 === "function" && !v10.gyro) {
    try {
      v10.gyro = new api.GyroAimControllerV10({
        roomId: state.roomId || "",
        enabled: false,
        onAim: (evt) => { if (evt && evt.type === "gyro.aim") sendCtl(evt); },
      });
      if (typeof window !== "undefined" && typeof window.addEventListener === "function" &&
          typeof window.DeviceOrientationEvent !== "undefined") {
        try { v10.gyro.attach(window); } catch {}
      }
    } catch (err) {
      console.warn("[v10] GyroAimControllerV10 unavailable:", err);
      v10.gyro = null;
    }
  }
}

function routeV10TouchEvent(evt) {
  try {
    if (!evt || typeof evt !== "object" || !state.roomId || state.viewOnly) return;
    if (evt.type === "shortcut") {
      if (evt.action === "show-keyboard") {
        const b = document.getElementById("btn-vkb");
        if (b) b.click();
      } else if (evt.action === "escape") {
        endSession();
      }
      return;
    }
    if (evt.type === "zoom") {
      send(evt);
      return;
    }
    if (evt.type === "mouse.wheel" || evt.type === "input.touch") {
      send(evt);
    }
  } catch {}
}

/** Route inbound gamepad.rumble to the v10 bridge (applyRumble alias). */
function applyV10Rumble(msg) {
  try {
    const gp = state.v10 && state.v10.gamepad;
    if (!gp) return false;
    if (typeof gp.handleRumble === "function") return gp.handleRumble(msg);
    if (typeof gp.applyRumble === "function") return gp.applyRumble(msg);
    if (typeof gp.rumble === "function") return gp.rumble((msg && msg.padIndex) || 0, msg);
  } catch {}
  return false;
}

/**
 * Auto real-UDP WebRTC P2P on session start via the single-owner
 * starter (shared with the v9 path): fetch server ICE config (bearer
 * token; graceful STUN fallback), then start the shared client exactly
 * once per room. Guarded so happy-dom / insecure contexts without
 * RTCPeerConnection stay WS-only.
 */
async function startV10AutoP2p() {
  ensureV10State();
  ensureYoyoV10Telemetry();
  if (!state.roomId) return false;
  if (typeof RTCPeerConnection !== "function") return false;
  if (typeof window === "undefined" || !window.YoYoWebRtcV9) return false;
  const client = getOrCreateV10WebRtcClient();
  if (!client) return false;
  // Single-owner startup shared with the v9 path: whichever path fires
  // first for a room fetches the ICE config and starts the shared
  // client exactly once (startP2pOnce also no-ops on a live client);
  // the other path never emits a competing offer or tears the PC down.
  return startP2pOnce("v10-auto");
}

/**
 * Chain v10 live-telemetry onto an existing (v9-created) P2P client
 * WITHOUT dropping its original callbacks: previously the v10 path
 * adopted the v9 client as-is, so window.__yoyoV10.webrtcState stayed
 * stuck at "new" and media/ctrl channel flags never updated. Each
 * wrapped callback runs the previous handler first, then syncs
 * telemetry. Idempotent via `_v10TelemetryChained` (v10-native clients
 * set the flag at construction because their callbacks already sync).
 */
function chainV10Telemetry(client) {
  if (!client || client._v10TelemetryChained) return client;
  client._v10TelemetryChained = true;
  const prev = {
    onState: typeof client.onState === "function" ? client.onState : null,
    onMedia: typeof client.onMedia === "function" ? client.onMedia : null,
    onControl: typeof client.onControl === "function" ? client.onControl : null,
    onFailover: typeof client.onFailover === "function" ? client.onFailover : null,
    onBadge: typeof client.onBadge === "function" ? client.onBadge : null,
    onStats: typeof client.onStats === "function" ? client.onStats : null,
  };
  client.onState = (msg) => {
    try { if (prev.onState) prev.onState(msg); } catch {}
    try { syncV10Telemetry({ webrtcState: (msg && msg.state) || client.state || "new" }); } catch {}
  };
  client.onFailover = (msg) => {
    try { if (prev.onFailover) prev.onFailover(msg); } catch {}
    // ICE failure only: flip telemetry to the WS relay. Never end the
    // session, never close the control WS, never clear state.roomId.
    try { syncV10Telemetry({ activeTransport: (msg && (msg.toPath || msg.activePath)) || client.activePath || "ws_relay" }); } catch {}
  };
  client.onBadge = (badge) => {
    try { if (prev.onBadge) prev.onBadge(badge); } catch {}
    try { syncV10Telemetry({}); } catch {}
  };
  client.onStats = (msg) => {
    try { if (prev.onStats) prev.onStats(msg); } catch {}
    try { syncV10Telemetry({}); } catch {}
  };
  client.onMedia = (data, label) => {
    try {
      state._v10FrameSource = "p2p";
      noteV10Frame("p2p");
      syncV10Telemetry({});
    } catch {}
    try { if (prev.onMedia) prev.onMedia(data, label); } catch {}
  };
  client.onControl = (data, label) => {
    try { if (prev.onControl) prev.onControl(data, label); } catch {}
    try { syncV10Telemetry({}); } catch {}
  };
  try { syncV10Telemetry({}); } catch {}
  return client;
}

function getOrCreateV10WebRtcClient() {
  const v10 = ensureV10State();
  if (v10.webrtc) return v10.webrtc;
  if (state.v9 && state.v9.webrtc) {
    v10.webrtc = state.v9.webrtc;
    // Adopted v9 client: chain (never replace) its callbacks so v10
    // telemetry (webrtcState / channel flags / activeTransport) tracks
    // live state changes instead of staying stuck at "new".
    try { chainV10Telemetry(v10.webrtc); } catch {}
    try { syncV10Telemetry({}); } catch {}
    return v10.webrtc;
  }
  const api = typeof window !== "undefined" ? window.YoYoWebRtcV9 : null;
  const Ctor = api && api.WebRtcP2pClient;
  if (typeof Ctor !== "function") return null;
  try {
    const client = new Ctor({
      getSocket: () => state.ws,
      getRoomId: () => state.roomId || "",
      roomId: state.roomId || "",
      sendSignal: (msg) => { sendV9(msg); return true; },
      wsRelaySend: (data) => sendV9Relay(data),
      onBadge: (badge) => { updateV9Pill(badge); syncV10Telemetry({}); },
      onState: (msg) => { updateV9Pill(msg); syncV10Telemetry({ webrtcState: (msg && msg.state) || "new" }); },
      onStats: (msg) => { updateV9Pill(msg); syncV10Telemetry({}); },
      onFailover: (msg) => { updateV9Pill(msg); syncV10Telemetry({ activeTransport: (msg && (msg.toPath || msg.activePath)) || "ws_relay" }); },
      onMedia: (data) => {
        try {
          state._v10FrameSource = "p2p";
          noteV10Frame("p2p");
          handleFrame(data);
        } catch {}
      },
      onControl: (data) => {
        try {
          const msg = typeof data === "string" ? JSON.parse(data) : data;
          if (msg && typeof msg.type === "string") handleControl(msg);
        } catch {}
      },
      onMessage: () => {},
    });
    v10.webrtc = client;
    // v10-native callbacks above already sync telemetry; mark chained
    // so the v9 binder's adoption path never wraps them a second time
    // (which would double-count P2P frames).
    client._v10TelemetryChained = true;
    if (state.v9) state.v9.webrtc = client;
    syncV10Telemetry({});
    return client;
  } catch (err) {
    console.warn("[v10] WebRtcP2pClient unavailable:", err);
    return null;
  }
}

async function fetchV10IceConfig(roomId, client) {
  const v10 = ensureV10State();
  if (v10._iceConfigFetchedRoom === roomId) return;
  v10._iceConfigFetchedRoom = roomId;
  const fallback = [{ urls: ["stun:stun.l.google.com:19302"] }];
  try {
    const url = `/api/v1/rtc/ice-config?roomId=${encodeURIComponent(roomId || "")}`;
    const res = await authFetch(url);
    if (!res || !res.ok) throw new Error(`ice-config HTTP ${res && res.status}`);
    const body = await res.json().catch(() => null);
    const cfg = (body && (body.config || body)) || null;
    if (!cfg || !Array.isArray(cfg.iceServers) || cfg.iceServers.length === 0) throw new Error("ice-config empty");
    if (client && typeof client.applyIceConfig === "function") client.applyIceConfig(cfg);
    syncV10Telemetry({});
  } catch {
    // Graceful fallback: default public STUN so host/srflx gathering works
    // even when the REST endpoint is unreachable or unauthenticated.
    try {
      if (client && typeof client.applyIceConfig === "function") {
        client.applyIceConfig({ v: 1, type: "rtc.ice.config", iceServers: fallback, iceTransportPolicy: "all" });
      }
    } catch {}
  }
}

/** Route inbound WS rtc.answer / rtc.ice (+ candidate) into the P2P client. */
function routeV10RtcSignal(msg) {
  try {
    if (!msg || typeof msg.type !== "string") return false;
    const client = (state.v10 && state.v10.webrtc) || (state.v9 && state.v9.webrtc) || null;
    if (client && typeof client.handleSignal === "function") {
      return client.handleSignal(msg) === true;
    }
  } catch {}
  return false;
}

function teardownV10Session() {
  try {
    const v10 = state.v10;
    if (!v10) return;
    try { if (v10.gamepad && typeof v10.gamepad.stop === "function") v10.gamepad.stop(); } catch {}
    try { if (v10.micCapture && typeof v10.micCapture.stop === "function") v10.micCapture.stop(); } catch {}
    try { if (v10.touch && typeof v10.touch.detach === "function") v10.touch.detach(); } catch {}
    try { if (v10.gyro && typeof v10.gyro.detach === "function") v10.gyro.detach(); } catch {}
    try { if (v10.audioPlayer && typeof v10.audioPlayer.destroy === "function") v10.audioPlayer.destroy(); } catch {}
    try {
      disableV10WebGl2Renderer();
    } catch {}
    v10.audioPlayer = null;
    v10.micCapture = null;
    v10.gamepad = null;
    v10.touch = null;
    v10.gyro = null;
    v10._autoP2pStartedRoom = null;
    v10._autoP2pStartingRoom = null;
    state._p2pStartedRoom = null;
    state._p2pStartingRoom = null;
    syncV10Telemetry({ webrtcState: "disconnected", activeTransport: "ws_relay" });
  } catch {}
}

function v10AllBound() {
  const v10 = state.v10;
  return Boolean(v10 && v10.audioPlayer && v10.renderer && v10.gamepad && v10.touch && v10.gyro && v10.webrtc);
}

/**
 * Idempotent v10 binder. Safe to call repeatedly: each piece constructs
 * at most once per session; absent globals (happy-dom) are skipped.
 */
function bindV10Features() {
  ensureV10State();
  ensureYoyoV10Telemetry();
  bindV10Audio();
  bindV10WebGl2();
  bindV10Mobile();
  getOrCreateV10WebRtcClient();
  // Keep roomIds aligned so stamped messages route to the right room.
  try {
    const v10 = state.v10;
    if (state.roomId) {
      if (v10.gamepad && typeof v10.gamepad.setRoomId === "function") v10.gamepad.setRoomId(state.roomId);
      if (v10.touch) v10.touch.roomId = state.roomId;
      if (v10.gyro) v10.gyro.roomId = state.roomId;
    }
  } catch {}
  syncV10Telemetry({});
  if (!v10AllBound() && !state.v10._pollTimer) {
    let attempts = 0;
    const poll = () => {
      attempts += 1;
      bindV10Features();
      if (v10AllBound() || attempts >= 20) {
        state.v10._pollTimer = null;
        return;
      }
      state.v10._pollTimer = setTimeout(poll, 250);
    };
    state.v10._pollTimer = setTimeout(poll, 250);
  }
}


// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// v11 flagship session capsule + Perf HUD Pro + multi-monitor/PiP +
// canvas drop/rich-paste + touch gamepad studio/stylus pen
// (window.__yoyoV11 live state for inspection/E2E)
// ---------------------------------------------------------------------------
//
// Loading contract (see index.html): v11-flagship-capsule.js /
// v11-perf-hud-pro.js / v11-multimon-pip.js / v11-touch-gamepad-studio.js
// are classic UMD scripts loaded BEFORE app.js, so their globals
// (window.YoYoFlagshipCapsuleV11 / YoYoPerfHudProV11 / YoYoMultiMonPipV11 /
// YoYoTouchGamepadStudioV11) are normally present already;
// bindV11Features() still runs lazily + on DOMContentLoaded + bounded
// poll so happy-dom (which never fetches scripts) degrades silently.
// Every widget is constructed at most once per session and every DOM /
// browser-API touchpoint is guarded, so the v1-v10 paths stay untouched
// when a v11 global or API (MediaRecorder, picture-in-picture,
// BroadcastChannel, PointerEvent pen, ...) is unavailable.

function ensureV11State() {
  if (!state.v11) {
    state.v11 = {
      capsule: null,
      perfHud: null,
      multiMon: null,
      pip: null,
      dropPaste: null,
      touchStudio: null,
      penBridge: null,
      lastQos: null,
      privacyMode: "off",
      chromaSampling: null,
      lastQuirks: null,
      lastHealth: null,
      lastWindowList: null,
      touchStudioOpen: false,
      _touchRoot: null,
      _pollTimer: null,
      _lastLocalSampleMs: 0,
      _boundRoomId: null,
      _popoutFrameSeq: 0,
      _popoutFrameInFlight: false,
      activePopoutCount: 0,
    };
  }
  return state.v11;
}

/** Expose the live v11 state object as window.__yoyoV11 (same reference). */
function exposeV11State() {
  try {
    const w = typeof window !== "undefined" ? window : globalThis;
    if (w) w.__yoyoV11 = ensureV11State();
  } catch {}
}

/** Outbound bridge for every v11 widget: stamp v/roomId when absent, then send(). */
function sendV11(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.v == null) msg.v = 1;
  if (state.roomId && msg.roomId == null) msg.roomId = state.roomId;
  send(msg);
}

/** Keep widget-internal roomIds aligned with the active session room. */
function sendV11RoomId() {
  const v11 = state.v11;
  if (!v11) return;
  if (state.roomId) {
    v11._boundRoomId = state.roomId;
    for (const key of ["capsule", "multiMon", "pip", "dropPaste", "touchStudio", "penBridge"]) {
      try {
        const w = v11[key];
        if (!w) continue;
        if (typeof w.setRoomId === "function") w.setRoomId(state.roomId);
        else w.roomId = state.roomId;
      } catch {}
    }
  }
  exposeV11State();
}

function v11SessionEl() {
  try {
    return (
      (typeof document !== "undefined" && document.getElementById("view-session")) ||
      els.viewSession ||
      (typeof document !== "undefined" ? document.body : null)
    );
  } catch {
    return null;
  }
}

function v11CanvasEl() {
  try {
    return els.canvas || (typeof document !== "undefined" ? document.getElementById("remote-canvas") : null);
  } catch {
    return null;
  }
}

function v11FirstNum() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (typeof v === "number" && isFinite(v)) return v;
  }
  return null;
}

/** Forward a telemetry patch to the capsule pill (no-op when unmounted). */
function updateV11CapsuleTelemetry(patch) {
  try {
    const v11 = state.v11;
    if (!v11 || !v11.capsule || typeof v11.capsule.updateTelemetry !== "function") return;
    if (!patch || typeof patch !== "object") return;
    v11.capsule.updateTelemetry(patch);
  } catch {}
}

/** Capsule PiP toggle -> PictureInPictureControllerV11 (real PiP or mini). */
function toggleV11Pip(next) {
  try {
    const pip = state.v11 && state.v11.pip;
    if (!pip) return false;
    const active = typeof next === "boolean" ? next : !(pip.state && pip.state !== "inline");
    let p = null;
    if (active) {
      if (typeof pip.toggle === "function") p = pip.toggle();
      else if (typeof pip.togglePictureInPicture === "function") p = pip.togglePictureInPicture();
      else if (typeof pip.enter === "function") p = pip.enter();
    } else if (typeof pip.exitPictureInPicture === "function") {
      p = pip.exitPictureInPicture();
    } else if (typeof pip.exitMiniWindow === "function") {
      p = pip.exitMiniWindow();
    }
    if (p && typeof p.catch === "function") p.catch(() => {});
    return true;
  } catch {
    return false;
  }
}
/**
 * Flagship session capsule mounted into #view-session. Its protocol
 * emissions (media.color.config, media.bitrate.set, privacy.curtain.set,
 * audio.privacy_mute.set, input.fps_lock.set, input.hotkeys.config,
 * host.power.action, display.topology.apply, ...) flow through sendV11;
 * screenshot/WebM recording resolve #remote-canvas via canvas/getCanvas;
 * popout/PiP/gamepad-studio/perf-HUD toggles wire to the widgets below.
 */
function bindV11Capsule() {
  const v11 = state.v11;
  if (!v11 || v11.capsule) return;
  const api = typeof window !== "undefined" ? window.YoYoFlagshipCapsuleV11 : null;
  const Ctor = api && api.FlagshipSessionCapsuleV11;
  if (typeof Ctor !== "function") return;
  try {
    v11.capsule = new Ctor({
      document: typeof document !== "undefined" ? document : null,
      window: typeof window !== "undefined" ? window : null,
      canvas: v11CanvasEl(),
      getCanvas: () => v11CanvasEl(),
      send: (msg) => sendV11(msg),
      viewOnly: !!state.viewOnly,
      onPopout: (screenId) => {
        try {
          const mm = state.v11 && state.v11.multiMon;
          if (!mm) return;
          if (typeof mm.popoutMonitor === "function") return mm.popoutMonitor(screenId);
          if (typeof mm.popout === "function") return mm.popout(screenId);
        } catch {}
      },
      onTogglePiP: (next) => { toggleV11Pip(next); },
      onToggleGamepadStudio: (next) => { toggleV11TouchStudio(next); },
      onTogglePerfHud: (next) => {
        try {
          const hud = state.v11 && state.v11.perfHud;
          if (!hud) return;
          if (typeof hud.setExpanded === "function") hud.setExpanded(next);
          else if (typeof hud.toggleExpanded === "function") hud.toggleExpanded(next);
        } catch {}
      },
      onToggleClipboard: (next) => {
        try {
          if (next !== false && typeof document !== "undefined") {
            document.querySelector('[data-drawer="clipboard"]')?.click();
          }
        } catch {}
      },
      onOpenFileTransfer: () => {
        try {
          if (typeof document !== "undefined") {
            document.querySelector('[data-drawer="files"]')?.click();
          }
        } catch {}
      },
      onDisconnect: () => {
        try { endSession(); } catch {}
      },
      onScreenshot: () => {},
      onRecordingChange: () => {},
      onStateChange: (s) => {
        try {
          const v = ensureV11State();
          if (s && typeof s === "object") {
            if (typeof s.privacyCurtain === "string") v.privacyMode = s.privacyCurtain;
            if (typeof s.chroma444 === "boolean") v.chromaSampling = s.chroma444 ? "4:4:4" : "4:2:0";
          }
          exposeV11State();
        } catch {}
      },
    });
    const host = v11SessionEl();
    if (host && typeof v11.capsule.mount === "function") {
      try { v11.capsule.mount(host); } catch {}
    }
    try {
      if (typeof v11.capsule.setViewOnly === "function") v11.capsule.setViewOnly(!!state.viewOnly);
    } catch {}
  } catch (err) {
    console.warn("[v11] FlagshipSessionCapsuleV11 unavailable:", err);
    v11.capsule = null;
  }
}

/** Perf HUD Pro: pill + waterfall panel fed by routeV11Message/local samples. */
function bindV11PerfHud() {
  const v11 = state.v11;
  if (!v11 || v11.perfHud) return;
  const api = typeof window !== "undefined" ? window.YoYoPerfHudProV11 : null;
  const Ctor = api && api.PerfHudProV11;
  if (typeof Ctor !== "function") return;
  try {
    const host = v11SessionEl();
    v11.perfHud = new Ctor({
      doc: typeof document !== "undefined" ? document : null,
      document: typeof document !== "undefined" ? document : null,
      window: typeof window !== "undefined" ? window : null,
      containerEl: host,
      container: host,
      onSample: (s) => {
        try {
          if (s && typeof s === "object") {
            updateV11CapsuleTelemetry({
              rttMs: v11FirstNum(s.networkMs, s.totalMs),
              fps: v11FirstNum(s.renderFps, s.recvFps),
              transport: s.transport,
              lossPct: s.lossPct,
              codec: s.codec,
            });
          }
        } catch {}
      },
    });
  } catch (err) {
    console.warn("[v11] PerfHudProV11 unavailable:", err);
    v11.perfHud = null;
  }
}

function isPopoutViewerMode() {
  return Boolean(state.popoutMode && state.popoutMode.active);
}

/**
 * Primary -> popout BroadcastChannel frame relay.
 * Zero-cost O(1) bailout when no popout windows are open.
 */
function relayFrameToPopouts(opts) {
  try {
    if (isPopoutViewerMode()) return false;
    const v11 = state.v11;
    const mm = v11 && v11.multiMon;
    if (!mm || mm._destroyed || typeof mm.broadcastFrame !== "function") return false;
    const hasActive = typeof mm.hasActivePopouts === "function"
      ? mm.hasActivePopouts()
      : (typeof mm.listPopouts === "function" && mm.listPopouts().length > 0);
    if (!hasActive) {
      v11.activePopoutCount = 0;
      return false;
    }
    const popouts = typeof mm.listPopouts === "function" ? mm.listPopouts() : [];
    v11.activePopoutCount = popouts.length;
    if (popouts.length === 0) return false;
    if (v11._popoutFrameInFlight) return false;

    const v10 = state.v10;
    const useGlCanvas = Boolean(v10 && v10.rendererActive && v10.rendererCanvas && v10.rendererCanvas.width > 0 && v10.rendererCanvas.height > 0);
    const canvas = useGlCanvas ? v10.rendererCanvas : v11CanvasEl();
    if (!canvas) return false;
    const width = canvas.width || state.canvasW || 0;
    const height = canvas.height || state.canvasH || 0;
    if (!(width > 0) || !(height > 0)) return false;

    const seq = ++v11._popoutFrameSeq;
    const codec = (opts && typeof opts.codec === "string" && opts.codec) || state.lastCodec || undefined;

    const resolveCrop = (screenId) => {
      if (mm.viewMode !== "super_screen" || typeof mm.getScreen !== "function") return null;
      const scr = mm.getScreen(screenId);
      if (!scr || !scr.rect || !(scr.rect.w > 0) || !(scr.rect.h > 0)) return null;
      const x = Math.max(0, Math.min(width, Math.round(scr.rect.x)));
      const y = Math.max(0, Math.min(height, Math.round(scr.rect.y)));
      const cw = Math.max(1, Math.min(width - x, Math.round(scr.rect.w)));
      const ch = Math.max(1, Math.min(height - y, Math.round(scr.rect.h)));
      return { x, y, width: cw, height: ch };
    };

    const postToAll = (payload) => {
      if (!state.v11 || state.v11.multiMon !== mm || mm._destroyed) return;
      const targets = typeof mm.listPopouts === "function" ? mm.listPopouts() : popouts;
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        if (!target) continue;
        const crop = resolveCrop(target.screenId);
        const frameMeta = {
          width: crop ? crop.width : width,
          height: crop ? crop.height : height,
          seq,
          codec,
        };
        if (crop) frameMeta.crop = crop;
        if (payload.bitmap !== undefined) frameMeta.bitmap = payload.bitmap;
        if (payload.rgba !== undefined) frameMeta.rgba = payload.rgba;
        if (payload.imageData !== undefined) frameMeta.imageData = payload.imageData;
        if (payload.dataUrl !== undefined) frameMeta.dataUrl = payload.dataUrl;
        mm.broadcastFrame(target.screenId, frameMeta);
      }
    };

    if (typeof createImageBitmap === "function") {
      v11._popoutFrameInFlight = true;
      Promise.resolve()
        .then(() => createImageBitmap(canvas))
        .then((bitmap) => {
          try {
            postToAll({ bitmap });
          } finally {
            try { if (bitmap && typeof bitmap.close === "function") bitmap.close(); } catch {}
          }
        })
        .catch(() => {
          // Fallback to ImageData if createImageBitmap fails on a mocked/tainted canvas
          try {
            const ctx = !useGlCanvas && state.ctx && typeof state.ctx.getImageData === "function" ? state.ctx : null;
            const imgData = ctx ? ctx.getImageData(0, 0, width, height) : null;
            if (imgData && imgData.data) postToAll({ rgba: imgData.data });
            else postToAll({});
          } catch {}
        })
        .finally(() => {
          if (state.v11) state.v11._popoutFrameInFlight = false;
        });
      return true;
    }

    // Synchronous fallback for environments without createImageBitmap (e.g. Happy-DOM / headless tests)
    let rgba = null;
    try {
      const ctx = !useGlCanvas && state.ctx && typeof state.ctx.getImageData === "function" ? state.ctx : null;
      const imgData = ctx ? ctx.getImageData(0, 0, width, height) : null;
      if (imgData && imgData.data && imgData.data.length > 0) rgba = imgData.data;
    } catch {}
    if (rgba) {
      postToAll({ rgba });
      return true;
    }
    let dataUrl = null;
    try {
      if (typeof canvas.toDataURL === "function") dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    } catch {}
    postToAll(dataUrl ? { dataUrl } : {});
    return true;
  } catch {
    return false;
  }
}

/** Secondary popout viewer: render an incoming BroadcastChannel frame onto #remote-canvas. */
function renderPopoutFrame(msg) {
  try {
    if (!isPopoutViewerMode() || !msg || typeof msg !== "object") return false;
    const targetScreenId = state.popoutMode.screenId;
    if (
      targetScreenId &&
      msg.screenId != null &&
      String(msg.screenId) !== "*" &&
      String(msg.screenId) !== String(targetScreenId)
    ) {
      return false;
    }
    const canvas = v11CanvasEl();
    const ctx = state.ctx || (canvas && typeof canvas.getContext === "function" ? canvas.getContext("2d") : null);
    if (!canvas || !ctx) return false;

    const crop = msg.crop && typeof msg.crop === "object" ? msg.crop : null;
    const width = (typeof msg.width === "number" && msg.width > 0)
      ? Math.round(msg.width)
      : (msg.bitmap && msg.bitmap.width) || (msg.imageData && msg.imageData.width) || state.canvasW || 0;
    const height = (typeof msg.height === "number" && msg.height > 0)
      ? Math.round(msg.height)
      : (msg.bitmap && msg.bitmap.height) || (msg.imageData && msg.imageData.height) || state.canvasH || 0;

    if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height || state.canvasW !== width || state.canvasH !== height)) {
      canvas.width = width;
      canvas.height = height;
      state.canvasW = width;
      state.canvasH = height;
    }

    let rendered = false;
    if (msg.bitmap && typeof ctx.drawImage === "function") {
      try {
        if (crop && crop.width > 0 && crop.height > 0) {
          ctx.drawImage(msg.bitmap, crop.x || 0, crop.y || 0, crop.width, crop.height, 0, 0, canvas.width || width, canvas.height || height);
        } else {
          ctx.drawImage(msg.bitmap, 0, 0, canvas.width || width, canvas.height || height);
        }
        rendered = true;
      } finally {
        try { if (typeof msg.bitmap.close === "function") msg.bitmap.close(); } catch {}
      }
    } else if (msg.imageData && typeof ctx.putImageData === "function") {
      ctx.putImageData(msg.imageData, 0, 0);
      rendered = true;
    } else if (msg.rgba && width > 0 && height > 0 && typeof ctx.putImageData === "function") {
      const clamped = msg.rgba instanceof Uint8ClampedArray
        ? msg.rgba
        : new Uint8ClampedArray(msg.rgba.buffer || msg.rgba, msg.rgba.byteOffset || 0, msg.rgba.byteLength || msg.rgba.length);
      let imageDataObj = null;
      if (typeof ImageData === "function") {
        try {
          imageDataObj = new ImageData(clamped, width, height);
        } catch {
          imageDataObj = null;
        }
      }
      if (!imageDataObj && typeof ctx.createImageData === "function") {
        imageDataObj = ctx.createImageData(width, height);
        if (imageDataObj && imageDataObj.data && typeof imageDataObj.data.set === "function") {
          imageDataObj.data.set(clamped.subarray(0, imageDataObj.data.length));
        }
      }
      if (!imageDataObj) imageDataObj = { data: clamped, width, height };
      ctx.putImageData(imageDataObj, 0, 0);
      rendered = true;
    } else if (typeof msg.dataUrl === "string" && msg.dataUrl && typeof Image === "function" && typeof ctx.drawImage === "function") {
      const img = new Image();
      img.onload = () => {
        try {
          if (crop && crop.width > 0 && crop.height > 0) {
            ctx.drawImage(img, crop.x || 0, crop.y || 0, crop.width, crop.height, 0, 0, canvas.width || width, canvas.height || height);
          } else {
            ctx.drawImage(img, 0, 0, canvas.width || width, canvas.height || height);
          }
        } catch {}
      };
      img.src = msg.dataUrl;
      rendered = true;
    }

    state.popoutMode.framesReceived = (state.popoutMode.framesReceived || 0) + 1;
    if (typeof msg.seq === "number") state.popoutMode.lastFrameSeq = msg.seq;
    if (width > 0) state.popoutMode.lastFrameWidth = width;
    if (height > 0) state.popoutMode.lastFrameHeight = height;
    state.popoutMode.tornDown = false;
    setOverlay("");
    exposeDesktopShellState();
    return rendered || (width > 0 && height > 0);
  } catch {
    return false;
  }
}

/** Secondary popout viewer: cleanly reset/close when primary broadcasts multimon.teardown. */
function handlePopoutTeardown(msg) {
  try {
    if (!isPopoutViewerMode()) return;
    const targetScreenId = state.popoutMode.screenId;
    if (msg && msg.screenId != null && targetScreenId && String(msg.screenId) !== String(targetScreenId)) {
      return;
    }
    const canvas = v11CanvasEl();
    const ctx = state.ctx || (canvas && typeof canvas.getContext === "function" ? canvas.getContext("2d") : null);
    if (canvas && ctx && typeof ctx.clearRect === "function") {
      try { ctx.clearRect(0, 0, canvas.width || state.canvasW || 0, canvas.height || state.canvasH || 0); } catch {}
    }
    setOverlay("主会话已断开");
    state.popoutMode.tornDown = true;
    exposeDesktopShellState();
    const mm = state.v11 && state.v11.multiMon;
    if (mm && typeof mm.teardown === "function" && !mm._destroyed) {
      try { mm.teardown({ silent: true }); } catch {}
    }
    const shell = getDesktopShellBridge();
    if (shell && typeof shell.closeMonitorPopout === "function") {
      try {
        Promise.resolve(shell.closeMonitorPopout({
          screenId: state.popoutMode.screenId || undefined,
          displayId: state.popoutMode.displayId || undefined,
        })).catch(() => {});
      } catch {}
    } else if (typeof window !== "undefined" && window.opener && typeof window.close === "function") {
      try { window.close(); } catch {}
    }
  } catch {}
}

/** Secondary popout viewer: forward local canvas/keyboard input over BroadcastChannel. */
function forwardPopoutInput(event) {
  try {
    if (!isPopoutViewerMode() || !event || typeof event !== "object") return false;
    if (state.popoutMode.tornDown) return false;
    const mm = state.v11 && state.v11.multiMon;
    if (!mm || mm._destroyed || typeof mm.broadcastInput !== "function") return false;
    const screenId = state.popoutMode.screenId || state.popoutMode.displayId || "0";
    const payload = { ...event };
    if (typeof payload.x === "number" && typeof payload.y === "number") {
      if (state.canvasW > 0) payload.canvasWidth = state.canvasW;
      if (state.canvasH > 0) payload.canvasHeight = state.canvasH;
    }
    mm.broadcastInput(screenId, payload);
    return true;
  } catch {
    return false;
  }
}

/**
 * Unified BroadcastChannel event handler for MultiMonitorPopoutManagerV11:
 *  - Primary handles: multimon.input (mapped + viewOnly gated -> sendInput),
 *    popout.opened (tracks active count + pushes initial frame), popout.closed,
 *    multimon.teardown.
 *  - Secondary handles: multimon.frame (-> renderPopoutFrame),
 *    multimon.teardown (-> handlePopoutTeardown).
 */
function handleV11MultiMonEvent(evt) {
  try {
    if (!evt || typeof evt !== "object") return;
    const v11 = ensureV11State();
    const mm = v11.multiMon;
    const type = evt.type;

    if (type === "multimon.frame") {
      if (isPopoutViewerMode()) {
        renderPopoutFrame(evt.message || evt);
      }
      return;
    }

    if (type === "multimon.input") {
      if (isPopoutViewerMode()) return;
      if (state.viewOnly) return;
      const raw = (evt.message && evt.message.input && typeof evt.message.input === "object")
        ? evt.message.input
        : (evt.input && typeof evt.input === "object" ? evt.input : evt.message);
      if (!raw || typeof raw.kind !== "string") return;
      const mapped = { ...raw };
      delete mapped.canvasWidth;
      delete mapped.canvasHeight;
      delete mapped.nx;
      delete mapped.ny;
      if (
        (mapped.kind === "mouse.move" || mapped.kind === "mouse.down" || mapped.kind === "mouse.up" || mapped.kind === "mouse.wheel") &&
        typeof raw.x === "number" &&
        typeof raw.y === "number"
      ) {
        const screenId = evt.screenId != null ? evt.screenId : (evt.message && evt.message.screenId);
        const screen = mm && typeof mm.getScreen === "function" ? mm.getScreen(screenId) : null;
        if (mm && mm.viewMode === "super_screen" && screen && typeof mm.mapPointer === "function") {
          const viewW = raw.canvasWidth > 0 ? raw.canvasWidth : (screen.width || state.canvasW || 1);
          const viewH = raw.canvasHeight > 0 ? raw.canvasHeight : (screen.height || state.canvasH || 1);
          const pt = mm.mapPointer(screenId, raw.x, raw.y, {
            sourceWidth: screen.width || viewW,
            sourceHeight: screen.height || viewH,
            viewWidth: viewW,
            viewHeight: viewH,
          });
          if (pt) {
            mapped.x = Math.round(pt.x);
            mapped.y = Math.round(pt.y);
          }
        } else if (
          raw.canvasWidth > 0 &&
          raw.canvasHeight > 0 &&
          state.canvasW > 0 &&
          state.canvasH > 0 &&
          (raw.canvasWidth !== state.canvasW || raw.canvasHeight !== state.canvasH)
        ) {
          mapped.x = Math.round((raw.x / raw.canvasWidth) * state.canvasW);
          mapped.y = Math.round((raw.y / raw.canvasHeight) * state.canvasH);
        }
      }
      sendInput(mapped);
      return;
    }

    if (type === "popout.opened") {
      if (!isPopoutViewerMode() && mm) {
        v11.activePopoutCount = typeof mm.listPopouts === "function" ? mm.listPopouts().length : 0;
        exposeV11State();
        // Push an initial snapshot frame immediately if a frame has already been rendered
        if (state.canvasW > 0 && state.canvasH > 0) {
          relayFrameToPopouts({ codec: state.lastCodec });
        }
      }
      return;
    }

    if (type === "popout.closed") {
      if (!isPopoutViewerMode() && mm) {
        v11.activePopoutCount = typeof mm.listPopouts === "function" ? mm.listPopouts().length : 0;
        exposeV11State();
      }
      return;
    }

    if (type === "multimon.teardown") {
      if (isPopoutViewerMode()) {
        handlePopoutTeardown(evt.message || evt);
      } else if (mm) {
        v11.activePopoutCount = typeof mm.listPopouts === "function" ? mm.listPopouts().length : 0;
        exposeV11State();
      }
    }
  } catch {}
}

/**
 * Route popout window directly into the dedicated #remote-canvas viewer view
 * without opening a WebSocket, repeating auth, or showing lobby/login.
 */
function enterPopoutViewer() {
  if (!isPopoutViewerMode()) return false;
  showView("session");
  if (!state.popoutMode.framesReceived) {
    setOverlay("等待主窗口画面…");
  }
  const v11 = ensureV11State();
  const targetRoomId = state.popoutMode.roomId || "";
  const targetScreenId = state.popoutMode.screenId || state.popoutMode.displayId || "0";
  // If multiMon was previously constructed in primary mode before POPOUT_MONITOR arrived, recreate in secondary mode
  if (v11.multiMon && !v11.multiMon.isSecondary) {
    try {
      if (typeof v11.multiMon.teardown === "function") v11.multiMon.teardown({ silent: true });
    } catch {}
    v11.multiMon = null;
  }
  bindV11MultiMonPip();
  if (v11.multiMon) {
    if (typeof v11.multiMon.setRoomId === "function" && targetRoomId) {
      v11.multiMon.setRoomId(targetRoomId);
    }
    v11.multiMon.screenId = String(targetScreenId);
    v11.multiMon.activeScreenId = String(targetScreenId);
    if (typeof v11.multiMon.announcePopoutReady === "function" && targetRoomId) {
      v11.multiMon.announcePopoutReady(targetScreenId);
    }
  }
  exposeV11State();
  return true;
}

/**
 * Multi-monitor popouts + PiP controller + canvas drag-drop/rich-paste.
 * All three emit protocol messages via their `send` option (sendV11);
 * drop/paste attaches to #remote-canvas.
 */
function bindV11MultiMonPip() {
  const v11 = state.v11;
  if (!v11) return;
  const api = typeof window !== "undefined" ? window.YoYoMultiMonPipV11 : null;
  if (!api) return;
  const roomId = state.roomId || "";
  const isPopoutViewer = isPopoutViewerMode();
  if (typeof api.MultiMonitorPopoutManagerV11 === "function" && !v11.multiMon) {
    try {
      const desktopShell = typeof window !== "undefined" ? (window.yoyoDesktopShell || null) : null;
      v11.multiMon = new api.MultiMonitorPopoutManagerV11({
        roomId: (isPopoutViewer && state.popoutMode.roomId) || roomId,
        screenId: isPopoutViewer ? (state.popoutMode.screenId || state.popoutMode.displayId || null) : null,
        isSecondary: isPopoutViewer,
        desktopShell,
        send: isPopoutViewer ? () => {} : (msg) => sendV11(msg),
        onSend: isPopoutViewer ? () => {} : (msg) => sendV11(msg),
        onEvent: (evt) => handleV11MultiMonEvent(evt),
      });
    } catch (err) {
      console.warn("[v11] MultiMonitorPopoutManagerV11 unavailable:", err);
      v11.multiMon = null;
    }
  }
  if (isPopoutViewer) return;
  if (typeof api.PictureInPictureControllerV11 === "function" && !v11.pip) {
    try {
      v11.pip = new api.PictureInPictureControllerV11({
        canvas: v11CanvasEl(),
        container: els.canvasWrap || v11SessionEl(),
        documentObj: typeof document !== "undefined" ? document : null,
        document: typeof document !== "undefined" ? document : null,
        roomId,
        send: (msg) => sendV11(msg),
        onSend: (msg) => sendV11(msg),
        onEvent: () => {},
      });
    } catch (err) {
      console.warn("[v11] PictureInPictureControllerV11 unavailable:", err);
      v11.pip = null;
    }
  }
  if (typeof api.CanvasDropAndRichPasteV11 === "function" && !v11.dropPaste) {
    try {
      v11.dropPaste = new api.CanvasDropAndRichPasteV11({
        target: v11CanvasEl(),
        container: els.canvasWrap || v11SessionEl(),
        roomId,
        clipHandshake: true,
        waitForInitAck: true,
        send: (msg) => sendV11(msg),
        onSend: (msg) => sendV11(msg),
        onProgress: (evt) => {
          try {
            if (typeof toast === "function" && evt && evt.fileName) {
              const pct = Math.round((evt.percent || 0) * 100);
              if (evt.done) toast(`已传输 ${evt.fileName} (100%)`);
              else if (evt.ok === false) toast(`传输失败 ${evt.fileName}: ${evt.error || "error"}`);
              else if (evt.verified) toast(`传输 ${evt.fileName}: ${pct}%`);
            }
          } catch {}
        },
        onEvent: () => {},
      });
      const canvas = v11CanvasEl();
      if (canvas && typeof v11.dropPaste.attach === "function") {
        try { v11.dropPaste.attach(canvas); } catch {}
      }
    } catch (err) {
      console.warn("[v11] CanvasDropAndRichPasteV11 unavailable:", err);
      v11.dropPaste = null;
    }
  }
}
/** Touch-studio outbound: gamepad.state / input.* / keymap.vkplan.sync. */
function routeV11TouchEvent(msg) {
  try {
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    if (!state.roomId || state.viewOnly) return;
    sendV11(msg);
  } catch {}
}

/** Pen-bridge outbound: input.pen (mirrors the legacy pen gate above). */
function routeV11PenEvent(msg) {
  try {
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    if (!state.roomId || state.viewOnly) return;
    sendV11(msg);
  } catch {}
}

/** Show/hide the touch gamepad studio overlay (hidden by default). */
function toggleV11TouchStudio(next) {
  try {
    const v11 = ensureV11State();
    const open = typeof next === "boolean" ? next : !v11.touchStudioOpen;
    v11.touchStudioOpen = open;
    if (v11._touchRoot) v11._touchRoot.style.display = open ? "" : "none";
    exposeV11State();
    return open;
  } catch {
    return false;
  }
}

/**
 * Touch gamepad studio (mounted into a hidden overlay inside
 * #canvas-wrap; toggled via the capsule button so the desktop view
 * stays clean) + stylus/pen bridge on #remote-canvas.
 */
function bindV11TouchStudio() {
  const v11 = state.v11;
  if (!v11) return;
  const api = typeof window !== "undefined" ? window.YoYoTouchGamepadStudioV11 : null;
  if (!api) return;
  const roomId = state.roomId || "";
  if (typeof api.TouchGamepadStudioV11 === "function" && !v11.touchStudio) {
    try {
      v11.touchStudio = new api.TouchGamepadStudioV11({
        roomId,
        onEvent: (msg) => routeV11TouchEvent(msg),
      });
      try {
        const host = els.canvasWrap || v11SessionEl();
        if (host && typeof document !== "undefined") {
          let wrap = document.getElementById("v11-touch-studio-root");
          if (!wrap) {
            wrap = document.createElement("div");
            wrap.id = "v11-touch-studio-root";
            wrap.style.display = "none";
            wrap.style.position = "absolute";
            wrap.style.inset = "0";
            wrap.style.pointerEvents = "none";
            host.appendChild(wrap);
          }
          v11._touchRoot = wrap;
          if (typeof v11.touchStudio.mount === "function") v11.touchStudio.mount(wrap);
        }
      } catch {}
    } catch (err) {
      console.warn("[v11] TouchGamepadStudioV11 unavailable:", err);
      v11.touchStudio = null;
    }
  }
  if (typeof api.StylusPenInputBridgeV11 === "function" && !v11.penBridge) {
    try {
      // NOTE: the bridge fires both onPen and onEvent for one message;
      // wire only onEvent so each input.pen is forwarded exactly once.
      v11.penBridge = new api.StylusPenInputBridgeV11({
        roomId,
        onEvent: (msg) => routeV11PenEvent(msg),
      });
      const canvas = v11CanvasEl();
      if (canvas && typeof v11.penBridge.attach === "function") {
        try { v11.penBridge.attach(canvas); } catch {}
      }
    } catch (err) {
      console.warn("[v11] StylusPenInputBridgeV11 unavailable:", err);
      v11.penBridge = null;
    }
  }
}
/**
 * Local stats sample (decode/FPS/RTT/bitrate from the WS frame path)
 * into Perf HUD Pro + the capsule pill. Throttled to 4 Hz unless
 * forced; called from recordFrameMetrics on every decoded frame.
 */
function noteV11LocalSample(force) {
  try {
    const v11 = state.v11;
    if (!v11 || (!v11.perfHud && !v11.capsule)) return;
    const nowMs = Date.now();
    if (!force && nowMs - (v11._lastLocalSampleMs || 0) < 250) return;
    v11._lastLocalSampleMs = nowMs;
    let bytes = 0;
    try {
      for (const b of state.byteWindow || []) bytes += b.bytes || 0;
    } catch {}
    const fps = state.fpsWindow ? state.fpsWindow.length : 0;
    const rtt = typeof state.lastRtt === "number" && state.lastRtt >= 0 ? state.lastRtt : null;
    let transport = "ws_relay";
    try {
      transport =
        (state.v10 && state.v10.webrtc && state.v10.webrtc.activePath) ||
        (state.v9 && state.v9.webrtc && state.v9.webrtc.activePath) ||
        transport;
    } catch {}
    const sample = {
      type: "media.qos.stats",
      renderFps: fps,
      recvFps: fps,
      captureFps: fps,
      encodeFps: fps,
      decodeMs: state.lastDecodeMs || 0,
      bitrateMbps: bytes ? (bytes * 8) / 1000000 : 0,
      codec: state.lastCodec || undefined,
      transport,
    };
    if (rtt !== null) {
      sample.rttMs = rtt;
      sample.networkMs = rtt;
    }
    v11.lastQos = sample;
    try {
      if (v11.perfHud && typeof v11.perfHud.pushSample === "function") {
        v11.perfHud.pushSample(sample);
      }
    } catch {}
    updateV11CapsuleTelemetry({
      rttMs: rtt,
      fps,
      transport,
      codec: state.lastCodec,
    });
    exposeV11State();
  } catch {}
}

/**
 * Dispatch one inbound v11 control message to the bound widgets.
 * Returns true when a v11 consumer handled the message. Called from
 * handleControl's default branch (plus display.info /
 * capabilities.report) so unknown types still fall through to the
 * legacy rtc.handleSignal path untouched.
 */
function routeV11Message(msg) {
  try {
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return false;
    const v11 = state.v11;
    if (!v11) return false;
    const t = msg.type;
    let handled = false;
    if (t === "media.qos.stats") {
      v11.lastQos = msg;
      handled = true;
      try {
        if (v11.perfHud && typeof v11.perfHud.handleMessage === "function") {
          handled = v11.perfHud.handleMessage(msg) || handled;
        } else if (v11.perfHud && typeof v11.perfHud.pushSample === "function") {
          v11.perfHud.pushSample(msg);
        }
      } catch {}
      updateV11CapsuleTelemetry({
        rttMs: v11FirstNum(msg.rttMs, msg.networkMs, msg.latencyMs),
        fps: v11FirstNum(msg.renderFps, msg.fps, msg.recvFps),
        transport: msg.transport,
        lossPct: v11FirstNum(msg.lossPct),
        codec: msg.codecName || msg.codec,
      });
    } else if (t === "media.color.config") {
      handled = true;
      v11.lastColorConfig = msg;
      v11.chromaSampling = msg.chromaSampling || msg.chroma || v11.chromaSampling;
      if (typeof msg.bitDepthMinus8 === "number" && isFinite(msg.bitDepthMinus8)) {
        v11.bitDepthMinus8 = Math.max(0, Math.floor(msg.bitDepthMinus8));
      }
      const hdrMode = hdrModeFromColorConfig(msg);
      v11.hdrMode = hdrMode;
      const transfer = hdrMode === 2 ? "hlg" : hdrMode === 1 ? "pq_hdr10" : "sdr";
      const rawPrimaries = msg.colorPrimaries || msg.colorEncoding || msg.primaries || "";
      const colorPrimaries =
        String(rawPrimaries).toLowerCase().indexOf("bt2020") === 0 || hdrMode !== 0 ? "bt2020" : "bt709";
      const fullRange = msg.fullRange === true;
      try {
        enableV10WebGl2Renderer({ hdrMode });
      } catch {}
      try {
        const v9 = state.v9;
        const wc = v9 && v9.webcodecs;
        if (wc && typeof wc.setHdrConfig === "function") {
          wc.setHdrConfig({
            enabled: hdrMode !== 0,
            transfer,
            colorPrimaries,
            fullRange,
            tonemapFallback: true,
          });
        }
        if (v9) {
          const prevProfileKey = v9._webcodecsCodec || null;
          const targetCodec =
            (typeof msg.codec === "string" && msg.codec) ||
            (wc && typeof wc._codec === "string" && wc._codec) ||
            state.lastCodec ||
            "";
          const nextChroma = String(v11.chromaSampling || "420").replace(/:/g, "").trim();
          const normChroma = nextChroma === "444" ? "444" : nextChroma === "422" ? "422" : "420";
          const nextDepth =
            8 +
            (typeof msg.bitDepthMinus8 === "number" && isFinite(msg.bitDepthMinus8)
              ? Math.max(0, Math.floor(msg.bitDepthMinus8))
              : typeof v11.bitDepthMinus8 === "number" && isFinite(v11.bitDepthMinus8)
                ? Math.max(0, Math.floor(v11.bitDepthMinus8))
                : hdrMode !== 0 && (targetCodec === "h265" || targetCodec === "av1")
                  ? 2
                  : 0);
          const nextProfileKey = `${targetCodec}|${nextDepth}|${normChroma}|${transfer}|${colorPrimaries}|${fullRange ? "full" : "limited"}`;
          const invalidatedActiveProfile = Boolean(prevProfileKey && prevProfileKey !== nextProfileKey);
          if (invalidatedActiveProfile || !prevProfileKey) {
            v9._webcodecsCodec = null;
          }
          if (invalidatedActiveProfile) {
            if (wc && typeof wc.reset === "function") {
              try { wc.reset(); } catch {}
            }
            if (typeof sendV9 === "function") {
              try {
                sendV9({
                  type: "media.pli",
                  reason: "color-config-changed",
                  codec: targetCodec || undefined,
                });
              } catch {}
            }
          }
        }
      } catch {}
      try {
        if (v11.perfHud && typeof v11.perfHud.handleMessage === "function") {
          v11.perfHud.handleMessage(msg);
        }
      } catch {}
      try {
        if (v11.capsule && typeof v11.capsule.syncColorConfig === "function") {
          v11.capsule.syncColorConfig(msg);
        }
      } catch {}
      updateV11CapsuleTelemetry({
        codec: msg.codecName || msg.codec,
        transport: msg.transport,
      });
      exposeV11State();
    } else if (t === "media.quirks.report") {
      v11.lastQuirks = msg;
      handled = true;
    } else if (t === "privacy.curtain.state") {
      v11.privacyMode = msg.mode || msg.state || msg.privacyMode || v11.privacyMode;
      handled = true;
    } else if (t === "healthd.status") {
      v11.lastHealth = msg;
      handled = true;
    } else if (t === "session.window.list.res" || t === "session.window.list_received") {
      handled = true;
      v11.lastWindowList = msg.windows || msg;
      try {
        if (v11.multiMon && typeof v11.multiMon.handleWindowList === "function") {
          v11.multiMon.handleWindowList(msg);
        }
      } catch {}
    } else if (t === "capabilities.report") {
      handled = true;
      try {
        if (v11.capsule && typeof v11.capsule.setAbilities === "function") {
          v11.capsule.setAbilities(msg.abilities || msg);
        }
      } catch {}
    } else if (t === "display.info") {
      handled = true;
      try {
        if (v11.multiMon && typeof v11.multiMon.setScreens === "function") {
          v11.multiMon.setScreens(msg.displays || msg.screens || msg);
        }
      } catch {}
    } else if (t === "rtc.stats") {
      handled = true;
      try {
        if (v11.perfHud && typeof v11.perfHud.pushSample === "function") {
          v11.perfHud.pushSample(msg);
        }
      } catch {}
      updateV11CapsuleTelemetry({
        rttMs: v11FirstNum(msg.rttMs),
        fps: v11FirstNum(msg.fps, msg.renderFps),
        transport: msg.transport || msg.activePath,
        lossPct: v11FirstNum(msg.lossPct),
        codec: msg.codec,
      });
    } else if (t.startsWith("clip.") || t === "file.parallel.ack" || t === "file.parallel.resume") {
      handled = true;
      try {
        if (v11.dropPaste && typeof v11.dropPaste.handleRemoteMessage === "function") {
          v11.dropPaste.handleRemoteMessage(msg);
        } else if (t.startsWith("clip.") && v11.dropPaste && typeof v11.dropPaste.noteRemoteContent === "function") {
          v11.dropPaste.noteRemoteContent(msg);
        }
      } catch {}
    }
    if (handled) exposeV11State();
    return handled;
  } catch {
    return false;
  }
}

/** Tear down every v11 widget + overlay; safe to call repeatedly. */
function teardownV11Session() {
  try {
    const v11 = state.v11;
    if (!v11) return;
    try {
      if (v11._pollTimer) {
        clearTimeout(v11._pollTimer);
        v11._pollTimer = null;
      }
    } catch {}
    try {
      if (v11.penBridge && typeof v11.penBridge.detach === "function") v11.penBridge.detach();
    } catch {}
    try {
      if (v11.dropPaste && typeof v11.dropPaste.detach === "function") v11.dropPaste.detach();
      else if (v11.dropPaste && typeof v11.dropPaste.destroy === "function") v11.dropPaste.destroy();
    } catch {}
    try {
      if (v11.touchStudio && typeof v11.touchStudio.destroy === "function") v11.touchStudio.destroy();
    } catch {}
    try {
      if (v11._touchRoot && v11._touchRoot.parentNode) {
        v11._touchRoot.parentNode.removeChild(v11._touchRoot);
      }
    } catch {}
    try {
      if (v11.pip) {
        let p = null;
        if (typeof v11.pip.exitPictureInPicture === "function") p = v11.pip.exitPictureInPicture();
        else if (typeof v11.pip.exitMiniWindow === "function") p = v11.pip.exitMiniWindow();
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
    } catch {}
    try {
      if (v11.multiMon) {
        if (typeof v11.multiMon.teardown === "function") v11.multiMon.teardown();
        else if (typeof v11.multiMon.destroy === "function") v11.multiMon.destroy();
      }
    } catch {}
    try {
      if (v11.perfHud && typeof v11.perfHud.destroy === "function") v11.perfHud.destroy();
    } catch {}
    try {
      if (v11.capsule) {
        if (typeof v11.capsule.destroy === "function") v11.capsule.destroy();
        else if (v11.capsule && typeof v11.capsule.unmount === "function") v11.capsule.unmount();
      }
    } catch {}
    v11.capsule = null;
    v11.perfHud = null;
    v11.multiMon = null;
    v11.pip = null;
    v11.dropPaste = null;
    v11.touchStudio = null;
    v11.penBridge = null;
    v11._touchRoot = null;
    v11.touchStudioOpen = false;
    v11._boundRoomId = null;
    v11._lastLocalSampleMs = 0;
    v11._popoutFrameSeq = 0;
    v11._popoutFrameInFlight = false;
    v11.activePopoutCount = 0;
    exposeV11State();
  } catch {}
}

function v11AllBound() {
  const v11 = state.v11;
  return Boolean(
    v11 &&
      v11.capsule &&
      v11.perfHud &&
      v11.multiMon &&
      v11.pip &&
      v11.dropPaste &&
      v11.touchStudio &&
      v11.penBridge
  );
}

/**
 * Idempotent v11 binder. Safe to call repeatedly: each widget
 * constructs at most once per session, absent globals (happy-dom)
 * are skipped silently, and roomIds/telemetry stay in sync.
 */
function bindV11Features() {
  ensureV11State();
  exposeV11State();
  if (isPopoutViewerMode()) {
    bindV11MultiMonPip();
    exposeV11State();
    return;
  }
  bindV11Capsule();
  bindV11PerfHud();
  bindV11MultiMonPip();
  bindV11TouchStudio();
  sendV11RoomId();
  // Replay the last known QoS sample into a freshly bound Perf HUD.
  try {
    const v11 = state.v11;
    if (v11.lastQos && v11.perfHud && typeof v11.perfHud.pushSample === "function") {
      v11.perfHud.pushSample(v11.lastQos);
    }
  } catch {}
  // Keep the capsule view-only gate in sync with the session toolbar.
  try {
    const cap = state.v11 && state.v11.capsule;
    if (cap && typeof cap.setViewOnly === "function") cap.setViewOnly(!!state.viewOnly);
  } catch {}
  exposeV11State();
  if (!v11AllBound() && !state.v11._pollTimer) {
    let attempts = 0;
    const poll = () => {
      attempts += 1;
      bindV11Features();
      if (v11AllBound() || attempts >= 20) {
        state.v11._pollTimer = null;
        return;
      }
      state.v11._pollTimer = setTimeout(poll, 250);
    };
    state.v11._pollTimer = setTimeout(poll, 250);
  }
}

// ---------------------------------------------------------------------------
// v12 live device wall pro + quick-assist modal
// (window.__yoyoV12 = { deviceWall, quickAssist, thumbnailsReceived })
// ---------------------------------------------------------------------------
//
// Loading contract (see index.html): v12-device-wall-pro.js /
// v12-quick-assist-modal.js are classic UMD scripts loaded BEFORE app.js,
// so their globals (window.YoYoDeviceWallProV12 / YoYoQuickAssistModalV12)
// are normally present already; bindV12Features() still runs lazily + on
// DOMContentLoaded + bounded poll so happy-dom (which never fetches
// scripts) degrades silently. Every widget is constructed at most once
// and every DOM / fetch touchpoint is guarded, so the v1-v11 paths stay
// untouched when a v12 global or API is unavailable.

function ensureV12State() {
  if (!state.v12) {
    state.v12 = {
      deviceWall: null,
      quickAssist: null,
      thumbnailsReceived: 0,
      _pollTimer: null,
      _wallRoot: null,
      _quickRoot: null,
      _createCode: null,
    };
  }
  return state.v12;
}

/** Expose the live v12 state object as window.__yoyoV12 (same reference). */
function exposeV12State() {
  try {
    const w = typeof window !== "undefined" ? window : globalThis;
    if (w) {
      w.__yoyoV12 = ensureV12State();
      try { w.bindV12Features = bindV12Features; } catch {}
    }
  } catch {}
}

function v12FetchFn() {
  try {
    if (typeof fetch !== "function") return null;
    // Delegate to authFetch so 401/429 handling applies to v12 submodules too.
    return (url, opts) => authFetch(url, opts);
  } catch {
    return null;
  }
}

/** 1-click instant control: join the device room (same path as the
 *  legacy device-card button in renderDevices()). */
function startSession(deviceId) {
  if (!deviceId) return false;
  state.lastJoinDeviceId = deviceId;
  send({ v: 1, type: "room.join", deviceId });
  return true;
}

/** Push the live device list into the v12 wall (no-op until bound). */
function syncV12DeviceWall() {
  try {
    const v12 = state.v12;
    if (!v12 || !v12.deviceWall || typeof v12.deviceWall.setDevices !== "function") return;
    v12.deviceWall.setDevices(state.devices || []);
  } catch {}
}

function v12WallRootEl() {
  try {
    if (typeof document === "undefined") return null;
    let el = document.getElementById("v12-device-wall-root");
    if (el) return el;
    const pane = document.getElementById("pane-devices");
    if (!pane) return null;
    el = document.createElement("div");
    el.id = "v12-device-wall-root";
    const list = document.getElementById("device-list");
    if (list && list.parentNode) list.parentNode.insertBefore(el, list.nextSibling);
    else pane.appendChild(el);
    return el;
  } catch {
    return null;
  }
}

function v12QuickRootEl() {
  try {
    if (typeof document === "undefined") return null;
    let el = document.getElementById("v12-quick-assist-root");
    if (el) return el;
    const pane = document.getElementById("pane-assist");
    if (!pane) return null;
    el = document.createElement("div");
    el.id = "v12-quick-assist-root";
    pane.appendChild(el);
    return el;
  } catch {
    return null;
  }
}

/**
 * REST thumbnail poll for one device: GET /api/v1/devices/:id/thumbnail
 * (cached-thumbnail JSON carrying a dataUrl). Resolves to a data URL
 * string, or null when nothing is cached yet — never rejects, so the
 * wall tick loop cannot be poisoned by a 404/offline transport.
 */
async function fetchV12Thumbnail(id) {
  try {
    if (typeof fetch !== "function" || !state.token || state.roomId) return null;
    const url = "/api/v1/devices/" + encodeURIComponent(String(id)) + "/thumbnail";
    const res = await authFetch(url);
    if (!res || res.ok === false) return null;
    const data = res && typeof res.json === "function" ? await res.json().catch(() => null) : null;
    if (!data || typeof data !== "object") return null;
    const nested =
      data.thumbnail && typeof data.thumbnail === "object" ? data.thumbnail.dataUrl : null;
    const thumb = data.dataUrl || nested || data.thumbnail || data.thumbnailUrl || data.url;
    return typeof thumb === "string" && thumb ? thumb : null;
  } catch {
    return null;
  }
}

function bindV12DeviceWall() {
  const v12 = ensureV12State();
  if (v12.deviceWall) {
    syncV12DeviceWall();
    return v12.deviceWall;
  }
  const apiObj = typeof window !== "undefined" ? window.YoYoDeviceWallProV12 : null;
  const Ctor =
    apiObj && (typeof apiObj.DeviceWallProV12 === "function" ? apiObj.DeviceWallProV12 : apiObj);
  if (typeof Ctor !== "function") return null;
  try {
    const wall = new Ctor({
      document: typeof document !== "undefined" ? document : null,
      window: typeof window !== "undefined" ? window : null,
      // WOL: the wall POSTs /api/v1/devices/:id/wol through this fetch.
      fetch: v12FetchFn(),
      devices: state.devices || [],
      // 1-click instant control -> startSession (room.join).
      onControl: (info) => {
        try {
          const id =
            info && (info.deviceId || (info.device && info.device.id)) ||
            (info && info.id) || null;
          if (id) startSession(id);
        } catch {}
      },
      onWake: (result) => {
        try {
          if (result && result.ok) toast("WoL 唤醒包已发送");
        } catch {}
      },
      fetchThumbnail: (id) => fetchV12Thumbnail(id),
      isHidden: () => {
        try {
          return !!(typeof document !== "undefined" && document.hidden);
        } catch {
          return false;
        }
      },
    });
    v12.deviceWall = wall;
    const rootEl = v12WallRootEl();
    v12._wallRoot = rootEl;
    if (rootEl && typeof wall.mount === "function") {
      try { wall.mount(rootEl); } catch {}
    }
    syncV12DeviceWall();
    try {
      if (typeof wall.startWall === "function") wall.startWall();
    } catch {}
    exposeV12State();
    return wall;
  } catch (err) {
    console.warn("[v12] DeviceWallProV12 unavailable:", err);
    return null;
  }
}

/**
 * Register a freshly generated host code with the server:
 * POST /api/v1/quick-assist/create. Fire-and-forget and deduped per
 * code; skipped until login (state.token) so a pre-login mount in
 * happy-dom never fires a stray request. If the server answers with
 * its own authoritative 9-digit code, adopt it for display.
 */
function postV12QuickAssistCreate(hostCode) {
  try {
    if (!hostCode || !hostCode.code || typeof fetch !== "function") return;
    if (!state.token) return;
    const v12 = ensureV12State();
    if (v12._createCode === hostCode.code) return;
    v12._createCode = hostCode.code;
    const body = {
      code: hostCode.code,
      formatted: hostCode.formatted || null,
      expiresAt: hostCode.expiresAt || null,
      ttlMs: hostCode.ttlMs || null,
    };
    Promise.resolve(
      authFetch("/api/v1/quick-assist/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    )
      .then((res) => (res && typeof res.json === "function" ? res.json().catch(() => null) : null))
      .then((data) => {
        try {
          const qa = state.v12 && state.v12.quickAssist;
          const code = data && (data.code || data.assistCode);
          if (
            qa && typeof code === "string" && /^\d{9}$/.test(code) &&
            code !== body.code && qa._code === body.code
          ) {
            qa._code = code;
            if (typeof qa.tick === "function") qa.tick();
          }
        } catch {}
      })
      .catch(() => {
        try { ensureV12State()._createCode = null; } catch {}
      });
  } catch {}
}

/** Emergency revoke: notify the server via POST /api/v1/quick-assist/revoke. */
function postV12QuickAssistRevoke(info) {
  try {
    if (typeof fetch !== "function") return;
    const session = (info && info.session) || null;
    const body = {
      code: (session && session.code) || null,
      guestId: (session && session.guestId) || null,
      sessionId: (session && session.sessionId) || (info && info.sessionId) || null,
      reason: (info && info.reason) || "emergency_revoke",
    };
    try {
      send({ v: 1, type: "quick-assist.revoke", guestId: body.guestId, reason: body.reason });
    } catch {}
    if (!state.token) return;
    Promise.resolve(
      authFetch("/api/v1/quick-assist/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    )
      .then((res) => (res && typeof res.json === "function" ? res.json().catch(() => null) : null))
      .catch(() => {});
  } catch {}
}

function bindV12QuickAssist() {
  const v12 = ensureV12State();
  if (v12.quickAssist) {
    // A code generated pre-login still needs its /create registration.
    try {
      const qa = v12.quickAssist;
      if (typeof qa.getHostCode === "function") postV12QuickAssistCreate(qa.getHostCode());
    } catch {}
    return v12.quickAssist;
  }
  const apiObj = typeof window !== "undefined" ? window.YoYoQuickAssistModalV12 : null;
  const Ctor =
    apiObj && (typeof apiObj.QuickAssistModalV12 === "function" ? apiObj.QuickAssistModalV12 : apiObj);
  if (typeof Ctor !== "function") return null;
  try {
    const qa = new Ctor({
      document: typeof document !== "undefined" ? document : null,
      window: typeof window !== "undefined" ? window : null,
      // Guest connect: the modal POSTs /api/v1/quick-assist/connect itself.
      fetch: v12FetchFn(),
      onCodeChange: (hostCode) => { postV12QuickAssistCreate(hostCode); },
      onConnect: (payload) => {
        try {
          send({
            v: 1, type: "quick-assist.connect",
            code: payload && payload.code || null,
            guestName: state.username || null,
          });
        } catch {}
      },
      onAccept: (info) => {
        try {
          const s = (info && info.session) || {};
          send({
            v: 1, type: "quick-assist.accept",
            guestId: s.guestId || null, code: s.code || null,
            permissions: s.permissions || null,
          });
        } catch {}
      },
      onDecline: (info) => {
        try {
          const g = (info && info.guest) || {};
          send({ v: 1, type: "quick-assist.decline", guestId: g.guestId || null });
        } catch {}
      },
      onRevoke: (info) => { postV12QuickAssistRevoke(info); },
    });
    v12.quickAssist = qa;
    const rootEl = v12QuickRootEl();
    v12._quickRoot = rootEl;
    if (rootEl && typeof qa.mount === "function") {
      try { qa.mount(rootEl); } catch {}
    }
    exposeV12State();
    return qa;
  } catch (err) {
    console.warn("[v12] QuickAssistModalV12 unavailable:", err);
    return null;
  }
}

/** Normalize any WS consent push into the modal's guest shape. */
function v12GuestFromMessage(msg) {
  const guest =
    msg && typeof msg.guest === "object" && msg.guest ? msg.guest : {};
  const perms =
    (msg && typeof msg.permissions === "object" && msg.permissions) ||
    (typeof guest.permissions === "object" && guest.permissions) ||
    null;
  const out = {
    guestId: msg.guestId || guest.guestId || guest.id || msg.requestId || "guest",
    guestName: msg.guestName || guest.guestName || guest.name || msg.from || "Guest",
    ip: msg.ip || msg.guestIp || guest.ip || "",
  };
  if (perms) out.permissions = perms;
  else if (msg.requestedMode) out.permissions = { viewOnly: msg.requestedMode !== "control" };
  return out;
}

/**
 * WS routing for v12: device.thumbnail live pushes into the wall
 * (counted on thumbnailsReceived) and quick-assist consent lifecycle
 * into the modal. Returns true when the message was v12-owned.
 */
function routeV12Message(msg) {
  try {
    if (!msg || typeof msg.type !== "string") return false;
    const type = msg.type;
    const v12 = ensureV12State();

    if (type === "device.thumbnail" || type === "device.thumbnail.updated") {
      v12.thumbnailsReceived += 1;
      const payload =
        msg.payload && typeof msg.payload === "object" ? msg.payload : msg;
      const deviceId =
        payload.deviceId != null ? String(payload.deviceId) :
        payload.id != null ? String(payload.id) : null;
      const dataUrl =
        payload.dataUrl || payload.thumbnail || payload.thumbnailUrl || payload.image || null;
      if (deviceId && typeof dataUrl === "string" && dataUrl) {
        // Merge into the legacy list so renderDevices() syncs preserve it.
        try {
          for (const dev of state.devices || []) {
            if (String(dev.id) === deviceId) { dev.thumbnail = dataUrl; break; }
          }
        } catch {}
      }
      const wall = v12.deviceWall;
      if (wall) {
        let applied = null;
        try {
          if (typeof wall.handleMessage === "function") applied = wall.handleMessage(msg);
        } catch {}
        if (!applied && deviceId) {
          try {
            if (typeof wall.upsertDevice === "function") {
              wall.upsertDevice({
                id: deviceId,
                online: payload.online != null ? payload.online : true,
                thumbnail: dataUrl || undefined,
                rttMs: payload.rttMs != null ? payload.rttMs : undefined,
              });
            }
            if (dataUrl && typeof wall.applyThumbnail === "function") {
              wall.applyThumbnail(deviceId, dataUrl, payload);
            }
          } catch {}
        }
      }
      exposeV12State();
      return true;
    }

    if (
      type === "device.latency" || type === "device.rtt" ||
      type === "device.online" || type === "device.offline"
    ) {
      const wall = v12.deviceWall;
      if (wall && typeof wall.handleMessage === "function") {
        try { wall.handleMessage(msg); } catch {}
      }
      return true;
    }

    const consentTypes = [
      "assist.confirm.request",
      "quick-assist.guest.request",
      "quick-assist.consent.request",
      "quick-assist.request",
      "quick-assist.guest.incoming",
      "guest.assist.request",
      "assist.guest.request",
    ];
    if (consentTypes.indexOf(type) >= 0) {
      const qa = v12.quickAssist;
      if (qa && typeof qa.showIncomingGuest === "function") {
        try { qa.showIncomingGuest(v12GuestFromMessage(msg)); } catch {}
        try {
          if (v12._quickRoot) showPane("assist");
        } catch {}
      }
      return true;
    }

    if (
      type === "quick-assist.revoked" || type === "quick-assist.revoke" ||
      type === "quick-assist.cancel"
    ) {
      const qa = v12.quickAssist;
      if (qa && typeof qa.emergencyRevoke === "function") {
        try { qa.emergencyRevoke(msg.reason || "revoked"); } catch {}
      }
      return true;
    }

    if (type === "quick-assist.accepted" || type === "quick-assist.declined") {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

function v12AllBound() {
  const v12 = state.v12;
  return Boolean(v12 && v12.deviceWall && v12.quickAssist);
}

/**
 * Idempotent v12 binder. Safe to call repeatedly: each widget
 * constructs at most once per session, absent globals (happy-dom)
 * are skipped silently, and the device list stays in sync.
 */
function bindV12Features() {
  try {
    ensureV12State();
    bindV12DeviceWall();
    bindV12QuickAssist();
    syncV12DeviceWall();
    exposeV12State();
  } catch {}
  // Bounded catch-up poll for globals that land after app.js (v8/v9/v11
  // pattern): classic v12 scripts normally arrive before app.js, but a
  // late/injected global still binds within ~5s, then polling stops.
  try {
    const v12 = ensureV12State();
    if (!v12AllBound() && !v12._pollTimer) {
      let attempts = 0;
      const poll = () => {
        attempts += 1;
        try {
          bindV12DeviceWall();
          bindV12QuickAssist();
          syncV12DeviceWall();
          exposeV12State();
        } catch {}
        if (v12AllBound() || attempts >= 20) {
          v12._pollTimer = null;
          return;
        }
        v12._pollTimer = setTimeout(poll, 250);
      };
      v12._pollTimer = setTimeout(poll, 250);
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Electron Desktop Shell Preload Bridge (`window.yoyoDesktopShell`)
// ---------------------------------------------------------------------------

function getDesktopShellBridge() {
  return typeof window !== "undefined" && window.yoyoDesktopShell && typeof window.yoyoDesktopShell === "object"
    ? window.yoyoDesktopShell
    : null;
}

function parsePopoutQueryParams() {
  try {
    const search = typeof window !== "undefined" && window.location && typeof window.location.search === "string"
      ? window.location.search
      : "";
    if (!search) return null;
    const params = new URLSearchParams(search);
    if (params.get("popout") !== "1") return null;
    return {
      active: true,
      displayId: params.get("displayId") || null,
      screenId: params.get("screenId") || params.get("displayId") || null,
      roomId: params.get("roomId") || null,
      label: params.get("label") || "",
      mode: params.get("mode") || "popout",
    };
  } catch {
    return null;
  }
}

function ensureDesktopShellState() {
  if (!state.desktopShell) {
    state.desktopShell = {
      available: false,
      bound: false,
      platformInfo: null,
      displays: [],
      agentStatus: null,
      autostart: null,
      permissions: null,
      hostdStatus: null,
      updateStatus: null,
      _lastRuntimeDegraded: false,
      privacyCurtain: false,
      fullscreenLock: false,
      lastDeepLink: null,
      popoutMeta: null,
      unsubscribers: [],
    };
  }
  return state.desktopShell;
}

function exposeDesktopShellState() {
  try {
    if (typeof window !== "undefined") {
      window.__yoyoDesktopShellState = ensureDesktopShellState();
      window.__yoyoDesktopShellActions = {
        refreshDesktopShellDiagnostics,
        toggleDesktopShellAutostart,
        checkDesktopShellUpdates,
        downloadDesktopShellUpdate,
        installDesktopShellUpdate,
      };
    }
  } catch {}
}

function isDesktopPermissionMissing(status) {
  if (typeof status !== "string") return false;
  const s = status.trim().toLowerCase();
  return s === "denied" || s === "missing" || s === "not-determined" || s === "restricted" || s === "unavailable" || s === "prompt";
}

function normalizeDesktopPermissionStatus(status) {
  if (typeof status !== "string") return "";
  return status.trim().toLowerCase();
}

function isDesktopPermissionNotApplicable(status) {
  const s = normalizeDesktopPermissionStatus(status);
  return s === "not_required" || s === "not-required" || s === "not_applicable" || s === "not-applicable";
}

function formatDesktopPermissionState(status) {
  if (typeof status !== "string" || !status.trim()) return "未知";
  const s = status.trim().toLowerCase();
  if (s === "granted") return "已授权";
  if (s === "denied") return "已拒绝";
  if (s === "not-determined" || s === "not_determined") return "未授权";
  if (s === "missing") return "缺失";
  if (s === "restricted") return "受限";
  if (s === "unavailable") return "不可用";
  if (s === "unknown") return "未知";
  if (isDesktopPermissionNotApplicable(s)) return "无需";
  return status;
}

function formatHostdDetail(hostdStatus) {
  if (!hostdStatus || typeof hostdStatus !== "object") return "";
  const parts = [];
  if (hostdStatus.url) parts.push(String(hostdStatus.url));
  if (hostdStatus.running) {
    const info = hostdStatus.hostd && typeof hostdStatus.hostd === "object" ? hostdStatus.hostd : null;
    if (info && typeof info.pid === "number") parts.push(`PID ${info.pid}`);
    if (info && typeof info.uptimeSec === "number" && Number.isFinite(info.uptimeSec)) {
      parts.push(`uptime ${Math.max(0, Math.round(info.uptimeSec))}s`);
    } else if (info && typeof info.uptimeMs === "number" && Number.isFinite(info.uptimeMs)) {
      parts.push(`uptime ${Math.max(0, Math.round(info.uptimeMs / 1000))}s`);
    }
  } else if (hostdStatus.error) {
    parts.push(String(hostdStatus.error));
  }
  return parts.join(" · ");
}

function renderDesktopShellStatusPanel() {
  try {
    if (typeof document === "undefined") return;
    const section = document.getElementById("desktop-host-status");
    if (!section) return;
    const ds = ensureDesktopShellState();
    const shell = getDesktopShellBridge();
    if (!ds.available || !shell) {
      section.hidden = true;
      return;
    }
    section.hidden = false;

    // 1. Launch at Login checkbox
    const autostartChk = document.getElementById("chk-desktop-autostart");
    const autostartDetail = document.getElementById("desktop-autostart-detail");
    const canSetAutostart = typeof shell.setAutostart === "function";
    const autostartSupported = !ds.autostart || ds.autostart.supported !== false;
    if (autostartChk) {
      autostartChk.checked = Boolean(ds.autostart && ds.autostart.enabled === true);
      autostartChk.disabled = !canSetAutostart || !autostartSupported;
    }
    if (autostartDetail) {
      if (ds.autostart && typeof ds.autostart === "object") {
        if (ds.autostart.supported === false) {
          autostartDetail.textContent = ds.autostart.detail || "当前环境不支持开机自启";
        } else if (ds.autostart.detail) {
          autostartDetail.textContent = ds.autostart.detail;
        } else if (ds.autostart.mechanism) {
          autostartDetail.textContent = `${ds.autostart.enabled ? "已开启" : "未开启"} · ${ds.autostart.mechanism}`;
        } else {
          autostartDetail.textContent = ds.autostart.enabled ? "已开启" : "未开启";
        }
      } else {
        autostartDetail.textContent = "";
      }
    }

    // 2. yoyo-hostd supervisor health badge
    const badgeEl = document.getElementById("desktop-hostd-badge");
    const detailEl = document.getElementById("desktop-hostd-detail");
    if (badgeEl) {
      badgeEl.classList.remove("is-ok", "is-bad", "is-unknown");
      if (ds.hostdStatus && typeof ds.hostdStatus === "object") {
        if (ds.hostdStatus.running === true) {
          badgeEl.classList.add("is-ok");
          badgeEl.dataset.status = "running";
          badgeEl.textContent = "yoyo-hostd: Running";
        } else {
          badgeEl.classList.add("is-bad");
          badgeEl.dataset.status = "unreachable";
          badgeEl.textContent = "yoyo-hostd: Unreachable";
        }
      } else {
        badgeEl.classList.add("is-unknown");
        badgeEl.dataset.status = "unknown";
        badgeEl.textContent = "yoyo-hostd: 未检测";
      }
    }
    if (detailEl) {
      detailEl.textContent = formatHostdDetail(ds.hostdStatus);
    }

    // 2b. Application update banner & Check / Download / Restart to Install controls
    const updateBannerEl = document.getElementById("desktop-update-banner");
    const updateStatusEl = document.getElementById("desktop-update-status");
    const checkBtn = document.getElementById("btn-desktop-update-check");
    const downloadBtn = document.getElementById("btn-desktop-update-download");
    const installBtn = document.getElementById("btn-desktop-update-install");
    const upd = ds.updateStatus && typeof ds.updateStatus === "object" ? ds.updateStatus : null;
    const updState = upd && typeof upd.status === "string" ? upd.status : "idle";
    if (updateBannerEl) {
      updateBannerEl.dataset.status = updState;
    }
    if (updateStatusEl) {
      const ver = upd && upd.latestVersion ? `v${upd.latestVersion}` : "";
      if (updState === "checking") {
        updateStatusEl.textContent = "正在检查更新…";
      } else if (updState === "available") {
        updateStatusEl.textContent = ver ? `发现新版本 ${ver}，可下载更新` : "发现新版本，可下载更新";
      } else if (updState === "downloading") {
        const pct = typeof upd.percent === "number" && Number.isFinite(upd.percent)
          ? `${Math.round(Math.max(0, Math.min(100, upd.percent)))}%`
          : "…";
        updateStatusEl.textContent = `正在下载更新 (${pct})`;
      } else if (updState === "downloaded") {
        updateStatusEl.textContent = ver ? `更新 ${ver} 已下载完成，重启即可安装` : "更新已下载完成，重启即可安装";
      } else if (updState === "not-available") {
        updateStatusEl.textContent = "当前已是最新版本";
      } else if (updState === "error") {
        updateStatusEl.textContent = `更新失败: ${upd.error || upd.reason || "未知错误"}`;
      } else if (upd && upd.reason === "no-update-feed-configured") {
        updateStatusEl.textContent = "未配置更新源 (YOYO_UPDATE_URL)";
      } else {
        updateStatusEl.textContent = "点击检查更新";
      }
    }
    if (checkBtn) {
      checkBtn.disabled = typeof shell.checkForUpdates !== "function" || updState === "checking" || updState === "downloading";
    }
    if (downloadBtn) {
      downloadBtn.hidden = updState !== "available";
      downloadBtn.disabled = typeof shell.downloadUpdate !== "function";
    }
    if (installBtn) {
      installBtn.hidden = updState !== "downloaded";
      installBtn.disabled = typeof shell.quitAndInstall !== "function";
    }

    // 2c. Embedded runtime crash circuit-breaker alert
    const runtimeAlertEl = document.getElementById("desktop-runtime-alert");
    if (runtimeAlertEl) {
      const agentSt = ds.agentStatus && typeof ds.agentStatus === "object" ? ds.agentStatus : null;
      const degradedRoles = [];
      if (agentSt && agentSt.agentCircuitOpen) degradedRoles.push("Agent");
      if (agentSt && agentSt.serverCircuitOpen) degradedRoles.push("Server");
      if (degradedRoles.length > 0) {
        runtimeAlertEl.hidden = false;
        runtimeAlertEl.textContent = `内置运行环境异常 (${degradedRoles.join(" / ")})：连续崩溃触发熔断，已暂停自动重启，请检查日志后手动重启。`;
      } else {
        runtimeAlertEl.hidden = true;
        runtimeAlertEl.textContent = "";
      }
    }

    // 3. OS Permission Preflight summary & remediation banner
    const summaryEl = document.getElementById("desktop-permissions-summary");
    const bannerEl = document.getElementById("desktop-permissions-remediation");
    const bannerTitleEl = document.getElementById("desktop-permissions-remediation-title");
    const bannerListEl = document.getElementById("desktop-permissions-remediation-list");
    const perms = ds.permissions && typeof ds.permissions === "object" ? ds.permissions : null;

    if (summaryEl) {
      summaryEl.textContent = "";
      if (!perms) {
        const chip = document.createElement("span");
        chip.className = "desktop-perm-chip";
        chip.textContent = "OS 权限自检: 未检测";
        summaryEl.appendChild(chip);
      } else {
        const inputStatus = perms.uinput !== undefined ? perms.uinput : perms.inputDevice;
        const items = [
          { key: "screenRecording", label: "屏幕录制 (Screen Recording)", status: perms.screenRecording },
          { key: "accessibility", label: "辅助功能 (Accessibility)", status: perms.accessibility },
          { key: "uinput", label: "输入注入 (uinput)", status: inputStatus },
        ];
        const checkedItems = [];
        const missingItems = [];
        for (const item of items) {
          if (item.status === undefined || item.status === null || isDesktopPermissionNotApplicable(item.status)) continue;
          const normalizedStatus = normalizeDesktopPermissionStatus(item.status);
          const missing = isDesktopPermissionMissing(item.status);
          checkedItems.push({ ...item, normalizedStatus, missing });
          if (missing) missingItems.push(item);
          const chip = document.createElement("span");
          chip.className = `desktop-perm-chip ${normalizedStatus === "granted" ? "is-ok" : (missing ? "is-warn" : "")}`;
          chip.dataset.permission = item.key;
          chip.dataset.status = String(item.status);
          chip.textContent = `${item.label}: ${formatDesktopPermissionState(item.status)}`;
          summaryEl.appendChild(chip);
        }

        const remediationHints = Array.isArray(perms.remediation)
          ? perms.remediation.filter((line) => typeof line === "string" && line.trim())
          : [];
        const hasIssues = missingItems.length > 0 || remediationHints.length > 0;

        if (!hasIssues) {
          const allGranted = !perms.error &&
            checkedItems.length > 0 &&
            checkedItems.every((i) => i.normalizedStatus === "granted") &&
            perms.captureReady !== false &&
            perms.inputReady !== false;
          const statusChip = document.createElement("span");
          if (allGranted) {
            statusChip.className = "desktop-perm-chip is-ok";
            statusChip.dataset.status = "healthy";
            statusChip.textContent = "OS 权限自检: 全部就绪 (All permissions granted)";
          } else {
            statusChip.className = "desktop-perm-chip";
            statusChip.dataset.status = perms.error ? "unavailable" : "unconfirmed";
            statusChip.textContent = perms.error
              ? `OS 权限自检: 暂不可用 (${perms.error})`
              : "OS 权限自检: 未确认 (Permissions unconfirmed)";
          }
          summaryEl.prepend(statusChip);
        }

        if (bannerEl) {
          if (hasIssues) {
            bannerEl.hidden = false;
            if (bannerTitleEl) {
              const missingLabels = missingItems.map((i) => i.label).join("、");
              bannerTitleEl.textContent = missingLabels
                ? `缺少系统权限 (${missingLabels})，远程控制或画面采集可能受限：`
                : "系统权限预检提示：";
            }
            if (bannerListEl) {
              bannerListEl.textContent = "";
              const lines = remediationHints.length > 0
                ? remediationHints
                : missingItems.map((i) => `请在系统设置中授予「${i.label}」权限后点击刷新。`);
              for (const line of lines) {
                const li = document.createElement("li");
                li.textContent = line;
                bannerListEl.appendChild(li);
              }
            }
          } else {
            bannerEl.hidden = true;
            if (bannerTitleEl) bannerTitleEl.textContent = "";
            if (bannerListEl) bannerListEl.textContent = "";
          }
        }
      }
    }
    if (!perms && bannerEl) {
      bannerEl.hidden = true;
    }
  } catch {}
}

async function refreshDesktopShellDiagnostics() {
  const ds = ensureDesktopShellState();
  const shell = getDesktopShellBridge();
  if (!shell) {
    ds.available = false;
    exposeDesktopShellState();
    renderDesktopShellStatusPanel();
    return { autostart: ds.autostart, permissions: ds.permissions, hostdStatus: ds.hostdStatus };
  }

  const tasks = [];

  if (typeof shell.getAutostart === "function") {
    tasks.push(
      Promise.resolve()
        .then(() => shell.getAutostart())
        .then((res) => { ds.autostart = res && typeof res === "object" ? res : null; })
        .catch(() => {})
    );
  }

  if (typeof shell.getPermissions === "function") {
    tasks.push(
      Promise.resolve()
        .then(() => shell.getPermissions())
        .then((res) => { ds.permissions = res && typeof res === "object" ? res : null; })
        .catch(() => {})
    );
  }

  if (typeof shell.getHostdStatus === "function") {
    tasks.push(
      Promise.resolve()
        .then(() => shell.getHostdStatus())
        .then((res) => { ds.hostdStatus = res && typeof res === "object" ? res : null; })
        .catch((err) => {
          ds.hostdStatus = {
            running: false,
            reachable: false,
            hostd: null,
            url: null,
            error: err && err.message ? err.message : String(err),
          };
        })
    );
  }

  await Promise.all(tasks);
  exposeDesktopShellState();
  renderDesktopShellStatusPanel();
  return { autostart: ds.autostart, permissions: ds.permissions, hostdStatus: ds.hostdStatus };
}

async function toggleDesktopShellAutostart(enabled) {
  const next = Boolean(enabled);
  const ds = ensureDesktopShellState();
  const shell = getDesktopShellBridge();
  if (!shell || typeof shell.setAutostart !== "function") {
    renderDesktopShellStatusPanel();
    return null;
  }
  try {
    const res = await Promise.resolve(shell.setAutostart(next));
    const normalized = res && typeof res === "object" ? res : { ok: true, enabled: next };
    ds.autostart = normalized;
    exposeDesktopShellState();
    renderDesktopShellStatusPanel();
    try {
      if (typeof toast === "function") {
        if (normalized.ok === false) {
          toast(`开机自启设置失败: ${normalized.detail || "当前环境不支持"}`);
        } else {
          toast(normalized.enabled ? "已开启开机自启 (Launch at Login)" : "已关闭开机自启 (Launch at Login)");
        }
      }
    } catch {}
    return normalized;
  } catch (err) {
    renderDesktopShellStatusPanel();
    try {
      if (typeof toast === "function") {
        toast(`开机自启设置失败: ${err && err.message ? err.message : String(err)}`);
      }
    } catch {}
    return null;
  }
}

async function checkDesktopShellUpdates() {
  const ds = ensureDesktopShellState();
  const shell = getDesktopShellBridge();
  if (!shell || typeof shell.checkForUpdates !== "function") return null;
  try {
    const res = await Promise.resolve(shell.checkForUpdates());
    if (res && typeof res === "object") {
      if (res.reason === "no-update-feed-configured") {
        ds.updateStatus = { status: "idle", reason: "no-update-feed-configured", currentVersion: res.currentVersion || null };
        if (typeof toast === "function") toast("未配置更新源 (YOYO_UPDATE_URL)");
      } else if (res.reason === "updater-unavailable" || res.reason === "check-failed") {
        ds.updateStatus = { status: "error", reason: res.reason, error: res.error || res.reason };
        if (typeof toast === "function") toast(`检查更新失败: ${res.error || res.reason}`);
      } else if (res.updateAvailable) {
        if (!ds.updateStatus || ds.updateStatus.status === "idle" || ds.updateStatus.status === "checking") {
          ds.updateStatus = { status: "available", latestVersion: res.latestVersion || null, currentVersion: res.currentVersion || null };
        }
      } else if (!ds.updateStatus || ds.updateStatus.status === "checking") {
        ds.updateStatus = { status: "not-available", currentVersion: res.currentVersion || null };
      }
      exposeDesktopShellState();
      renderDesktopShellStatusPanel();
    }
    return res;
  } catch (err) {
    ds.updateStatus = { status: "error", error: err && err.message ? err.message : String(err) };
    exposeDesktopShellState();
    renderDesktopShellStatusPanel();
    try { if (typeof toast === "function") toast(`检查更新失败: ${ds.updateStatus.error}`); } catch {}
    return null;
  }
}

async function downloadDesktopShellUpdate() {
  const ds = ensureDesktopShellState();
  const shell = getDesktopShellBridge();
  if (!shell || typeof shell.downloadUpdate !== "function") return null;
  try {
    const res = await Promise.resolve(shell.downloadUpdate());
    if (res && res.ok === false) {
      ds.updateStatus = { ...(ds.updateStatus || {}), status: "error", error: res.error || res.reason || "download-failed" };
      exposeDesktopShellState();
      renderDesktopShellStatusPanel();
      try { if (typeof toast === "function") toast(`下载更新失败: ${res.error || res.reason}`); } catch {}
    }
    return res;
  } catch (err) {
    ds.updateStatus = { ...(ds.updateStatus || {}), status: "error", error: err && err.message ? err.message : String(err) };
    exposeDesktopShellState();
    renderDesktopShellStatusPanel();
    try { if (typeof toast === "function") toast(`下载更新失败: ${ds.updateStatus.error}`); } catch {}
    return null;
  }
}

async function installDesktopShellUpdate() {
  const shell = getDesktopShellBridge();
  if (!shell || typeof shell.quitAndInstall !== "function") return null;
  try {
    return await Promise.resolve(shell.quitAndInstall());
  } catch (err) {
    try { if (typeof toast === "function") toast(`安装更新失败: ${err && err.message ? err.message : String(err)}`); } catch {}
    return null;
  }
}

function applyPopoutViewerMode(meta) {
  if (!meta || typeof meta !== "object") return;
  state.popoutMode = {
    active: true,
    displayId: meta.displayId != null ? String(meta.displayId) : (state.popoutMode && state.popoutMode.displayId) || null,
    screenId: meta.screenId != null ? String(meta.screenId) : (state.popoutMode && state.popoutMode.screenId) || null,
    roomId: meta.roomId != null ? String(meta.roomId) : (state.popoutMode && state.popoutMode.roomId) || null,
    label: typeof meta.label === "string" ? meta.label : ((state.popoutMode && state.popoutMode.label) || ""),
    mode: typeof meta.mode === "string" ? meta.mode : "popout",
    bounds: meta.bounds || null,
    framesReceived: (state.popoutMode && state.popoutMode.framesReceived) || 0,
    lastFrameSeq: (state.popoutMode && state.popoutMode.lastFrameSeq) || null,
    lastFrameWidth: (state.popoutMode && state.popoutMode.lastFrameWidth) || 0,
    lastFrameHeight: (state.popoutMode && state.popoutMode.lastFrameHeight) || 0,
    tornDown: false,
  };
  const ds = ensureDesktopShellState();
  ds.popoutMeta = state.popoutMode;
  try {
    if (typeof document !== "undefined") {
      if (document.body) {
        document.body.dataset.popoutMode = "1";
        if (state.popoutMode.screenId) document.body.dataset.popoutScreenId = state.popoutMode.screenId;
        if (state.popoutMode.displayId) document.body.dataset.popoutDisplayId = state.popoutMode.displayId;
        if (state.popoutMode.roomId) document.body.dataset.popoutRoomId = state.popoutMode.roomId;
      }
      if (state.popoutMode.label) {
        document.title = `YoYo Remote — ${state.popoutMode.label}`;
      }
    }
  } catch {}
  exposeDesktopShellState();
  enterPopoutViewer();
}

function syncDesktopShellPrivacyCurtain(enabled) {
  const shell = getDesktopShellBridge();
  const ds = ensureDesktopShellState();
  ds.privacyCurtain = Boolean(enabled);
  if (!shell || typeof shell.setPrivacyCurtain !== "function") return;
  try {
    Promise.resolve(shell.setPrivacyCurtain(Boolean(enabled))).catch(() => {});
  } catch {}
}

function syncDesktopShellFullscreenLock(enabled) {
  const shell = getDesktopShellBridge();
  const ds = ensureDesktopShellState();
  ds.fullscreenLock = Boolean(enabled);
  if (!shell || typeof shell.setFullscreenLock !== "function") return;
  try {
    const payload = {
      fullscreen: Boolean(enabled),
      kiosk: false,
      lockKeyboard: Boolean(enabled),
    };
    if (state.popoutMode && state.popoutMode.active && state.popoutMode.displayId) {
      payload.displayId = state.popoutMode.displayId;
    }
    Promise.resolve(shell.setFullscreenLock(payload)).catch(() => {});
  } catch {}
}

function handleDesktopShellDeepLink(link) {
  if (!link || typeof link !== "object" || !link.deviceId) return false;
  const ds = ensureDesktopShellState();
  ds.lastDeepLink = { deviceId: String(link.deviceId), code: link.code ? String(link.code) : "" };
  exposeDesktopShellState();
  try {
    if (typeof toast === "function") {
      toast(`收到深链连接请求: ${ds.lastDeepLink.deviceId}`);
    }
  } catch {}
  try {
    if (state.token) {
      if (ds.lastDeepLink.code) {
        send({
          v: 1,
          type: "quick-assist.connect",
          deviceId: ds.lastDeepLink.deviceId,
          code: ds.lastDeepLink.code,
          guestName: state.username || null,
        });
      }
      startSession(ds.lastDeepLink.deviceId);
    }
  } catch {}
  return true;
}

function renderDesktopShellAgentControl() {
  try {
    if (typeof document === "undefined") return;
    const ds = ensureDesktopShellState();
    if (!ds.available) return;
    const foot = document.querySelector(".sidebar-foot");
    if (!foot) return;
    let bar = document.getElementById("desktop-shell-agent-bar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "desktop-shell-agent-bar";
      bar.className = "desktop-shell-agent-bar";
      bar.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:6px;font-size:11px;";
      const label = document.createElement("span");
      label.id = "desktop-shell-agent-status";
      const btn = document.createElement("button");
      btn.id = "btn-desktop-toggle-agent";
      btn.type = "button";
      btn.className = "btn small ghost";
      btn.addEventListener("click", () => {
        const shell = getDesktopShellBridge();
        if (!shell || typeof shell.toggleAgent !== "function") return;
        Promise.resolve(shell.toggleAgent())
          .then((status) => {
            if (status && typeof status === "object") {
              ds.agentStatus = status;
              renderDesktopShellAgentControl();
              exposeDesktopShellState();
            }
          })
          .catch(() => {});
      });
      bar.appendChild(label);
      bar.appendChild(btn);
      foot.appendChild(bar);
    }
    const statusEl = document.getElementById("desktop-shell-agent-status");
    const btnEl = document.getElementById("btn-desktop-toggle-agent");
    const running = Boolean(ds.agentStatus && ds.agentStatus.agentRunning);
    if (statusEl) statusEl.textContent = running ? "本地 Agent: 运行中" : "本地 Agent: 已停止";
    if (btnEl) btnEl.textContent = running ? "停止" : "启动";
  } catch {}
}

function openExternalViaDesktopShell(url) {
  const shell = getDesktopShellBridge();
  if (!shell || typeof shell.openExternal !== "function") return false;
  try {
    Promise.resolve(shell.openExternal(url)).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

function bindDesktopShellBridge() {
  const ds = ensureDesktopShellState();
  const popoutQuery = parsePopoutQueryParams();
  if (popoutQuery) applyPopoutViewerMode(popoutQuery);

  const shell = getDesktopShellBridge();
  if (!shell) {
    ds.available = false;
    exposeDesktopShellState();
    renderDesktopShellStatusPanel();
    return false;
  }
  ds.available = true;
  if (ds.bound) {
    exposeDesktopShellState();
    renderDesktopShellStatusPanel();
    return true;
  }
  ds.bound = true;

  // Bind Desktop Host Status panel controls once
  if (typeof document !== "undefined") {
    try {
      const autostartChk = document.getElementById("chk-desktop-autostart");
      if (autostartChk) {
        autostartChk.addEventListener("change", (ev) => {
          const checked = Boolean(ev && ev.target ? ev.target.checked : autostartChk.checked);
          void toggleDesktopShellAutostart(checked);
        });
      }
      const refreshBtn = document.getElementById("btn-desktop-host-refresh");
      if (refreshBtn) {
        refreshBtn.addEventListener("click", () => {
          void refreshDesktopShellDiagnostics();
        });
      }
      const updateCheckBtn = document.getElementById("btn-desktop-update-check");
      if (updateCheckBtn) {
        updateCheckBtn.addEventListener("click", () => {
          void checkDesktopShellUpdates();
        });
      }
      const updateDownloadBtn = document.getElementById("btn-desktop-update-download");
      if (updateDownloadBtn) {
        updateDownloadBtn.addEventListener("click", () => {
          void downloadDesktopShellUpdate();
        });
      }
      const updateInstallBtn = document.getElementById("btn-desktop-update-install");
      if (updateInstallBtn) {
        updateInstallBtn.addEventListener("click", () => {
          void installDesktopShellUpdate();
        });
      }
    } catch {}
  }

  // Platform info
  if (typeof shell.getPlatformInfo === "function") {
    Promise.resolve(shell.getPlatformInfo())
      .then((info) => { ds.platformInfo = info || null; exposeDesktopShellState(); })
      .catch(() => {});
  }

  // Displays list + hot-plug updates
  const applyDisplays = (displays) => {
    if (!Array.isArray(displays)) return;
    ds.displays = displays.slice();
    exposeDesktopShellState();
  };
  if (typeof shell.getDisplays === "function") {
    Promise.resolve(shell.getDisplays()).then(applyDisplays).catch(() => {});
  }
  if (typeof shell.onDisplaysChanged === "function") {
    try { ds.unsubscribers.push(shell.onDisplaysChanged(applyDisplays)); } catch {}
  }

  // Local embedded agent status + live updates
  const applyAgentStatus = (status) => {
    if (!status || typeof status !== "object") return;
    ds.agentStatus = status;
    const degraded = Boolean(status.agentCircuitOpen || status.serverCircuitOpen || status.degraded);
    if (degraded && !ds._lastRuntimeDegraded) {
      try {
        if (typeof toast === "function") {
          toast("内置运行环境连续崩溃已触发熔断，自动重启已暂停");
        }
      } catch {}
    }
    ds._lastRuntimeDegraded = degraded;
    renderDesktopShellAgentControl();
    renderDesktopShellStatusPanel();
    exposeDesktopShellState();
  };
  if (typeof shell.getAgentStatus === "function") {
    Promise.resolve(shell.getAgentStatus()).then(applyAgentStatus).catch(() => {});
  }
  if (typeof shell.onAgentStatus === "function") {
    try { ds.unsubscribers.push(shell.onAgentStatus(applyAgentStatus)); } catch {}
  }

  // Application auto-updater status + live progress updates
  const applyUpdateStatus = (status) => {
    if (!status || typeof status !== "object") return;
    const prev = ds.updateStatus && ds.updateStatus.status;
    ds.updateStatus = status;
    renderDesktopShellStatusPanel();
    exposeDesktopShellState();
    try {
      if (typeof toast === "function" && prev !== status.status) {
        if (status.status === "available") {
          toast(status.latestVersion ? `发现新版本 v${status.latestVersion}` : "发现新版本可用");
        } else if (status.status === "downloaded") {
          toast("更新已下载完成，可点击“重启并安装”");
        } else if (status.status === "error" && status.error) {
          toast(`更新失败: ${status.error}`);
        }
      }
    } catch {}
  };
  if (typeof shell.getUpdateStatus === "function") {
    Promise.resolve(shell.getUpdateStatus()).then(applyUpdateStatus).catch(() => {});
  }
  if (typeof shell.onUpdateStatus === "function") {
    try { ds.unsubscribers.push(shell.onUpdateStatus(applyUpdateStatus)); } catch {}
  }

  // Deep links (`yoyoremote://connect/<deviceId>?code=<9digit>`)
  if (typeof shell.getDeepLink === "function") {
    Promise.resolve(shell.getDeepLink())
      .then((link) => { if (link) handleDesktopShellDeepLink(link); })
      .catch(() => {});
  }
  if (typeof shell.onDeepLink === "function") {
    try { ds.unsubscribers.push(shell.onDeepLink((link) => handleDesktopShellDeepLink(link))); } catch {}
  }

  // Privacy curtain sync (main <-> renderer)
  const applyPrivacyCurtain = (payload) => {
    if (!payload || typeof payload.enabled !== "boolean") return;
    ds.privacyCurtain = payload.enabled;
    state.privacyOn = payload.enabled;
    try {
      if (els.btnPrivacy) els.btnPrivacy.classList.toggle("active", payload.enabled);
    } catch {}
    exposeDesktopShellState();
  };
  if (typeof shell.getPrivacyCurtain === "function") {
    Promise.resolve(shell.getPrivacyCurtain()).then(applyPrivacyCurtain).catch(() => {});
  }
  if (typeof shell.onPrivacyCurtain === "function") {
    try { ds.unsubscribers.push(shell.onPrivacyCurtain(applyPrivacyCurtain)); } catch {}
  }

  // Native popout metadata listener (delivered to popout BrowserWindows on did-finish-load)
  if (typeof shell.onMonitorPopout === "function") {
    try { ds.unsubscribers.push(shell.onMonitorPopout((meta) => applyPopoutViewerMode(meta))); } catch {}
  }

  // External links delegation: route allowlisted https links through shell.openExternal()
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("click", (ev) => {
      try {
        const target = ev && ev.target && typeof ev.target.closest === "function"
          ? ev.target.closest("a[href]")
          : null;
        if (!target) return;
        const href = target.getAttribute("href") || "";
        if (!href.startsWith("https://")) return;
        if (target.target === "_blank" || target.hasAttribute("data-external")) {
          if (openExternalViaDesktopShell(href)) {
            ev.preventDefault();
          }
        }
      } catch {}
    });
  }

  renderDesktopShellAgentControl();
  renderDesktopShellStatusPanel();
  exposeDesktopShellState();
  void refreshDesktopShellDiagnostics();
  return true;
}

initDeviceGroupsBar();
bindDesktopShellBridge();
bindV3Features();
bindV6Features();
bindV7Features();
bindV8Features();
bindV9Features();
bindV10Features();
if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("DOMContentLoaded", () => bindV8Features());
  document.addEventListener("DOMContentLoaded", () => bindV9Features());
  document.addEventListener("DOMContentLoaded", () => bindV10Features());
  document.addEventListener("DOMContentLoaded", () => bindV11Features());
  document.addEventListener("DOMContentLoaded", () => bindV12Features());
}
renderDeviceGroups();

bindV11Features();
if (isPopoutViewerMode()) {
  enterPopoutViewer();
} else {
  bindV12Features();
  if (state.token) {
    enterApp();
  } else {
    showView("login");
  }
}
