/**
 * YoYoRemote Protocol (YRP) — shared type definitions.
 *
 * Control plane: WebSocket JSON messages (server <-> agent, server <-> controller).
 * Media plane:   binary WebSocket frames with a fixed header (see frame.ts).
 */

export const PROTOCOL_VERSION = 1;

/** Quality presets (mirror UU 远程 画质档位: 自动/极致省流/高清/超清/原画). */
export type Quality = "auto" | "saver" | "hd" | "uhd" | "master";

export interface QualitySpec {
  id: Quality;
  label: string;
  fps: number;
  /** downscale factor applied to the captured frame (1 = native); 0 = adaptive (auto) */
  scale: number;
}

export const QUALITY_PRESETS: Record<Quality, QualitySpec> = {
  auto: { id: "auto", label: "自动", fps: 0, scale: 0 },
  saver: { id: "saver", label: "极致省流", fps: 5, scale: 0.5 },
  hd: { id: "hd", label: "高清", fps: 10, scale: 0.75 },
  uhd: { id: "uhd", label: "超清", fps: 15, scale: 1 },
  master: { id: "master", label: "原画", fps: 24, scale: 1 },
};

export function isQuality(v: unknown): v is Quality {
  return typeof v === "string" && v in QUALITY_PRESETS;
}

// ---------------------------------------------------------------------------
// Input events (controller -> agent)
// ---------------------------------------------------------------------------

export interface MouseMoveEvent {
  kind: "mouse.move";
  /** coordinates in the remote desktop pixel space */
  x: number;
  y: number;
}

export interface MouseButtonEvent {
  kind: "mouse.down" | "mouse.up";
  button: 0 | 1 | 2;
  x: number;
  y: number;
}

export interface MouseWheelEvent {
  kind: "mouse.wheel";
  deltaX: number;
  deltaY: number;
  x: number;
  y: number;
}

export interface KeyEvent {
  kind: "key.down" | "key.up";
  /** DOM KeyboardEvent.code, e.g. "KeyA", "Space", "Escape" */
  code: string;
  /** DOM KeyboardEvent.key, e.g. "a" */
  key: string;
  modifiers: {
    ctrl: boolean;
    shift: boolean;
    alt: boolean;
    meta: boolean;
  };
}

/** Maximum UTF-16 code units allowed in a single `text.input` event. */
export const MAX_TEXT_INPUT_LENGTH = 1024;

export interface TextInputEvent {
  kind: "text.input";
  /** Committed Unicode string (1..1024 UTF-16 code units, no control chars outside \t, \n, \r). */
  text: string;
}

export type InputEvent = MouseMoveEvent | MouseButtonEvent | MouseWheelEvent | KeyEvent | TextInputEvent;

function isValidTextInput(text: unknown): text is string {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_TEXT_INPUT_LENGTH) {
    return false;
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20) {
      if (code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
    } else if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return false;
    }
  }
  return true;
}

export function isInputEvent(v: unknown): v is InputEvent {
  if (typeof v !== "object" || v === null) return false;
  const kind = (v as { kind?: unknown }).kind;
  if (kind === "text.input") {
    return isValidTextInput((v as { text?: unknown }).text);
  }
  return (
    kind === "mouse.move" ||
    kind === "mouse.down" ||
    kind === "mouse.up" ||
    kind === "mouse.wheel" ||
    kind === "key.down" ||
    kind === "key.up"
  );
}

// ---------------------------------------------------------------------------
// Room commands (controller session toolbar -> agent)
// ---------------------------------------------------------------------------

/**
 * Session-toolbar commands, mirroring UU 远程's 会话工具条
 * (观看模式 / 静音 / 麦克风 / 隐私屏 / 锁屏 / 电源). Carried by
 * `room.command` (controller -> server), relayed as `room.command.set`
 * (server -> agent), acknowledged via `room.command.ack`
 * (agent -> server -> controller).
 */
