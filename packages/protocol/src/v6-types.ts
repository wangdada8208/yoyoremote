/**
 * YoYoRemote Protocol (YRP) — v6 control-plane payloads for UU Remote 4.50 parity.
 *
 * Additive-only: PROTOCOL_VERSION stays 1, every message is a flat JSON object
 * with a `v: 1` envelope, relayed by roomId (same convention as types.ts v2/v3).
 * These types cover the remaining UU Remote 4.50 capabilities not yet carried by
 * the v2/v3 control plane:
 *
 *  - 批注 / Whiteboard annotation (annotate.*)
 *  - 超级屏 / Virtual display (display.virtual, display.virtual.state)
 *  - 自定义隐私屏保 & host audio mute (privacy.config)
 *  - 文件传输暂停续传 (file.pause / file.resume / file.status)
 *  - 图片剪贴板同步 (clipboard.image)
 *  - 会话录制 (record.control / record.status)
 *  - 触控手势 & 输入模式 (input.touch / input.mode)
 *  - 主机解锁 (host.unlock / host.unlock.ack)
 *  - 电源操作取消 (power.cancel)
 */

// ---------------------------------------------------------------------------
// 批注 / Whiteboard annotation
// ---------------------------------------------------------------------------

/** A single annotation point in normalized desktop space (0..1 on both axes). */
export interface AnnotatePoint {
  x: number;
  y: number;
}

export type AnnotateModeKind = "realtime" | "deferred";

/** One incremental stroke of the whiteboard pen (realtime streaming or deferred batch). */
export interface AnnotateStroke {
  v: 1;
  type: "annotate.stroke";
  roomId: string;
  /** Unique stroke id, used for targeted undo via `annotate.clear`. */
  strokeId: string;
  /** realtime = streamed while drawing; deferred = batched/saved on completion. */
  mode: AnnotateModeKind;
  /** CSS color string (e.g. "#ff0000" or "rgba(...)"). */
  color: string;
  /** Stroke width in desktop pixels (> 0). */
  width: number;
  /** Points in normalized 0..1 space, in draw order. */
  points: AnnotatePoint[];
  /** true once the stroke is finished (no more incremental points follow). */
  done: boolean;
  /** Author identity (device/member id), optional. */
  author?: string;
}

/**
 * Clear whiteboard content. Omit `strokeId` to clear all strokes;
 * set `strokeId` to undo only that stroke.
 */
export interface AnnotateClear {
  v: 1;
  type: "annotate.clear";
  roomId: string;
  /** When set, undo only this stroke; when omitted, clear everything. */
  strokeId?: string;
}

/** Toggle annotation mode on/off and pick realtime vs deferred streaming. */
export interface AnnotateMode {
  v: 1;
  type: "annotate.mode";
  roomId: string;
  enabled: boolean;
  mode: AnnotateModeKind;
}

// ---------------------------------------------------------------------------
// 超级屏 / Virtual display
// ---------------------------------------------------------------------------

/** Request to turn the virtual display (超级屏) on/off with target geometry. */
export interface VirtualDisplayToggle {
  v: 1;
  type: "display.virtual";
  roomId: string;
  enabled: boolean;
  /** Virtual desktop width in pixels (optional; falls back to host default). */
  width?: number;
  /** Virtual desktop height in pixels (optional; falls back to host default). */
  height?: number;
  /** Target frame rate (optional). */
  fps?: number;
  /** When true, the physical display is switched off while the virtual one is active. */
  turnOffPhysical?: boolean;
}

/** Current virtual display state (server/agent -> controller). */
export interface VirtualDisplayState {
  v: 1;
  type: "display.virtual.state";
  roomId: string;
  active: boolean;
  width: number;
  height: number;
  fps: number;
  /** Whether the physical display is currently off. */
  physicalOff: boolean;
  /** Optional human-readable status message (e.g. driver error). */
  message?: string;
}

// ---------------------------------------------------------------------------
// 自定义隐私屏保 & host audio mute
// ---------------------------------------------------------------------------

/**
 * Configure the privacy wallpaper (自定义隐私屏保): custom text or an image
 * wallpaper (base64), plus an option to mute host-side audio while active.
 */
export interface PrivacyConfigMsg {
  v: 1;
  type: "privacy.config";
  roomId: string;
  enabled: boolean;
  /** Custom privacy-screen text (optional). */
  text?: string;
  /** Custom wallpaper image, base64-encoded (optional). */
  wallpaperBase64?: string;
  /** Mute host audio while the privacy screen is active (optional). */
  muteHostAudio?: boolean;
}

