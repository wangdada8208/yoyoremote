/**
 * YoYoRemote agent (被控端).
 *
 * Connects to the server's /ws/agent endpoint, authenticates with account
 * credentials, keeps the device online with heartbeats, and runs remote
 * control sessions: screen capture -> binary media frames, input events ->
 * local injection, with acks and stats flowing back.
 *
 * Usage:
 *   node packages/agent/src/index.ts --server ws://localhost:8787 \
 *     --user alice --pass secret [--name my-desktop] [--os linux]
 */
import { WebSocket } from "ws";
import { createCapture, type CaptureAdapter } from "./capture.ts";
import { createInput, SyntheticInput, type InputAdapter } from "./input.ts";
import {
  PROTOCOL_VERSION,
  QUALITY_PRESETS,
  encodeVideoFrame,
  type AgentMessage,
  type Quality,
  type ServerToAgentMessage,
} from "@yoyoremote/protocol";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env[name.toUpperCase()] ?? fallback;
}

const SERVER = arg("server", "ws://localhost:8787").replace(/\/+$/, "");
const USER = arg("user", "alice");
const PASS = arg("pass", "secret");
const DEVICE_NAME = arg("name", `${osName()}-desktop`);
const OS = arg("os", osName());

function osName(): string {
  const p = process.platform;
  if (p === "linux") return "linux";
  if (p === "darwin") return "macos";
  if (p === "win32") return "windows";
  return p;
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

interface ActiveSession {
  id: string;
  quality: Quality;
  timer: NodeJS.Timeout | null;
  seq: number;
  framesSent: number;
  /** 观看模式：只收画面，不下发任何输入 */
  viewOnly: boolean;
  startedAt: number;
}

const capture: CaptureAdapter = createCapture();
const input: InputAdapter = createInput();
if (input instanceof SyntheticInput) input.attachCapture(capture);

let session: ActiveSession | null = null;
let inputCount = 0;
const startedAt = Date.now();

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const url = `${SERVER}/ws/agent`;
console.log(`[agent] connecting to ${url} as user=${USER} device=${DEVICE_NAME}`);

let ws: WebSocket | null = null;
let shuttingDown = false;
let reconnectDelay = 1000;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function send(msg: AgentMessage | ServerToAgentMessage) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect() {
  ws = new WebSocket(url);

  ws.on("open", () => {
    reconnectDelay = 1000; // reset backoff after a successful connection
    console.log("[agent] connected, sending hello");
    send({ v: PROTOCOL_VERSION, type: "hello", username: USER, password: PASS, deviceName: DEVICE_NAME, os: OS });
  });

  ws.on("message", (data) => {
    let msg: ServerToAgentMessage;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      console.error("[agent] bad JSON from server");
      return;
    }
    handleMessage(msg);
  });

  ws.on("close", (code, reason) => {
    ws = null;
    console.error(`[agent] disconnected (${code}): ${reason.toString() || "no reason"}`);
    stopSession("disconnected");
    if (shuttingDown) return;
    if (code === 4001) {
      // auth rejected (bad credentials) — retrying won't help
      console.error("[agent] authentication failed, exiting");
      process.exit(1);
    }
    if (code === 4000) {
      // replaced by a newer agent connection — don't fight for the device
      console.error("[agent] replaced by a newer connection, exiting");
      process.exit(0);
    }
    scheduleReconnect();
  });

  ws.on("error", (err) => {
    console.error("[agent] websocket error:", err.message);
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (shuttingDown) return;
    console.log(`[agent] reconnecting in ${reconnectDelay}ms`);
    connect();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
}

connect();

function handleMessage(msg: ServerToAgentMessage) {
  switch (msg.type) {
    case "auth.ok":
      console.log(`[agent] authenticated: deviceId=${msg.deviceId} pairingCode=${msg.pairingCode}`);
      break;
    case "auth.fail":
      console.error(`[agent] auth failed: ${msg.reason}`);
      ws.close();
      break;
    case "room.request":
      startSession(msg.roomId, msg.quality);
      break;
    case "room.cancel":
      console.log(`[agent] session cancelled: ${msg.reason}`);
      stopSession(msg.reason);
      break;
    case "room.end":
      if (session && session.id === msg.roomId) stopSession("ended by controller");
      break;
    case "room.ended":
      // hub reports the session ended on the controller side
      if (session && session.id === msg.roomId) stopSession(msg.reason);
      break;
    case "room.quality.set":
      if (session && session.id === msg.roomId) {
        session.quality = msg.quality;
        restartCaptureTimer();
        console.log(`[agent] quality -> ${msg.quality} (${QUALITY_LABEL[msg.quality]})`);
      }
      break;
    case "room.command.set":
      handleRoomCommand(msg.roomId, msg.command);
      break;
    case "input":
      handleInput(msg.roomId, msg.seq, msg.event);
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

const QUALITY_LABEL: Record<Quality, string> = { saver: "极致省流", hd: "高清", uhd: "超清", master: "原画" };

function startSession(id: string, quality: Quality) {
  stopSession("replaced");
  session = { id, quality, timer: null, seq: 0, framesSent: 0, viewOnly: false, startedAt: Date.now() };
  const preset = QUALITY_PRESETS[quality];
  console.log(`[agent] session ${id.slice(0, 8)} started: quality=${quality} (${preset.fps}fps, scale=${preset.scale})`);
  send({
    v: PROTOCOL_VERSION,
    type: "room.ready",
    roomId: id,
    width: Math.round(capture.width * preset.scale),
    height: Math.round(capture.height * preset.scale),
    fps: preset.fps,
  });
  restartCaptureTimer();
}

function stopSession(reason: string) {
  if (!session) return;
  const id = session.id;
  if (session.timer) clearInterval(session.timer);
  session.timer = null;
  console.log(`[agent] session ${id.slice(0, 8)} ended: ${reason} (frames=${session.framesSent})`);
  session = null;
  send({ v: PROTOCOL_VERSION, type: "room.ended", roomId: id, reason });
}

function restartCaptureTimer() {
  if (!session) return;
  if (session.timer) clearInterval(session.timer);
  const preset = QUALITY_PRESETS[session.quality];
  const interval = Math.max(1000 / preset.fps, 1);
  session.timer = setInterval(() => captureAndSend(), interval);
}

function captureAndSend() {
  if (!session) return;
  const preset = QUALITY_PRESETS[session.quality];
  const w = Math.round(capture.width * preset.scale);
  const h = Math.round(capture.height * preset.scale);
  const full = capture.grab();
  const rgba = w === capture.width && h === capture.height ? full : downscale(full, capture.width, capture.height, w, h);
  const buf = encodeVideoFrame({
    seq: session.seq++,
    timestampMs: Date.now() % 0x100000000,
    roomId: session.id,
    width: w,
    height: h,
    rgba,
    keyframe: session.framesSent === 0,
    lowLatency: session.quality === "saver" || session.quality === "hd",
  });
  session.framesSent++;
  if (ws.readyState === WebSocket.OPEN) ws.send(buf);
}

function downscale(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const dst = new Uint8Array(dw * dh * 4);
  const xRatio = sw / dw;
  const yRatio = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.floor(y * yRatio));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.floor(x * xRatio));
      const si = (sy * sw + sx) * 4;
      const di = (y * dw + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3];
    }
  }
  return dst;
}

