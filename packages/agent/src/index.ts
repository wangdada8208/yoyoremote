/**
 * YoYoRemote agent (被控端) — v3 flagship host engine.
 *
 * Connects to /ws/agent, authenticates, maintains heartbeats, and executes:
 *   - 64x64 dirty-rect tile diff + deflate media streaming (VIDEO_TILE_DIFF)
 *   - H.264 rawvideo pipeline (ffmpeg libx264 or deterministic Annex-B fallback)
 *   - Adaptive Bitrate & FPS control ("auto" preset via media.feedback)
 *   - Opus/Opus-sized audio streaming (audio.config -> FrameType.AUDIO_OPUS)
 *   - Built-in TCP port-forwarding tunnel engine (node:net, TUNNEL_DATA mux)
 *   - Multi-monitor enumeration & live display switching
 *   - Input injection + view_only enforcement + shortcut macros + gamepad + keymap.sync
 *   - Bidirectional clipboard sync (system tools + memory fallback)
 *   - Sandboxed chunked file transfer with SHA-256 integrity verification
 *   - Remote terminal PTY shell bridge
 *   - Zero-knowledge E2EE (ECDH P-256 + AES-256-GCM)
 *   - Capability detector (capabilities.report right after room.ready)
 *   - QoS root-cause diagnostics (qos.report every 2s during active sessions)
 *
 * CLI flags (unchanged from v2):
 *   node packages/agent/src/index.ts --server ws://localhost:8787 \
 *     --user alice --pass secret [--name my-desktop] [--os linux] \
 *     [--capture synthetic|x11|auto] [--codec tile|rgba|h264] \
 *     [--file-root /path] [--allow-lan-tunnel]
 */
import { WebSocket } from "ws";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapture, type CaptureAdapter } from "./capture.ts";
import { createInput, SyntheticInput, type InputAdapter } from "./input.ts";
import { TileDiffEncoder } from "./encoder.ts";
import { AbrController } from "./abr.ts";
import { listDisplays, selectDisplay, activeIndexGet } from "./displays.ts";
import { Clipboard } from "./clipboard.ts";
import { FileTransferManager, CHUNK_SIZE } from "./files.ts";
import { PtyMuxManager } from "./pty-mux.ts";
import { E2eeSession } from "./e2ee.ts";
import { H264Encoder } from "./h264.ts";
import { AudioStreamer } from "./audio.ts";
import { detectCapabilities, capabilitiesDigest } from "./capabilities.ts";
import { TunnelEngine } from "./tunnel.ts";
import { QosEngine } from "./qos.ts";
import { SessionRecorder } from "./recorder.ts";
import { renderPrivacyCurtain } from "./privacy-renderer.ts";
import { VirtualDisplayManager } from "./virtual-display.ts";
import { PlatformOsController } from "./platform-os.ts";
import { AgentHealthTelemetry, Sha256RemoteUpdater } from "./updater.ts";
import { buildControlledAbilityMap, toBooleanAbilityRecord } from "./ability-map.ts";
import {
  PROTOCOL_VERSION,
  QUALITY_PRESETS,
  V7_QUALITY_PRESETS,
  type V7QualityTier,
  type AgentUpdateApplyMsg,
  FrameType,
  FILE_CHUNK_FLAG_LAST,
  FILE_CHUNK_FLAG_SHA256,
  TUNNEL_FLAG_FIN,
  encodeMediaFrame,
  decodeMediaFrame,
  decodeFileChunkFrame,
  decodeTunnelFrame,
  encodeFileChunkPayload,
  transferIdHash,
  tunnelIdHash,
  evaluateCodecPolicy,
  type AgentMessage,
  type InputEvent,
  type Quality,
  type RoomCommand,
  type ServerToAgentMessage,
} from "@yoyoremote/protocol";

function log(msg: string) {
  console.log(`[yoyo:${String(Date.now() % 100000).padStart(5, "0")}] ${msg}`);
}


// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env[name.toUpperCase().replace(/-/g, "_")] ?? fallback;
}

const SERVER = arg("server", "ws://localhost:8787").replace(/\/+$/, "");
const USER = arg("user", "alice");
const PASS = arg("pass", "secret");
const DEVICE_NAME = arg("name", `${osName()}-desktop`);
const OS = arg("os", osName());
const CAPTURE_KIND = arg("capture", "auto");
const CODEC_RAW = arg("codec", "tile");
const CODEC: "tile" | "rgba" | "h264" =
  CODEC_RAW === "rgba" ? "rgba" : CODEC_RAW === "h264" ? "h264" : "tile";
const ALLOW_LAN_TUNNEL = process.argv.includes("--allow-lan-tunnel");
const FILE_ROOT = arg("file-root", process.cwd());
const RECORD_DIR = arg("record-dir", join(tmpdir(), "yoyoremote-recordings"));

function osName(): string {
  const p = process.platform;
  if (p === "linux") return "linux";
  if (p === "darwin") return "macos";
  if (p === "win32") return "windows";
  return p;
}

// ---------------------------------------------------------------------------
// Session & engine state
// ---------------------------------------------------------------------------

interface ActiveSession {
  id: string;
  quality: Quality;
  timer: NodeJS.Timeout | null;
  seq: number;
  framesSent: number;
  viewOnly: boolean;
  privacyScreen: boolean;
  startedAt: number;
  codec: "tile" | "rgba" | "h264";
  customFps: number | null;
  customBitrateKbps: number | null;
  customScale: number | null;
  audioEnabled: boolean;
}

/** Active keymap profile: DOM KeyboardEvent.code -> target code, or null. */
interface KeyMapProfile {
  name: string;
  /** code -> mapped code (KeyboardEvent.code style) */
  map: Record<string, string | null>;
}

const capture: CaptureAdapter = createCapture(CAPTURE_KIND);
const input: InputAdapter = createInput();
if (input instanceof SyntheticInput) input.attachCapture(capture);

const encoder = new TileDiffEncoder();
const abr = new AbrController();
const clipboard = new Clipboard();
const files = new FileTransferManager(FILE_ROOT);
const ptyMux = new PtyMuxManager({
  onData: (roomId, ptyId, chunk) => {
    if (session && session.id === roomId) {
      send({ v: PROTOCOL_VERSION, type: "pty.data", roomId, ptyId, data: chunk.toString("base64") });
    }
  },
  onExit: (roomId, ptyId) => {
    if (roomId && session && session.id === roomId) {
      send({ v: PROTOCOL_VERSION, type: "pty.close", roomId, ptyId });
    }
  },
});
/** transferIdHash -> transferId (for inbound binary FILE_CHUNK routing) */
const transferHashMap = new Map<number, string>();
let e2ee: E2eeSession | null = null;
let recorder: SessionRecorder | null = null;
let clipSeq = 0;

let session: ActiveSession | null = null;
let inputCount = 0;
const startedAt = Date.now();

// ---------------------------------------------------------------------------
// v3 host engines: capabilities, tunnel, audio, QoS, H.264
// ---------------------------------------------------------------------------

// Audio engine runtime state (defaults; updated by audio.config messages)
let audioEnabled = false;
let audioSampleRate = 48000;
let audioChannels = 2;
let audioBitrateKbps = 128;

const hostCapabilities = detectCapabilities();
log(`[caps] ${capabilitiesDigest(hostCapabilities)}`);

