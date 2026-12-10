/**
 * YoYoRemote Protocol (YRP) — v8 control-plane payloads.
 *
 * Additive-only over PROTOCOL_VERSION = 1 (flat JSON objects with `v: 1`),
 * extending v7 with:
 *
 *  - Guest Quick-Assist (`assist.*`): 9-digit device code, temporary/custom
 *    PIN modes, on-host confirmation countdown, view/control/disabled modes
 *  - Remote File Manager & Parallel Transfer (`fs.*`, `file.transfer.config`)
 *  - Multi-Pane Terminal Mux (`pty.window.*`, `pty.pane.*`, `pty.layout.sync`, `pty.capture`)
 *  - Mouse Modes & Hardware Cursor (`input.mouse_mode`, `cursor.shape.meta`)
 *  - Bidirectional Mic & Audio Mixer (`audio.mic.state`, `audio.mixer.set`)
 *  - Multi-Codec / FEC / NACK / PLI Negotiation (`media.codec.*`, `media.nack`,
 *    `media.pli`, `media.fec.config`)
 *  - Seamless RemoteApp & Multi-Device Fleet Wall (`app.*`, `fleet.*`)
 *  - Keymapping v2 Studio (`keymap.profile.sync`, `keymap.share.code`)
 *  - Remote Process / Task Manager (`proc.list.req`, `proc.list.res`, `proc.kill`)
 *  - Zero-Trust Security (`e2ee.rekey`, `e2ee.rekey.ack`, `security.watermark.config`)
 */

// ---------------------------------------------------------------------------
// 1. Guest Quick-Assist (9-digit device code quick-join)
// ---------------------------------------------------------------------------

/** Guest control level granted on the host. */
export const V8_ASSIST_MODES = ["view", "control", "disabled"] as const;
export type V8AssistMode = (typeof V8_ASSIST_MODES)[number];

/** How the join credential is issued: none, server temporary code, or host custom PIN. */
export const V8_ASSIST_PIN_MODES = ["none", "temporary", "custom"] as const;
export type V8AssistPinMode = (typeof V8_ASSIST_PIN_MODES)[number];

/** 9-digit quick-assist device code (u32-safe decimal string). */
export const V8_DEVICE_CODE_RE = /^[0-9]{9}$/;

export interface AssistInfoMsg {
  v: 1;
  type: "assist.info";
  deviceId: string;
  /** 9-digit quick-assist device code. */
  deviceCode: string;
  hostName: string;
  platform: string;
  pinMode: V8AssistPinMode;
  /** Default mode granted to confirmed guests. */
  controlMode?: V8AssistMode;
  /** On-host confirmation countdown window in seconds (5..120). */
  confirmTimeoutSec?: number;
  /** Epoch ms when the current confirmation window expires. */
  confirmExpiresAt?: number;
  /** Epoch ms when the device code stops being joinable. */
  expiresAt?: number;
  /** Max simultaneous guests (1..16). */
  maxGuests?: number;
}

export interface AssistRefreshMsg {
  v: 1;
  type: "assist.refresh";
  deviceId: string;
  /** Newly rotated 9-digit device code. */
  deviceCode: string;
  pinMode?: V8AssistPinMode;
  controlMode?: V8AssistMode;
  confirmTimeoutSec?: number;
  expiresAt?: number;
}

export interface AssistJoinMsg {
  v: 1;
  type: "assist.join";
  /** 9-digit quick-assist device code. */
  deviceCode: string;
  /** Custom PIN (custom pin mode only, 4..12 digits). */
  pin?: string;
  guestId: string;
  guestName: string;
  /** Mode the guest requests; the host may downgrade on confirm. */
  requestedMode?: V8AssistMode;
}

export interface AssistConfirmMsg {
  v: 1;
  type: "assist.confirm";
  roomId: string;
  deviceId: string;
  guestId: string;
  approved: boolean;
  /** Mode granted (view/control/disabled) when approved. */
  mode: V8AssistMode;
  /** Seconds remaining on the on-host confirmation countdown when decided. */
  countdownSec?: number;
  reason?: string;
}

export interface AssistControlModeMsg {
  v: 1;
  type: "assist.control_mode";
  roomId: string;
  deviceId: string;
  guestId: string;
  mode: V8AssistMode;
  previousMode?: V8AssistMode;
}

export interface AssistCancelMsg {
  v: 1;
  type: "assist.cancel";
  roomId?: string;
  deviceId: string;
  guestId?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// 2. Remote File Manager & Parallel Transfer
// ---------------------------------------------------------------------------

export const V8_FS_CONFLICT_POLICIES = ["overwrite", "skip", "rename", "resume"] as const;
export type V8FsConflictPolicy = (typeof V8_FS_CONFLICT_POLICIES)[number];

export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  /** File size in bytes (0 for directories). */
  size: number;
  /** Modified time, epoch ms. */
  mtime?: number;
  /** POSIX mode string, e.g. "rwxr-xr-x". */
  mode?: string;
  mime?: string;
}

export interface FsListReq {
  v: 1;
  type: "fs.list";
  roomId: string;
  path: string;
  recursive?: boolean;
}

export interface FsListRes {
  v: 1;
  type: "fs.list.res";
  roomId: string;
  path: string;
  entries: FsEntry[];
  truncated?: boolean;
  totalCount?: number;
}

export interface FsMkdir {
  v: 1;
  type: "fs.mkdir";
  roomId: string;
  path: string;
  recursive?: boolean;
}

export interface FsRename {
  v: 1;
  type: "fs.rename";
  roomId: string;
  from: string;
  to: string;
}

export interface FsRemove {
  v: 1;
  type: "fs.remove";
  roomId: string;
  path: string;
  recursive?: boolean;
}

export interface FsStat {
  v: 1;
  type: "fs.stat";
  roomId: string;
  path: string;
}

export type V8FsOp = "mkdir" | "rename" | "remove" | "stat";

export interface FsOpRes {
  v: 1;
  type: "fs.op.res";
  roomId: string;
  op: V8FsOp;
  ok: boolean;
  path?: string;
  /** Resulting entry (stat hits, mkdir/rename targets). */
  entry?: FsEntry;
  error?: string;
}