export type RoomCommand =
  | { kind: "view_only"; on: boolean }
  | { kind: "mute"; on: boolean }
  | { kind: "mic"; on: boolean }
  | { kind: "privacy_screen"; on: boolean }
  | { kind: "lock" }
  | { kind: "power"; action: "shutdown" | "restart" | "sleep"; afterMinutes?: number }
  | { kind: "channel"; index: number };

export function isRoomCommand(v: unknown): v is RoomCommand {
  if (typeof v !== "object" || v === null) return false;
  const c = v as { kind?: unknown; on?: unknown; action?: unknown; afterMinutes?: unknown; index?: unknown };
  switch (c.kind) {
    case "view_only":
    case "mute":
    case "mic":
    case "privacy_screen":
      return typeof c.on === "boolean";
    case "lock":
      return true;
    case "channel":
      return typeof c.index === "number" && Number.isInteger(c.index) && c.index >= 0 && c.index <= 9;
    case "power":
      return (
        (c.action === "shutdown" || c.action === "restart" || c.action === "sleep") &&
        (c.afterMinutes === undefined ||
          (typeof c.afterMinutes === "number" &&
            Number.isFinite(c.afterMinutes) &&
            c.afterMinutes > 0 &&
            c.afterMinutes <= 24 * 60))
      );
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export interface DeviceInfo {
  id: string;
  name: string;
  os: string;
  online: boolean;
  lastSeen: number;
  /** 6-digit quick-connect code (远程协助), rotated on each agent connect */
  pairingCode: string;
}

export interface RoomMeta {
  roomId: string;
  deviceId: string;
  deviceName: string;
  width: number;
  height: number;
  quality: Quality;
}

// ---------------------------------------------------------------------------
// V2 control-plane payloads (flat JSON messages, additive-only; v stays 1)
// ---------------------------------------------------------------------------

/** WebRTC signaling: controller <-> agent relayed verbatim by roomId. */
export interface RtcOffer { type: "rtc.offer"; roomId: string; sdp: string }
export interface RtcAnswer { type: "rtc.answer"; roomId: string; sdp: string }
export interface RtcIce {
  type: "rtc.ice";
  roomId: string;
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}
export type RtcState = "connecting" | "connected" | "failed" | "closed";
export interface RtcStateMsg {
  type: "rtc.state";
  roomId: string;
  state: RtcState;
  transport: "p2p" | "relay";
}

/** Zero-knowledge E2EE key exchange (ECDH P-256) and wrapped room media keys. */
export interface WrappedRoomKeyPayload {
  iv: string;
  tag: string;
  ciphertext: string;
  epoch: number;
}
export interface E2eeHello {
  type: "e2ee.hello";
  roomId: string;
  /** base64-encoded SPKI public key */
  pubKey: string;
  sessionId: string;
  /** stamped by hub for unicast ack/key routing */
  memberId?: string;
}
export interface E2eeAck {
  type: "e2ee.ack";
  roomId: string;
  pubKey: string;
  sessionId: string;
  memberId?: string;
  roomKeyEpoch?: number;
  wrappedRoomKey?: WrappedRoomKeyPayload;
}
export interface E2eeRoomKey {
  type: "e2ee.room_key";
  roomId: string;
  memberId?: string;
  sessionId?: string;
  roomKeyEpoch: number;
  wrappedRoomKey: WrappedRoomKeyPayload;
}

/** Guest remote assistance & multi-viewer. */
export interface GuestCreate { type: "guest.create"; deviceId?: string; roomId?: string; confirmRequired?: boolean; code?: string; expiresAt?: number }
export interface GuestCreated { type: "guest.created"; guestId?: string; code: string; token: string; expiresAt?: number; confirmRequired?: boolean }
export interface GuestJoin { type: "guest.join"; code?: string; token?: string; name?: string }
export interface RoomConfirmRequest {
  type: "room.confirm.request";
  roomId: string;
  guestId: string;
  from?: string;
  code?: string;
  guestName?: string;
  fromName?: string;
}
export interface RoomConfirmReply { type: "room.confirm.reply"; roomId: string; guestId?: string; approved: boolean; reason?: string }
export interface RoomControlMode {
  type: "room.control_mode";
  roomId: string;
  controllerId?: string | null;
  mode: "control" | "view";
}
export interface RoomMember { id: string; name?: string; role: "controller" | "viewer" }
export interface RoomMembers {
  type: "room.members";
  roomId: string;
  members: RoomMember[];
  count?: number;
  controllerId: string | null;
}

/** Multi-monitor. */
export interface DisplayList { type: "display.list"; roomId: string }
export interface DisplayInfoEntry {
  index: number;
  width: number;
  height: number;
  x: number;
  y: number;
  primary: boolean;
  name?: string;
  nativeId?: number;
}
export interface DisplayInfo {
  type: "display.info";
  roomId: string;
  displays: DisplayInfoEntry[];
  current: number;
}
export interface DisplaySelect { type: "display.select"; roomId: string; index: number }

/** Bidirectional clipboard. */
export interface ClipboardSync {
  type: "clipboard.sync";
  roomId: string;
  direction: "to_agent" | "to_controller";
  text: string;
  seq: number;
}

/** Chunked file transfer control plane. */
export interface FileListReq { type: "file.list.req"; roomId: string; path: string; transferId: string }
export interface FileEntry { name: string; size: number; isDir: boolean; mtime: number }
export interface FileListRes {
  type: "file.list.res";
  roomId: string;
  transferId: string;
  entries: FileEntry[];
}
export interface FileOffer {
  type: "file.offer";
  roomId: string;
  transferId: string;
  name: string;
  path?: string;
  direction?: "upload" | "download";
  size: number;
  sha256?: string;
}
export interface FileAccept { type: "file.accept"; roomId: string; transferId: string; offset?: number }
export interface FileComplete { type: "file.complete"; roomId: string; transferId: string; sha256?: string }
export interface FileCancel { type: "file.cancel"; roomId: string; transferId: string; reason?: string }
export interface FileError { type: "file.error"; roomId: string; transferId: string; code: string; message: string }

/** Remote PTY terminal. */
export interface PtyOpen { type: "pty.open"; roomId: string; shell?: string; cols: number; rows: number; cwd?: string }
export interface PtyOpened { type: "pty.opened"; roomId: string; ptyId: string }
export interface PtyData { type: "pty.data"; roomId: string; ptyId: string; data: string }
export interface PtyResize { type: "pty.resize"; roomId: string; ptyId: string; cols: number; rows: number }
export interface PtyClose { type: "pty.close"; roomId: string; ptyId: string }

/** Adaptive bitrate feedback. */
export interface MediaFeedback {
  type: "media.feedback";
  roomId: string;
  rttMs: number;
  lossRate: number;
  lostPackets?: number;
  totalPackets?: number;
  decodeMs: number;
  fps: number;
  targetFps?: number;
  targetBitrateKbps?: number;
}

/** Extended input. */
export interface GamepadState { type: "gamepad.state"; roomId: string; buttons: number; axes: number[]; seq?: number }
export type InputShortcutKind = "ctrl_alt_del" | "lock" | "alt_tab" | "win_d" | "task_mgr";
export interface InputShortcut { type: "input.shortcut"; roomId: string; shortcut: InputShortcutKind }

// ---------------------------------------------------------------------------
// V3 control-plane payloads (additive-only on top of v2; v stays 1)
// Flat JSON messages, relayed verbatim by roomId. Kept in the same flat
// envelope and merged into V2Message / V2_MESSAGE_TYPES for 100% backward
// compatibility; V3_MESSAGE_TYPES is an alias of the merged set.
// ---------------------------------------------------------------------------

/** Capability negotiation: agent -> controller, reports platform + codec support. */
export interface CapabilitiesReport {
  type: "capabilities.report";
  roomId: string;
  platform: string;
  codecs: string[];
  maxFps: number;
  abilities: Record<string, boolean>;
}

/** Codec selection: controller -> agent, picks the capture/encode path. */
export interface CodecSelect {
  type: "codec.select";
  roomId: string;
  codec: "tile" | "jpeg" | "h264";
  customFps?: number;
  customBitrateKbps?: number;
  chroma?: "4:2:0" | "4:4:4";
}

/** TCP port forwarding (uuyc-mux equivalent): controller -> agent, open a tunnel. */
export interface TunnelOpen {
  type: "tunnel.open";
  roomId: string;
  tunnelId: string;
  targetHost: string;
  targetPort: number;
}

/** TCP port forwarding: agent -> controller, tunnel established. */
export interface TunnelOpened {
  type: "tunnel.opened";
  roomId: string;
  tunnelId: string;
  targetHost: string;
  targetPort: number;
}

/** TCP port forwarding: both, close a tunnel. */
export interface TunnelClose {
  type: "tunnel.close";
  roomId: string;
  tunnelId: string;
  reason?: string;
}

/** TCP port forwarding: agent -> controller, tunnel failure. */
export interface TunnelError {
  type: "tunnel.error";
  roomId: string;
  tunnelId: string;
  code: string;
  message: string;
}

/** Audio streaming configuration: both, enable/disable + sample params. */
export interface AudioConfig {
  type: "audio.config";
  roomId: string;
  enabled: boolean;
  sampleRateHz?: number;
  channels?: number;
  bitrateKbps?: number;
}

/** One cloud-keymapping binding. */
export interface KeymapBinding {
  key: string;
  action: "tap" | "hold" | "gamepad";
  x?: number;
  y?: number;
  padBit?: number;
}

/** A cloud-keymapping profile. */
export interface KeymapProfile {
  id: string;
  name: string;
  bindings: KeymapBinding[];
  updatedAt: number;
}

/** Cloud keymapping sync: both, push the full profile to the peer. */
export interface KeymapSync {
  type: "keymap.sync";
  roomId: string;
  profile: KeymapProfile;
}

/** QoS delay root-cause classification (UU delay_reason). */
export type DelayReason =
  | "healthy"
  | "high_rtt"
  | "encoder_slow"
  | "decoder_slow"
  | "packet_loss"
  | "relay_congested";

/** QoS & delay root-cause diagnostics: agent -> controller. */
export interface QosReport {
  type: "qos.report";
  roomId: string;
  rttMs: number;
  jitterMs: number;
  lossRate: number;
  encodeMs: number;
  decodeMs: number;
  fps: number;
  bitrateKbps: number;
  delayReason: DelayReason;
}

/** Shared device preferences entity. */
export interface DevicePreferences {
  disconnectLock: boolean;
  autoUnlock: boolean;
  privacyEnhanced: boolean;
  defaultQuality: Quality;
  defaultCodec: "tile" | "jpeg" | "h264";
  customFps: number;
  customBitrateKbps: number;
}

/** Shared device group entity. */
export interface DeviceGroup {
  id: string;
  name: string;
  deviceIds: string[];
  createdAt: number;
}

export function isCapabilitiesReport(v: unknown): v is CapabilitiesReport {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; platform?: unknown; codecs?: unknown; maxFps?: unknown; abilities?: unknown };
  return m.type === "capabilities.report" && typeof m.roomId === "string" && typeof m.platform === "string"
    && Array.isArray(m.codecs) && m.codecs.every((c) => typeof c === "string")
    && typeof m.maxFps === "number" && typeof m.abilities === "object" && m.abilities !== null;
}

export function isCodecSelect(v: unknown): v is CodecSelect {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; codec?: unknown; customFps?: unknown; customBitrateKbps?: unknown; chroma?: unknown };
  return m.type === "codec.select" && typeof m.roomId === "string"
    && (m.codec === "tile" || m.codec === "jpeg" || m.codec === "h264")
    && (m.customFps === undefined || typeof m.customFps === "number")
    && (m.customBitrateKbps === undefined || typeof m.customBitrateKbps === "number")
    && (m.chroma === undefined || m.chroma === "4:2:0" || m.chroma === "4:4:4");
}

