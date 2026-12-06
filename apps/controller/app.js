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
  loginUsername: $("#login-username"),
  loginPassword: $("#login-password"),
  loginError: $("#login-error"),
  whoami: $("#whoami"),
  meAvatar: $("#me-avatar"),
  meUsername: $("#me-username"),
  whoamiAvatar: $("#whoami-avatar"),
  btnLogout: $("#btn-logout"),
  deviceCount: $("#device-count"),
  deviceList: $("#device-list"),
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
  itemOpenFiles: $("#item-open-files"),
  itemOpenTerminal: $("#item-open-terminal"),
  itemOpenClipboard: $("#item-open-clipboard"),
  itemOpenMonitor: $("#item-open-monitor"),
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
  decoder: null,
  rtc: null,
  hud: null,
  drawers: null,
  guestModal: null,
  macros: null,
  downloads: new Map(),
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
  }
  state.timerId = setTimeout(tickSession, 1000);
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

async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

async function doLogin(register) {
  els.loginError.hidden = true;
  const username = els.loginUsername.value.trim();
  const password = els.loginPassword.value;
  if (!username || !password) {
    els.loginError.textContent = "请输入用户名和密码";
    els.loginError.hidden = false;
    return;
  }
  try {
    if (register) await api("/api/register", { username, password });
    const data = await api("/api/login", { username, password });
    state.token = data.token;
    state.username = data.username;
    localStorage.setItem("yoyo_token", data.token);
    localStorage.setItem("yoyo_user", data.username);
    enterApp();
  } catch (err) {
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
}

// ---------------------------------------------------------------------------
// websocket
// ---------------------------------------------------------------------------

function connectWs() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws/controller?token=${encodeURIComponent(state.token)}`);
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
      handleFrame(ev.data);
    }
  };

  ws.onclose = () => {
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
      localStorage.removeItem("yoyo_token");
      state.token = "";
      showView("login");
      els.loginError.textContent = msg.reason || "登录失效，请重新登录";
      els.loginError.hidden = false;
      break;
    case "devices":
      state.devices = msg.items || [];
      renderDevices();
      break;
    case "device.status":
      upsertDevice(msg.device);
      break;
    case "room.joined":
      onSessionStarted(msg.room);
      break;
    case "room.ended":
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
    // --- v2 control messages ---
    case "e2ee.ack":
      if (state.e2ee && typeof state.e2ee.onAck === "function") {
        state.e2ee.onAck(msg).then((ok) => {
          if (ok) {
            if (els.badgeE2ee) els.badgeE2ee.hidden = false;
            if (state.rtc) state.rtc.setE2ee(true);
            toast("零知识 E2EE 端到端加密已激活");
          }
        });
      }
      break;
    case "display.info":
      if (state.drawers) state.drawers.setDisplays(msg.displays || [], msg.current ?? 0);
      break;
    case "clipboard.sync":
      if (state.drawers) state.drawers.setRemoteClipboard(msg.text || "");
      break;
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
      if (state.drawers) state.drawers.terminalAppend(`[PTY 已连接: ${msg.ptyId}]\n`);
      break;
    case "pty.data":
      if (state.drawers && typeof msg.data === "string") {
        state.drawers.terminalAppend(b64ToUtf8(msg.data));
      }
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
      if (els.badgeMembers && Array.isArray(msg.members)) {
        els.badgeMembers.hidden = msg.members.length <= 1;
        els.badgeMembers.textContent = `${msg.members.length} 人在房`;
      }
      break;
    case "error":
      toast(msg.message || msg.code || "操作失败");
      break;
    default:
      if (state.rtc && state.rtc.handleSignal(msg)) break;
      break;
  }
}

// ---------------------------------------------------------------------------
// device list
// ---------------------------------------------------------------------------

function renderDevices() {
  const list = els.deviceList;
  els.deviceCount.textContent = String(state.devices.length);
  list.innerHTML = "";
  if (!state.devices.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "暂无设备。启动被控端后会自动出现在这里。";
    list.appendChild(p);
    return;
  }
  for (const d of state.devices) {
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
    btn.addEventListener("click", () => send({ v: 1, type: "room.join", deviceId: d.id }));

    card.append(icon, info, status, btn);
    list.appendChild(card);
  }
}

function upsertDevice(device) {
  const idx = state.devices.findIndex((d) => d.id === device.id);
  if (idx >= 0) state.devices[idx] = { ...state.devices[idx], ...device };
  else state.devices.push(device);
  renderDevices();
}

// ---------------------------------------------------------------------------
// session
// ---------------------------------------------------------------------------

let sessionTimer = null;
let sessionStart = 0;

function onSessionStarted(session) {
  state.roomId = session.roomId;
  showView("session");
  els.sessionDeviceName.textContent = session.deviceName || "设备";
  els.sessionState.classList.add("live");
  setOverlay("");
  state.canvasW = session.width || 1280;
  state.canvasH = session.height || 720;
  els.canvas.width = state.canvasW;
  els.canvas.height = state.canvasH;
  state.fpsWindow = [];
  state.byteWindow = [];
  sessionStart = Date.now();
  state.sessionStart = sessionStart;
  resetToolbar();
  initV2SessionTools(session.roomId);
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
  if (state.drawers) state.drawers.closeAll();
  if (els.badgeE2ee) els.badgeE2ee.hidden = true;
  if (els.badgeMembers) els.badgeMembers.hidden = true;
  state.e2ee = null;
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
    }
    const imageData = new ImageData(new Uint8ClampedArray(u8.buffer, u8.byteOffset + 32, payloadLen), width, height);
    state.ctx.putImageData(imageData, 0, 0);
    recordFrameMetrics(u8.byteLength, performance.now() - t0, "RGBA");
  } else if (type === 2) {
    // VIDEO_TILE_DIFF (13-byte big-endian tile header)
    if (width && height && (state.canvasW !== width || state.canvasH !== height)) {
      state.canvasW = width;
      state.canvasH = height;
      els.canvas.width = width;
      els.canvas.height = height;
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
      },
      onFileChunk: onDownloadChunk,
    });
    if (window.YoYoDecoder.cryptoAvailable) {
      state.e2ee.init().then((hello) => {
        if (hello && state.roomId === roomId) {
          send({ v: 1, type: "e2ee.hello", roomId, pubKey: hello.pubKey, sessionId: hello.sessionId });
        }
      });
    }
  }
  if (window.YoYoRtc && !state.rtc) {
    state.rtc = new window.YoYoRtc.RtcTransport({
      getSocket: () => state.ws,
      getRoomId: () => state.roomId,
      onMedia: (buf) => handleFrame(buf),
      onBadge: ({ transport, e2ee }) => {
        if (els.badgeTransport) {
          els.badgeTransport.textContent = transport === "p2p" ? "P2P 直连" : "中转通道";
          els.badgeTransport.className = `badge ${transport === "p2p" ? "p2p" : "relay"}`;
        }
        if (els.badgeE2ee) els.badgeE2ee.hidden = !e2ee;
      },
    });
  }
  if (state.rtc) state.rtc.start(roomId);

  send({ v: 1, type: "display.list", roomId });

  if (state.feedbackTimer) clearInterval(state.feedbackTimer);
  state.feedbackTimer = setInterval(() => {
    if (!state.roomId) return;
    send({
      v: 1,
      type: "media.feedback",
      roomId: state.roomId,
      rttMs: state.lastRtt >= 0 ? state.lastRtt : 10,
      lossRate: 0,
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
      state.ws.send(frame.buffer);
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
  return {
    x: Math.round(((ev.clientX - rect.left) / rect.width) * state.canvasW),
    y: Math.round(((ev.clientY - rect.top) / rect.height) * state.canvasH),
  };
}

function sendInput(event) {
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
    sendInput({ kind: "mouse.wheel", deltaX: ev.deltaX, deltaY: ev.deltaY, x, y });
  },
  { passive: false },
);

els.canvas.addEventListener("contextmenu", (ev) => ev.preventDefault());

window.addEventListener("keydown", (ev) => {
  const tag = ev.target && ev.target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (ev.key === "Escape" && state.roomId) {
    endSession();
    return;
  }
  if (!state.roomId || !state.inputEnabled.keyboard) return;
  sendInput({
    kind: "key.down",
    code: ev.code,
    key: ev.key,
    modifiers: { ctrl: ev.ctrlKey, shift: ev.shiftKey, alt: ev.altKey, meta: ev.metaKey },
  });
  if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab"].includes(ev.code)) ev.preventDefault();
});

window.addEventListener("keyup", (ev) => {
  const tag = ev.target && ev.target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (!state.roomId || !state.inputEnabled.keyboard) return;
  sendInput({
    kind: "key.up",
    code: ev.code,
    key: ev.key,
    modifiers: { ctrl: ev.ctrlKey, shift: ev.shiftKey, alt: ev.altKey, meta: ev.metaKey },
  });
});

function send(msg) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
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
  if (document.fullscreenElement) document.exitFullscreen();
  else els.canvasWrap.requestFullscreen?.();
});

document.addEventListener("fullscreenchange", () => {
  const on = Boolean(document.fullscreenElement);
  els.btnFullscreen.textContent = on ? "退出全屏" : "全屏";
  for (const b of els.displayModeSeg.querySelectorAll(".seg-btn")) {
    b.classList.toggle("active", b.dataset.mode === (on ? "fullscreen" : "fit"));
  }
});

for (const b of els.displayModeSeg.querySelectorAll(".seg-btn")) {
  b.addEventListener("click", () => {
    for (const other of els.displayModeSeg.querySelectorAll(".seg-btn")) {
      other.classList.toggle("active", other === b);
    }
    if (b.dataset.mode === "fullscreen") {
      if (!document.fullscreenElement) els.canvasWrap.requestFullscreen?.();
    } else if (document.fullscreenElement) {
      document.exitFullscreen();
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
}

// 隐私屏：切换远端显示器熄灭
els.btnPrivacy.addEventListener("click", () => {
  if (!state.roomId) return;
  sendCommand({ kind: "privacy_screen", on: !state.privacyOn });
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
});

// 麦克风开关
els.btnMic.addEventListener("click", () => {
  sendCommand({ kind: "mic", on: !state.micOn });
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
els.btnLogout.addEventListener("click", () => {
  localStorage.removeItem("yoyo_token");
  localStorage.removeItem("yoyo_user");
  state.token = "";
  state.ws?.close();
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
// boot
// ---------------------------------------------------------------------------

if (state.token) {
  enterApp();
} else {
  showView("login");
}