export interface FileTransferConfigMsg {
  v: 1;
  type: "file.transfer.config";
  roomId: string;
  transferId?: string;
  /** What to do when the destination already exists. */
  conflictPolicy: V8FsConflictPolicy;
  /** Throttle in bytes/sec; 0 = unlimited. */
  maxBytesPerSec?: number;
  /** Parallel chunk streams (1..16). */
  parallelStreams?: number;
  /** Chunked bitmap ACK / selective retransmit enabled. */
  bitmapAck?: boolean;
  /** Chunk size in bytes (1024..1048576). */
  chunkSize?: number;
}

// ---------------------------------------------------------------------------
// 3. Multi-Pane Terminal Mux (pty windows / panes)
// ---------------------------------------------------------------------------

export interface PtyWindowNewMsg {
  v: 1;
  type: "pty.window.new";
  roomId: string;
  windowId: string;
  shell?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
}

export interface PtyWindowCloseMsg {
  v: 1;
  type: "pty.window.close";
  roomId: string;
  windowId: string;
}

export type V8PtySplitDirection = "horizontal" | "vertical";

export interface PtyPaneSplitMsg {
  v: 1;
  type: "pty.pane.split";
  roomId: string;
  windowId: string;
  paneId: string;
  direction: V8PtySplitDirection;
  /** Split ratio 0.05..0.95 (fraction kept by the existing pane). */
  ratio?: number;
}

export interface PtyPaneCloseMsg {
  v: 1;
  type: "pty.pane.close";
  roomId: string;
  windowId: string;
  paneId: string;
}

export interface PtyPaneFocusMsg {
  v: 1;
  type: "pty.pane.focus";
  roomId: string;
  windowId: string;
  paneId: string;
}

export interface PtyPaneLayout {
  paneId: string;
  cols: number;
  rows: number;
  x?: number;
  y?: number;
}

export interface PtyWindowLayout {
  windowId: string;
  focusedPaneId?: string;
  panes: PtyPaneLayout[];
}

export interface PtyLayoutSyncMsg {
  v: 1;
  type: "pty.layout.sync";
  roomId: string;
  windows: PtyWindowLayout[];
}

export interface PtyCaptureMsg {
  v: 1;
  type: "pty.capture";
  roomId: string;
  windowId: string;
  paneId: string;
  format?: "text" | "ansi";
  includeScrollback?: boolean;
}

// ---------------------------------------------------------------------------
// 4. Mouse Modes & Hardware Cursor
// ---------------------------------------------------------------------------

export const V8_MOUSE_MODES = ["pad_touch", "virtual_mouse", "simulate_mouse", "smart_mouse"] as const;
export type V8MouseMode = (typeof V8_MOUSE_MODES)[number];

export interface InputMouseModeMsg {
  v: 1;
  type: "input.mouse_mode";
  roomId: string;
  mode: V8MouseMode;
  /** Pointer sensitivity multiplier (0.1..5). */
  sensitivity?: number;
  /** Lock the virtual cursor to the remote surface. */
  lock?: boolean;
}

export const V8_CURSOR_FORMATS = ["rgba", "deflate-rgba", "hidden", "system"] as const;
export type V8CursorFormat = (typeof V8_CURSOR_FORMATS)[number];

export interface CursorShapeMetaMsg {
  v: 1;
  type: "cursor.shape.meta";
  roomId: string;
  /** Fox cursor shape id (matches the CURSOR_SHAPE binary frame). */
  shapeId: number;
  format: V8CursorFormat;
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  /** OS system cursor id (format === "system"). */
  systemCursorId?: number;
}

// ---------------------------------------------------------------------------
// 5. Bidirectional Mic & Audio Mixer
// ---------------------------------------------------------------------------

export interface AudioMicStateMsg {
  v: 1;
  type: "audio.mic.state";
  roomId: string;
  /** Microphone capture enabled on this endpoint. */
  enabled: boolean;
  muted?: boolean;
  /** Capture device label/id. */
  deviceLabel?: string;
  channels?: number;
  sampleRateHz?: number;
}

export interface AudioMixerSetMsg {
  v: 1;
  type: "audio.mixer.set";
  roomId: string;
  /** Master (system audio) gain 0..2. */
  masterGain?: number;
  /** Microphone gain 0..2. */
  micGain?: number;
  systemMute?: boolean;
  micMute?: boolean;
  /** Acoustic echo cancellation enabled. */
  aecEnabled?: boolean;
  /** Voice-activity detection threshold 0..1. */
  vadThreshold?: number;
}

// ---------------------------------------------------------------------------
// 6. Multi-Codec / FEC / NACK / PLI Negotiation
// ---------------------------------------------------------------------------

export const V8_VIDEO_CODECS = ["h264", "h265", "av1", "vp9", "jpeg", "rgba", "tile_diff"] as const;
export type V8VideoCodec = (typeof V8_VIDEO_CODECS)[number];

export interface MediaCodecEntry {
  codec: V8VideoCodec;
  width?: number;
  height?: number;
  /** Frames per second (0 = unconstrained). */
  fps?: number;
  bitrateKbps?: number;
  profile?: string;
  level?: string;
}

export interface MediaCodecOfferMsg {
  v: 1;
  type: "media.codec.offer";
  roomId: string;
  codecs: MediaCodecEntry[];
  /** Preferred codec (must be present in `codecs` when set). */
  prefer?: V8VideoCodec;
  /** FEC repair available on this endpoint. */
  fec?: boolean;
}

export interface MediaCodecAnswerMsg {
  v: 1;
  type: "media.codec.answer";
  roomId: string;
  codec: V8VideoCodec;
  width?: number;
  height?: number;
  fps?: number;
  bitrateKbps?: number;
  profile?: string;
  level?: string;
}

export interface MediaNackMsg {
  v: 1;
  type: "media.nack";
  roomId: string;
  /** Missing frame seqs to retransmit (1..1024 u32s). */
  seqs: number[];
}

export interface MediaPliMsg {
  v: 1;
  type: "media.pli";
  roomId: string;
  /** Frame seq the loss was observed at. */
  seq?: number;
  reason?: string;
}