export function isTunnelOpen(v: unknown): v is TunnelOpen {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; tunnelId?: unknown; targetHost?: unknown; targetPort?: unknown };
  return m.type === "tunnel.open" && typeof m.roomId === "string" && typeof m.tunnelId === "string"
    && typeof m.targetHost === "string" && typeof m.targetPort === "number";
}

export function isTunnelOpened(v: unknown): v is TunnelOpened {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; tunnelId?: unknown; targetHost?: unknown; targetPort?: unknown };
  return m.type === "tunnel.opened" && typeof m.roomId === "string" && typeof m.tunnelId === "string"
    && typeof m.targetHost === "string" && typeof m.targetPort === "number";
}

export function isTunnelClose(v: unknown): v is TunnelClose {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; tunnelId?: unknown; reason?: unknown };
  return m.type === "tunnel.close" && typeof m.roomId === "string" && typeof m.tunnelId === "string"
    && (m.reason === undefined || typeof m.reason === "string");
}

export function isTunnelError(v: unknown): v is TunnelError {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; tunnelId?: unknown; code?: unknown; message?: unknown };
  return m.type === "tunnel.error" && typeof m.roomId === "string" && typeof m.tunnelId === "string"
    && typeof m.code === "string" && typeof m.message === "string";
}

export function isAudioConfig(v: unknown): v is AudioConfig {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; enabled?: unknown; sampleRateHz?: unknown; channels?: unknown; bitrateKbps?: unknown };
  return m.type === "audio.config" && typeof m.roomId === "string" && typeof m.enabled === "boolean"
    && (m.sampleRateHz === undefined || typeof m.sampleRateHz === "number")
    && (m.channels === undefined || typeof m.channels === "number")
    && (m.bitrateKbps === undefined || typeof m.bitrateKbps === "number");
}

