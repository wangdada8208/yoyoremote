/**
 * YoYoRemote Protocol (YRP) — v7 control-plane payloads.
 *
 * Additive-only over PROTOCOL_VERSION = 1 (flat JSON objects with `v: 1`),
 * extending v6 UU Remote 4.50 parity with:
 *
 *  - Stylus / pen pressure & tilt input (`input.stylus`)
 *  - Gamepad haptic / rumble feedback (`gamepad.rumble`)
 *  - File clipboard & multi-entry clipboard history (`clipboard.files`, `clipboard.history.*`)
 *  - In-session collaboration chat (`chat.message`, `chat.ack`, `chat.typing`)
 *  - Manual relay node switcher & latency root-cause diagnostics (`relay.*`, `diag.latency`)
 *  - 7-tier custom quality & 144fps esports preset (`quality.custom`)
 *  - 45-item UU host ability map negotiation (`ability.query`, `ability.report`)
 *  - Multi-user device sharing & granular permissions (`share.grant`, `share.revoke`, `share.state`)
 *  - Agent silent health telemetry & SHA-256 remote updater (`agent.health`, `agent.update.*`)
 */

// ---------------------------------------------------------------------------
// 1. Stylus / Pen input (Apple Pencil, Surface Pen, Wacom)
// ---------------------------------------------------------------------------

export type V7StylusPhase = "hover" | "down" | "move" | "up";

export interface StylusInputMsg {
  v: 1;
  type: "input.stylus";
  roomId: string;
  phase: V7StylusPhase;
  /** Normalized X coordinate in 0..1 desktop space. */
  x: number;
  /** Normalized Y coordinate in 0..1 desktop space. */
  y: number;
  /** Stylus tip pressure in 0..1. */
  pressure: number;
  /** X-axis tilt angle in degrees (-90..90). */
  tiltX: number;
  /** Y-axis tilt angle in degrees (-90..90). */
  tiltY: number;
  /** Optional barrel twist angle in degrees (0..359). */
  twist?: number;
  /** Secondary barrel button pressed. */
  barrelButton?: boolean;
  /** Eraser end active. */
  eraser?: boolean;
  /** Optional pointer id for multi-pen digitizers. */
  pointerId?: number;
}

// ---------------------------------------------------------------------------
// 2. Gamepad Haptic / Rumble feedback (agent -> controller)
// ---------------------------------------------------------------------------

export interface GamepadRumbleMsg {
  v: 1;
  type: "gamepad.rumble";
  roomId: string;
  /** Controller slot index (0..3). */
  padIndex: number;
  /** Low-frequency heavy motor intensity (0..1). */
  strongMagnitude: number;
  /** High-frequency light motor intensity (0..1). */
  weakMagnitude: number;
  /** Vibration duration in milliseconds (0..10000). */
  durationMs: number;
  /** Optional delay before rumble starts, in milliseconds (0..5000). */
  startDelayMs?: number;
}

// ---------------------------------------------------------------------------
// 3. File Clipboard & Multi-Entry Clipboard History
// ---------------------------------------------------------------------------

export type V7ClipboardDirection = "to_agent" | "to_controller";
export type V7ClipboardFileAction = "copy" | "cut";

export interface ClipboardFileEntry {
  name: string;
  size: number;
  mime?: string;
  sha256?: string;
  path?: string;
  isDir?: boolean;
}

export interface ClipboardFilesMsg {
  v: 1;
  type: "clipboard.files";
  roomId: string;
  direction: V7ClipboardDirection;
  action: V7ClipboardFileAction;
  files: ClipboardFileEntry[];
  /** Hex SHA-256 digest over the sorted manifest for echo dedup. */
  sha256: string;
}

export type V7ClipboardHistoryKind = "text" | "image" | "files";

export interface ClipboardHistoryItem {
  id: string;
  kind: V7ClipboardHistoryKind;
  preview: string;
  sha256: string;
  createdAt: number;
  pinned?: boolean;
  sizeBytes?: number;
  mime?: string;
}