export interface MediaFecConfigMsg {
  v: 1;
  type: "media.fec.config";
  roomId: string;
  enabled: boolean;
  /** Source frames per FEC group (1..65535). */
  groupSize?: number;
  /** Repair overhead ratio 0..1. */
  repairRatio?: number;
  /** Parity bytes per repair frame (> 0). */
  parityBytes?: number;
  /** Max NACK retransmits per frame (>= 0). */
  maxRetransmits?: number;
}

// ---------------------------------------------------------------------------
// 7. Seamless RemoteApp & Multi-Device Fleet Wall
// ---------------------------------------------------------------------------

export interface AppCatalogEntry {
  appId: string;
  name: string;
  icon?: string;
  path?: string;
  pinned?: boolean;
  running?: boolean;
}

export interface AppCatalogQueryMsg {
  v: 1;
  type: "app.catalog.query";
  deviceId: string;
  query?: string;
}

export interface AppCatalogReportMsg {
  v: 1;
  type: "app.catalog.report";
  deviceId: string;
  apps: AppCatalogEntry[];
  checkedAt?: number;
}

export interface AppPinMsg {
  v: 1;
  type: "app.pin";
  deviceId: string;
  appId: string;
  pinned: boolean;
}

export interface AppLaunchMsg {
  v: 1;
  type: "app.launch";
  roomId: string;
  deviceId: string;
  appId: string;
  args?: string[];
  cwd?: string;
}

export interface AppActionMsg {
  v: 1;
  type: "app.action";
  roomId: string;
  deviceId: string;
  appId: string;
  /** Opaque seamless-app action name (e.g. "minimize", "focus", "close_window"). */
  action: string;
  params?: Record<string, unknown>;
}

export interface FleetBroadcastInputMsg {
  v: 1;
  type: "fleet.broadcast.input";
  fleetId: string;
  /** Target device ids (non-empty, <= 512). */
  deviceIds: string[];
  input: {
    kind: string;
    data?: unknown;
  };
}

export interface FleetJobDispatchMsg {
  v: 1;
  type: "fleet.job.dispatch";
  fleetId: string;
  jobId: string;
  deviceId: string;
  jobType: string;
  payload?: Record<string, unknown>;
  timeoutMs?: number;
}

export const V8_FLEET_JOB_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type V8FleetJobStatus = (typeof V8_FLEET_JOB_STATUSES)[number];