function isKeymapBinding(v: unknown): v is KeymapBinding {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { key?: unknown; action?: unknown; x?: unknown; y?: unknown; padBit?: unknown };
  return typeof m.key === "string"
    && (m.action === "tap" || m.action === "hold" || m.action === "gamepad")
    && (m.x === undefined || typeof m.x === "number")
    && (m.y === undefined || typeof m.y === "number")
    && (m.padBit === undefined || typeof m.padBit === "number");
}

function isKeymapProfile(v: unknown): v is KeymapProfile {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { id?: unknown; name?: unknown; bindings?: unknown; updatedAt?: unknown };
  return typeof m.id === "string" && typeof m.name === "string"
    && Array.isArray(m.bindings) && m.bindings.every(isKeymapBinding)
    && typeof m.updatedAt === "number";
}

export function isKeymapSync(v: unknown): v is KeymapSync {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; profile?: unknown };
  return m.type === "keymap.sync" && typeof m.roomId === "string" && isKeymapProfile(m.profile);
}

export function isDelayReason(v: unknown): v is DelayReason {
  return typeof v === "string" && v in DELAY_REASONS;
}

export const DELAY_REASONS: Record<DelayReason, true> = {
  healthy: true,
  high_rtt: true,
  encoder_slow: true,
  decoder_slow: true,
  packet_loss: true,
  relay_congested: true,
};