export interface ClipboardHistorySyncMsg {
  v: 1;
  type: "clipboard.history.sync";
  roomId: string;
  items: ClipboardHistoryItem[];
  maxItems?: number;
}

export interface ClipboardHistoryPinMsg {
  v: 1;
  type: "clipboard.history.pin";
  roomId: string;
  itemId: string;
  pinned: boolean;
}

// ---------------------------------------------------------------------------
// 4. In-Session Real-Time Collaboration Chat
// ---------------------------------------------------------------------------

export type V7ChatSenderRole = "controller" | "agent" | "guest" | "system";

export interface ChatAttachmentRef {
  name: string;
  size: number;
  sha256?: string;
  transferId?: string;
}

export interface ChatMessageMsg {
  v: 1;
  type: "chat.message";
  roomId: string;
  msgId: string;
  senderId: string;
  senderName: string;
  senderRole: V7ChatSenderRole;
  text: string;
  timestamp: number;
  replyTo?: string;
  attachment?: ChatAttachmentRef;
}

export interface ChatAckMsg {
  v: 1;
  type: "chat.ack";
  roomId: string;
  msgId: string;
  status: "delivered" | "read";
  by: string;
  timestamp: number;
}

export interface ChatTypingMsg {
  v: 1;
  type: "chat.typing";
  roomId: string;
  senderId: string;
  senderName: string;
  typing: boolean;
}

// ---------------------------------------------------------------------------
// 5. Manual Relay Node Selection & Latency Root-Cause Diagnostics
// ---------------------------------------------------------------------------

export interface RelayNodeInfo {
  id: string;
  region: string;
  label: string;
  endpoint: string;
  rttMs: number;
  lossPct: number;
  loadPct: number;
  available: boolean;
  recommended?: boolean;
}

export interface RelayNodesMsg {
  v: 1;
  type: "relay.nodes";
  roomId: string;
  currentNodeId: string;
  nodes: RelayNodeInfo[];
}

export type V7RelaySwitchReason = "manual" | "auto_failover" | "lowest_rtt";

export interface RelaySwitchReq {
  v: 1;
  type: "relay.switch";
  roomId: string;
  targetNodeId: string;
  reason?: V7RelaySwitchReason;
}

export interface RelaySwitchAck {
  v: 1;
  type: "relay.switch.ack";
  roomId: string;
  ok: boolean;
  activeNodeId: string;
  previousNodeId?: string;
  estimatedRttMs?: number;
  message?: string;
}

export const V7_LATENCY_ROOT_CAUSES = [
  "healthy",
  "local_wifi",
  "isp_congestion",
  "relay_overload",
  "host_cpu_encode",
  "host_gpu_capture",
  "client_decode",
] as const;

export type LatencyRootCause = (typeof V7_LATENCY_ROOT_CAUSES)[number];