export interface FleetJobStatusMsg {
  v: 1;
  type: "fleet.job.status";
  fleetId: string;
  jobId: string;
  deviceId: string;
  status: V8FleetJobStatus;
  progressPct?: number;
  message?: string;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// 8. Keymapping v2 Studio
// ---------------------------------------------------------------------------

export const V8_KEYMAP_ACTION_KINDS = [
  "single_key",
  "direction_swipehold",
  "directional_mouse_scroll",
  "macro_sequence",
  "radial_wheel",
] as const;
export type V8KeymapActionKind = (typeof V8_KEYMAP_ACTION_KINDS)[number];

export interface KeymapMacroStep {
  action: string;
  key?: string;
  delayMs?: number;
}

export interface KeymapAction {
  kind: V8KeymapActionKind;
  /** single_key: the key to emit. */
  key?: string;
  /** macro_sequence / chords: ordered key names. */
  keys?: string[];
  /** direction_swipehold: hold duration in ms. */
  durationMs?: number;
  /** directional_mouse_scroll: wheel delta per tick. */
  delta?: number;
  /** macro_sequence steps. */
  steps?: KeymapMacroStep[];
  /** radial_wheel: segment count (2..32). */
  wheelSegments?: number;
  /** radial_wheel: start angle in degrees (-360..360). */
  angleDeg?: number;
}

export interface KeymapBindingEntry {
  source: string;
  action: KeymapAction;
}

export interface KeymapProfileSyncMsg {
  v: 1;
  type: "keymap.profile.sync";
  roomId: string;
  profileId: string;
  name?: string;
  bindings: KeymapBindingEntry[];
  /** Monotonic profile revision (>= 0). */
  version?: number;
}

export interface KeymapShareCodeMsg {
  v: 1;
  type: "keymap.share.code";
  roomId: string;
  /** Shareable code token for this profile. */
  code: string;
  profileId: string;
  expiresAt?: number;
}

// ---------------------------------------------------------------------------
// 9. Remote Process / Task Manager
// ---------------------------------------------------------------------------

export interface ProcProcessEntry {
  pid: number;
  name: string;
  ppid?: number;
  cpuPct?: number;
  memMb?: number;
  user?: string;
}

export interface ProcListReqMsg {
  v: 1;
  type: "proc.list.req";
  roomId: string;
  filter?: string;
}

export interface ProcListResMsg {
  v: 1;
  type: "proc.list.res";
  roomId: string;
  processes: ProcProcessEntry[];
  truncated?: boolean;
  timestamp: number;
}

export const V8_PROC_SIGNALS = ["TERM", "KILL", "INT", "HUP"] as const;
export type V8ProcSignal = (typeof V8_PROC_SIGNALS)[number];

export interface ProcKillMsg {
  v: 1;
  type: "proc.kill";
  roomId: string;
  pid: number;
  signal?: V8ProcSignal;
  force?: boolean;
}

// ---------------------------------------------------------------------------
// 10. Zero-Trust Security (E2EE rekey + watermark)
// ---------------------------------------------------------------------------

export interface E2eeRekeyMsg {
  v: 1;
  type: "e2ee.rekey";
  roomId: string;
  /** Key epoch, strictly increasing per room (>= 1). */
  epoch: number;
  /** Hex-encoded random salt (16..128 hex chars, even length). */
  saltHex: string;
  /** HKDF info label bound into the derived key. */
  hkdfInfo: string;
}

export interface E2eeRekeyAckMsg {
  v: 1;
  type: "e2ee.rekey.ack";
  roomId: string;
  epoch: number;
  ok: boolean;
  message?: string;
}

export interface SecurityWatermarkConfigMsg {
  v: 1;
  type: "security.watermark.config";
  roomId: string;
  enabled: boolean;
  /** Watermark text (<= 128 chars). */
  text?: string;
  /** Opacity 0..1. */
  opacity?: number;
  /** Density 0..1 (0 = sparse, 1 = dense tiled). */
  density?: number;
  /** Rotation in degrees (-180..180). */
  rotateDeg?: number;
}

// ---------------------------------------------------------------------------
// Discriminated union & type registry
// ---------------------------------------------------------------------------

export type V8ControlMessage =
  | AssistInfoMsg
  | AssistRefreshMsg
  | AssistJoinMsg
  | AssistConfirmMsg
  | AssistControlModeMsg
  | AssistCancelMsg
  | FsListReq
  | FsListRes
  | FsMkdir
  | FsRename
  | FsRemove
  | FsStat
  | FsOpRes
  | FileTransferConfigMsg
  | PtyWindowNewMsg
  | PtyWindowCloseMsg
  | PtyPaneSplitMsg
  | PtyPaneCloseMsg
  | PtyPaneFocusMsg
  | PtyLayoutSyncMsg
  | PtyCaptureMsg
  | InputMouseModeMsg
  | CursorShapeMetaMsg
  | AudioMicStateMsg
  | AudioMixerSetMsg
  | MediaCodecOfferMsg
  | MediaCodecAnswerMsg
  | MediaNackMsg
  | MediaPliMsg
  | MediaFecConfigMsg
  | AppCatalogQueryMsg
  | AppCatalogReportMsg
  | AppPinMsg
  | AppLaunchMsg
  | AppActionMsg
  | FleetBroadcastInputMsg
  | FleetJobDispatchMsg
  | FleetJobStatusMsg
  | KeymapProfileSyncMsg
  | KeymapShareCodeMsg
  | ProcListReqMsg
  | ProcListResMsg
  | ProcKillMsg
  | E2eeRekeyMsg
  | E2eeRekeyAckMsg
  | SecurityWatermarkConfigMsg;

export const V8_MESSAGE_TYPES = [
  "assist.info",
  "assist.refresh",
  "assist.join",
  "assist.confirm",
  "assist.control_mode",
  "assist.cancel",
  "fs.list",
  "fs.list.res",
  "fs.mkdir",
  "fs.rename",
  "fs.remove",
  "fs.stat",
  "fs.op.res",
  "file.transfer.config",
  "pty.window.new",
  "pty.window.close",
  "pty.pane.split",
  "pty.pane.close",
  "pty.pane.focus",
  "pty.layout.sync",
  "pty.capture",
  "input.mouse_mode",
  "cursor.shape.meta",
  "audio.mic.state",
  "audio.mixer.set",
  "media.codec.offer",
  "media.codec.answer",
  "media.nack",
  "media.pli",
  "media.fec.config",
  "app.catalog.query",
  "app.catalog.report",
  "app.pin",
  "app.launch",
  "app.action",
  "fleet.broadcast.input",
  "fleet.job.dispatch",
  "fleet.job.status",
  "keymap.profile.sync",
  "keymap.share.code",
  "proc.list.req",
  "proc.list.res",
  "proc.kill",
  "e2ee.rekey",
  "e2ee.rekey.ack",
  "security.watermark.config",
] as const;

export type V8MessageType = (typeof V8_MESSAGE_TYPES)[number];

const V8_TYPE_SET: ReadonlySet<string> = new Set(V8_MESSAGE_TYPES);

/** Fast membership check for whether a control-plane message type is a v8 extension. */
export function isV8MessageType(type: unknown): type is V8MessageType {
  return typeof type === "string" && V8_TYPE_SET.has(type);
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

/** Optional field absent-or-valid checks (undefined is allowed). */
function optBool(v: unknown): boolean {
  return v === undefined || typeof v === "boolean";
}
function optString(v: unknown): boolean {
  return v === undefined || isString(v);
}
function optNonEmptyString(v: unknown): boolean {
  return v === undefined || isNonEmptyString(v);
}
function optFiniteNonNegative(v: unknown): boolean {
  return v === undefined || (isFiniteNumber(v) && v >= 0);
}

const ASSIST_MODES: ReadonlySet<string> = new Set(V8_ASSIST_MODES);
const ASSIST_PIN_MODES: ReadonlySet<string> = new Set(V8_ASSIST_PIN_MODES);
const CUSTOM_PIN_RE = /^[0-9]{4,12}$/;
const FS_CONFLICT_SET: ReadonlySet<string> = new Set(V8_FS_CONFLICT_POLICIES);
const FS_OPS: ReadonlySet<string> = new Set(["mkdir", "rename", "remove", "stat"]);
const MOUSE_MODE_SET: ReadonlySet<string> = new Set(V8_MOUSE_MODES);
const CURSOR_FORMAT_SET: ReadonlySet<string> = new Set(V8_CURSOR_FORMATS);
const VIDEO_CODEC_SET: ReadonlySet<string> = new Set(V8_VIDEO_CODECS);
const FLEET_JOB_STATUS_SET: ReadonlySet<string> = new Set(V8_FLEET_JOB_STATUSES);
const KEYMAP_KIND_SET: ReadonlySet<string> = new Set(V8_KEYMAP_ACTION_KINDS);
const PROC_SIGNAL_SET: ReadonlySet<string> = new Set(V8_PROC_SIGNALS);
const OPUS_RATE_SET: ReadonlySet<number> = new Set([8000, 12000, 16000, 24000, 48000]);

function isFsEntry(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isNonEmptyString(v.name) || !isNonEmptyString(v.path)) return false;
  if (typeof v.isDir !== "boolean") return false;
  if (!isFiniteNumber(v.size) || v.size < 0) return false;
  if (v.mtime !== undefined && (!isFiniteNumber(v.mtime) || v.mtime < 0)) return false;
  if (v.mode !== undefined && !isString(v.mode)) return false;
  if (v.mime !== undefined && !isString(v.mime)) return false;
  return true;
}

function isMediaCodecEntryFields(v: Record<string, unknown>): boolean {
  if (v.width !== undefined && !isIntInRange(v.width, 1, 16384)) return false;
  if (v.height !== undefined && !isIntInRange(v.height, 1, 16384)) return false;
  if (v.fps !== undefined && !isNumInRange(v.fps, 0, 1000)) return false;
  if (v.bitrateKbps !== undefined && !isIntInRange(v.bitrateKbps, 0, 1_000_000)) return false;
  if (v.profile !== undefined && !isString(v.profile)) return false;
  if (v.level !== undefined && !isString(v.level)) return false;
  return true;
}

function isSaltHex(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length >= 16 &&
    v.length <= 128 &&
    v.length % 2 === 0 &&
    /^[0-9a-fA-F]+$/.test(v)
  );
}