// ---------------------------------------------------------------------------
// 文件传输暂停续传
// ---------------------------------------------------------------------------

/** Pause an in-flight file transfer. */
export interface FilePauseMsg {
  v: 1;
  type: "file.pause";
  roomId: string;
  transferId: string;
}

/** Resume a paused file transfer from its current offset. */
export interface FileResumeMsg {
  v: 1;
  type: "file.resume";
  roomId: string;
  transferId: string;
}

/** Progress/status report for a file transfer (offset, size, percent). */
export interface FileStatusMsg {
  v: 1;
  type: "file.status";
  roomId: string;
  transferId: string;
  /** Bytes transferred so far. */
  offset: number;
  /** Total transfer size in bytes. */
  size: number;
  /** Whether the transfer is currently paused. */
  paused: boolean;
  /** Completion percentage, 0..100. */
  percent: number;
}

// ---------------------------------------------------------------------------
// 图片剪贴板同步
// ---------------------------------------------------------------------------

/** Allowed image clipboard mime types (matches agent clipboard allowlist). */
export const V6_CLIPBOARD_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;
export type V6ClipboardMime = (typeof V6_CLIPBOARD_MIMES)[number];

export type V6ClipboardDirection = "to_agent" | "to_controller";

/** Binary image clipboard payload (base64) with SHA-256 echo dedup hash. */
export interface ClipboardImageMsg {
  v: 1;
  type: "clipboard.image";
  roomId: string;
  direction: V6ClipboardDirection;
  mime: V6ClipboardMime;
  /** Base64-encoded image bytes. */
  base64: string;
  /** Lowercase hex SHA-256 digest of the raw image bytes (echo dedup). */
  sha256: string;
}

// ---------------------------------------------------------------------------
// 会话录制
// ---------------------------------------------------------------------------

export type V6RecordAction = "start" | "stop" | "status";

/** Session recording control command. */
export interface RecordControlMsg {
  v: 1;
  type: "record.control";
  roomId: string;
  action: V6RecordAction;
}

/** Session recording status report. */
export interface RecordStatusMsg {
  v: 1;
  type: "record.status";
  roomId: string;
  recording: boolean;
  /** Number of recorded frames. */
  frameCount: number;
  /** Total recorded bytes. */
  totalBytes: number;
  /** Recording duration so far, in milliseconds. */
  durationMs: number;
  /** SHA-256 digest of the finished recording, if available. */
  sha256?: string;
  /** Filesystem path of the recording, if available. */
  filePath?: string;
}

// ---------------------------------------------------------------------------
// Touch / tablet / scroll / rotation & input mode
// ---------------------------------------------------------------------------

export type V6TouchKind =
  | "tap"
  | "double_tap"
  | "long_press"
  | "pinch"
  | "two_finger_scroll"
  | "rotate";

/** High-level touch gesture (tablet mode / trackpad emulation). */
export interface TouchGestureMsg {
  v: 1;
  type: "input.touch";
  roomId: string;
  kind: V6TouchKind;
  /** Gesture anchor point in normalized 0..1 desktop space. */
  x: number;
  y: number;
  /** Pinch scale factor (> 0), for `pinch`. */
  scale?: number;
  /** Scroll delta X (normalized units), for `two_finger_scroll`. */
  deltaX?: number;
  /** Scroll delta Y (normalized units), for `two_finger_scroll`. */
  deltaY?: number;
}

/** Input mode switches: tablet mode, natural scroll, screen rotation, smart mouse. */
export interface InputModeMsg {
  v: 1;
  type: "input.mode";
  roomId: string;
  /** Absolute tablet mode (Wacom-style) on/off. */
  tabletMode?: boolean;
  /** Natural (touchpad-style) scrolling on/off. */
  naturalScroll?: boolean;
  /** Screen rotation in degrees. */
  rotationDeg?: 0 | 90 | 180 | 270;
  /** Smart mouse (scroll-to-zoom / precision) on/off. */
  smartMouse?: boolean;
}

// ---------------------------------------------------------------------------
// Host unlock & power cancel
// ---------------------------------------------------------------------------

/** Request to unlock the host session with a credential (password / PIN). */
export interface HostUnlockReq {
  v: 1;
  type: "host.unlock";
  roomId: string;
  /** Unlock credential (password, PIN or one-time token). */
  credential: string;
  /** When true, only verify the credential without unlocking (dry run). */
  verifyOnly?: boolean;
}