export function isQosReport(v: unknown): v is QosReport {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { type?: unknown; roomId?: unknown; rttMs?: unknown; jitterMs?: unknown; lossRate?: unknown; encodeMs?: unknown; decodeMs?: unknown; fps?: unknown; bitrateKbps?: unknown; delayReason?: unknown };
  return m.type === "qos.report" && typeof m.roomId === "string"
    && typeof m.rttMs === "number" && typeof m.jitterMs === "number" && typeof m.lossRate === "number"
    && typeof m.encodeMs === "number" && typeof m.decodeMs === "number" && typeof m.fps === "number"
    && typeof m.bitrateKbps === "number" && isDelayReason(m.delayReason);
}

export function isDevicePreferences(v: unknown): v is DevicePreferences {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { disconnectLock?: unknown; autoUnlock?: unknown; privacyEnhanced?: unknown; defaultQuality?: unknown; defaultCodec?: unknown; customFps?: unknown; customBitrateKbps?: unknown };
  return typeof m.disconnectLock === "boolean" && typeof m.autoUnlock === "boolean" && typeof m.privacyEnhanced === "boolean"
    && isQuality(m.defaultQuality)
    && (m.defaultCodec === "tile" || m.defaultCodec === "jpeg" || m.defaultCodec === "h264")
    && typeof m.customFps === "number" && typeof m.customBitrateKbps === "number";
}