function isKeymapAction(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isString(v.kind) || !KEYMAP_KIND_SET.has(v.kind)) return false;
  if (v.key !== undefined && !isNonEmptyString(v.key)) return false;
  if (v.keys !== undefined) {
    if (!Array.isArray(v.keys) || v.keys.length === 0 || v.keys.length > 64) return false;
    if (!v.keys.every(isNonEmptyString)) return false;
  }
  if (v.durationMs !== undefined && !isIntInRange(v.durationMs, 0, 60_000)) return false;
  if (v.delta !== undefined && !isNumInRange(v.delta, -1000, 1000)) return false;
  if (v.steps !== undefined) {
    if (!Array.isArray(v.steps) || v.steps.length === 0 || v.steps.length > 256) return false;
    for (const s of v.steps) {
      if (!isPlainObject(s) || !isNonEmptyString(s.action)) return false;
      if (s.key !== undefined && !isNonEmptyString(s.key)) return false;
      if (s.delayMs !== undefined && !isIntInRange(s.delayMs, 0, 60_000)) return false;
    }
  }
  if (v.wheelSegments !== undefined && !isIntInRange(v.wheelSegments, 2, 32)) return false;
  if (v.angleDeg !== undefined && !isNumInRange(v.angleDeg, -360, 360)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 1. Guest Quick-Assist
// ---------------------------------------------------------------------------

export function isAssistInfoMsg(v: unknown): v is AssistInfoMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "assist.info") return false;
  if (!isNonEmptyString(v.deviceId) || !isNonEmptyString(v.hostName) || !isNonEmptyString(v.platform)) return false;
  if (!isString(v.deviceCode) || !V8_DEVICE_CODE_RE.test(v.deviceCode)) return false;
  if (!isString(v.pinMode) || !ASSIST_PIN_MODES.has(v.pinMode)) return false;
  if (v.controlMode !== undefined && (!isString(v.controlMode) || !ASSIST_MODES.has(v.controlMode))) return false;
  if (v.confirmTimeoutSec !== undefined && !isIntInRange(v.confirmTimeoutSec, 5, 120)) return false;
  if (!optFiniteNonNegative(v.confirmExpiresAt) || !optFiniteNonNegative(v.expiresAt)) return false;
  if (v.maxGuests !== undefined && !isIntInRange(v.maxGuests, 1, 16)) return false;
  return true;
}

export function isAssistRefreshMsg(v: unknown): v is AssistRefreshMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "assist.refresh") return false;
  if (!isNonEmptyString(v.deviceId)) return false;
  if (!isString(v.deviceCode) || !V8_DEVICE_CODE_RE.test(v.deviceCode)) return false;
  if (v.pinMode !== undefined && (!isString(v.pinMode) || !ASSIST_PIN_MODES.has(v.pinMode))) return false;
  if (v.controlMode !== undefined && (!isString(v.controlMode) || !ASSIST_MODES.has(v.controlMode))) return false;
  if (v.confirmTimeoutSec !== undefined && !isIntInRange(v.confirmTimeoutSec, 5, 120)) return false;
  if (!optFiniteNonNegative(v.expiresAt)) return false;
  return true;
}

export function isAssistJoinMsg(v: unknown): v is AssistJoinMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "assist.join") return false;
  if (!isString(v.deviceCode) || !V8_DEVICE_CODE_RE.test(v.deviceCode)) return false;
  if (v.pin !== undefined && (!isString(v.pin) || !CUSTOM_PIN_RE.test(v.pin))) return false;
  if (!isNonEmptyString(v.guestId) || !isNonEmptyString(v.guestName)) return false;
  if (v.requestedMode !== undefined && (!isString(v.requestedMode) || !ASSIST_MODES.has(v.requestedMode))) return false;
  return true;
}

export function isAssistConfirmMsg(v: unknown): v is AssistConfirmMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "assist.confirm") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.deviceId) || !isNonEmptyString(v.guestId)) return false;
  if (typeof v.approved !== "boolean") return false;
  if (!isString(v.mode) || !ASSIST_MODES.has(v.mode)) return false;
  if (v.countdownSec !== undefined && !isIntInRange(v.countdownSec, 0, 120)) return false;
  if (!optString(v.reason)) return false;
  return true;
}

export function isAssistControlModeMsg(v: unknown): v is AssistControlModeMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "assist.control_mode") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.deviceId) || !isNonEmptyString(v.guestId)) return false;
  if (!isString(v.mode) || !ASSIST_MODES.has(v.mode)) return false;
  if (v.previousMode !== undefined && (!isString(v.previousMode) || !ASSIST_MODES.has(v.previousMode))) return false;
  return true;
}