export interface DiagLatencyMsg {
  v: 1;
  type: "diag.latency";
  roomId: string;
  totalRttMs: number;
  captureMs: number;
  encodeMs: number;
  networkMs: number;
  decodeMs: number;
  renderMs: number;
  jitterMs: number;
  lossPct: number;
  fps: number;
  bitrateKbps: number;
  rootCause: LatencyRootCause;
  suggestion: string;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// 6. 7-Tier Custom Quality Panel (including 144fps Esports Mode)
// ---------------------------------------------------------------------------

export const V7_QUALITY_TIERS = [
  "auto",
  "saver",
  "smooth",
  "hd",
  "uhd",
  "master",
  "esports144",
] as const;

export type V7QualityTier = (typeof V7_QUALITY_TIERS)[number];

export interface V7QualityTierSpec {
  id: V7QualityTier;
  label: string;
  fps: number;
  bitrateKbps: number;
  scale: number;
  colorSpace: "420" | "444";
}

export const V7_QUALITY_PRESETS: Readonly<Record<V7QualityTier, V7QualityTierSpec>> = {
  auto: { id: "auto", label: "自动", fps: 0, bitrateKbps: 0, scale: 0, colorSpace: "420" },
  saver: { id: "saver", label: "极致省流", fps: 15, bitrateKbps: 800, scale: 0.5, colorSpace: "420" },
  smooth: { id: "smooth", label: "流畅", fps: 30, bitrateKbps: 2000, scale: 0.75, colorSpace: "420" },
  hd: { id: "hd", label: "高清", fps: 60, bitrateKbps: 5000, scale: 0.85, colorSpace: "420" },
  uhd: { id: "uhd", label: "超清", fps: 60, bitrateKbps: 12000, scale: 1, colorSpace: "420" },
  master: { id: "master", label: "原画 4:4:4", fps: 60, bitrateKbps: 25000, scale: 1, colorSpace: "444" },
  esports144: { id: "esports144", label: "电竞 144Hz", fps: 144, bitrateKbps: 40000, scale: 1, colorSpace: "420" },
};

export interface QualityCustomMsg {
  v: 1;
  type: "quality.custom";
  roomId: string;
  tier: V7QualityTier;
  /** Optional custom FPS override (5..144). */
  fps?: number;
  /** Optional custom bitrate override in kbps (200..80000). */
  bitrateKbps?: number;
  /** Optional custom resolution scale override (0.25..1). */
  scale?: number;
  /** Chroma subsampling mode. */
  colorSpace?: "420" | "444";
  /** Enable 10-bit HDR transport if supported. */
  hdr?: boolean;
  /** Prioritize ultra-low latency over bitrate efficiency. */
  lowLatencyMode?: boolean;
}

// ---------------------------------------------------------------------------
// 7. UU 45-Item Host Ability Map Negotiation
// ---------------------------------------------------------------------------

export type AbilitySupportLevel = "native" | "emulated" | "fallback" | "unsupported";

export interface AbilityEntry {
  key: string;
  category: string;
  supported: boolean;
  level: AbilitySupportLevel;
  reason?: string;
}

export interface AbilityQueryMsg {
  v: 1;
  type: "ability.query";
  roomId: string;
  categories?: string[];
}

export interface AbilityReportMsg {
  v: 1;
  type: "ability.report";
  roomId: string;
  platform: string;
  agentVersion: string;
  totalCount: number;
  supportedCount: number;
  abilities: AbilityEntry[];
  checkedAt: number;
}

// ---------------------------------------------------------------------------
// 8. Multi-User Device Share & Granular Permissions
// ---------------------------------------------------------------------------

export const V7_SHARE_PERMISSIONS = [
  "view",
  "mouse",
  "keyboard",
  "clipboard",
  "file_transfer",
  "audio",
  "terminal",
  "power",
  "annotate",
  "privacy",
] as const;

export type SharePermission = (typeof V7_SHARE_PERMISSIONS)[number];

export interface ShareGrantMsg {
  v: 1;
  type: "share.grant";
  roomId: string;
  deviceId: string;
  granteeId: string;
  permissions: SharePermission[];
  expiresAt?: number;
  token?: string;
}

export interface ShareRevokeMsg {
  v: 1;
  type: "share.revoke";
  roomId: string;
  deviceId: string;
  granteeId: string;
  reason?: string;
}

export interface ShareGrantSummary {
  granteeId: string;
  permissions: SharePermission[];
  expiresAt?: number;
  connected?: boolean;
}

export interface ShareStateMsg {
  v: 1;
  type: "share.state";
  roomId: string;
  deviceId: string;
  activeGrants: ShareGrantSummary[];
}

// ---------------------------------------------------------------------------
// 9. Agent Health Telemetry & SHA-256 Remote Updater
// ---------------------------------------------------------------------------

export interface AgentHealthMsg {
  v: 1;
  type: "agent.health";
  deviceId: string;
  roomId?: string;
  uptimeSec: number;
  cpuPct: number;
  memUsedMb: number;
  memTotalMb: number;
  rssMb: number;
  activeRooms: number;
  captureFps: number;
  encodeDropRate: number;
  watchdogRestarts: number;
  version: string;
  timestamp: number;
}

export type V7UpdateChannel = "stable" | "beta" | "canary";

export interface AgentUpdateCheckMsg {
  v: 1;
  type: "agent.update.check";
  deviceId: string;
  currentVersion: string;
  channel?: V7UpdateChannel;
}

export interface AgentUpdateApplyMsg {
  v: 1;
  type: "agent.update.apply";
  deviceId: string;
  targetVersion: string;
  downloadUrl: string;
  /** Expected 64-char lowercase hex SHA-256 checksum of the update package. */
  sha256: string;
  sizeBytes: number;
  signature?: string;
  rollbackOnFailure?: boolean;
}

export const V7_UPDATE_STAGES = [
  "idle",
  "checking",
  "downloading",
  "verifying",
  "staging",
  "restarting",
  "verified",
  "rolled_back",
  "failed",
] as const;

export type AgentUpdateStage = (typeof V7_UPDATE_STAGES)[number];

export interface AgentUpdateStatusMsg {
  v: 1;
  type: "agent.update.status";
  deviceId: string;
  stage: AgentUpdateStage;
  currentVersion: string;
  targetVersion?: string;
  progressPct: number;
  sha256Verified?: boolean;
  message?: string;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Discriminated union & type registry
// ---------------------------------------------------------------------------

export type V7ControlMessage =
  | StylusInputMsg
  | GamepadRumbleMsg
  | ClipboardFilesMsg
  | ClipboardHistorySyncMsg
  | ClipboardHistoryPinMsg
  | ChatMessageMsg
  | ChatAckMsg
  | ChatTypingMsg
  | RelayNodesMsg
  | RelaySwitchReq
  | RelaySwitchAck
  | DiagLatencyMsg
  | QualityCustomMsg
  | AbilityQueryMsg
  | AbilityReportMsg
  | ShareGrantMsg
  | ShareRevokeMsg
  | ShareStateMsg
  | AgentHealthMsg
  | AgentUpdateCheckMsg
  | AgentUpdateApplyMsg
  | AgentUpdateStatusMsg;

export const V7_MESSAGE_TYPES = [
  "input.stylus",
  "gamepad.rumble",
  "clipboard.files",
  "clipboard.history.sync",
  "clipboard.history.pin",
  "chat.message",
  "chat.ack",
  "chat.typing",
  "relay.nodes",
  "relay.switch",
  "relay.switch.ack",
  "diag.latency",
  "quality.custom",
  "ability.query",
  "ability.report",
  "share.grant",
  "share.revoke",
  "share.state",
  "agent.health",
  "agent.update.check",
  "agent.update.apply",
  "agent.update.status",
] as const;

export type V7MessageType = (typeof V7_MESSAGE_TYPES)[number];

const V7_TYPE_SET: ReadonlySet<string> = new Set(V7_MESSAGE_TYPES);

/** Fast membership check for whether a control-plane message type is a v7 extension. */
export function isV7MessageType(type: unknown): type is V7MessageType {
  return typeof type === "string" && V7_TYPE_SET.has(type);
}

// ---------------------------------------------------------------------------
// Internal validation helpers
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isString(v: unknown): v is string {
  return typeof v === "string";
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isIntInRange(v: unknown, min: number, max: number): v is number {
  return isFiniteNumber(v) && Number.isInteger(v) && v >= min && v <= max;
}

function isNumInRange(v: unknown, min: number, max: number): v is number {
  return isFiniteNumber(v) && v >= min && v <= max;
}

function hasV1(obj: Record<string, unknown>): boolean {
  return obj.v === 1;
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;

function isSha256Hex(v: unknown): v is string {
  return typeof v === "string" && HEX_SHA256_RE.test(v);
}

const STYLUS_PHASES: ReadonlySet<string> = new Set(["hover", "down", "move", "up"]);
const CHAT_ROLES: ReadonlySet<string> = new Set(["controller", "agent", "guest", "system"]);
const RELAY_REASONS: ReadonlySet<string> = new Set(["manual", "auto_failover", "lowest_rtt"]);
const LATENCY_CAUSES: ReadonlySet<string> = new Set(V7_LATENCY_ROOT_CAUSES);
const QUALITY_TIER_SET: ReadonlySet<string> = new Set(V7_QUALITY_TIERS);
const ABILITY_LEVELS: ReadonlySet<string> = new Set(["native", "emulated", "fallback", "unsupported"]);
const SHARE_PERM_SET: ReadonlySet<string> = new Set(V7_SHARE_PERMISSIONS);
const UPDATE_CHANNELS: ReadonlySet<string> = new Set(["stable", "beta", "canary"]);
const UPDATE_STAGES: ReadonlySet<string> = new Set(V7_UPDATE_STAGES);

// ---------------------------------------------------------------------------
// Runtime validators
// ---------------------------------------------------------------------------

export function isStylusInputMsg(v: unknown): v is StylusInputMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "input.stylus") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isString(v.phase) || !STYLUS_PHASES.has(v.phase)) return false;
  if (!isNumInRange(v.x, 0, 1) || !isNumInRange(v.y, 0, 1)) return false;
  if (!isNumInRange(v.pressure, 0, 1)) return false;
  if (!isNumInRange(v.tiltX, -90, 90) || !isNumInRange(v.tiltY, -90, 90)) return false;
  if (v.twist !== undefined && !isNumInRange(v.twist, 0, 359)) return false;
  if (v.barrelButton !== undefined && typeof v.barrelButton !== "boolean") return false;
  if (v.eraser !== undefined && typeof v.eraser !== "boolean") return false;
  if (v.pointerId !== undefined && !isFiniteNumber(v.pointerId)) return false;
  return true;
}

export function isGamepadRumbleMsg(v: unknown): v is GamepadRumbleMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "gamepad.rumble") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isIntInRange(v.padIndex, 0, 3)) return false;
  if (!isNumInRange(v.strongMagnitude, 0, 1) || !isNumInRange(v.weakMagnitude, 0, 1)) return false;
  if (!isNumInRange(v.durationMs, 0, 10_000)) return false;
  if (v.startDelayMs !== undefined && !isNumInRange(v.startDelayMs, 0, 5_000)) return false;
  return true;
}