/** Ack for a host unlock request. */
export interface HostUnlockRes {
  v: 1;
  type: "host.unlock.ack";
  roomId: string;
  /** Whether the credential was accepted at all. */
  ok: boolean;
  /** Whether the session is now unlocked. */
  unlocked: boolean;
  /** Human-readable status message. */
  message: string;
}

/** Cancel a pending power action (shutdown/restart/sleep). */
export interface PowerCancelMsg {
  v: 1;
  type: "power.cancel";
  roomId: string;
}

// ---------------------------------------------------------------------------
// Union & type registries
// ---------------------------------------------------------------------------

/** Union of all v6 UU-parity control-plane payloads. */
export type V6Message =
  | AnnotateStroke
  | AnnotateClear
  | AnnotateMode
  | VirtualDisplayToggle
  | VirtualDisplayState
  | PrivacyConfigMsg
  | FilePauseMsg
  | FileResumeMsg
  | FileStatusMsg
  | ClipboardImageMsg
  | RecordControlMsg
  | RecordStatusMsg
  | TouchGestureMsg
  | InputModeMsg
  | HostUnlockReq
  | HostUnlockRes
  | PowerCancelMsg;

/** All 17 v6 `type` string literals (additive-only; v stays 1). */
export const V6_MESSAGE_TYPES = [
  // 批注 / Whiteboard
  "annotate.stroke",
  "annotate.clear",
  "annotate.mode",
  // 超级屏 / Virtual display
  "display.virtual",
  "display.virtual.state",
  // 隐私屏保 & host mute
  "privacy.config",
  // 文件暂停续传
  "file.pause",
  "file.resume",
  "file.status",
  // 图片剪贴板
  "clipboard.image",
  // 会话录制
  "record.control",
  "record.status",
  // 触控 / 输入模式
  "input.touch",
  "input.mode",
  // 主机解锁
  "host.unlock",
  "host.unlock.ack",
  // 电源取消
  "power.cancel",
] as const;

export type V6MessageType = (typeof V6_MESSAGE_TYPES)[number];

const V6_TYPE_SET: ReadonlySet<string> = new Set<string>(V6_MESSAGE_TYPES);

/** Messages an agent may send to the server. */
export const V6_AGENT_TO_SERVER: readonly V6MessageType[] = [
  "annotate.stroke",
  "file.status",
  "record.status",
  "input.mode",
  "host.unlock.ack",
] as const;

/** Messages the server may relay to an agent (commands). */
export const V6_SERVER_TO_AGENT: readonly V6MessageType[] = [
  "annotate.stroke",
  "annotate.clear",
  "annotate.mode",
  "display.virtual",
  "privacy.config",
  "file.pause",
  "file.resume",
  "clipboard.image",
  "record.control",
  "record.status",
  "input.touch",
  "host.unlock",
  "power.cancel",
] as const;

/** Messages a controller may send to the server. */
export const V6_CONTROLLER_TO_SERVER: readonly V6MessageType[] = [
  "annotate.stroke",
  "annotate.clear",
  "annotate.mode",
  "display.virtual",
  "privacy.config",
  "file.pause",
  "file.resume",
  "clipboard.image",
  "record.control",
  "record.status",
  "input.touch",
  "input.mode",
  "host.unlock",
  "power.cancel",
] as const;

/** Messages the server may relay to a controller (state / acks). */
export const V6_SERVER_TO_CONTROLLER: readonly V6MessageType[] = [
  "annotate.stroke",
  "annotate.clear",
  "display.virtual.state",
  "file.status",
  "clipboard.image",
  "record.status",
  "input.mode",
  "host.unlock.ack",
] as const;

/** Mutating v6 message types that require elevated control authorization. */
export const V6_CONTROLLER_ONLY: readonly V6MessageType[] = [
  "annotate.clear",
  "annotate.mode",
  "display.virtual",
  "privacy.config",
  "file.pause",
  "file.resume",
  "record.control",
  "host.unlock",
  "power.cancel",
] as const;

// ---------------------------------------------------------------------------
// Runtime validators
// ---------------------------------------------------------------------------

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isString = (v: unknown): v is string => typeof v === "string";

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const isHexSha256 = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

const hasV1 = (v: Record<string, unknown>): boolean => v.v === 1;

/** Type guard: is this a v6 control-plane message (by type string)? */
export function isV6Message(v: unknown): v is V6Message {
  return (
    isPlainObject(v) &&
    typeof (v as { type?: unknown }).type === "string" &&
    V6_TYPE_SET.has((v as { type: string }).type)
  );
}