export function isAssistCancelMsg(v: unknown): v is AssistCancelMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "assist.cancel") return false;
  if (!isNonEmptyString(v.deviceId)) return false;
  if (!optNonEmptyString(v.roomId) || !optNonEmptyString(v.guestId) || !optString(v.reason)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 2. Remote File Manager & Parallel Transfer
// ---------------------------------------------------------------------------

export function isFsListReq(v: unknown): v is FsListReq {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fs.list") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.path)) return false;
  if (!optBool(v.recursive)) return false;
  return true;
}

export function isFsListRes(v: unknown): v is FsListRes {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fs.list.res") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.path)) return false;
  if (!Array.isArray(v.entries) || v.entries.length > 10000) return false;
  for (const e of v.entries) if (!isFsEntry(e)) return false;
  if (!optBool(v.truncated)) return false;
  if (v.totalCount !== undefined && !isIntInRange(v.totalCount, 0, 10_000_000)) return false;
  return true;
}

export function isFsMkdir(v: unknown): v is FsMkdir {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fs.mkdir") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.path)) return false;
  if (!optBool(v.recursive)) return false;
  return true;
}

export function isFsRename(v: unknown): v is FsRename {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fs.rename") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.from) || !isNonEmptyString(v.to)) return false;
  return true;
}

export function isFsRemove(v: unknown): v is FsRemove {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fs.remove") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.path)) return false;
  if (!optBool(v.recursive)) return false;
  return true;
}

export function isFsStat(v: unknown): v is FsStat {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fs.stat") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.path)) return false;
  return true;
}

export function isFsOpRes(v: unknown): v is FsOpRes {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fs.op.res") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isString(v.op) || !FS_OPS.has(v.op)) return false;
  if (typeof v.ok !== "boolean") return false;
  if (!optString(v.path) || !optString(v.error)) return false;
  if (v.entry !== undefined && !isFsEntry(v.entry)) return false;
  return true;
}

export function isFileTransferConfigMsg(v: unknown): v is FileTransferConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "file.transfer.config") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!optNonEmptyString(v.transferId)) return false;
  if (!isString(v.conflictPolicy) || !FS_CONFLICT_SET.has(v.conflictPolicy)) return false;
  if (v.maxBytesPerSec !== undefined && !isIntInRange(v.maxBytesPerSec, 0, 2_147_483_647)) return false;
  if (v.parallelStreams !== undefined && !isIntInRange(v.parallelStreams, 1, 16)) return false;
  if (!optBool(v.bitmapAck)) return false;
  if (v.chunkSize !== undefined && !isIntInRange(v.chunkSize, 1024, 1_048_576)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 3. Multi-Pane Terminal Mux
// ---------------------------------------------------------------------------

export function isPtyWindowNewMsg(v: unknown): v is PtyWindowNewMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "pty.window.new") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.windowId)) return false;
  if (!optNonEmptyString(v.shell) || !optString(v.cwd)) return false;
  if (v.cols !== undefined && !isIntInRange(v.cols, 1, 1000)) return false;
  if (v.rows !== undefined && !isIntInRange(v.rows, 1, 1000)) return false;
  return true;
}

export function isPtyWindowCloseMsg(v: unknown): v is PtyWindowCloseMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "pty.window.close") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.windowId)) return false;
  return true;
}

export function isPtyPaneSplitMsg(v: unknown): v is PtyPaneSplitMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "pty.pane.split") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.windowId) || !isNonEmptyString(v.paneId)) return false;
  if (v.direction !== "horizontal" && v.direction !== "vertical") return false;
  if (v.ratio !== undefined && !isNumInRange(v.ratio, 0.05, 0.95)) return false;
  return true;
}

export function isPtyPaneCloseMsg(v: unknown): v is PtyPaneCloseMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "pty.pane.close") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.windowId) || !isNonEmptyString(v.paneId)) return false;
  return true;
}

export function isPtyPaneFocusMsg(v: unknown): v is PtyPaneFocusMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "pty.pane.focus") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.windowId) || !isNonEmptyString(v.paneId)) return false;
  return true;
}

export function isPtyLayoutSyncMsg(v: unknown): v is PtyLayoutSyncMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "pty.layout.sync") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!Array.isArray(v.windows) || v.windows.length > 64) return false;
  for (const w of v.windows) {
    if (!isPlainObject(w) || !isNonEmptyString(w.windowId)) return false;
    if (!optNonEmptyString(w.focusedPaneId)) return false;
    if (!Array.isArray(w.panes) || w.panes.length === 0 || w.panes.length > 64) return false;
    for (const p of w.panes) {
      if (!isPlainObject(p) || !isNonEmptyString(p.paneId)) return false;
      if (!isIntInRange(p.cols, 1, 1000) || !isIntInRange(p.rows, 1, 1000)) return false;
      if (p.x !== undefined && !isFiniteNumber(p.x)) return false;
      if (p.y !== undefined && !isFiniteNumber(p.y)) return false;
    }
  }
  return true;
}

export function isPtyCaptureMsg(v: unknown): v is PtyCaptureMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "pty.capture") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.windowId) || !isNonEmptyString(v.paneId)) return false;
  if (v.format !== undefined && v.format !== "text" && v.format !== "ansi") return false;
  if (!optBool(v.includeScrollback)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 4. Mouse Modes & Hardware Cursor
// ---------------------------------------------------------------------------

export function isInputMouseModeMsg(v: unknown): v is InputMouseModeMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "input.mouse_mode") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isString(v.mode) || !MOUSE_MODE_SET.has(v.mode)) return false;
  if (v.sensitivity !== undefined && !isNumInRange(v.sensitivity, 0.1, 5)) return false;
  if (!optBool(v.lock)) return false;
  return true;
}

export function isCursorShapeMetaMsg(v: unknown): v is CursorShapeMetaMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "cursor.shape.meta") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isIntInRange(v.shapeId, 0, 4_294_967_295)) return false;
  if (!isString(v.format) || !CURSOR_FORMAT_SET.has(v.format)) return false;
  if (!isIntInRange(v.width, 0, 4096) || !isIntInRange(v.height, 0, 4096)) return false;
  if (!isIntInRange(v.hotX, 0, 65535) || !isIntInRange(v.hotY, 0, 65535)) return false;
  if (v.systemCursorId !== undefined && !isIntInRange(v.systemCursorId, 0, 255)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 5. Bidirectional Mic & Audio Mixer
// ---------------------------------------------------------------------------

export function isAudioMicStateMsg(v: unknown): v is AudioMicStateMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "audio.mic.state") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (typeof v.enabled !== "boolean") return false;
  if (!optBool(v.muted) || !optString(v.deviceLabel)) return false;
  if (v.channels !== undefined && !isIntInRange(v.channels, 1, 8)) return false;
  if (v.sampleRateHz !== undefined && (!isFiniteNumber(v.sampleRateHz) || !OPUS_RATE_SET.has(v.sampleRateHz))) return false;
  return true;
}