export function isClipboardFilesMsg(v: unknown): v is ClipboardFilesMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clipboard.files") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (v.direction !== "to_agent" && v.direction !== "to_controller") return false;
  if (v.action !== "copy" && v.action !== "cut") return false;
  if (!Array.isArray(v.files) || v.files.length === 0 || v.files.length > 500) return false;
  for (const f of v.files) {
    if (!isPlainObject(f) || !isNonEmptyString(f.name) || !isFiniteNumber(f.size) || f.size < 0) {
      return false;
    }
    if (f.mime !== undefined && !isString(f.mime)) return false;
    if (f.sha256 !== undefined && !isString(f.sha256)) return false;
    if (f.path !== undefined && !isString(f.path)) return false;
    if (f.isDir !== undefined && typeof f.isDir !== "boolean") return false;
  }
  if (!isNonEmptyString(v.sha256)) return false;
  return true;
}

export function isClipboardHistorySyncMsg(v: unknown): v is ClipboardHistorySyncMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clipboard.history.sync") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!Array.isArray(v.items) || v.items.length > 200) return false;
  for (const item of v.items) {
    if (!isPlainObject(item)) return false;
    if (!isNonEmptyString(item.id)) return false;
    if (item.kind !== "text" && item.kind !== "image" && item.kind !== "files") return false;
    if (!isString(item.preview) || !isNonEmptyString(item.sha256)) return false;
    if (!isFiniteNumber(item.createdAt) || item.createdAt < 0) return false;
    if (item.pinned !== undefined && typeof item.pinned !== "boolean") return false;
    if (item.sizeBytes !== undefined && (!isFiniteNumber(item.sizeBytes) || item.sizeBytes < 0)) return false;
    if (item.mime !== undefined && !isString(item.mime)) return false;
  }
  if (v.maxItems !== undefined && !isIntInRange(v.maxItems, 1, 200)) return false;
  return true;
}

