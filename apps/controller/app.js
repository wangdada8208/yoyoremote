/* YoYoRemote controller web UI.
 *
 * Login (REST) -> WebSocket /ws/controller -> device list -> remote session.
 * Control plane: JSON messages. Media plane: binary frames with a 32-byte
 * big-endian header (see packages/protocol/src/frame.ts):
 *
 *   0  magic "YRM1" | 4 version | 5 type | 6 flags(u16) | 8 seq(u32)
 *   12 timestamp(u32) | 16 sessionIdHash(u32) | 20 width(u32) | 24 height(u32)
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
  btnLogin: $("#btn-login"),
  btnRegister: $("#btn-register"),
  loginError: $("#login-error"),
  whoami: $("#whoami"),
  btnLogout: $("#btn-logout"),
  deviceList: $("#device-list"),
  connectCodeInput: $("#connect-code-input"),
  btnConnectCode: $("#btn-connect-code"),
  sessionDeviceName: $("#session-device-name"),
  sessionState: $("#session-state"),
  qualitySelect: $("#quality-select"),
  statsFps: $("#stats-fps"),
  statsLatency: $("#stats-latency"),
  btnFullscreen: $("#btn-fullscreen"),
  btnEndSession: $("#btn-end-session"),
  canvasWrap: $("#canvas-wrap"),
  canvas: $("#remote-canvas"),
  overlay: $("#session-overlay"),
};

const state = {
  token: localStorage.getItem("yoyo_token") || "",
  username: localStorage.getItem("yoyo_user") || "",
  ws: null,
  sessionId: null,
  devices: [],
  ctx: els.canvas.getContext("2d", { alpha: false }),
  canvasW: 0,
  canvasH: 0,
  fpsWindow: [],
  lastRtt: 0,
  inputSeq: 0,
};

// ---------------------------------------------------------------------------
// views
// ---------------------------------------------------------------------------

function showView(name) {
  els.viewLogin.hidden = name !== "login";
  els.viewDevices.hidden = name !== "devices";
  els.viewSession.hidden = name !== "session";
}

function setOverlay(text) {
  els.overlay.textContent = text;
  els.overlay.hidden = !text;
}

// ---------------------------------------------------------------------------
// auth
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
  showView("devices");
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
    if (state.sessionId) endSessionLocal("连接已断开");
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
    case "session.started":
      onSessionStarted(msg.session);
      break;
    case "session.ended":
      if (!state.sessionId || msg.sessionId === state.sessionId) endSessionLocal(msg.reason || "会话已结束");
      break;
    case "stats":
      if (typeof msg.fps === "number") els.statsFps.textContent = `${msg.fps.toFixed(1)} fps`;
      break;
    case "input.ack":
      if (typeof msg.rttMs === "number" && msg.rttMs >= 0) {
        state.lastRtt = msg.rttMs;
        els.statsLatency.textContent = `${Math.round(msg.rttMs)} ms`;
      }
      break;
    case "error":
      setOverlay(msg.message || "出错了");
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
    btn.addEventListener("click", () => send({ v: 1, type: "session.start", deviceId: d.id }));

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

function onSessionStarted(session) {
  state.sessionId = session.sessionId;
  showView("session");
  els.sessionDeviceName.textContent = session.deviceName || "设备";
  els.sessionState.classList.add("live");
  setOverlay("");
  state.canvasW = session.width || 1280;
  state.canvasH = session.height || 720;
  els.canvas.width = state.canvasW;
  els.canvas.height = state.canvasH;
  state.fpsWindow = [];
}

function endSessionLocal(reason) {
  state.sessionId = null;
  els.sessionState.classList.remove("live");
  els.statsFps.textContent = "-- fps";
  els.statsLatency.textContent = "-- ms";
  setOverlay(reason || "会话已结束");
  setTimeout(() => {
    if (!state.sessionId) showView("devices");
  }, 1200);
}

// ---------------------------------------------------------------------------
// media plane: binary frames
// ---------------------------------------------------------------------------

function handleFrame(buf) {
  if (!state.sessionId) return;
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
  els.statsFps.textContent = `${state.fpsWindow.length} fps`;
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
  if (!state.sessionId || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  state.ws.send(JSON.stringify({ v: 1, type: "input", sessionId: state.sessionId, seq: ++state.inputSeq, event }));
}

els.canvas.addEventListener("mousemove", (ev) => {
  const { x, y } = canvasToRemote(ev);
  sendInput({ kind: "mouse.move", x, y });
});

els.canvas.addEventListener("mousedown", (ev) => {
  ev.preventDefault();
  const { x, y } = canvasToRemote(ev);
  sendInput({ kind: "mouse.down", button: ev.button, x, y });
});

window.addEventListener("mouseup", (ev) => {
  const { x, y } = canvasToRemote(ev);
  sendInput({ kind: "mouse.up", button: ev.button, x, y });
});

els.canvas.addEventListener(
  "wheel",
  (ev) => {
    ev.preventDefault();
    const { x, y } = canvasToRemote(ev);
    sendInput({ kind: "mouse.wheel", deltaX: ev.deltaX, deltaY: ev.deltaY, x, y });
  },
  { passive: false },
);

els.canvas.addEventListener("contextmenu", (ev) => ev.preventDefault());

window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && state.sessionId) {
    endSession();
    return;
  }
  if (!state.sessionId) return;
  sendInput({
    kind: "key.down",
    code: ev.code,
    key: ev.key,
    modifiers: { ctrl: ev.ctrlKey, shift: ev.shiftKey, alt: ev.altKey, meta: ev.metaKey },
  });
  if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab"].includes(ev.code)) ev.preventDefault();
});

window.addEventListener("keyup", (ev) => {
  if (!state.sessionId) return;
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
  if (state.sessionId) send({ v: 1, type: "session.end", sessionId: state.sessionId });
  endSessionLocal("已结束远程");
}

els.btnEndSession.addEventListener("click", endSession);

els.qualitySelect.addEventListener("change", () => {
  if (state.sessionId) {
    send({ v: 1, type: "session.quality", sessionId: state.sessionId, quality: els.qualitySelect.value });
  }
});

els.btnFullscreen.addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else els.canvasWrap.requestFullscreen?.();
});

// ---------------------------------------------------------------------------
// login view wiring
// ---------------------------------------------------------------------------

els.loginForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  doLogin(false);
});
els.btnRegister.addEventListener("click", () => doLogin(true));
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
    alert("请输入 6 位数字验证码");
    return;
  }
  send({ v: 1, type: "session.start", code });
  setOverlay("正在连接设备…");
  showView("session");
});

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

if (state.token) {
  enterApp();
} else {
  showView("login");
}