export function isAudioMixerSetMsg(v: unknown): v is AudioMixerSetMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "audio.mixer.set") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (v.masterGain !== undefined && !isNumInRange(v.masterGain, 0, 2)) return false;
  if (v.micGain !== undefined && !isNumInRange(v.micGain, 0, 2)) return false;
  if (!optBool(v.systemMute) || !optBool(v.micMute) || !optBool(v.aecEnabled)) return false;
  if (v.vadThreshold !== undefined && !isNumInRange(v.vadThreshold, 0, 1)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 6. Multi-Codec / FEC / NACK / PLI Negotiation
// ---------------------------------------------------------------------------

export function isMediaCodecOfferMsg(v: unknown): v is MediaCodecOfferMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.codec.offer") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!Array.isArray(v.codecs) || v.codecs.length === 0 || v.codecs.length > 32) return false;
  for (const c of v.codecs) {
    if (!isPlainObject(c) || !isString(c.codec) || !VIDEO_CODEC_SET.has(c.codec)) return false;
    if (!isMediaCodecEntryFields(c)) return false;
  }
  if (v.prefer !== undefined) {
    if (!isString(v.prefer) || !VIDEO_CODEC_SET.has(v.prefer)) return false;
    if (!v.codecs.some((c) => isPlainObject(c) && c.codec === v.prefer)) return false;
  }
  if (!optBool(v.fec)) return false;
  return true;
}

export function isMediaCodecAnswerMsg(v: unknown): v is MediaCodecAnswerMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.codec.answer") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isString(v.codec) || !VIDEO_CODEC_SET.has(v.codec)) return false;
  if (!isMediaCodecEntryFields(v)) return false;
  return true;
}

export function isMediaNackMsg(v: unknown): v is MediaNackMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.nack") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!Array.isArray(v.seqs) || v.seqs.length < 1 || v.seqs.length > 1024) return false;
  for (const s of v.seqs) if (!isIntInRange(s, 0, 4_294_967_295)) return false;
  return true;
}

export function isMediaPliMsg(v: unknown): v is MediaPliMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.pli") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (v.seq !== undefined && !isIntInRange(v.seq, 0, 4_294_967_295)) return false;
  if (!optString(v.reason)) return false;
  return true;
}

export function isMediaFecConfigMsg(v: unknown): v is MediaFecConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.fec.config") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (typeof v.enabled !== "boolean") return false;
  if (v.groupSize !== undefined && !isIntInRange(v.groupSize, 1, 65535)) return false;
  if (v.repairRatio !== undefined && !isNumInRange(v.repairRatio, 0, 1)) return false;
  if (v.parityBytes !== undefined && !isIntInRange(v.parityBytes, 1, 1_048_576)) return false;
  if (v.maxRetransmits !== undefined && !isIntInRange(v.maxRetransmits, 0, 255)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 7. Seamless RemoteApp & Multi-Device Fleet Wall
// ---------------------------------------------------------------------------

export function isAppCatalogQueryMsg(v: unknown): v is AppCatalogQueryMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "app.catalog.query") return false;
  if (!isNonEmptyString(v.deviceId)) return false;
  if (!optString(v.query)) return false;
  return true;
}

export function isAppCatalogReportMsg(v: unknown): v is AppCatalogReportMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "app.catalog.report") return false;
  if (!isNonEmptyString(v.deviceId)) return false;
  if (!Array.isArray(v.apps) || v.apps.length > 5000) return false;
  for (const a of v.apps) {
    if (!isPlainObject(a) || !isNonEmptyString(a.appId) || !isNonEmptyString(a.name)) return false;
    if (!optString(a.icon) || !optString(a.path)) return false;
    if (!optBool(a.pinned) || !optBool(a.running)) return false;
  }
  if (!optFiniteNonNegative(v.checkedAt)) return false;
  return true;
}

export function isAppPinMsg(v: unknown): v is AppPinMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "app.pin") return false;
  if (!isNonEmptyString(v.deviceId) || !isNonEmptyString(v.appId)) return false;
  if (typeof v.pinned !== "boolean") return false;
  return true;
}

export function isAppLaunchMsg(v: unknown): v is AppLaunchMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "app.launch") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.deviceId) || !isNonEmptyString(v.appId)) return false;
  if (v.args !== undefined) {
    if (!Array.isArray(v.args) || v.args.length > 256 || !v.args.every(isString)) return false;
  }
  if (!optString(v.cwd)) return false;
  return true;
}

export function isAppActionMsg(v: unknown): v is AppActionMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "app.action") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.deviceId) || !isNonEmptyString(v.appId)) return false;
  if (!isNonEmptyString(v.action)) return false;
  if (v.params !== undefined && !isPlainObject(v.params)) return false;
  return true;
}

export function isFleetBroadcastInputMsg(v: unknown): v is FleetBroadcastInputMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fleet.broadcast.input") return false;
  if (!isNonEmptyString(v.fleetId)) return false;
  if (!Array.isArray(v.deviceIds) || v.deviceIds.length === 0 || v.deviceIds.length > 512) return false;
  if (!v.deviceIds.every(isNonEmptyString)) return false;
  if (!isPlainObject(v.input) || !isNonEmptyString(v.input.kind)) return false;
  return true;
}

export function isFleetJobDispatchMsg(v: unknown): v is FleetJobDispatchMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fleet.job.dispatch") return false;
  if (!isNonEmptyString(v.fleetId) || !isNonEmptyString(v.jobId) || !isNonEmptyString(v.deviceId)) return false;
  if (!isNonEmptyString(v.jobType)) return false;
  if (v.payload !== undefined && !isPlainObject(v.payload)) return false;
  if (v.timeoutMs !== undefined && !isIntInRange(v.timeoutMs, 1, 86_400_000)) return false;
  return true;
}

export function isFleetJobStatusMsg(v: unknown): v is FleetJobStatusMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "fleet.job.status") return false;
  if (!isNonEmptyString(v.fleetId) || !isNonEmptyString(v.jobId) || !isNonEmptyString(v.deviceId)) return false;
  if (!isString(v.status) || !FLEET_JOB_STATUS_SET.has(v.status)) return false;
  if (v.progressPct !== undefined && !isNumInRange(v.progressPct, 0, 100)) return false;
  if (!optString(v.message)) return false;
  if (!isFiniteNumber(v.timestamp) || v.timestamp < 0) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 8. Keymapping v2 Studio
// ---------------------------------------------------------------------------

export function isKeymapProfileSyncMsg(v: unknown): v is KeymapProfileSyncMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "keymap.profile.sync") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.profileId)) return false;
  if (!optString(v.name)) return false;
  if (!Array.isArray(v.bindings) || v.bindings.length === 0 || v.bindings.length > 256) return false;
  for (const b of v.bindings) {
    if (!isPlainObject(b) || !isNonEmptyString(b.source)) return false;
    if (!isKeymapAction(b.action)) return false;
  }
  if (v.version !== undefined && !isIntInRange(v.version, 0, 2_147_483_647)) return false;
  return true;
}