export function isClipboardHistoryPinMsg(v: unknown): v is ClipboardHistoryPinMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clipboard.history.pin") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.itemId)) return false;
  if (typeof v.pinned !== "boolean") return false;
  return true;
}

export function isChatMessageMsg(v: unknown): v is ChatMessageMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "chat.message") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.msgId)) return false;
  if (!isNonEmptyString(v.senderId) || !isNonEmptyString(v.senderName)) return false;
  if (!isString(v.senderRole) || !CHAT_ROLES.has(v.senderRole)) return false;
  if (!isString(v.text) || v.text.length > 8192) return false;
  if (!isFiniteNumber(v.timestamp) || v.timestamp < 0) return false;
  if (v.replyTo !== undefined && !isNonEmptyString(v.replyTo)) return false;
  if (v.attachment !== undefined) {
    if (!isPlainObject(v.attachment)) return false;
    if (!isNonEmptyString(v.attachment.name) || !isFiniteNumber(v.attachment.size) || v.attachment.size < 0) {
      return false;
    }
    if (v.attachment.sha256 !== undefined && !isString(v.attachment.sha256)) return false;
    if (v.attachment.transferId !== undefined && !isString(v.attachment.transferId)) return false;
  }
  return true;
}

export function isChatAckMsg(v: unknown): v is ChatAckMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "chat.ack") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.msgId) || !isNonEmptyString(v.by)) return false;
  if (v.status !== "delivered" && v.status !== "read") return false;
  if (!isFiniteNumber(v.timestamp) || v.timestamp < 0) return false;
  return true;
}