/** Validator for `annotate.stroke` payloads. */
export function isAnnotateStroke(v: unknown): v is AnnotateStroke {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "annotate.stroke") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (!isString(v.strokeId) || v.strokeId.length === 0) return false;
  if (v.mode !== "realtime" && v.mode !== "deferred") return false;
  if (!isString(v.color) || v.color.length === 0) return false;
  if (!isFiniteNumber(v.width) || v.width <= 0) return false;
  if (!Array.isArray(v.points)) return false;
  for (const p of v.points) {
    if (!isPlainObject(p)) return false;
    const pt = p as { x?: unknown; y?: unknown };
    if (!isFiniteNumber(pt.x) || !isFiniteNumber(pt.y)) return false;
    if (pt.x < 0 || pt.x > 1 || pt.y < 0 || pt.y > 1) return false;
  }
  if (typeof v.done !== "boolean") return false;
  if (v.author !== undefined && !isString(v.author)) return false;
  return true;
}

/** Validator for `annotate.clear` payloads (strokeId optional). */
export function isAnnotateClear(v: unknown): v is AnnotateClear {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "annotate.clear") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (v.strokeId !== undefined && (!isString(v.strokeId) || v.strokeId.length === 0)) return false;
  return true;
}

/** Validator for `annotate.mode` payloads. */
export function isAnnotateMode(v: unknown): v is AnnotateMode {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "annotate.mode") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (typeof v.enabled !== "boolean") return false;
  if (v.mode !== "realtime" && v.mode !== "deferred") return false;
  return true;
}

/** Validator for `display.virtual` toggle payloads. */
export function isVirtualDisplayToggle(v: unknown): v is VirtualDisplayToggle {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "display.virtual") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (typeof v.enabled !== "boolean") return false;
  for (const key of ["width", "height", "fps"] as const) {
    const n = v[key];
    if (n !== undefined && (!isFiniteNumber(n) || n <= 0)) return false;
  }
  if (v.turnOffPhysical !== undefined && typeof v.turnOffPhysical !== "boolean") return false;
  return true;
}

/** Validator for `display.virtual.state` payloads. */
export function isVirtualDisplayState(v: unknown): v is VirtualDisplayState {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "display.virtual.state") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (typeof v.active !== "boolean") return false;
  if (!isFiniteNumber(v.width) || v.width <= 0) return false;
  if (!isFiniteNumber(v.height) || v.height <= 0) return false;
  if (!isFiniteNumber(v.fps) || v.fps <= 0) return false;
  if (typeof v.physicalOff !== "boolean") return false;
  if (v.message !== undefined && !isString(v.message)) return false;
  return true;
}

/** Validator for `privacy.config` payloads. */
export function isPrivacyConfigMsg(v: unknown): v is PrivacyConfigMsg {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "privacy.config") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (typeof v.enabled !== "boolean") return false;
  if (v.text !== undefined && !isString(v.text)) return false;
  if (v.wallpaperBase64 !== undefined && !isString(v.wallpaperBase64)) return false;
  if (v.muteHostAudio !== undefined && typeof v.muteHostAudio !== "boolean") return false;
  return true;
}

/** Shared validator for `file.pause` / `file.resume` payloads. */
function isFileTransferRef(v: unknown, type: "file.pause" | "file.resume"): boolean {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== type) return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (!isString(v.transferId) || v.transferId.length === 0) return false;
  return true;
}

/** Validator for `file.pause` payloads. */
export function isFilePauseMsg(v: unknown): v is FilePauseMsg {
  return isFileTransferRef(v, "file.pause");
}

/** Validator for `file.resume` payloads. */
export function isFileResumeMsg(v: unknown): v is FileResumeMsg {
  return isFileTransferRef(v, "file.resume");
}

/** Validator for `file.status` payloads. */
export function isFileStatusMsg(v: unknown): v is FileStatusMsg {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "file.status") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (!isString(v.transferId) || v.transferId.length === 0) return false;
  if (!isFiniteNumber(v.offset) || v.offset < 0) return false;
  if (!isFiniteNumber(v.size) || v.size <= 0) return false;
  if (typeof v.paused !== "boolean") return false;
  if (!isFiniteNumber(v.percent) || v.percent < 0 || v.percent > 100) return false;
  return true;
}

/** Validator for `clipboard.image` payloads. */
export function isClipboardImageMsg(v: unknown): v is ClipboardImageMsg {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "clipboard.image") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (v.direction !== "to_agent" && v.direction !== "to_controller") return false;
  if (!isString(v.mime) || !(V6_CLIPBOARD_MIMES as readonly string[]).includes(v.mime)) {
    return false;
  }
  if (!isString(v.base64) || v.base64.length === 0) return false;
  if (!isHexSha256(v.sha256)) return false;
  return true;
}