export function isKeymapShareCodeMsg(v: unknown): v is KeymapShareCodeMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "keymap.share.code") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.code) || !isNonEmptyString(v.profileId)) return false;
  if (!optFiniteNonNegative(v.expiresAt)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 9. Remote Process / Task Manager
// ---------------------------------------------------------------------------

export function isProcListReqMsg(v: unknown): v is ProcListReqMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "proc.list.req") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!optString(v.filter)) return false;
  return true;
}

export function isProcListResMsg(v: unknown): v is ProcListResMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "proc.list.res") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!Array.isArray(v.processes) || v.processes.length > 4096) return false;
  for (const p of v.processes) {
    if (!isPlainObject(p)) return false;
    if (!isIntInRange(p.pid, 0, 4_194_304) || !isNonEmptyString(p.name)) return false;
    if (p.ppid !== undefined && !isIntInRange(p.ppid, 0, 4_194_304)) return false;
    if (p.cpuPct !== undefined && !isNumInRange(p.cpuPct, 0, 100)) return false;
    if (p.memMb !== undefined && (!isFiniteNumber(p.memMb) || p.memMb < 0)) return false;
    if (p.user !== undefined && !isString(p.user)) return false;
  }
  if (!optBool(v.truncated)) return false;
  if (!isFiniteNumber(v.timestamp) || v.timestamp < 0) return false;
  return true;
}

export function isProcKillMsg(v: unknown): v is ProcKillMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "proc.kill") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isIntInRange(v.pid, 1, 4_194_304)) return false;
  if (v.signal !== undefined && (!isString(v.signal) || !PROC_SIGNAL_SET.has(v.signal))) return false;
  if (!optBool(v.force)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 10. Zero-Trust Security
// ---------------------------------------------------------------------------

export function isE2eeRekeyMsg(v: unknown): v is E2eeRekeyMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "e2ee.rekey") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isIntInRange(v.epoch, 1, 2_147_483_647)) return false;
  if (!isSaltHex(v.saltHex)) return false;
  if (!isNonEmptyString(v.hkdfInfo) || (v.hkdfInfo as string).length > 256) return false;
  return true;
}

export function isE2eeRekeyAckMsg(v: unknown): v is E2eeRekeyAckMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "e2ee.rekey.ack") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isIntInRange(v.epoch, 1, 2_147_483_647)) return false;
  if (typeof v.ok !== "boolean") return false;
  if (!optString(v.message)) return false;
  return true;
}

export function isSecurityWatermarkConfigMsg(v: unknown): v is SecurityWatermarkConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "security.watermark.config") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (typeof v.enabled !== "boolean") return false;
  if (v.text !== undefined && (!isString(v.text) || v.text.length > 128)) return false;
  if (v.opacity !== undefined && !isNumInRange(v.opacity, 0, 1)) return false;
  if (v.density !== undefined && !isNumInRange(v.density, 0, 1)) return false;
  if (v.rotateDeg !== undefined && !isNumInRange(v.rotateDeg, -180, 180)) return false;
  return true;
}

/** Per-type runtime validator dispatch table for all 46 v8 control-plane message types. */
export const V8_VALIDATORS: Readonly<Record<V8MessageType, (v: unknown) => boolean>> = {
  "assist.info": isAssistInfoMsg,
  "assist.refresh": isAssistRefreshMsg,
  "assist.join": isAssistJoinMsg,
  "assist.confirm": isAssistConfirmMsg,
  "assist.control_mode": isAssistControlModeMsg,
  "assist.cancel": isAssistCancelMsg,
  "fs.list": isFsListReq,
  "fs.list.res": isFsListRes,
  "fs.mkdir": isFsMkdir,
  "fs.rename": isFsRename,
  "fs.remove": isFsRemove,
  "fs.stat": isFsStat,
  "fs.op.res": isFsOpRes,
  "file.transfer.config": isFileTransferConfigMsg,
  "pty.window.new": isPtyWindowNewMsg,
  "pty.window.close": isPtyWindowCloseMsg,
  "pty.pane.split": isPtyPaneSplitMsg,
  "pty.pane.close": isPtyPaneCloseMsg,
  "pty.pane.focus": isPtyPaneFocusMsg,
  "pty.layout.sync": isPtyLayoutSyncMsg,
  "pty.capture": isPtyCaptureMsg,
  "input.mouse_mode": isInputMouseModeMsg,
  "cursor.shape.meta": isCursorShapeMetaMsg,
  "audio.mic.state": isAudioMicStateMsg,
  "audio.mixer.set": isAudioMixerSetMsg,
  "media.codec.offer": isMediaCodecOfferMsg,
  "media.codec.answer": isMediaCodecAnswerMsg,
  "media.nack": isMediaNackMsg,
  "media.pli": isMediaPliMsg,
  "media.fec.config": isMediaFecConfigMsg,
  "app.catalog.query": isAppCatalogQueryMsg,
  "app.catalog.report": isAppCatalogReportMsg,
  "app.pin": isAppPinMsg,
  "app.launch": isAppLaunchMsg,
  "app.action": isAppActionMsg,
  "fleet.broadcast.input": isFleetBroadcastInputMsg,
  "fleet.job.dispatch": isFleetJobDispatchMsg,
  "fleet.job.status": isFleetJobStatusMsg,
  "keymap.profile.sync": isKeymapProfileSyncMsg,
  "keymap.share.code": isKeymapShareCodeMsg,
  "proc.list.req": isProcListReqMsg,
  "proc.list.res": isProcListResMsg,
  "proc.kill": isProcKillMsg,
  "e2ee.rekey": isE2eeRekeyMsg,
  "e2ee.rekey.ack": isE2eeRekeyAckMsg,
  "security.watermark.config": isSecurityWatermarkConfigMsg,
};

/** Validate any v8 control-plane message via V8_VALIDATORS. */
export function isV8ControlMessage(v: unknown): v is V8ControlMessage {
  if (!isPlainObject(v) || !isV8MessageType(v.type)) return false;
  return V8_VALIDATORS[v.type](v);
}