export function isChatTypingMsg(v: unknown): v is ChatTypingMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "chat.typing") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.senderId) || !isNonEmptyString(v.senderName)) {
    return false;
  }
  if (typeof v.typing !== "boolean") return false;
  return true;
}

export function isRelayNodesMsg(v: unknown): v is RelayNodesMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "relay.nodes") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.currentNodeId)) return false;
  if (!Array.isArray(v.nodes)) return false;
  for (const n of v.nodes) {
    if (!isPlainObject(n)) return false;
    if (!isNonEmptyString(n.id) || !isNonEmptyString(n.region) || !isNonEmptyString(n.label) || !isNonEmptyString(n.endpoint)) {
      return false;
    }
    if (!isFiniteNumber(n.rttMs) || n.rttMs < 0) return false;
    if (!isNumInRange(n.lossPct, 0, 100) || !isNumInRange(n.loadPct, 0, 100)) return false;
    if (typeof n.available !== "boolean") return false;
    if (n.recommended !== undefined && typeof n.recommended !== "boolean") return false;
  }
  return true;
}

export function isRelaySwitchReq(v: unknown): v is RelaySwitchReq {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "relay.switch") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.targetNodeId)) return false;
  if (v.reason !== undefined && (!isString(v.reason) || !RELAY_REASONS.has(v.reason))) return false;
  return true;
}

export function isRelaySwitchAck(v: unknown): v is RelaySwitchAck {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "relay.switch.ack") return false;
  if (!isNonEmptyString(v.roomId) || typeof v.ok !== "boolean" || !isNonEmptyString(v.activeNodeId)) {
    return false;
  }
  if (v.previousNodeId !== undefined && !isString(v.previousNodeId)) return false;
  if (v.estimatedRttMs !== undefined && (!isFiniteNumber(v.estimatedRttMs) || v.estimatedRttMs < 0)) return false;
  if (v.message !== undefined && !isString(v.message)) return false;
  return true;
}

export function isDiagLatencyMsg(v: unknown): v is DiagLatencyMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "diag.latency") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  for (const k of ["totalRttMs", "captureMs", "encodeMs", "networkMs", "decodeMs", "renderMs", "jitterMs", "fps", "bitrateKbps", "timestamp"] as const) {
    if (!isFiniteNumber(v[k]) || (v[k] as number) < 0) return false;
  }
  if (!isNumInRange(v.lossPct, 0, 100)) return false;
  if (!isString(v.rootCause) || !LATENCY_CAUSES.has(v.rootCause)) return false;
  if (!isString(v.suggestion)) return false;
  return true;
}