/** Validator for `input.touch` payloads. */
export function isTouchGestureMsg(v: unknown): v is TouchGestureMsg {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "input.touch") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  const kinds: readonly string[] = [
    "tap",
    "double_tap",
    "long_press",
    "pinch",
    "two_finger_scroll",
    "rotate",
  ];
  if (typeof v.kind !== "string" || !kinds.includes(v.kind)) return false;
  if (!isFiniteNumber(v.x) || v.x < 0 || v.x > 1) return false;
  if (!isFiniteNumber(v.y) || v.y < 0 || v.y > 1) return false;
  if (v.scale !== undefined && (!isFiniteNumber(v.scale) || v.scale <= 0)) return false;
  for (const key of ["deltaX", "deltaY"] as const) {
    const n = v[key];
    if (n !== undefined && !isFiniteNumber(n)) return false;
  }
  return true;
}

/** Validator for `input.mode` payloads. */
export function isInputModeMsg(v: unknown): v is InputModeMsg {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "input.mode") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (v.tabletMode !== undefined && typeof v.tabletMode !== "boolean") return false;
  if (v.naturalScroll !== undefined && typeof v.naturalScroll !== "boolean") return false;
  if (
    v.rotationDeg !== undefined &&
    v.rotationDeg !== 0 &&
    v.rotationDeg !== 90 &&
    v.rotationDeg !== 180 &&
    v.rotationDeg !== 270
  ) {
    return false;
  }
  if (v.smartMouse !== undefined && typeof v.smartMouse !== "boolean") return false;
  return true;
}

/** Validator for `host.unlock` requests. */
export function isHostUnlockReq(v: unknown): v is HostUnlockReq {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "host.unlock") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (!isString(v.credential) || v.credential.length === 0) return false;
  if (v.verifyOnly !== undefined && typeof v.verifyOnly !== "boolean") return false;
  return true;
}

/** Validator for `host.unlock.ack` responses. */
export function isHostUnlockRes(v: unknown): v is HostUnlockRes {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "host.unlock.ack") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (typeof v.ok !== "boolean") return false;
  if (typeof v.unlocked !== "boolean") return false;
  if (!isString(v.message)) return false;
  return true;
}

/** Validator for `power.cancel` payloads. */
export function isPowerCancelMsg(v: unknown): v is PowerCancelMsg {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "power.cancel") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  return true;
}

/** Validator for `record.control` payloads. */
export function isRecordControlMsg(v: unknown): v is RecordControlMsg {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "record.control") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (v.action !== "start" && v.action !== "stop" && v.action !== "status") return false;
  return true;
}

/** Validator for `record.status` payloads. */
export function isRecordStatusMsg(v: unknown): v is RecordStatusMsg {
  if (!isPlainObject(v) || !hasV1(v)) return false;
  if (v.type !== "record.status") return false;
  if (!isString(v.roomId) || v.roomId.length === 0) return false;
  if (typeof v.recording !== "boolean") return false;
  if (!isFiniteNumber(v.frameCount) || v.frameCount < 0) return false;
  if (!isFiniteNumber(v.totalBytes) || v.totalBytes < 0) return false;
  if (!isFiniteNumber(v.durationMs) || v.durationMs < 0) return false;
  if (v.sha256 !== undefined && !isString(v.sha256)) return false;
  if (v.filePath !== undefined && !isString(v.filePath)) return false;
  return true;
}

/** Per-type runtime validator dispatch table. */
export const V6_VALIDATORS: Readonly<Record<V6MessageType, (v: unknown) => boolean>> = {
  "annotate.stroke": isAnnotateStroke,
  "annotate.clear": isAnnotateClear,
  "annotate.mode": isAnnotateMode,
  "display.virtual": isVirtualDisplayToggle,
  "display.virtual.state": isVirtualDisplayState,
  "privacy.config": isPrivacyConfigMsg,
  "file.pause": isFilePauseMsg,
  "file.resume": isFileResumeMsg,
  "file.status": isFileStatusMsg,
  "clipboard.image": isClipboardImageMsg,
  "record.control": isRecordControlMsg,
  "record.status": isRecordStatusMsg,
  "input.touch": isTouchGestureMsg,
  "input.mode": isInputModeMsg,
  "host.unlock": isHostUnlockReq,
  "host.unlock.ack": isHostUnlockRes,
  "power.cancel": isPowerCancelMsg,
};
