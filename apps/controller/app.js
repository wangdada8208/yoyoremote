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
  inputSeq: 0,
  inputEnabled: { keyboard: true, mouse: true },
  // 会话工具栏命令状态（对齐 UU 远程会话工具条）
  viewOnly: false,
  audioOn: false,
  micOn: false,
  privacyOn: false,
  sessionStart: 0,
  timerId: null,
  toastId: null,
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
    default:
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
  setOverlay(reason || "会话已结束");
  setTimeout(() => {
    if (!state.roomId) showView("devices");
  }, 1200);
}

// ---------------------------------------------------------------------------
// media plane: binary frames
// ---------------------------------------------------------------------------

function handleFrame(buf) {
  if (!state.roomId) return;
  const view = new DataView(buf);
  if (buf.byteLength < 32) return;
  if (view.getUint32(0, false) !== 0x59524d31) return; // "YRM1"
  const version = view.getUint8(4);
  if (version !== 1) return;
  const type = view.getUint8(5);
  if (type !== 1) return; // VIDEO_RGBA
  const width = view.getUint32(20, false);
  const height = view.getUint32(24, false);
  const payloadLen = view.getUint32(28, false);
  if (buf.byteLength < 32 + payloadLen) return;

  const imageData = new ImageData(new Uint8ClampedArray(buf, 32, payloadLen), width, height);
  state.ctx.putImageData(imageData, 0, 0);

  const now = performance.now();
  state.fpsWindow.push(now);
  while (state.fpsWindow.length && now - state.fpsWindow[0] > 1000) state.fpsWindow.shift();
  state.byteWindow.push({ t: now, bytes: payloadLen });
  els.statsFps.textContent = `${state.fpsWindow.length} fps`;
  updateStatsPanel();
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

for (const [id, name] of [
  ["btn-annotate", "标注"],
  ["btn-taskmgr", "任务管理器"],
]) {
  const el = document.getElementById(id);
  if (el) {
    el.addEventListener("click", () => toast(`${name}：该功能未接入协议`));
  }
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