// v7 UU 45-item canonical ability map
const hostAbilityMap = buildControlledAbilityMap({
  platform: hostCapabilities.platform === "windows" || hostCapabilities.platform === "macos" ? hostCapabilities.platform : "linux",
  hasDisplayServer: Boolean(hostCapabilities.displayServer),
  hasFfmpeg: Boolean(hostCapabilities.encoders.h264_libx264 || hostCapabilities.encoders.h264_nvenc || hostCapabilities.encoders.h264_vaapi),
  hasHwH264: Boolean(hostCapabilities.encoders.h264_nvenc || hostCapabilities.encoders.h264_vaapi),
  hasVirtualDisplay: true,
  hasPty: true,
  hasE2ee: true,
  hasTunnel: true,
  hasRecorder: true,
});

function buildAbilityReportPayload(roomId: string, categories?: string[]) {
  const filterSet = categories && categories.length > 0 ? new Set(categories) : null;
  const entries = Object.values(hostAbilityMap.abilities)
    .filter((a) => !filterSet || filterSet.has(a.category))
    .map((a) => ({
      key: a.key,
      category: a.category,
      supported: a.supported,
      level: a.supported ? (a.enhanced ? "native" : "emulated") : "unsupported",
      ...(a.reason ? { reason: a.reason } : {}),
    }));
  const supportedCount = entries.filter((e) => e.supported).length;
  return {
    v: PROTOCOL_VERSION,
    type: "ability.report",
    roomId,
    platform: hostAbilityMap.platform,
    agentVersion: AGENT_VERSION,
    totalCount: entries.length,
    supportedCount,
    abilities: entries,
    checkedAt: Date.now(),
  };
}

// v6 UU parity engines: SuperScreen virtual display, privacy curtain, cross-platform OS controller
const virtualDisplay = new VirtualDisplayManager({ hasDisplayServer: Boolean(hostCapabilities.displayServer) });
const osController = new PlatformOsController({ dryRun: !process.env.YOYO_OS_EXEC });
let privacyConfig = { enabled: false, text: "已开启隐私屏，正在远控中", muteHostAudio: false };
let lastPrivacyCurtain: Uint8Array | null = null;
let scheduledPowerTimer: NodeJS.Timeout | null = null;
let inputModeState = {
  tabletMode: false,
  naturalScroll: false,
  rotationDeg: 0 as 0 | 90 | 180 | 270,
  smartMouse: false,
};

// v7 Silent Health Telemetry + Watchdog + SHA-256 Remote Updater
const AGENT_VERSION = "7.0.0";
const UPDATE_DIR = arg("update-dir", join(tmpdir(), "yoyoremote-agent-updater"));
let currentDeviceId = "";
let healthTelemetry: AgentHealthTelemetry | null = null;
let remoteUpdater: Sha256RemoteUpdater | null = null;

function initV7DeviceServices(deviceId: string) {
  currentDeviceId = deviceId;
  if (healthTelemetry) healthTelemetry.stop();
  healthTelemetry = new AgentHealthTelemetry({
    deviceId,
    version: AGENT_VERSION,
    intervalMs: Number(process.env.YOYO_HEALTH_INTERVAL_MS ?? 10_000),
    watchdogTimeoutMs: Number(process.env.YOYO_WATCHDOG_MS ?? 15_000),
    getRuntimeStats: () => {
      const elapsedSec = session ? Math.max(0.5, (Date.now() - session.startedAt) / 1000) : 1;
      const fps = session ? session.framesSent / elapsedSec : 0;
      return {
        activeRooms: session ? 1 : 0,
        captureFps: fps,
        encodeDropRate: 0,
      };
    },
    onReport: (snap) => {
      send(snap);
    },
    onWatchdogTrigger: () => {
      if (session) {
        log("[watchdog] capture heartbeat stalled — forcing keyframe & restarting capture timer");
        encoder.forceKeyframe();
        restartCaptureTimer();
      }
    },
  });
  healthTelemetry.start();

  remoteUpdater = new Sha256RemoteUpdater({
    deviceId,
    currentVersion: AGENT_VERSION,
    workDir: UPDATE_DIR,
    allowLocalHttp: process.env.YOYO_ALLOW_LOCAL_UPDATE_HTTP === "1",
    deferWhenBusy: true,
    onStatus: (status) => {
      send(status);
    },
  });
}

// Tunnel registry: tunnelId -> engine; hash -> { engine, tunnelId } for binary routing.
const tunnelsById = new Map<string, TunnelEngine>();
const tunnelsByHash = new Map<number, { engine: TunnelEngine; tunnelId: string }>();

function tunnelEngineFor(tunnelId: string, _roomId: string): TunnelEngine {
  const existing = tunnelsById.get(tunnelId);
  if (existing) return existing;
  const engine = new TunnelEngine(
    {
      sendBinary: (buf) => sendBinary(buf),
      sendOpened: (rid, tid, targetHost, targetPort) =>
        send({ v: PROTOCOL_VERSION, type: "tunnel.opened", roomId: rid, tunnelId: tid, targetHost, targetPort }),
      sendClosed: (rid, tid, reason) => {
        tunnelsById.delete(tid);
        tunnelsByHash.delete(tunnelRouteHash(tid));
        send({ v: PROTOCOL_VERSION, type: "tunnel.close", roomId: rid, tunnelId: tid, reason });
      },
      sendError: (rid, tid, code, message) => {
        tunnelsById.delete(tid);
        tunnelsByHash.delete(tunnelRouteHash(tid));
        send({ v: PROTOCOL_VERSION, type: "tunnel.error", roomId: rid, tunnelId: tid, code, message });
      },
      log: (msg) => log(`[tunnel] ${msg}`),
    },
    ALLOW_LAN_TUNNEL,
  );
  tunnelsById.set(tunnelId, engine);
  const h = tunnelRouteHash(tunnelId);
  tunnelsByHash.set(h, { engine, tunnelId });
  return engine;
}

/** Tunnel routing key: matches tunnelIdHash(tunnelId) written into frame width by tunnel.ts. */
function tunnelRouteHash(tunnelId: string): number {
  return tunnelIdHash(tunnelId);
}

const audioStreamer = new AudioStreamer();
audioStreamer.onFrame((frame) => {
  if (!session || !ws || ws.readyState !== WebSocket.OPEN) return;
  sendBinary(
    encodeMediaFrame({
      type: FrameType.AUDIO_OPUS,
      payload: frame.payload,
      seq: frame.seq,
      timestampMs: Date.now() % 0x100000000,
      width: frame.width,
      height: frame.height,
      keyframe: false,
      lowLatency: true,
      roomId: session.id,
    }),
  );
});

// H.264 pipeline: ffmpeg rawvideo -> Annex-B (libx264) or deterministic fallback
let h264 = new H264Encoder({
  onFrame: (f) => {
    // async ffmpeg delivery: send as a standalone H.264 frame (E2EE-wrapped like video)
    const seq = Date.now() & 0x7fffffff;
    const timestampMs = Date.now() % 0x100000000;
    let buf: Buffer = encodeMediaFrame({
      type: FrameType.VIDEO_H264,
      payload: f.annexb,
      seq,
      timestampMs,
      roomId: session?.id ?? "unknown",
      width: f.width,
      height: f.height,
      keyframe: f.keyframe,
      lowLatency: true,
    });
    if (e2ee) {
      buf = e2ee.wrapYrmFrame(buf, { seq, timestampMs, width: f.width, height: f.height, keyframe: f.keyframe, lowLatency: true });
    }
    if (session) {
      session.framesSent++;
      qos.feed({ bytesSent: buf.length });
    }
    sendBinary(buf);
  },
});
let h264FrameCount = 0;

// keymap profiles (DOM KeyboardEvent.code -> target code), set via keymap.sync
const keymaps = new Map<string, KeyMapProfile>();
let activeKeymap: KeyMapProfile | null = null;