export function isDeviceGroup(v: unknown): v is DeviceGroup {
  if (typeof v !== "object" || v === null) return false;
  const m = v as { id?: unknown; name?: unknown; deviceIds?: unknown; createdAt?: unknown };
  return typeof m.id === "string" && typeof m.name === "string"
    && Array.isArray(m.deviceIds) && m.deviceIds.every((d) => typeof d === "string")
    && typeof m.createdAt === "number";
}

/** Union of all v2 control-plane payloads (flat, relayed by roomId). */
export type V2Message =
  | RtcOffer | RtcAnswer | RtcIce | RtcStateMsg
  | E2eeHello | E2eeAck
  | GuestCreate | GuestCreated | GuestJoin | RoomConfirmRequest | RoomConfirmReply | RoomControlMode | RoomMembers
  | DisplayList | DisplayInfo | DisplaySelect
  | ClipboardSync
  | FileListReq | FileListRes | FileOffer | FileAccept | FileComplete | FileCancel | FileError
  | PtyOpen | PtyOpened | PtyData | PtyResize | PtyClose
  | MediaFeedback
  | GamepadState | InputShortcut
  | CapabilitiesReport | CodecSelect
  | TunnelOpen | TunnelOpened | TunnelClose | TunnelError
  | AudioConfig
  | KeymapSync
  | QosReport;

/** All v2+v3 `type` string literals (additive-only; v stays 1). */
export const V2_MESSAGE_TYPES = [
  "rtc.offer", "rtc.answer", "rtc.ice", "rtc.state",
  "e2ee.hello", "e2ee.ack", "e2ee.room_key",
  "guest.create", "guest.created", "guest.join", "room.confirm.request", "room.confirm.reply",
  "room.control_mode", "room.members",
  "display.list", "display.info", "display.select",
  "clipboard.sync", "clipboard.image",
  "file.list.req", "file.list.res", "file.offer", "file.accept", "file.complete", "file.cancel", "file.error",
  "file.pause", "file.resume", "file.status",
  "record.control", "record.status",
  "pty.open", "pty.opened", "pty.data", "pty.resize", "pty.close",
  "pty.detach", "pty.attach", "pty.list", "pty.sessions",
  "media.feedback",
  "gamepad.state", "input.shortcut",
  // v3 additions (additive-only)
  "capabilities.report", "codec.select",
  "tunnel.open", "tunnel.opened", "tunnel.close", "tunnel.error",
  "audio.config",
  "keymap.sync",
  "qos.report",
] as const;

/** Alias of the merged v2+v3 message type set. */
export const V3_MESSAGE_TYPES = V2_MESSAGE_TYPES;

const V2_TYPE_SET = new Set<string>(V2_MESSAGE_TYPES);