export function isQualityCustomMsg(v: unknown): v is QualityCustomMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "quality.custom") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isString(v.tier) || !QUALITY_TIER_SET.has(v.tier)) return false;
  if (v.fps !== undefined && !isNumInRange(v.fps, 5, 144)) return false;
  if (v.bitrateKbps !== undefined && !isNumInRange(v.bitrateKbps, 200, 80_000)) return false;
  if (v.scale !== undefined && !isNumInRange(v.scale, 0.25, 1)) return false;
  if (v.colorSpace !== undefined && v.colorSpace !== "420" && v.colorSpace !== "444") return false;
  if (v.hdr !== undefined && typeof v.hdr !== "boolean") return false;
  if (v.lowLatencyMode !== undefined && typeof v.lowLatencyMode !== "boolean") return false;
  return true;
}

export function isAbilityQueryMsg(v: unknown): v is AbilityQueryMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "ability.query") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (v.categories !== undefined) {
    if (!Array.isArray(v.categories) || !v.categories.every(isNonEmptyString)) return false;
  }
  return true;
}

export function isAbilityReportMsg(v: unknown): v is AbilityReportMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "ability.report") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.platform) || !isNonEmptyString(v.agentVersion)) {
    return false;
  }
  if (!isIntInRange(v.totalCount, 0, 500) || !isIntInRange(v.supportedCount, 0, 500)) return false;
  if (v.supportedCount > v.totalCount) return false;
  if (!Array.isArray(v.abilities)) return false;
  for (const a of v.abilities) {
    if (!isPlainObject(a)) return false;
    if (!isNonEmptyString(a.key) || !isNonEmptyString(a.category)) return false;
    if (typeof a.supported !== "boolean") return false;
    if (!isString(a.level) || !ABILITY_LEVELS.has(a.level)) return false;
    if (a.reason !== undefined && !isString(a.reason)) return false;
  }
  if (!isFiniteNumber(v.checkedAt) || v.checkedAt < 0) return false;
  return true;
}

function isSharePermissionsArray(v: unknown): v is SharePermission[] {
  return Array.isArray(v) && v.every((p) => typeof p === "string" && SHARE_PERM_SET.has(p));
}

export function isShareGrantMsg(v: unknown): v is ShareGrantMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "share.grant") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.deviceId) || !isNonEmptyString(v.granteeId)) {
    return false;
  }
  if (!isSharePermissionsArray(v.permissions) || v.permissions.length === 0) return false;
  if (v.expiresAt !== undefined && (!isFiniteNumber(v.expiresAt) || v.expiresAt < 0)) return false;
  if (v.token !== undefined && !isNonEmptyString(v.token)) return false;
  return true;
}

export function isShareRevokeMsg(v: unknown): v is ShareRevokeMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "share.revoke") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.deviceId) || !isNonEmptyString(v.granteeId)) {
    return false;
  }
  if (v.reason !== undefined && !isString(v.reason)) return false;
  return true;
}

export function isShareStateMsg(v: unknown): v is ShareStateMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "share.state") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.deviceId)) return false;
  if (!Array.isArray(v.activeGrants)) return false;
  for (const g of v.activeGrants) {
    if (!isPlainObject(g) || !isNonEmptyString(g.granteeId)) return false;
    if (!isSharePermissionsArray(g.permissions)) return false;
    if (g.expiresAt !== undefined && (!isFiniteNumber(g.expiresAt) || g.expiresAt < 0)) return false;
    if (g.connected !== undefined && typeof g.connected !== "boolean") return false;
  }
  return true;
}