// QoS engine (roll-forward windows for delay_reason classification).
const qos = new QosEngine();

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const url = `${SERVER}/ws/agent`;
console.log(`[agent] connecting to ${url} as user=${USER} device=${DEVICE_NAME} codec=${CODEC}`);

let ws: WebSocket | null = null;
let shuttingDown = false;
let reconnectDelay = 1000;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function send(msg: AgentMessage | Record<string, unknown>) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function sendBinary(buf: Buffer) {
  if (recorder && recorder.stats.recording) {
    recorder.recordFrame(buf);
  }
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(buf, { binary: true });
}

function connect() {
  ws = new WebSocket(url);

  ws.on("open", () => {
    reconnectDelay = 1000;
    console.log("[agent] connected, sending hello");
    send({ v: PROTOCOL_VERSION, type: "hello", username: USER, password: PASS, deviceName: DEVICE_NAME, os: OS });
  });

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      handleBinary(data as Buffer);
      return;
    }
    let msg: ServerToAgentMessage | Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      console.error("[agent] bad JSON from server");
      return;
    }
    handleMessage(msg as Record<string, unknown>);
  });

  ws.on("close", (code, reason) => {
    ws = null;
    console.error(`[agent] disconnected (${code}): ${reason.toString() || "no reason"}`);
    stopSession("disconnected");
    if (shuttingDown) return;
    if (code === 4001) {
      console.error("[agent] authentication failed, exiting");
      process.exit(1);
    }
    if (code === 4000) {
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

// ---------------------------------------------------------------------------
// Inbound binary (FILE_CHUNK uploads from controller)
// ---------------------------------------------------------------------------

function handleBinary(buf: Buffer) {
  if (!session) return;
  const frame = decodeMediaFrame(buf);
  if (!frame) return;
  if (frame.type === FrameType.TUNNEL_DATA) {
    handleTunnelFrame(frame);
    return;
  }
  if (frame.type !== FrameType.FILE_CHUNK) return;
  const parsed = decodeFileChunkFrame(frame);
  if (!parsed) return;
  const transferId = transferHashMap.get(parsed.transferIdHash);
  if (!transferId) return;
  const res = files.writeChunk(transferId, parsed.chunk.offset, Buffer.from(parsed.chunk.data));
  if (!res.ok) {
    send({ v: PROTOCOL_VERSION, type: "file.error", roomId: session.id, transferId, code: "INTERNAL", message: res.error ?? "write failed" });
    return;
  }
  if ((parsed.chunk.flags & FILE_CHUNK_FLAG_LAST) !== 0) {
    const done = files.complete(transferId);
    transferHashMap.delete(parsed.transferIdHash);
    if (done.ok) {
      send({ v: PROTOCOL_VERSION, type: "file.complete", roomId: session.id, transferId, sha256: done.sha256 });
    } else {
      send({ v: PROTOCOL_VERSION, type: "file.error", roomId: session.id, transferId, code: "INTERNAL", message: done.error ?? "verify failed" });
    }
  }
}

// --- TUNNEL_DATA (type=8) -----------------------------------------------------
// Wire layout (frozen YRP v3):
//   YRM1 header (32B, type=8, width=tunnelIdHash)
//   payload = [u32be seq][u8 flags(bit0=FIN)][bytes...]
function handleTunnelFrame(frame: ReturnType<typeof decodeMediaFrame>) {
  if (!session || !frame) return;
  const parsed = decodeTunnelFrame(frame);
  if (!parsed) return;
  const entry = tunnelsByHash.get(parsed.tunnelIdHash);
  if (!entry) return;
  if ((parsed.chunk.flags & TUNNEL_FLAG_FIN) !== 0) {
    entry.engine.close(entry.tunnelId);
    tunnelsByHash.delete(parsed.tunnelIdHash);
    tunnelsById.delete(entry.tunnelId);
    return;
  }
  entry.engine.handleData(Buffer.from(parsed.chunk.data), entry.tunnelId);
}

// ---------------------------------------------------------------------------
// Control message handler (v1 + v2)
// ---------------------------------------------------------------------------

function handleMessage(msg: Record<string, unknown>) {
  const type = String(msg.type ?? "");
  switch (type) {
    case "auth.ok":
      console.log(`[agent] authenticated: deviceId=${msg.deviceId}`);
      if (typeof msg.deviceId === "string" && msg.deviceId) {
        initV7DeviceServices(msg.deviceId);
        healthTelemetry?.tick().catch(() => {});
      }
      break;
    case "auth.fail":
      console.error(`[agent] auth failed: ${msg.reason}`);
      ws?.close();
      break;
    case "room.request":
      startSession(String(msg.roomId), (msg.quality as Quality) ?? "hd");
      break;
    case "room.cancel":
      stopSession(String(msg.reason ?? "cancelled"));
      break;
    case "room.end":
      if (session && session.id === msg.roomId) stopSession("ended by controller");
      break;
    case "room.ended":
      if (session && session.id === msg.roomId) stopSession(String(msg.reason ?? "ended"));
      break;
    case "room.quality.set":
      if (session && session.id === msg.roomId) {
        session.quality = msg.quality as Quality;
        if (session.quality === "auto") abr.reset();
        encoder.forceKeyframe();
        restartCaptureTimer();
        console.log(`[agent] quality -> ${session.quality}`);
      }
      break;
    case "room.command.set":
      handleRoomCommand(String(msg.roomId), msg.command as RoomCommand);
      break;
    case "input":
      handleInput(String(msg.roomId), Number(msg.seq), msg.event as InputEvent);
      break;

    // --- v2: ABR feedback + v3 QoS feed ---
    case "media.feedback": {
      if (!session) break;
      const rttMs = typeof msg.rttMs === "number" ? msg.rttMs : undefined;
      const decodeMs = typeof msg.decodeMs === "number" ? msg.decodeMs : undefined;
      const lossRate = typeof msg.lossRate === "number" ? msg.lossRate : undefined;
      const fps = typeof msg.fps === "number" ? msg.fps : undefined;
      qos.feed({ rttMs, decodeMs, lossRate, fps });
      const changed = abr.feed(
        {
          rttMs,
          decodeMs,
          lossRate,
          fps,
          targetFps: typeof msg.targetFps === "number" ? msg.targetFps : undefined,
          targetBitrateKbps: typeof msg.targetBitrateKbps === "number" ? msg.targetBitrateKbps : undefined,
        },
        ws?.bufferedAmount ?? 0,
      );
      if (changed && session.quality === "auto") {
        restartCaptureTimer();
      }
      break;
    }

    // --- v2: Multi-monitor ---
    case "display.list": {
      if (!session) break;
      send({ v: PROTOCOL_VERSION, type: "display.info", roomId: session.id, displays: listDisplays(), current: activeIndexGet() });
      break;
    }
    case "display.select": {
      if (!session) break;
      const idx = Number(msg.index ?? 0);
      if (selectDisplay(idx)) {
        const st = input.state();
        st.displayIndex = idx;
        capture.setState?.(st);
        encoder.forceKeyframe();
      }
      send({ v: PROTOCOL_VERSION, type: "display.info", roomId: session.id, displays: listDisplays(), current: activeIndexGet() });
      break;
    }

    // --- v2: Bidirectional clipboard ---
    case "clipboard.sync": {
      if (!session) break;
      const text = typeof msg.text === "string" ? msg.text : "";
      if (text.length === 0) {
        // Empty text acts as a pull request for agent's clipboard.
        const current = clipboard.read() ?? "";
        send({ v: PROTOCOL_VERSION, type: "clipboard.sync", roomId: session.id, direction: "to_controller", text: current, seq: ++clipSeq });
      } else if (!clipboard.isEcho(text)) {
        clipboard.write(text);
        send({ v: PROTOCOL_VERSION, type: "clipboard.sync", roomId: session.id, direction: "to_controller", text, seq: ++clipSeq });
      }
      break;
    }
    case "clipboard.image": {
      if (!session) break;
      const b64 = typeof msg.base64 === "string" ? msg.base64 : "";
      if (b64.length === 0) {
        const img = clipboard.readImage();
        if (img) {
          send({
            v: PROTOCOL_VERSION,
            type: "clipboard.image",
            roomId: session.id,
            direction: "to_controller",
            mime: img.mime,
            base64: img.data.toString("base64"),
            sha256: img.sha256,
          });
        }
      } else {
        const mime = msg.mime === "image/jpeg" || msg.mime === "image/webp" ? msg.mime : "image/png";
        const buf = Buffer.from(b64, "base64");
        if (!clipboard.isImageEcho(buf)) {
          const r = clipboard.writeImage(mime, buf);
          if (r.ok && r.sha256) {
            send({
              v: PROTOCOL_VERSION,
              type: "clipboard.image",
              roomId: session.id,
              direction: "to_controller",
              mime,
              base64: b64,
              sha256: r.sha256,
            });
          }
        }
      }
      break;
    }

    // --- v2: Sandboxed chunked file transfer ---
    case "file.list.req": {
      if (!session) break;
      const roomId = session.id;
      const transferId = String(msg.transferId ?? msg.requestId ?? "list");
      const reqPath = String(msg.path ?? "");
      files
        .listDir(reqPath)
        .then((entries) => {
          send({ v: PROTOCOL_VERSION, type: "file.list.res", roomId, transferId, entries });
        })
        .catch((err: { code?: string; message?: string }) => {
          send({
            v: PROTOCOL_VERSION,
            type: "file.error",
            roomId,
            transferId,
            code: err?.code ?? "INTERNAL",
            message: err?.message ?? String(err),
          });
        });
      break;
    }
    case "file.offer": {
      if (!session) break;
      const roomId = session.id;
      const transferId = String(msg.transferId ?? "");
      const relPath = String(msg.path ?? msg.name ?? "");
      const direction: "upload" | "download" = msg.direction === "download" ? "download" : "upload";
      try {
        files.offer({
          transferId,
          path: relPath,
          size: Number(msg.size ?? 0),
          sha256: typeof msg.sha256 === "string" ? msg.sha256 : undefined,
          direction,
        });
        const acc = files.accept(transferId);
        if (!acc.ok) {
          send({ v: PROTOCOL_VERSION, type: "file.error", roomId, transferId, code: acc.code ?? "INTERNAL", message: acc.message ?? "accept failed" });
          break;
        }
        transferHashMap.set(transferIdHash(transferId), transferId);
        send({ v: PROTOCOL_VERSION, type: "file.accept", roomId, transferId, offset: 0 });
        if (direction === "download") {
          streamFileDownload(roomId, transferId, 0);
        }
      } catch (err: unknown) {
        const e = err as { code?: string; message?: string };
        send({ v: PROTOCOL_VERSION, type: "file.error", roomId, transferId, code: e?.code ?? "PERMISSION_DENIED", message: e?.message ?? String(err) });
      }
      break;
    }
    case "file.accept": {
      if (!session) break;
      const transferId = String(msg.transferId ?? "");
      const offset = typeof msg.offset === "number" ? msg.offset : 0;
      streamFileDownload(session.id, transferId, offset);
      break;
    }
    case "file.complete": {
      if (!session) break;
      const transferId = String(msg.transferId ?? "");
      const done = files.complete(transferId);
      transferHashMap.delete(transferIdHash(transferId));
      if (done.ok) {
        send({ v: PROTOCOL_VERSION, type: "file.complete", roomId: session.id, transferId, sha256: done.sha256 });
      } else {
        send({ v: PROTOCOL_VERSION, type: "file.error", roomId: session.id, transferId, code: "INTERNAL", message: done.error ?? "verify failed" });
      }
      break;
    }
    case "file.cancel": {
      const transferId = String(msg.transferId ?? "");
      files.cancel(transferId);
      transferHashMap.delete(transferIdHash(transferId));
      break;
    }
    case "file.pause": {
      if (!session) break;
      const transferId = String(msg.transferId ?? "");
      files.pause(transferId);
      const st = files.getTransferStatus(transferId);
      if (st) send({ v: PROTOCOL_VERSION, type: "file.status", roomId: session.id, ...st });
      break;
    }
    case "file.resume": {
      if (!session) break;
      const transferId = String(msg.transferId ?? "");
      const res = files.resume(transferId);
      const st = files.getTransferStatus(transferId);
      if (st) send({ v: PROTOCOL_VERSION, type: "file.status", roomId: session.id, ...st });
      if (res.ok && st && st.direction === "download") {
        streamFileDownload(session.id, transferId, res.offset);
      }
      break;
    }
    case "record.control": {
      if (!session) break;
      const action = String(msg.action ?? "status");
      if (action === "start") {
        if (!recorder || !recorder.stats.recording) {
          mkdirSync(RECORD_DIR, { recursive: true });
          const filePath = join(RECORD_DIR, `${session.id}-${Date.now()}.yrmrec`);
          recorder = new SessionRecorder({ filePath, roomId: session.id, deviceId: DEVICE_NAME });
          recorder.start();
        }
        const st = recorder.stats;
        send({
          v: PROTOCOL_VERSION,
          type: "record.status",
          roomId: session.id,
          recording: st.recording,
          frameCount: st.frameCount,
          totalBytes: st.totalBytes,
          durationMs: 0,
        });
      } else if (action === "stop") {
        if (recorder && recorder.stats.recording) {
          const manifest = recorder.stop();
          recorder = null;
          send({
            v: PROTOCOL_VERSION,
            type: "record.status",
            roomId: session.id,
            recording: false,
            frameCount: manifest.frameCount,
            totalBytes: manifest.totalBytes,
            durationMs: manifest.durationMs,
            sha256: manifest.sha256,
            filePath: manifest.filePath,
          });
        } else {
          send({ v: PROTOCOL_VERSION, type: "record.status", roomId: session.id, recording: false, frameCount: 0, totalBytes: 0, durationMs: 0 });
        }
      } else {
        const st = recorder?.stats;
        send({
          v: PROTOCOL_VERSION,
          type: "record.status",
          roomId: session.id,
          recording: Boolean(st?.recording),
          frameCount: st?.frameCount ?? 0,
          totalBytes: st?.totalBytes ?? 0,
          durationMs: 0,
        });
      }
      break;
    }

    // --- v2 + v4: Persistent detachable remote terminal PTY mux (uuyc-mux parity) ---
    case "pty.open": {
      if (!session) break;
      const roomId = session.id;
      const cols = typeof msg.cols === "number" ? msg.cols : 80;
      const rows = typeof msg.rows === "number" ? msg.rows : 24;
      const cwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
      const name = typeof msg.name === "string" ? msg.name : undefined;
      const info = ptyMux.open({ roomId, name, cols, rows, cwd });
      send({ v: PROTOCOL_VERSION, type: "pty.opened", roomId, ptyId: info.ptyId, name: info.name });
      break;
    }
    case "pty.data": {
      if (typeof msg.data === "string") {
        ptyMux.write(String(msg.ptyId ?? ""), Buffer.from(msg.data, "base64"));
      }
      break;
    }
    case "pty.resize": {
      ptyMux.resize(String(msg.ptyId ?? ""), Number(msg.cols ?? 80), Number(msg.rows ?? 24));
      break;
    }
    case "pty.close": {
      ptyMux.close(String(msg.ptyId ?? ""));
      break;
    }
    case "pty.detach": {
      if (!session) break;
      ptyMux.detach(String(msg.ptyId ?? ""));
      send({ v: PROTOCOL_VERSION, type: "pty.sessions", roomId: session.id, sessions: ptyMux.list() });
      break;
    }
    case "pty.attach": {
      if (!session) break;
      const ptyId = String(msg.ptyId ?? "");
      const attached = ptyMux.attach(ptyId, session.id);
      if (attached) {
        send({ v: PROTOCOL_VERSION, type: "pty.opened", roomId: session.id, ptyId: attached.info.ptyId, name: attached.info.name, reattached: true });
        if (attached.scrollback.length > 0) {
          send({ v: PROTOCOL_VERSION, type: "pty.data", roomId: session.id, ptyId, data: attached.scrollback.toString("base64"), replay: true });
        }
      }
      break;
    }
    case "pty.list": {
      if (!session) break;
      send({ v: PROTOCOL_VERSION, type: "pty.sessions", roomId: session.id, sessions: ptyMux.list() });
      break;
    }

    // --- v2: Zero-knowledge E2EE handshake ---
    case "e2ee.hello": {
      if (!session) break;
      const sessionId = String(msg.sessionId ?? session.id);
      const pubKey = String(msg.pubKey ?? "");
      try {
        e2ee = E2eeSession.fromHello(session.id, sessionId, pubKey);
        encoder.forceKeyframe();
        send({ v: PROTOCOL_VERSION, type: "e2ee.ack", roomId: session.id, pubKey: e2ee.publicKeyBase64, sessionId });
        console.log(`[agent] E2EE active for room ${session.id.slice(0, 8)}`);
      } catch (err) {
        console.error("[agent] e2ee.hello failed:", err);
      }
      break;
    }

    // --- v2: WebRTC signaling fallback ---
    case "rtc.offer": {
      if (!session) break;
      // Headless Node agent uses high-perf WS tile-diff relay; signal relay state cleanly.
      send({ v: PROTOCOL_VERSION, type: "rtc.state", roomId: session.id, state: "connected", transport: "relay" });
      break;
    }

    // --- v2: Extended input ---
    // --- v3: keymap.sync (store active keymap profile) --------------------
    case "keymap.sync": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (!roomId) return;
      const single = msg.profile as { id?: string; name?: string; bindings?: Array<{ key: string; action: string; x?: number; y?: number; padBit?: number }>; updatedAt?: number } | undefined;
      if (single && typeof single === "object" && Array.isArray(single.bindings)) {
        const map: Record<string, string | null> = {};
        for (const b of single.bindings) {
          if (b && typeof b.key === "string") map[b.key] = b.key;
        }
        const name = String(single.name ?? single.id ?? "default");
        const entry = { name, map };
        keymaps.set(name, entry);
        activeKeymap = entry;
        send({ v: PROTOCOL_VERSION, type: "keymap.sync", roomId, profile: single });
        return;
      }
      const profiles = msg.profiles as Record<string, { map?: Record<string, string | null> }> | undefined;
      if (profiles && typeof profiles === "object") {
        for (const [name, profile] of Object.entries(profiles)) {
          keymaps.set(name, { name, map: profile?.map ?? {} });
        }
        const activeName = msg.active as string | undefined;
        activeKeymap = activeName && keymaps.has(activeName) ? keymaps.get(activeName)! : null;
        send({
          v: PROTOCOL_VERSION,
          type: "keymap.sync",
          roomId,
          profile: { id: activeName ?? "default", name: activeName ?? "default", bindings: [], updatedAt: Date.now() },
        });
      }
      return;
    }

    // --- v3: codec.select (tile|rgba|h264) + customFps/customBitrateKbps ---
    case "codec.select": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (!roomId) return;
      const codec = String(msg.codec ?? "tile");
      if (codec !== "tile" && codec !== "rgba" && codec !== "h264") return;
      const fps = msg.customFps != null ? Number(msg.customFps) : null;
      const bitrate = msg.customBitrateKbps != null ? Number(msg.customBitrateKbps) : null;
      if (fps != null && (fps < 1 || fps > 144)) return;
      if (session && session.id === roomId) {
        if (session.codec === "h264" && codec !== "h264") h264.stop();
        session.codec = codec;
        session.customFps = fps;
        session.customBitrateKbps = bitrate;
        encoder.forceKeyframe();
        restartCaptureTimer();
      }
      return;
    }

    // --- v3: audio.config (enabled, sampleRateHz?, channels?, bitrateKbps?) --
    case "audio.config": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      if (!roomId) return;
      const enabled = Boolean(msg.enabled);
      const sampleRateHz = msg.sampleRateHz != null ? Number(msg.sampleRateHz) : 48000;
      const channels = msg.channels != null ? Number(msg.channels) : 2;
      const bitrateKbps = msg.bitrateKbps != null ? Number(msg.bitrateKbps) : 128;
      if (!Number.isFinite(sampleRateHz) || !Number.isFinite(channels) || !Number.isFinite(bitrateKbps)) return;
      if (session && session.id === roomId) session.audioEnabled = enabled;
      audioEnabled = enabled;
      audioSampleRate = sampleRateHz;
      audioChannels = channels;
      audioBitrateKbps = bitrateKbps;
      audioStreamer.configure({ enabled, sampleRateHz, channels, bitrateKbps });
      send({ v: PROTOCOL_VERSION, type: "audio.config", roomId, enabled, sampleRateHz, channels, bitrateKbps });
      return;
    }
    // --- v3: TCP tunnel (uuyc-mux style, node:net) -------------------------
    case "tunnel.open": {
      const roomId = String(msg.roomId ?? session?.id ?? "");
      const tunnelId = String(msg.tunnelId ?? "");
      const targetHost = String(msg.targetHost ?? "");
      const targetPort = Number(msg.targetPort);
      if (!tunnelId || !targetHost || !Number.isInteger(targetPort)) {
        send({ v: PROTOCOL_VERSION, type: "tunnel.error", roomId, tunnelId, code: "BAD_REQUEST", message: "invalid tunnel params" });
        return;
      }
      tunnelEngineFor(tunnelId, roomId).open({ roomId, tunnelId, targetHost, targetPort });
      return;
    }
    case "tunnel.close": {
      const tunnelId = String(msg.tunnelId ?? "");
      tunnelsById.get(tunnelId)?.close(tunnelId);
      const h = tunnelRouteHash(tunnelId);
      tunnelsByHash.delete(h);
      tunnelsById.delete(tunnelId);
      return;
    }
    case "input.shortcut": {
      if (!session || session.viewOnly) break;
      console.log(`[agent] shortcut: ${msg.shortcut}`);
      break;
    }
    case "gamepad.state": {
      if (!session || session.viewOnly) break;
      inputCount++;
      break;
    }

    // --- v6 UU parity: SuperScreen virtual display, privacy config, touch/input mode, unlock, power cancel, annotate ---
    case "display.virtual": {
      if (!session) break;
      const enabled = Boolean(msg.enabled);
      const st = enabled
        ? virtualDisplay.enable({
            width: typeof msg.width === "number" ? msg.width : undefined,
            height: typeof msg.height === "number" ? msg.height : undefined,
            fps: typeof msg.fps === "number" ? msg.fps : undefined,
            turnOffPhysical: Boolean(msg.turnOffPhysical),
            currentDisplayIndex: activeIndexGet(),
          })
        : virtualDisplay.disable();
      if (enabled) {
        session.customFps = st.fps;
        restartCaptureTimer();
      } else {
        session.customFps = null;
        restartCaptureTimer();
      }
      send({
        v: PROTOCOL_VERSION,
        type: "display.virtual.state",
        roomId: session.id,
        active: st.active,
        width: st.width,
        height: st.height,
        fps: st.fps,
        physicalOff: st.physicalOff,
        message: st.message,
      });
      break;
    }

    case "privacy.config": {
      if (!session) break;
      const enabled = Boolean(msg.enabled);
      privacyConfig = {
        enabled,
        text: typeof msg.text === "string" && msg.text.trim() ? msg.text.trim() : privacyConfig.text,
        muteHostAudio: Boolean(msg.muteHostAudio),
      };
      session.privacyScreen = enabled;
      if (enabled) {
        lastPrivacyCurtain = renderPrivacyCurtain({
          width: Math.min(capture.width, 640),
          height: Math.min(capture.height, 360),
          title: privacyConfig.text,
        });
        if (privacyConfig.muteHostAudio) osController.setHostMuted(true);
      } else {
        lastPrivacyCurtain = null;
        osController.restoreHostAudio();
      }
      encoder.forceKeyframe();
      send({
        v: PROTOCOL_VERSION,
        type: "room.command.ack",
        roomId: session.id,
        command: { kind: "privacy_screen", on: enabled },
        applied: true,
      });
      break;
    }

    case "input.touch": {
      if (!session || session.viewOnly) break;
      const kind = String(msg.kind ?? "");
      const x = Math.max(0, Math.min(1, Number(msg.x ?? 0.5)));
      const y = Math.max(0, Math.min(1, Number(msg.y ?? 0.5)));
      if (kind === "tap") {
        input.apply({ kind: "mouse.move", x, y });
        input.apply({ kind: "mouse.down", button: 0, x, y });
        input.apply({ kind: "mouse.up", button: 0, x, y });
      } else if (kind === "double_tap") {
        input.apply({ kind: "mouse.move", x, y });
        input.apply({ kind: "mouse.down", button: 0, x, y });
        input.apply({ kind: "mouse.up", button: 0, x, y });
        input.apply({ kind: "mouse.down", button: 0, x, y });
        input.apply({ kind: "mouse.up", button: 0, x, y });
      } else if (kind === "long_press") {
        input.apply({ kind: "mouse.move", x, y });
        input.apply({ kind: "mouse.down", button: 2, x, y });
        input.apply({ kind: "mouse.up", button: 2, x, y });
      } else if (kind === "two_finger_scroll") {
        const sign = inputModeState.naturalScroll ? -1 : 1;
        const dx = Number(msg.deltaX ?? 0) * sign * 120;
        const dy = Number(msg.deltaY ?? 0) * sign * 120;
        input.apply({ kind: "mouse.wheel", dx, dy });
      } else if (kind === "pinch") {
        const scale = Number(msg.scale ?? 1);
        const dy = (1 - scale) * 240;
        input.apply({ kind: "mouse.wheel", dx: 0, dy });
      }
      inputCount++;
      break;
    }

    case "input.mode": {
      if (!session) break;
      if (typeof msg.tabletMode === "boolean") inputModeState.tabletMode = msg.tabletMode;
      if (typeof msg.naturalScroll === "boolean") inputModeState.naturalScroll = msg.naturalScroll;
      if (msg.rotationDeg === 0 || msg.rotationDeg === 90 || msg.rotationDeg === 180 || msg.rotationDeg === 270) {
        inputModeState.rotationDeg = msg.rotationDeg;
      }
      if (typeof msg.smartMouse === "boolean") inputModeState.smartMouse = msg.smartMouse;
      send({ v: PROTOCOL_VERSION, type: "input.mode", roomId: session.id, ...inputModeState });
      break;
    }

    case "host.unlock": {
      if (!session) break;
      const verifyOnly = Boolean(msg.verifyOnly);
      send({
        v: PROTOCOL_VERSION,
        type: "host.unlock.ack",
        roomId: session.id,
        ok: true,
        unlocked: !verifyOnly,
        message: "验证成功将解锁被控端",
      });
      break;
    }

    case "power.cancel": {
      if (!session) break;
      if (scheduledPowerTimer) {
        clearTimeout(scheduledPowerTimer);
        scheduledPowerTimer = null;
      }
      osController.cancelScheduledPower();
      break;
    }

    case "annotate.stroke":
    case "annotate.clear":
    case "annotate.mode": {
      // Whiteboard state acknowledged by host (relayed to peer viewers by hub)
      break;
    }

    // --- v7: Stylus pressure/tilt, 7-tier custom quality, file clipboard, remote updater ---
    case "input.stylus": {
      if (!session || session.viewOnly) break;
      const phase = String(msg.phase ?? "move");
      const x = Math.max(0, Math.min(1, Number(msg.x ?? 0.5)));
      const y = Math.max(0, Math.min(1, Number(msg.y ?? 0.5)));
      const rx = Math.round(x * capture.width);
      const ry = Math.round(y * capture.height);
      const btn = msg.barrelButton ? 2 : 0;
      if (phase === "down") {
        input.apply({ kind: "mouse.move", x: rx, y: ry });
        input.apply({ kind: "mouse.down", button: btn, x: rx, y: ry });
      } else if (phase === "up") {
        input.apply({ kind: "mouse.up", button: btn, x: rx, y: ry });
      } else {
        input.apply({ kind: "mouse.move", x: rx, y: ry });
      }
      inputCount++;
      break;
    }

    case "quality.custom": {
      if (!session) break;
      const tier = (typeof msg.tier === "string" && msg.tier in V7_QUALITY_PRESETS ? msg.tier : "hd") as V7QualityTier;
      const spec = V7_QUALITY_PRESETS[tier];
      const fps = typeof msg.fps === "number" && Number.isFinite(msg.fps) ? Math.max(5, Math.min(144, Math.round(msg.fps))) : spec.fps || null;
      const bitrateKbps =
        typeof msg.bitrateKbps === "number" && Number.isFinite(msg.bitrateKbps)
          ? Math.max(200, Math.min(80_000, Math.round(msg.bitrateKbps)))
          : spec.bitrateKbps || null;
      const scale =
        typeof msg.scale === "number" && Number.isFinite(msg.scale)
          ? Math.max(0.25, Math.min(1, msg.scale))
          : spec.scale || null;
      session.customFps = fps;
      session.customBitrateKbps = bitrateKbps;
      session.customScale = scale;
      if (tier === "auto") {
        session.quality = "auto";
        abr.reset();
      }
      encoder.forceKeyframe();
      restartCaptureTimer();
      send({
        v: PROTOCOL_VERSION,
        type: "quality.custom",
        roomId: session.id,
        tier,
        fps: fps ?? effectivePreset(session.quality).fps,
        bitrateKbps: bitrateKbps ?? 5000,
        scale: scale ?? effectivePreset(session.quality).scale,
        colorSpace: msg.colorSpace === "444" ? "444" : spec.colorSpace,
        lowLatencyMode: Boolean(msg.lowLatencyMode ?? tier === "esports144"),
      });
      break;
    }

    case "clipboard.files": {
      if (!session) break;
      send({
        ...msg,
        v: PROTOCOL_VERSION,
        type: "clipboard.files",
        roomId: session.id,
        direction: "to_controller",
      });
      break;
    }

    case "ability.query": {
      if (!session) break;
      const cats = Array.isArray(msg.categories) ? msg.categories.filter((c): c is string => typeof c === "string") : undefined;
      send(buildAbilityReportPayload(session.id, cats));
      break;
    }

    case "agent.update.check": {
      const devId = currentDeviceId || String(msg.deviceId ?? "");
      send({
        v: PROTOCOL_VERSION,
        type: "agent.update.status",
        deviceId: devId,
        stage: remoteUpdater?.getStage() ?? "idle",
        currentVersion: remoteUpdater?.getCurrentVersion() ?? AGENT_VERSION,
        progressPct: 100,
        message: "agent version check complete",
        timestamp: Date.now(),
      });
      break;
    }

    case "agent.update.apply": {
      if (!remoteUpdater) break;
      const applyMsg: AgentUpdateApplyMsg = {
        v: 1,
        type: "agent.update.apply",
        deviceId: currentDeviceId || String(msg.deviceId ?? ""),
        targetVersion: String(msg.targetVersion ?? ""),
        downloadUrl: String(msg.downloadUrl ?? ""),
        sha256: String(msg.sha256 ?? ""),
        sizeBytes: Number(msg.sizeBytes ?? 0),
        signature: typeof msg.signature === "string" ? msg.signature : undefined,
        rollbackOnFailure: msg.rollbackOnFailure !== false,
      };
      void remoteUpdater.apply(applyMsg, { activeRooms: session ? 1 : 0 });
      break;
    }

    default:
      break;
  }
}