// ---------------------------------------------------------------------------
// Input handling
// ---------------------------------------------------------------------------

function handleInput(roomId: string, seq: number, event: import("@yoyoremote/protocol").InputEvent) {
  if (!session || session.id !== roomId) {
    send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied: false });
    return;
  }
  if (session.viewOnly) {
    // 观看模式：输入一律拒绝
    send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied: false });
    return;
  }
  const applied = input.apply(event);
  if (applied) inputCount++;
  send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied });
}

// ---------------------------------------------------------------------------
// Room commands (session toolbar: 静音/麦克风/隐私屏/锁屏/电源/观看模式)
// ---------------------------------------------------------------------------

type RoomCommand = import("@yoyoremote/protocol").RoomCommand;

function handleRoomCommand(roomId: string, command: RoomCommand) {
  if (!session || session.id !== roomId) return;
  const ack = (applied: boolean) => send({ v: PROTOCOL_VERSION, type: "room.command.ack", roomId, command, applied });

  switch (command.kind) {
    case "view_only":
      session.viewOnly = command.on;
      console.log(`[agent] view_only -> ${command.on}`);
      ack(true);
      break;
    case "mute":
      console.log(`[agent] audio ${command.on ? "muted" : "unmuted"}`);
      ack(true);
      break;
    case "mic":
      console.log(`[agent] mic ${command.on ? "off" : "on"}`);
      ack(true);
      break;
    case "privacy_screen":
      console.log(`[agent] privacy screen ${command.on ? "on" : "off"}`);
      ack(true);
      break;
    case "lock":
      console.log("[agent] screen locked");
      ack(true);
      break;
    case "channel":
      console.log(`[agent] channel -> ${command.index}`);
      ack(true);
      break;
    case "power": {
      const label = { shutdown: "关机", restart: "重启", sleep: "睡眠" }[command.action];
      if (command.afterMinutes !== undefined) {
        console.log(`[agent] 定时${label}: ${command.afterMinutes} 分钟后执行`);
        ack(true);
        const t = setTimeout(() => {
          if (session && session.id === roomId) stopSession(`scheduled power:${command.action}`);
        }, command.afterMinutes * 60_000);
        t.unref();
      } else {
        console.log(`[agent] power:${command.action} (${label})`);
        ack(true);
        stopSession(`power:${command.action}`);
      }
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Heartbeat + stats
// ---------------------------------------------------------------------------

// Keep the device marked online on the server.
setInterval(() => {
  send({ v: PROTOCOL_VERSION, type: "heartbeat" });
}, 15_000);

setInterval(() => {
  const fps = session ? Math.round((session.framesSent / Math.max(1, (Date.now() - session.startedAt) / 1000)) * 10) / 10 : 0;
  send({
    v: PROTOCOL_VERSION,
    type: "stats",
    fps,
    inputCount,
    uptimeMs: Date.now() - startedAt,
  });
}, 5000);

// keep the process alive; exit cleanly on SIGINT
process.on("SIGINT", () => {
  console.log("\n[agent] shutting down");
  shuttingDown = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  stopSession("shutdown");
  if (ws) ws.close();
  process.exit(0);
});