export function isAgentHealthMsg(v: unknown): v is AgentHealthMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "agent.health") return false;
  if (!isNonEmptyString(v.deviceId) || !isNonEmptyString(v.version)) return false;
  if (v.roomId !== undefined && !isNonEmptyString(v.roomId)) return false;
  if (!isNumInRange(v.cpuPct, 0, 100)) return false;
  if (!isNumInRange(v.encodeDropRate, 0, 1)) return false;
  for (const k of ["uptimeSec", "memUsedMb", "memTotalMb", "rssMb", "activeRooms", "captureFps", "watchdogRestarts", "timestamp"] as const) {
    if (!isFiniteNumber(v[k]) || (v[k] as number) < 0) return false;
  }
  return true;
}

export function isAgentUpdateCheckMsg(v: unknown): v is AgentUpdateCheckMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "agent.update.check") return false;
  if (!isNonEmptyString(v.deviceId) || !isNonEmptyString(v.currentVersion)) return false;
  if (v.channel !== undefined && (!isString(v.channel) || !UPDATE_CHANNELS.has(v.channel))) return false;
  return true;
}

export function isAgentUpdateApplyMsg(v: unknown): v is AgentUpdateApplyMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "agent.update.apply") return false;
  if (!isNonEmptyString(v.deviceId) || !isNonEmptyString(v.targetVersion) || !isNonEmptyString(v.downloadUrl)) {
    return false;
  }
  if (!isSha256Hex(v.sha256)) return false;
  if (!isFiniteNumber(v.sizeBytes) || v.sizeBytes <= 0) return false;
  if (v.signature !== undefined && !isString(v.signature)) return false;
  if (v.rollbackOnFailure !== undefined && typeof v.rollbackOnFailure !== "boolean") return false;
  return true;
}

export function isAgentUpdateStatusMsg(v: unknown): v is AgentUpdateStatusMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "agent.update.status") return false;
  if (!isNonEmptyString(v.deviceId) || !isNonEmptyString(v.currentVersion)) return false;
  if (!isString(v.stage) || !UPDATE_STAGES.has(v.stage)) return false;
  if (v.targetVersion !== undefined && !isNonEmptyString(v.targetVersion)) return false;
  if (!isNumInRange(v.progressPct, 0, 100)) return false;
  if (v.sha256Verified !== undefined && typeof v.sha256Verified !== "boolean") return false;
  if (v.message !== undefined && !isString(v.message)) return false;
  if (!isFiniteNumber(v.timestamp) || v.timestamp < 0) return false;
  return true;
}

/** Per-type runtime validator dispatch table for all 22 v7 control-plane message types. */
export const V7_VALIDATORS: Readonly<Record<V7MessageType, (v: unknown) => boolean>> = {
  "input.stylus": isStylusInputMsg,
  "gamepad.rumble": isGamepadRumbleMsg,
  "clipboard.files": isClipboardFilesMsg,
  "clipboard.history.sync": isClipboardHistorySyncMsg,
  "clipboard.history.pin": isClipboardHistoryPinMsg,
  "chat.message": isChatMessageMsg,
  "chat.ack": isChatAckMsg,
  "chat.typing": isChatTypingMsg,
  "relay.nodes": isRelayNodesMsg,
  "relay.switch": isRelaySwitchReq,
  "relay.switch.ack": isRelaySwitchAck,
  "diag.latency": isDiagLatencyMsg,
  "quality.custom": isQualityCustomMsg,
  "ability.query": isAbilityQueryMsg,
  "ability.report": isAbilityReportMsg,
  "share.grant": isShareGrantMsg,
  "share.revoke": isShareRevokeMsg,
  "share.state": isShareStateMsg,
  "agent.health": isAgentHealthMsg,
  "agent.update.check": isAgentUpdateCheckMsg,
  "agent.update.apply": isAgentUpdateApplyMsg,
  "agent.update.status": isAgentUpdateStatusMsg,
};

/** Validate any v7 control-plane message via V7_VALIDATORS. */
export function isV7ControlMessage(v: unknown): v is V7ControlMessage {
  if (!isPlainObject(v) || !isV7MessageType(v.type)) return false;
  return V7_VALIDATORS[v.type](v);
}