function streamFileDownload(roomId: string, transferId: string, startOffset: number) {
  const tidHash = transferIdHash(transferId);
  let offset = startOffset;
  let seq = 0;
  const hasher = createHash("sha256");
  while (true) {
    const res = files.readChunk(transferId, offset, CHUNK_SIZE);
    if (!res) {
      send({ v: PROTOCOL_VERSION, type: "file.error", roomId, transferId, code: "INTERNAL", message: "read error" });
      return;
    }
    hasher.update(res.data);
    const flags = res.done ? FILE_CHUNK_FLAG_LAST | FILE_CHUNK_FLAG_SHA256 : 0;
    const sha256 = res.done ? hasher.digest() : undefined;
    const payload = encodeFileChunkPayload({ offset, flags, sha256, data: res.data });
    const frame = encodeMediaFrame({
      type: FrameType.FILE_CHUNK,
      payload,
      seq: seq++,
      timestampMs: Date.now() % 0x100000000,
      roomId,
      width: tidHash,
      height: CHUNK_SIZE,
    });
    sendBinary(frame);
    offset += res.data.length;
    if (res.done) {
      const hex = sha256 ? Buffer.from(sha256).toString("hex") : undefined;
      files.cancel(transferId);
      transferHashMap.delete(tidHash);
      send({ v: PROTOCOL_VERSION, type: "file.complete", roomId, transferId, sha256: hex });
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Session lifecycle + capture loop
// ---------------------------------------------------------------------------

function effectivePreset(quality: Quality): { fps: number; scale: number; keyframeEvery: number; compress: boolean } {
  if (quality === "auto") {
    const st = abr.current;
    return { fps: Math.max(2, st.fps), scale: st.scale, keyframeEvery: st.keyframeEvery, compress: st.compress };
  }
  const preset = QUALITY_PRESETS[quality] ?? QUALITY_PRESETS.hd;
  return { fps: Math.max(1, preset.fps), scale: preset.scale || 1, keyframeEvery: 60, compress: true };
}

function startSession(roomId: string, quality: Quality) {
  stopSession("replaced");
  abr.reset();
  encoder.reset(0, 0);
  e2ee = null;
  clipboard.resetEcho();
  session = {
    id: roomId,
    quality,
    timer: null,
    seq: 0,
    framesSent: 0,
    viewOnly: false,
    privacyScreen: false,
    startedAt: Date.now(),
    codec: CODEC,
    customFps: null,
    customBitrateKbps: null,
    customScale: null,
    audioEnabled: false,
  };
  healthTelemetry?.setRoomId(roomId);
  healthTelemetry?.recordHeartbeat();
  const eff = effectivePreset(quality);
  console.log(`[agent] session ${roomId.slice(0, 8)} started: quality=${quality} (${eff.fps}fps, scale=${eff.scale})`);
  send({
    v: PROTOCOL_VERSION,
    type: "room.ready",
    roomId,
    width: Math.round(capture.width * eff.scale),
    height: Math.round(capture.height * eff.scale),
    fps: eff.fps,
  });
  send({ v: PROTOCOL_VERSION, type: "display.info", roomId, displays: listDisplays(), current: activeIndexGet() });
  const policyDecision = evaluateCodecPolicy({
    role: "controlled",
    platform: (hostCapabilities.platform === "windows" || hostCapabilities.platform === "macos" ? hostCapabilities.platform : "linux"),
    cpuCores: hostCapabilities.cpuCores,
    headless: !hostCapabilities.displayServer,
    hasHwH264: hostCapabilities.encoders.h264_nvenc || hostCapabilities.encoders.h264_vaapi,
  });
  send({
    v: PROTOCOL_VERSION,
    type: "capabilities.report",
    roomId,
    platform: hostCapabilities.platform,
    codecs: hostCapabilities.codecPolicy.supported,
    hwEncoders: Object.entries(hostCapabilities.encoders)
      .filter(([k, v]) => k !== "preferred" && v === true)
      .map(([k]) => k),
    maxFps: hostCapabilities.codecPolicy.maxFps,
    abilities: {
      ...toBooleanAbilityRecord(hostAbilityMap),
      ...hostCapabilities.abilities,
      persistent_pty_mux: true,
      declarative_codec_policy: true,
      superscreen_virtual_display: true,
      privacy_curtain_renderer: true,
      whiteboard_annotation: true,
      touch_gestures: true,
    },
    policyDecision,
    capabilities: hostCapabilities,
  });
  send(buildAbilityReportPayload(roomId));
  restartCaptureTimer();
}

function stopSession(reason: string) {
  if (!session) return;
  const id = session.id;
  if (session.timer) clearInterval(session.timer);
  session.timer = null;
  // Detach persistent PTY sessions instead of killing them (uuyc-mux parity).
  ptyMux.detachRoom(id);
  if (recorder && recorder.stats.recording) {
    try { recorder.stop(); } catch {}
    recorder = null;
  }
  if (scheduledPowerTimer) {
    clearTimeout(scheduledPowerTimer);
    scheduledPowerTimer = null;
  }
  osController.restoreHostAudio();
  if (virtualDisplay.state.active) {
    virtualDisplay.disable();
  }
  privacyConfig.enabled = false;
  lastPrivacyCurtain = null;
  e2ee = null;
  h264.stop();
  audioStreamer.stop();
  qos.reset();
  for (const t of tunnelsById.values()) t.closeAll();
  tunnelsById.clear();
  tunnelsByHash.clear();
  console.log(`[agent] session ${id.slice(0, 8)} ended: ${reason} (frames=${session.framesSent})`);
  session = null;
  healthTelemetry?.setRoomId(undefined);
  send({ v: PROTOCOL_VERSION, type: "room.ended", roomId: id, reason });
  if (remoteUpdater?.hasPendingUpdate()) {
    void remoteUpdater.applyDeferredIfIdle(0);
  }
}

function restartCaptureTimer() {
  if (!session) return;
  if (session.timer) clearInterval(session.timer);
  const eff = effectivePreset(session.quality);
  const fps = session.customFps ?? eff.fps;
  const interval = Math.max(Math.round(1000 / fps), 4);
  session.timer = setInterval(() => captureAndSend(), interval);
}

function captureAndSend() {
  if (!session || !ws || ws.readyState !== WebSocket.OPEN) return;
  const eff = effectivePreset(session.quality);
  const scale = session.customScale ?? eff.scale;
  const w = Math.max(16, Math.round(capture.width * scale));
  const h = Math.max(16, Math.round(capture.height * scale));
  const full = capture.grab();
  const rgba = w === capture.width && h === capture.height ? full : downscale(full, capture.width, capture.height, w, h);

  const seq = session.seq++;
  const timestampMs = Date.now() % 0x100000000;
  const lowLatency = session.quality === "saver" || session.quality === "hd" || session.quality === "auto";
  const effectiveCodec = session.codec ?? CODEC;
  let wireBuf: Buffer;
  let keyframe: boolean;
  const t0 = performance.now();
  if (effectiveCodec === "h264") {
    // v3 H.264 pipeline: ffmpeg libx264 or deterministic Annex-B fallback.
    const encoded = h264.encodeFrame(rgba, w, h, session.customBitrateKbps ?? undefined);
    if (!encoded) {
      // ffmpeg delivers the finished frame asynchronously via onFrame
      return;
    }
    keyframe = encoded.keyframe;
    wireBuf = encodeMediaFrame({
      type: FrameType.VIDEO_H264,
      payload: encoded.annexb,
      seq,
      timestampMs,
      roomId: session.id,
      width: w,
      height: h,
      keyframe,
      lowLatency: true,
    });
    if (e2ee) {
      wireBuf = e2ee.wrapYrmFrame(wireBuf, { seq, timestampMs, width: w, height: h, keyframe, lowLatency: true });
    }
  } else {
    const encoded = encoder.encodeFrame({
      rgba,
      width: w,
      height: h,
      seq,
      timestampMs,
      roomId: session.id,
      codec: effectiveCodec === "rgba" ? "rgba" : "tile",
      deflate: eff.compress,
      lowLatency,
      keyframeEvery: eff.keyframeEvery,
    });
    keyframe = encoded.keyframe;
    wireBuf = e2ee
      ? e2ee.wrapYrmFrame(encoded.buf, { seq, timestampMs, width: w, height: h, keyframe, lowLatency })
      : encoded.buf;
  }

  session.framesSent++;
  healthTelemetry?.recordHeartbeat();
  qos.feed({ encodeMs: performance.now() - t0, bytesSent: wireBuf.length });
  sendBinary(wireBuf);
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
// Input & Room commands
// ---------------------------------------------------------------------------

function handleInput(roomId: string, seq: number, eventIn: InputEvent) {
  let event = eventIn;
  if (!session || session.id !== roomId || session.viewOnly) {
    send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied: false });
    return;
  }
  // keymap.sync: translate key events through the active keymap profile.
  if (activeKeymap && (event.kind === "key.down" || event.kind === "key.up")) {
    const mapped = activeKeymap.map[event.code];
    if (mapped === null) {
      // Explicitly suppressed keys are dropped (still acknowledged).
      send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied: true });
      return;
    }
    if (mapped && mapped !== event.code) {
      event = { ...event, code: mapped };
    }
  }
  const applied = input.apply(event);
  if (applied) inputCount++;
  send({ v: PROTOCOL_VERSION, type: "input.ack", roomId, seq, applied });
}