/** Per-direction relay whitelists. */
const AGENT_TO_SERVER = new Set<string>([
  "rtc.offer", "rtc.answer", "rtc.ice", "rtc.state",
  "e2ee.ack", "e2ee.room_key",
  "guest.created", "room.confirm.reply",
  "display.info",
  "clipboard.sync", "clipboard.image",
  "file.list.res", "file.offer", "file.accept", "file.complete", "file.cancel", "file.error", "file.status",
  "record.status",
  "pty.opened", "pty.data", "pty.close", "pty.sessions",
  // v3 additions
  "capabilities.report",
  "tunnel.opened", "tunnel.close", "tunnel.error",
  "audio.config",
  "keymap.sync",
  "qos.report",
]);
const SERVER_TO_AGENT = new Set<string>([
  "rtc.offer", "rtc.answer", "rtc.ice", "rtc.state",
  "e2ee.hello", "e2ee.ack",
  "guest.create", "room.confirm.request", "room.confirm.reply", "room.members",
  "display.list", "display.select",
  "clipboard.sync", "clipboard.image",
  "file.list.req", "file.offer", "file.accept", "file.complete", "file.cancel", "file.error", "file.pause", "file.resume",
  "record.control",
  "pty.open", "pty.data", "pty.resize", "pty.close", "pty.detach", "pty.attach", "pty.list",
  "media.feedback", "gamepad.state", "input.shortcut",
  // v3 additions
  "codec.select",
  "tunnel.open", "tunnel.close",
  "audio.config",
  "keymap.sync",
]);
const SERVER_TO_CONTROLLER = new Set<string>([
  "rtc.offer", "rtc.answer", "rtc.ice", "rtc.state",
  "e2ee.ack", "e2ee.room_key",
  "guest.created", "room.confirm.request", "room.confirm.reply", "room.control_mode", "room.members",
  "display.info",
  "clipboard.sync", "clipboard.image",
  "file.list.res", "file.offer", "file.accept", "file.complete", "file.cancel", "file.error", "file.status",
  "record.status",
  "pty.opened", "pty.data", "pty.close", "pty.sessions",
  // v3 additions
  "capabilities.report",
  "tunnel.opened", "tunnel.close", "tunnel.error",
  "audio.config",
  "keymap.sync",
  "qos.report",
]);
const CONTROLLER_TO_SERVER = new Set<string>([
  "rtc.offer", "rtc.answer", "rtc.ice", "rtc.state",
  "e2ee.hello",
  "guest.create", "guest.join", "room.confirm.reply", "room.control_mode",
  "display.list", "display.select",
  "clipboard.sync", "clipboard.image",
  "file.list.req", "file.offer", "file.accept", "file.complete", "file.cancel", "file.error", "file.pause", "file.resume",
  "record.control",
  "pty.open", "pty.data", "pty.resize", "pty.close", "pty.detach", "pty.attach", "pty.list",
  "media.feedback", "gamepad.state", "input.shortcut",
  // v3 additions
  "codec.select",
  "tunnel.open", "tunnel.close",
  "audio.config",
  "keymap.sync",
]);

/** Type guard: is this a v2 control-plane message (by type string)? */
export function isV2Message(v: unknown): v is V2Message {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { type?: unknown }).type === "string" &&
    V2_TYPE_SET.has((v as { type: string }).type)
  );
}

/** Direction-specific relay guards (server relay whitelisting). */
function inSet(v: unknown, set: Set<string>): v is V2Message {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { type?: unknown }).type === "string" &&
    set.has((v as { type: string }).type)
  );
}
export function isAgentV2Message(v: unknown): v is V2Message {
  return inSet(v, AGENT_TO_SERVER);
}
export function isServerToAgentV2Message(v: unknown): v is V2Message {
  return inSet(v, SERVER_TO_AGENT);
}
export function isServerToControllerV2Message(v: unknown): v is V2Message {
  return inSet(v, SERVER_TO_CONTROLLER);
}
export function isControllerV2Message(v: unknown): v is V2Message {
  return inSet(v, CONTROLLER_TO_SERVER);
}

// ---------------------------------------------------------------------------
// Control message unions (v: 1 envelope, v1 + v2 additive-only)
// ---------------------------------------------------------------------------

export type V2Envelope = { v: 1 } & V2Message;

export type AgentMessage =
  | { v: 1; type: "hello"; username: string; password: string; deviceName: string; os: string; mac?: string }
  | { v: 1; type: "auth.ok"; token: string; deviceId: string; pairingCode: string }
  | { v: 1; type: "auth.fail"; reason: string }
  | { v: 1; type: "heartbeat" }
  | { v: 1; type: "room.ready"; roomId: string; width: number; height: number; fps: number }
  | { v: 1; type: "room.ended"; roomId: string; reason: string }
  | { v: 1; type: "input.ack"; roomId: string; seq: number; applied: boolean }
  | { v: 1; type: "room.command.ack"; roomId: string; command: RoomCommand; applied: boolean }
  | { v: 1; type: "stats"; fps: number; inputCount: number; uptimeMs: number }
  | V2Envelope;

export type ServerToAgentMessage =
  | { v: 1; type: "auth.ok"; token: string; deviceId: string; pairingCode: string }
  | { v: 1; type: "auth.fail"; reason: string }
  | { v: 1; type: "room.request"; roomId: string; quality: Quality; viewOnly?: boolean }
  | { v: 1; type: "room.cancel"; roomId: string; reason: string }
  | { v: 1; type: "room.end"; roomId: string }
  | { v: 1; type: "room.ended"; roomId: string; reason: string }
  | { v: 1; type: "room.quality.set"; roomId: string; quality: Quality }
  | { v: 1; type: "room.command.set"; roomId: string; command: RoomCommand }
  | { v: 1; type: "input"; roomId: string; seq: number; event: InputEvent }
  | V2Envelope;

export type ControllerMessage =
  | { v: 1; type: "login"; token: string }
  | { v: 1; type: "devices.list" }
  | { v: 1; type: "room.join"; deviceId?: string; code?: string; quality?: Quality; joinExisting?: boolean }
  | { v: 1; type: "input"; roomId: string; seq: number; event: InputEvent }
  | { v: 1; type: "room.quality"; roomId: string; quality: Quality }
  | { v: 1; type: "room.command"; roomId: string; command: RoomCommand }
  | { v: 1; type: "room.end"; roomId: string }
  | V2Envelope;

export type ServerToControllerMessage =
  | { v: 1; type: "auth.ok"; user: { username: string } }
  | { v: 1; type: "auth.fail"; reason: string }
  | { v: 1; type: "devices"; items: DeviceInfo[] }
  | { v: 1; type: "device.status"; device: DeviceInfo }
  | { v: 1; type: "room.joined"; room: RoomMeta }
  | { v: 1; type: "room.ended"; roomId: string; reason: string }
  | { v: 1; type: "input.ack"; roomId: string; seq: number; applied: boolean; rttMs: number }
  | { v: 1; type: "room.command.ack"; roomId: string; command: RoomCommand; applied: boolean }
  | { v: 1; type: "stats"; fps: number; inputCount: number }
  | { v: 1; type: "error"; code: string; message: string }
  | V2Envelope;

export type AnyMessage =
  | AgentMessage
  | ServerToAgentMessage
  | ControllerMessage
  | ServerToControllerMessage;

/** Error codes sent to controllers. */
export const ErrorCodes = {
  BAD_REQUEST: "bad_request",
  UNAUTHORIZED: "unauthorized",
  DEVICE_NOT_FOUND: "device_not_found",
  DEVICE_OFFLINE: "device_offline",
  ROOM_NOT_FOUND: "room_not_found",
  INTERNAL: "internal",
  NOT_SUPPORTED: "not_supported",
  RATE_LIMITED: "rate_limited",
  CONFIRM_TIMEOUT: "confirm_timeout",
  PERMISSION_DENIED: "permission_denied",
} as const;