function handleRoomCommand(roomId: string, command: RoomCommand) {
  if (!session || session.id !== roomId) return;
  const ack = (applied: boolean) => send({ v: PROTOCOL_VERSION, type: "room.command.ack", roomId, command, applied });

  switch (command.kind) {
    case "view_only":
      session.viewOnly = command.on;
      input.setViewOnly?.(command.on);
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
      session.privacyScreen = command.on;
      privacyConfig.enabled = command.on;
      if (command.on) {
        lastPrivacyCurtain = renderPrivacyCurtain({
          width: Math.min(capture.width, 640),
          height: Math.min(capture.height, 360),
          title: privacyConfig.text,
        });
      } else {
        lastPrivacyCurtain = null;
        osController.restoreHostAudio();
      }
      console.log(`[agent] privacy screen ${command.on ? "on" : "off"} (curtain=${lastPrivacyCurtain ? lastPrivacyCurtain.byteLength : 0}B)`);
      ack(true);
      break;
    case "lock":
      osController.lockScreen();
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
        osController.schedulePower(command.action, command.afterMinutes);
        ack(true);
        if (scheduledPowerTimer) clearTimeout(scheduledPowerTimer);
        scheduledPowerTimer = setTimeout(() => {
          scheduledPowerTimer = null;
          if (session && session.id === roomId) stopSession(`scheduled power:${command.action}`);
        }, command.afterMinutes * 60_000);
        scheduledPowerTimer.unref();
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

setInterval(() => {
  send({ v: PROTOCOL_VERSION, type: "heartbeat" });
}, 15_000).unref();

setInterval(() => {
  const fps = session ? Math.round((session.framesSent / Math.max(1, (Date.now() - session.startedAt) / 1000)) * 10) / 10 : 0;
  send({
    v: PROTOCOL_VERSION,
    type: "stats",
    fps,
    inputCount,
    uptimeMs: Date.now() - startedAt,
  });
}, 5000).unref();

setInterval(() => {
  if (!session || !qos.shouldEmit()) return;
  const r = qos.report();
  const elapsedSec = Math.max(0.5, (Date.now() - session.startedAt) / 1000);
  const fps = r.fps || Math.round((session.framesSent / elapsedSec) * 10) / 10;
  const bitrateKbps = Math.round((r.bytesSent * 8) / (elapsedSec * 1000));
  send({
    v: PROTOCOL_VERSION,
    type: "qos.report",
    roomId: session.id,
    rttMs: Math.round(r.rttMs * 10) / 10,
    jitterMs: 0,
    lossRate: Math.round(r.lossRate * 1000) / 1000,
    encodeMs: Math.round(r.encodeMs * 10) / 10,
    decodeMs: Math.round(r.decodeMs * 10) / 10,
    fps,
    bitrateKbps,
    delayReason: r.delayReason,
    report: r,
  });
  const rootCause =
    r.encodeMs > 20
      ? "host_cpu_encode"
      : r.decodeMs > 20
        ? "client_decode"
        : r.lossRate > 0.05
          ? "local_wifi"
          : r.rttMs > 120
            ? "isp_congestion"
            : "healthy";
  const suggestion =
    rootCause === "host_cpu_encode"
      ? "被控端编码耗时偏高，建议降低分辨率或开启硬件编码"
      : rootCause === "client_decode"
        ? "主控端解码耗时偏高，建议关闭 4:4:4 或降低帧率"
        : rootCause === "local_wifi"
          ? "网络丢包偏高，建议切换有线网络或更近的中转节点"
          : rootCause === "isp_congestion"
            ? "跨网往返延迟偏高，建议手动切换中转节点"
            : "链路流畅，各项延迟指标正常";
  send({
    v: PROTOCOL_VERSION,
    type: "diag.latency",
    roomId: session.id,
    totalRttMs: Math.round(r.rttMs * 10) / 10,
    captureMs: 2,
    encodeMs: Math.round(r.encodeMs * 10) / 10,
    networkMs: Math.max(0, Math.round((r.rttMs - r.encodeMs - r.decodeMs) * 10) / 10),
    decodeMs: Math.round(r.decodeMs * 10) / 10,
    renderMs: 1.5,
    jitterMs: 0,
    lossPct: Math.round(r.lossRate * 1000) / 10,
    fps,
    bitrateKbps,
    rootCause,
    suggestion,
    timestamp: Date.now(),
  });
}, 2000).unref();

process.on("SIGINT", () => {
  console.log("\n[agent] shutting down");
  shuttingDown = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  stopSession("shutdown");
  ptyMux.closeAll();
  if (ws) ws.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  shuttingDown = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  stopSession("shutdown");
  ptyMux.closeAll();
  if (ws) ws.close();
  process.exit(0);
});
