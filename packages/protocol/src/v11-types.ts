/**
 * YoYoRemote Protocol (YRP) — v11 control-plane payloads.
 *
 * Additive-only over PROTOCOL_VERSION = 1 (flat JSON objects with `v: 1`),
 * extending v9 with the eight clean-room pillars reverse-engineered from
 * UU Remote 4.50 (see `.re/evidence/v11/01..08.md`):
 *
 *  - Video 4:4:4 / 10-bit / Quirks / GCC (`media.*`): negotiated color tuple
 *    (chromaSampling, bitDepthMinus8, hdr, colorEncoding, fullRange,
 *    pixelFormat, hdrMeta), ABR bitrate set-window, GPU quirk reports, and
 *    5-stage glass-to-glass QoS stats (capture/encode/pacer/network/decode/
 *    render percentiles + 4-way FPS + FEC + transport).
 *  - Display / Privacy / WOL (`display.*`, `privacy.*`, `host.power.*`,
 *    `host.wol.*`, `healthd.*`): topology apply (single/multi/super_screen/
 *    popout), virtual-display create/remove, privacy curtain
 *    off/normal/enhanced, host power actions, Wake-on-LAN magic packet send,
 *    and the healthd watchdog status (crash-restore capable).
 *  - Input / Pen / Macro (`input.*`, `keymap.*`): FPS relative-lock config,
 *    hotkey passthrough config, keyboard heartbeat, Wacom-style stylus pen
 *    (pressure + pressure8192 + tilt + twist — YoYoRemote surpasses UU here,
 *    which ships no pen), macro run, multi-touch points, VKPlan sync.
 *  - Rich Clipboard & Parallel Transfer (`clip.*`, `file.*`): format-list /
 *    ask / confirm / block / text-change negotiation with SHA-256 dedup,
 *    OLE file drop, and N-way parallel chunked transfer
 *    (init/chunk/ack/resume) that surpasses UU's serial FTP path.
 *  - Audio DSP & Routing (`audio.*`): host-speaker privacy mute, DSP config
 *    (HPF/ANS/AGC2/AEC/VAD/DTX/FEC + profile), and device routing.
 *  - Multi-Monitor / PiP / Recording (`session.window.*`): window list
 *    request/response and single-window (RemoteApp) capture selection.
 *
 * All types are strictly validated at runtime by `isV11ControlMessage` and
 * per-family / per-message guards below. Unknown fields are tolerated for
 * forward compatibility; known fields must be exactly typed and in range.
 */

// ---------------------------------------------------------------------------
// 1. Video — 4:4:4 / 10-bit / HDR / Quirks / GCC
// ---------------------------------------------------------------------------

export const V11_CHROMA_SAMPLINGS = ["420", "444"] as const;
export type V11ChromaSampling = (typeof V11_CHROMA_SAMPLINGS)[number];

export const V11_BIT_DEPTH_MINUS8 = [0, 2] as const;
export type V11BitDepthMinus8 = (typeof V11_BIT_DEPTH_MINUS8)[number];

export const V11_COLOR_ENCODINGS = ["bt601", "bt709", "bt2020"] as const;
export type V11ColorEncoding = (typeof V11_COLOR_ENCODINGS)[number];

export const V11_PIXEL_FORMATS = ["NV12", "P010", "Y410", "AYUV", "I444", "BGRA", "RGBA"] as const;
export type V11PixelFormat = (typeof V11_PIXEL_FORMATS)[number];

/** HDR mastering-display metadata (red/green/blue/white-point primaries). */
export interface V11HdrMeta {
  red: { x: number; y: number };
  green: { x: number; y: number };
  blue: { x: number; y: number };
  whitePoint: { x: number; y: number };
  luminanceMin: number;
  luminanceMax: number;
  maxFullFrameLuminance?: number;
  maxContentLightLevel?: number;
  bitsPerColor?: number;
}

export interface V11MediaColorConfigMsg {
  v: 1;
  type: "media.color.config";
  chromaSampling: V11ChromaSampling;
  /** 0 = 8-bit, 2 = 10-bit (depth transported as bit_depth-8, as in UU). */
  bitDepthMinus8: V11BitDepthMinus8;
  hdr: boolean;
  colorEncoding: V11ColorEncoding;
  fullRange: boolean;
  pixelFormat: V11PixelFormat;
  hdrMeta?: V11HdrMeta;
  codec?: string;
  width?: number;
  height?: number;
}

export const V11_BITRATE_TIERS = ["low", "balanced", "high", "ultra", "custom"] as const;
export type V11BitrateTier = (typeof V11_BITRATE_TIERS)[number];

export interface V11MediaBitrateSetMsg {
  v: 1;
  type: "media.bitrate.set";
  minBps: number;
  startBps: number;
  maxBps: number;
  maxProbeBps: number;
  tier: V11BitrateTier;
}

export const V11_QUIRK_ACTIONS = [
  "none",
  "disable_codec",
  "force_420",
  "force_8bit",
  "force_software",
  "skip_probe",
] as const;
export type V11QuirkAction = (typeof V11_QUIRK_ACTIONS)[number];

export interface V11QuirkEntry {
  id: string;
  action: V11QuirkAction;
  details?: string;
}

export interface V11MediaQuirksReportMsg {
  v: 1;
  type: "media.quirks.report";
  encoder: string;
  quirkId: string;
  action: V11QuirkAction;
  codec?: string;
  vendor?: string;
  details?: string;
  matched?: boolean;
  gpuFingerprint?: string;
  adapterId?: number;
  quirks?: V11QuirkEntry[];
}

export interface V11StageStats {
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  p99Ms: number;
}

export const V11_TRANSPORTS = ["p2p_direct", "p2p_stun", "turn_relay", "ws_relay", "webrtc_dc", "quic_dc"] as const;
export type V11Transport = (typeof V11_TRANSPORTS)[number];

export interface V11FecStats {
  recovered: number;
  lost: number;
  recoveredPct?: number;
  lostPct?: number;
}

export interface V11MediaQosStatsMsg {
  v: 1;
  type: "media.qos.stats";
  stages: {
    capture: V11StageStats;
    encode: V11StageStats;
    pacer: V11StageStats;
    network: V11StageStats;
    decode: V11StageStats;
    render: V11StageStats;
  };
  total?: V11StageStats;
  fps: {
    capture: number;
    encode: number;
    recv: number;
    render: number;
  };
  fec: V11FecStats;
  transport: V11Transport;
  timestamp?: number;
  bitrateBps?: number;
  lossPct?: number;
  jitterMs?: number;
  rttMs?: number;
}

// ---------------------------------------------------------------------------
// 2. Display / Privacy / WOL / Healthd
// ---------------------------------------------------------------------------

export const V11_DISPLAY_MODES = ["single", "multi", "super_screen", "popout"] as const;
export type V11DisplayMode = (typeof V11_DISPLAY_MODES)[number];

export interface V11ScreenInfo {
  id: string;
  width: number;
  height: number;
  x?: number;
  y?: number;
  primary?: boolean;
  scaleFactor?: number;
}

export interface V11DisplayTopologyApplyMsg {
  v: 1;
  type: "display.topology.apply";
  mode: V11DisplayMode;
  chooseType?: string;
  activeScreenId?: string;
  /** Non-null when a single-window (RemoteApp) capture is active. */
  windowCaptureId?: string | null;
  screens?: V11ScreenInfo[];
}

export interface V11DisplayVirtualCreateMsg {
  v: 1;
  type: "display.virtual.create";
  width: number;
  height: number;
  refreshRate?: number;
  virtualId?: string;
  screenId?: string;
  edidPreset?: string;
}

export interface V11DisplayVirtualRemoveMsg {
  v: 1;
  type: "display.virtual.remove";
  screenId: string;
  virtualId?: string;
}

export const V11_PRIVACY_CURTAIN_MODES = ["off", "normal", "enhanced"] as const;
export type V11PrivacyCurtainMode = (typeof V11_PRIVACY_CURTAIN_MODES)[number];

export interface V11PrivacyCurtainSetMsg {
  v: 1;
  type: "privacy.curtain.set";
  mode: V11PrivacyCurtainMode;
}

export interface V11PrivacyCurtainStateMsg {
  v: 1;
  type: "privacy.curtain.state";
  mode: V11PrivacyCurtainMode;
  active: boolean;
  restored?: boolean;
  reason?: string;
}

export const V11_POWER_ACTIONS = ["REBOOT", "LOCK", "SHUTDOWN", "SLEEP", "AUTO_UNLOCK", "CAD_SAS"] as const;
export type V11PowerAction = (typeof V11_POWER_ACTIONS)[number];

export interface V11HostPowerActionMsg {
  v: 1;
  type: "host.power.action";
  action: V11PowerAction;
  confirm?: boolean;
}

export interface V11HostWolSendMsg {
  v: 1;
  type: "host.wol.send";
  mac: string;
  broadcast?: string;
  port?: number;
}

export const V11_HEALTHD_STATUSES = ["healthy", "degraded", "restarting", "crashed", "unknown"] as const;
export type V11HealthdStatus = (typeof V11_HEALTHD_STATUSES)[number];

export interface V11HealthdStatusMsg {
  v: 1;
  type: "healthd.status";
  status: V11HealthdStatus;
  supervised?: string[];
  restarts?: number;
  uptimeSec?: number;
  lastCrashReason?: string;
  /** True when healthd restored privacy/display state after a host crash. */
  privacyRestored?: boolean;
}

// ---------------------------------------------------------------------------
// 3. Input / Pen / Macro / Touch / Keymap
// ---------------------------------------------------------------------------

export const V11_FPS_LOCK_CURVES = ["linear", "exponential", "sqrt", "smoothstep"] as const;
export type V11FpsLockCurve = (typeof V11_FPS_LOCK_CURVES)[number];

export interface V11InputFpsLockSetMsg {
  v: 1;
  type: "input.fps_lock.set";
  enabled: boolean;
  sensitivity: number;
  curve: V11FpsLockCurve;
  aggregation: boolean;
}

export interface V11InputHotkeysConfigMsg {
  v: 1;
  type: "input.hotkeys.config";
  sendSystemShortcuts: boolean;
  localExceptions: string[];
  unlockCombo: string;
}

export interface V11InputKbdHeartbeatMsg {
  v: 1;
  type: "input.kbd.heartbeat";
  seq?: number;
  keysDown?: string[];
  timestamp?: number;
}

export interface V11PenButtons {
  tip: boolean;
  barrel: boolean;
  eraser: boolean;
}

export interface V11InputPenMsg {
  v: 1;
  type: "input.pen";
  pressure: number;
  pressure8192?: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  buttons?: V11PenButtons | number;
  hover?: boolean;
  x: number;
  y: number;
}

export interface V11MacroStep {
  action?: "down" | "up" | "press" | "text" | "delay" | "move" | "click";
  key?: string;
  vk?: number;
  text?: string;
  delayMs?: number;
  x?: number;
  y?: number;
  button?: number;
}

export interface V11InputMacroRunMsg {
  v: 1;
  type: "input.macro.run";
  id: string;
  steps: V11MacroStep[];
  name?: string;
}

export interface V11TouchPoint {
  id: number;
  x: number;
  y: number;
  pressure?: number;
  radius?: number;
  phase?: "down" | "move" | "up" | "cancel";
  tiltX?: number;
  tiltY?: number;
}

export interface V11InputMultitouchMsg {
  v: 1;
  type: "input.multitouch";
  points: V11TouchPoint[];
}

export interface V11KeymapVkplanSyncMsg {
  v: 1;
  type: "keymap.vkplan.sync";
  vkPlan: Record<string, unknown>;
  /** Alias accepted for producers that call the payload `plan`. */
  plan?: Record<string, unknown>;
  planId?: string;
  revision?: number;
  action?: "push" | "pull" | "sync";
}

// ---------------------------------------------------------------------------
// 4. Rich Clipboard & Parallel Transfer
// ---------------------------------------------------------------------------

export type V11ClipFormat =
  | string
  | { mime: string; size?: number; sha256?: string };

export interface V11ClipFormatListMsg {
  v: 1;
  type: "clip.format_list";
  formats: V11ClipFormat[];
  transferId?: string;
  seq?: number;
}

export interface V11ClipAskMsg {
  v: 1;
  type: "clip.ask";
  transferId: string;
  mime?: string;
  sizeBytes?: number;
  reason?: string;
}

export interface V11ClipConfirmMsg {
  v: 1;
  type: "clip.confirm";
  transferId: string;
  accepted: boolean;
}

export interface V11ClipBlockMsg {
  v: 1;
  type: "clip.block";
  transferId: string;
  index: number;
  totalIndexes?: number;
  mime: string;
  dataB64: string;
  sha256?: string;
}

export interface V11ClipTextChangeMsg {
  v: 1;
  type: "clip.text_change";
  text: string;
  sha256?: string;
  seq?: number;
}

export interface V11OleFileEntry {
  name: string;
  size: number;
  mime?: string;
  sha256?: string;
}

export interface V11FileOleDropMsg {
  v: 1;
  type: "file.ole_drop";
  transferId: string;
  files: V11OleFileEntry[];
  x: number;
  y: number;
  screenId?: string;
}

export interface V11FileParallelInitMsg {
  v: 1;
  type: "file.parallel.init";
  transferId: string;
  fileName: string;
  sizeBytes: number;
  chunkSize: number;
  parallelism?: number;
  chunkCount?: number;
  mime?: string;
  sha256?: string;
}

export interface V11FileParallelChunkMsg {
  v: 1;
  type: "file.parallel.chunk";
  transferId: string;
  index: number;
  offset: number;
  dataB64: string;
  sha256?: string;
  isLast?: boolean;
}

export interface V11FileParallelAckMsg {
  v: 1;
  type: "file.parallel.ack";
  transferId: string;
  index: number;
  receivedBytes?: number;
  ok?: boolean;
}

export interface V11FileParallelResumeMsg {
  v: 1;
  type: "file.parallel.resume";
  transferId: string;
  receivedIndexes?: number[];
  receivedBytes?: number;
  nextIndex?: number;
}

// ---------------------------------------------------------------------------
// 5. Audio DSP & Routing
// ---------------------------------------------------------------------------

export interface V11AudioPrivacyMuteSetMsg {
  v: 1;
  type: "audio.privacy_mute.set";
  muteHostSpeakers: boolean;
}

export const V11_AUDIO_DSP_PROFILES = ["voice", "music", "gaming", "low_latency", "off"] as const;
export type V11AudioDspProfile = (typeof V11_AUDIO_DSP_PROFILES)[number];

export interface V11AudioDspConfigMsg {
  v: 1;
  type: "audio.dsp.config";
  hpf: boolean | number;
  ans: boolean;
  agc2: boolean;
  aec: boolean;
  vad: boolean;
  dtx: boolean;
  fec: boolean;
  profile: V11AudioDspProfile;
}

export const V11_AUDIO_ROUTE_SCENES = ["default", "privacy", "meeting", "gaming"] as const;
export type V11AudioRouteScene = (typeof V11_AUDIO_ROUTE_SCENES)[number];

export interface V11AudioRouteSetMsg {
  v: 1;
  type: "audio.route.set";
  playbackDeviceId?: string;
  captureDeviceId?: string;
  scene?: V11AudioRouteScene;
  muteHostSpeakers?: boolean;
}

// ---------------------------------------------------------------------------
// 6. Multi-Monitor / Window Capture (session.*)
// ---------------------------------------------------------------------------

export interface V11WindowInfo {
  id: string;
  title: string;
  appName?: string;
  pid?: number;
  bounds?: { x: number; y: number; width: number; height: number };
  screenId?: string;
  minimized?: boolean;
}

export interface V11SessionWindowListMsg {
  v: 1;
  type: "session.window.list";
  requestId?: string;
}

export interface V11SessionWindowListResMsg {
  v: 1;
  type: "session.window.list.res";
  windows: V11WindowInfo[];
  requestId?: string;
}

export interface V11SessionWindowCaptureMsg {
  v: 1;
  type: "session.window.capture";
  windowId: string;
  mode?: "window" | "screen";
  activeScreenId?: string;
}

// ---------------------------------------------------------------------------
// Union, message-type registry, family groupings
// ---------------------------------------------------------------------------

export type V11ControlMessage =
  | V11MediaColorConfigMsg
  | V11MediaBitrateSetMsg
  | V11MediaQuirksReportMsg
  | V11MediaQosStatsMsg
  | V11DisplayTopologyApplyMsg
  | V11DisplayVirtualCreateMsg
  | V11DisplayVirtualRemoveMsg
  | V11PrivacyCurtainSetMsg
  | V11PrivacyCurtainStateMsg
  | V11HostPowerActionMsg
  | V11HostWolSendMsg
  | V11HealthdStatusMsg
  | V11InputFpsLockSetMsg
  | V11InputHotkeysConfigMsg
  | V11InputKbdHeartbeatMsg
  | V11InputPenMsg
  | V11InputMacroRunMsg
  | V11InputMultitouchMsg
  | V11KeymapVkplanSyncMsg
  | V11ClipFormatListMsg
  | V11ClipAskMsg
  | V11ClipConfirmMsg
  | V11ClipBlockMsg
  | V11ClipTextChangeMsg
  | V11FileOleDropMsg
  | V11FileParallelInitMsg
  | V11FileParallelChunkMsg
  | V11FileParallelAckMsg
  | V11FileParallelResumeMsg
  | V11AudioPrivacyMuteSetMsg
  | V11AudioDspConfigMsg
  | V11AudioRouteSetMsg
  | V11SessionWindowListMsg
  | V11SessionWindowListResMsg
  | V11SessionWindowCaptureMsg;

export const V11_MEDIA_MESSAGE_TYPES = [
  "media.color.config",
  "media.bitrate.set",
  "media.quirks.report",
  "media.qos.stats",
] as const;

export const V11_DISPLAY_MESSAGE_TYPES = [
  "display.topology.apply",
  "display.virtual.create",
  "display.virtual.remove",
  "privacy.curtain.set",
  "privacy.curtain.state",
  "host.power.action",
  "host.wol.send",
  "healthd.status",
] as const;

export const V11_INPUT_MESSAGE_TYPES = [
  "input.fps_lock.set",
  "input.hotkeys.config",
  "input.kbd.heartbeat",
  "input.pen",
  "input.macro.run",
  "input.multitouch",
  "keymap.vkplan.sync",
] as const;

export const V11_CLIPBOARD_MESSAGE_TYPES = [
  "clip.format_list",
  "clip.ask",
  "clip.confirm",
  "clip.block",
  "clip.text_change",
  "file.ole_drop",
  "file.parallel.init",
  "file.parallel.chunk",
  "file.parallel.ack",
  "file.parallel.resume",
] as const;

export const V11_AUDIO_MESSAGE_TYPES = [
  "audio.privacy_mute.set",
  "audio.dsp.config",
  "audio.route.set",
] as const;

export const V11_SESSION_MESSAGE_TYPES = [
  "session.window.list",
  "session.window.list.res",
  "session.window.capture",
] as const;

export const V11_MESSAGE_TYPES = [
  ...V11_MEDIA_MESSAGE_TYPES,
  ...V11_DISPLAY_MESSAGE_TYPES,
  ...V11_INPUT_MESSAGE_TYPES,
  ...V11_CLIPBOARD_MESSAGE_TYPES,
  ...V11_AUDIO_MESSAGE_TYPES,
  ...V11_SESSION_MESSAGE_TYPES,
] as const;

export type V11MessageType = (typeof V11_MESSAGE_TYPES)[number];

const V11_TYPE_SET: ReadonlySet<string> = new Set(V11_MESSAGE_TYPES);
const V11_MEDIA_SET: ReadonlySet<string> = new Set(V11_MEDIA_MESSAGE_TYPES);
const V11_DISPLAY_SET: ReadonlySet<string> = new Set(V11_DISPLAY_MESSAGE_TYPES);
const V11_INPUT_SET: ReadonlySet<string> = new Set(V11_INPUT_MESSAGE_TYPES);
const V11_CLIPBOARD_SET: ReadonlySet<string> = new Set(V11_CLIPBOARD_MESSAGE_TYPES);
const V11_AUDIO_SET: ReadonlySet<string> = new Set(V11_AUDIO_MESSAGE_TYPES);
const V11_SESSION_SET: ReadonlySet<string> = new Set(V11_SESSION_MESSAGE_TYPES);

/** Fast membership check for whether a control-plane message type is a v11 extension. */
export function isV11MessageType(type: unknown): type is V11MessageType {
  return typeof type === "string" && V11_TYPE_SET.has(type);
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

function optIntInRange(v: unknown, min: number, max: number): boolean {
  return v === undefined || isIntInRange(v, min, max);
}

function isStringInSet(v: unknown, set: ReadonlySet<string>): boolean {
  return isString(v) && set.has(v);
}

const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
const MAX_MS = 1_000_000;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const MAC_RE = /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/;

function optSha256(v: unknown): boolean {
  return v === undefined || (isString(v) && SHA256_RE.test(v));
}

const CHROMA_SET: ReadonlySet<string> = new Set(V11_CHROMA_SAMPLINGS);
const BIT_DEPTH_SET: ReadonlySet<number> = new Set(V11_BIT_DEPTH_MINUS8);
const COLOR_ENCODING_SET: ReadonlySet<string> = new Set(V11_COLOR_ENCODINGS);
const PIXEL_FORMAT_SET: ReadonlySet<string> = new Set(V11_PIXEL_FORMATS);
const BITRATE_TIER_SET: ReadonlySet<string> = new Set(V11_BITRATE_TIERS);
const QUIRK_ACTION_SET: ReadonlySet<string> = new Set(V11_QUIRK_ACTIONS);
const TRANSPORT_SET: ReadonlySet<string> = new Set(V11_TRANSPORTS);
const DISPLAY_MODE_SET: ReadonlySet<string> = new Set(V11_DISPLAY_MODES);
const PRIVACY_MODE_SET: ReadonlySet<string> = new Set(V11_PRIVACY_CURTAIN_MODES);
const POWER_ACTION_SET: ReadonlySet<string> = new Set(V11_POWER_ACTIONS);
const HEALTHD_STATUS_SET: ReadonlySet<string> = new Set(V11_HEALTHD_STATUSES);
const FPS_CURVE_SET: ReadonlySet<string> = new Set(V11_FPS_LOCK_CURVES);
const DSP_PROFILE_SET: ReadonlySet<string> = new Set(V11_AUDIO_DSP_PROFILES);
const ROUTE_SCENE_SET: ReadonlySet<string> = new Set(V11_AUDIO_ROUTE_SCENES);

function isXy(v: unknown): boolean {
  return isPlainObject(v) && isFiniteNumber(v.x) && isFiniteNumber(v.y);
}

function isHdrMeta(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isXy(v.red) || !isXy(v.green) || !isXy(v.blue) || !isXy(v.whitePoint)) return false;
  if (!isFiniteNumber(v.luminanceMin) || !isFiniteNumber(v.luminanceMax)) return false;
  if (!optFiniteNonNegative(v.maxFullFrameLuminance)) return false;
  if (!optFiniteNonNegative(v.maxContentLightLevel)) return false;
  if (!optIntInRange(v.bitsPerColor, 0, 32)) return false;
  return true;
}

function isStageStats(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isNumInRange(v.avgMs, 0, MAX_MS)) return false;
  if (!isNumInRange(v.p50Ms, 0, MAX_MS)) return false;
  if (!isNumInRange(v.p90Ms, 0, MAX_MS)) return false;
  if (!isNumInRange(v.p99Ms, 0, MAX_MS)) return false;
  return (v.p50Ms as number) <= (v.p90Ms as number) && (v.p90Ms as number) <= (v.p99Ms as number);
}

function isScreenInfo(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isNonEmptyString(v.id)) return false;
  if (!isIntInRange(v.width, 1, 65536) || !isIntInRange(v.height, 1, 65536)) return false;
  if (v.x !== undefined && !isFiniteNumber(v.x)) return false;
  if (v.y !== undefined && !isFiniteNumber(v.y)) return false;
  if (!optBool(v.primary)) return false;
  if (v.scaleFactor !== undefined && !isNumInRange(v.scaleFactor, 0.1, 10)) return false;
  return true;
}

function isPenButtons(v: unknown): boolean {
  if (typeof v === "number") return isIntInRange(v, 0, 7);
  if (!isPlainObject(v)) return false;
  return typeof v.tip === "boolean" && typeof v.barrel === "boolean" && typeof v.eraser === "boolean";
}

function isMacroStep(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (v.action !== undefined && !isStringInSet(v.action, new Set(["down", "up", "press", "text", "delay", "move", "click"]))) return false;
  if (!optString(v.key) || !optString(v.text)) return false;
  if (!optIntInRange(v.vk, 0, 65535)) return false;
  if (!optIntInRange(v.delayMs, 0, 600000)) return false;
  if (v.x !== undefined && !isFiniteNumber(v.x)) return false;
  if (v.y !== undefined && !isFiniteNumber(v.y)) return false;
  if (!optIntInRange(v.button, 0, 100)) return false;
  return true;
}

function isTouchPoint(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isIntInRange(v.id, 0, MAX_SAFE_INT)) return false;
  if (!isNumInRange(v.x, 0, 1)) return false;
  if (!isNumInRange(v.y, 0, 1)) return false;
  if (v.pressure !== undefined && !isNumInRange(v.pressure, 0, 1)) return false;
  if (v.radius !== undefined && !isNumInRange(v.radius, 0, 1)) return false;
  if (v.phase !== undefined && !isStringInSet(v.phase, new Set(["down", "move", "up", "cancel"]))) return false;
  if (v.tiltX !== undefined && !isNumInRange(v.tiltX, -180, 180)) return false;
  if (v.tiltY !== undefined && !isNumInRange(v.tiltY, -180, 180)) return false;
  return true;
}

function isClipFormat(v: unknown): boolean {
  if (isNonEmptyString(v)) return v.length <= 256;
  if (!isPlainObject(v)) return false;
  if (!isNonEmptyString(v.mime) || (v.mime as string).length > 256) return false;
  if (!optIntInRange(v.size, 0, MAX_SAFE_INT)) return false;
  if (!optSha256(v.sha256)) return false;
  return true;
}

function isOleFileEntry(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isNonEmptyString(v.name)) return false;
  if (!isIntInRange(v.size, 0, MAX_SAFE_INT)) return false;
  if (!optNonEmptyString(v.mime) || !optSha256(v.sha256)) return false;
  return true;
}

function isWindowInfo(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isNonEmptyString(v.id) || !isString(v.title)) return false;
  if (!optString(v.appName) || !optNonEmptyString(v.screenId)) return false;
  if (!optIntInRange(v.pid, 0, MAX_SAFE_INT)) return false;
  if (!optBool(v.minimized)) return false;
  if (v.bounds !== undefined) {
    if (!isPlainObject(v.bounds)) return false;
    if (!isFiniteNumber(v.bounds.x) || !isFiniteNumber(v.bounds.y)) return false;
    if (!isIntInRange(v.bounds.width, 0, 65536) || !isIntInRange(v.bounds.height, 0, 65536)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — media
// ---------------------------------------------------------------------------

export function isV11MediaColorConfigMsg(v: unknown): v is V11MediaColorConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.color.config") return false;
  if (!isStringInSet(v.chromaSampling, CHROMA_SET)) return false;
  if (!BIT_DEPTH_SET.has(v.bitDepthMinus8 as number)) return false;
  if (typeof v.hdr !== "boolean" || typeof v.fullRange !== "boolean") return false;
  if (!isStringInSet(v.colorEncoding, COLOR_ENCODING_SET)) return false;
  if (!isStringInSet(v.pixelFormat, PIXEL_FORMAT_SET)) return false;
  if (v.hdrMeta !== undefined && !isHdrMeta(v.hdrMeta)) return false;
  if (!optNonEmptyString(v.codec)) return false;
  if (!optIntInRange(v.width, 1, 65536) || !optIntInRange(v.height, 1, 65536)) return false;
  return true;
}

export function isV11MediaBitrateSetMsg(v: unknown): v is V11MediaBitrateSetMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.bitrate.set") return false;
  if (!isIntInRange(v.minBps, 1, MAX_SAFE_INT)) return false;
  if (!isIntInRange(v.startBps, 1, MAX_SAFE_INT)) return false;
  if (!isIntInRange(v.maxBps, 1, MAX_SAFE_INT)) return false;
  if (!isIntInRange(v.maxProbeBps, 1, MAX_SAFE_INT)) return false;
  if (!isStringInSet(v.tier, BITRATE_TIER_SET)) return false;
  return (
    (v.minBps as number) <= (v.startBps as number) &&
    (v.startBps as number) <= (v.maxBps as number) &&
    (v.maxBps as number) <= (v.maxProbeBps as number)
  );
}

export function isV11MediaQuirksReportMsg(v: unknown): v is V11MediaQuirksReportMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.quirks.report") return false;
  if (!isNonEmptyString(v.encoder) || !isNonEmptyString(v.quirkId)) return false;
  if (!isStringInSet(v.action, QUIRK_ACTION_SET)) return false;
  if (!optNonEmptyString(v.codec) || !optNonEmptyString(v.vendor)) return false;
  if (!optString(v.details) || !optBool(v.matched)) return false;
  if (!optNonEmptyString(v.gpuFingerprint)) return false;
  if (!optIntInRange(v.adapterId, 0, 100000)) return false;
  if (v.quirks !== undefined) {
    if (!Array.isArray(v.quirks) || v.quirks.length > 256) return false;
    for (const q of v.quirks) {
      if (!isPlainObject(q) || !isNonEmptyString(q.id)) return false;
      if (!isStringInSet(q.action, QUIRK_ACTION_SET)) return false;
      if (!optString(q.details)) return false;
    }
  }
  return true;
}

export function isV11MediaQosStatsMsg(v: unknown): v is V11MediaQosStatsMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.qos.stats") return false;
  if (!isPlainObject(v.stages)) return false;
  for (const stage of ["capture", "encode", "pacer", "network", "decode", "render"] as const) {
    if (!isStageStats(v.stages[stage])) return false;
  }
  if (v.total !== undefined && !isStageStats(v.total)) return false;
  if (!isPlainObject(v.fps)) return false;
  for (const k of ["capture", "encode", "recv", "render"] as const) {
    if (!isNumInRange(v.fps[k], 0, 10000)) return false;
  }
  if (!isPlainObject(v.fec)) return false;
  if (!isIntInRange(v.fec.recovered, 0, MAX_SAFE_INT)) return false;
  if (!isIntInRange(v.fec.lost, 0, MAX_SAFE_INT)) return false;
  if (v.fec.recoveredPct !== undefined && !isNumInRange(v.fec.recoveredPct, 0, 100)) return false;
  if (v.fec.lostPct !== undefined && !isNumInRange(v.fec.lostPct, 0, 100)) return false;
  if (!isStringInSet(v.transport, TRANSPORT_SET)) return false;
  if (v.timestamp !== undefined && !optFiniteNonNegative(v.timestamp)) return false;
  if (!optIntInRange(v.bitrateBps, 0, MAX_SAFE_INT)) return false;
  if (v.lossPct !== undefined && !isNumInRange(v.lossPct, 0, 100)) return false;
  if (!optFiniteNonNegative(v.jitterMs) || !optFiniteNonNegative(v.rttMs)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — display / privacy / power / wol / healthd
// ---------------------------------------------------------------------------

export function isV11DisplayTopologyApplyMsg(v: unknown): v is V11DisplayTopologyApplyMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "display.topology.apply") return false;
  if (!isStringInSet(v.mode, DISPLAY_MODE_SET)) return false;
  if (!optNonEmptyString(v.chooseType) || !optNonEmptyString(v.activeScreenId)) return false;
  if (v.windowCaptureId !== undefined && v.windowCaptureId !== null && !isNonEmptyString(v.windowCaptureId)) return false;
  if (v.screens !== undefined) {
    if (!Array.isArray(v.screens) || v.screens.length > 64) return false;
    for (const s of v.screens) if (!isScreenInfo(s)) return false;
  }
  return true;
}

export function isV11DisplayVirtualCreateMsg(v: unknown): v is V11DisplayVirtualCreateMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "display.virtual.create") return false;
  if (!isIntInRange(v.width, 1, 65536) || !isIntInRange(v.height, 1, 65536)) return false;
  if (v.refreshRate !== undefined && !isNumInRange(v.refreshRate, 1, 1000)) return false;
  if (!optNonEmptyString(v.virtualId) || !optNonEmptyString(v.screenId) || !optNonEmptyString(v.edidPreset)) return false;
  return true;
}

export function isV11DisplayVirtualRemoveMsg(v: unknown): v is V11DisplayVirtualRemoveMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "display.virtual.remove") return false;
  if (!isNonEmptyString(v.screenId)) return false;
  if (!optNonEmptyString(v.virtualId)) return false;
  return true;
}

export function isV11PrivacyCurtainSetMsg(v: unknown): v is V11PrivacyCurtainSetMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "privacy.curtain.set") return false;
  return isStringInSet(v.mode, PRIVACY_MODE_SET);
}

export function isV11PrivacyCurtainStateMsg(v: unknown): v is V11PrivacyCurtainStateMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "privacy.curtain.state") return false;
  if (!isStringInSet(v.mode, PRIVACY_MODE_SET)) return false;
  if (typeof v.active !== "boolean") return false;
  if (!optBool(v.restored) || !optString(v.reason)) return false;
  return true;
}

export function isV11HostPowerActionMsg(v: unknown): v is V11HostPowerActionMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "host.power.action") return false;
  if (!isStringInSet(v.action, POWER_ACTION_SET)) return false;
  if (!optBool(v.confirm)) return false;
  return true;
}

export function isV11HostWolSendMsg(v: unknown): v is V11HostWolSendMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "host.wol.send") return false;
  if (!isString(v.mac) || !MAC_RE.test(v.mac)) return false;
  if (!optNonEmptyString(v.broadcast)) return false;
  if (!optIntInRange(v.port, 0, 65535)) return false;
  return true;
}

export function isV11HealthdStatusMsg(v: unknown): v is V11HealthdStatusMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "healthd.status") return false;
  if (!isStringInSet(v.status, HEALTHD_STATUS_SET)) return false;
  if (v.supervised !== undefined) {
    if (!Array.isArray(v.supervised) || v.supervised.length > 64) return false;
    if (!v.supervised.every(isNonEmptyString)) return false;
  }
  if (!optIntInRange(v.restarts, 0, MAX_SAFE_INT)) return false;
  if (!optIntInRange(v.uptimeSec, 0, MAX_SAFE_INT)) return false;
  if (!optString(v.lastCrashReason) || !optBool(v.privacyRestored)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — input / pen / macro / touch / keymap
// ---------------------------------------------------------------------------

export function isV11InputFpsLockSetMsg(v: unknown): v is V11InputFpsLockSetMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "input.fps_lock.set") return false;
  if (typeof v.enabled !== "boolean" || typeof v.aggregation !== "boolean") return false;
  if (!isNumInRange(v.sensitivity, 0, 10000)) return false;
  if (!isStringInSet(v.curve, FPS_CURVE_SET)) return false;
  return true;
}

export function isV11InputHotkeysConfigMsg(v: unknown): v is V11InputHotkeysConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "input.hotkeys.config") return false;
  if (typeof v.sendSystemShortcuts !== "boolean") return false;
  if (!Array.isArray(v.localExceptions) || v.localExceptions.length > 128) return false;
  if (!v.localExceptions.every((s) => isString(s) && s.length <= 128)) return false;
  if (!isNonEmptyString(v.unlockCombo)) return false;
  return true;
}

export function isV11InputKbdHeartbeatMsg(v: unknown): v is V11InputKbdHeartbeatMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "input.kbd.heartbeat") return false;
  if (!optIntInRange(v.seq, 0, MAX_SAFE_INT)) return false;
  if (v.keysDown !== undefined) {
    if (!Array.isArray(v.keysDown) || v.keysDown.length > 32) return false;
    if (!v.keysDown.every(isString)) return false;
  }
  if (!optFiniteNonNegative(v.timestamp)) return false;
  return true;
}

export function isV11InputPenMsg(v: unknown): v is V11InputPenMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "input.pen") return false;
  if (!isNumInRange(v.pressure, 0, 1)) return false;
  if (!isNumInRange(v.x, 0, 1) || !isNumInRange(v.y, 0, 1)) return false;
  if (!optIntInRange(v.pressure8192, 0, 8192)) return false;
  if (v.tiltX !== undefined && !isNumInRange(v.tiltX, -90, 90)) return false;
  if (v.tiltY !== undefined && !isNumInRange(v.tiltY, -90, 90)) return false;
  if (v.twist !== undefined && !isNumInRange(v.twist, 0, 360)) return false;
  if (v.buttons !== undefined && !isPenButtons(v.buttons)) return false;
  if (!optBool(v.hover)) return false;
  return true;
}

export function isV11InputMacroRunMsg(v: unknown): v is V11InputMacroRunMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "input.macro.run") return false;
  if (!isNonEmptyString(v.id)) return false;
  if (!Array.isArray(v.steps) || v.steps.length > 1024) return false;
  for (const s of v.steps) if (!isMacroStep(s)) return false;
  if (!optString(v.name)) return false;
  return true;
}

export function isV11InputMultitouchMsg(v: unknown): v is V11InputMultitouchMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "input.multitouch") return false;
  if (!Array.isArray(v.points) || v.points.length > 16) return false;
  for (const p of v.points) if (!isTouchPoint(p)) return false;
  return true;
}

export function isV11KeymapVkplanSyncMsg(v: unknown): v is V11KeymapVkplanSyncMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "keymap.vkplan.sync") return false;
  const plan = isPlainObject(v.vkPlan) ? v.vkPlan : isPlainObject(v.plan) ? v.plan : null;
  if (plan === null) return false;
  if (!optNonEmptyString(v.planId)) return false;
  if (!optIntInRange(v.revision, 0, MAX_SAFE_INT)) return false;
  if (v.action !== undefined && !isStringInSet(v.action, new Set(["push", "pull", "sync"]))) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — clipboard & parallel transfer
// ---------------------------------------------------------------------------

export function isV11ClipFormatListMsg(v: unknown): v is V11ClipFormatListMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clip.format_list") return false;
  if (!Array.isArray(v.formats) || v.formats.length > 64) return false;
  for (const f of v.formats) if (!isClipFormat(f)) return false;
  if (!optNonEmptyString(v.transferId)) return false;
  if (!optIntInRange(v.seq, 0, MAX_SAFE_INT)) return false;
  return true;
}

export function isV11ClipAskMsg(v: unknown): v is V11ClipAskMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clip.ask") return false;
  if (!isNonEmptyString(v.transferId)) return false;
  if (!optNonEmptyString(v.mime) || !optString(v.reason)) return false;
  if (!optIntInRange(v.sizeBytes, 0, MAX_SAFE_INT)) return false;
  return true;
}

export function isV11ClipConfirmMsg(v: unknown): v is V11ClipConfirmMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clip.confirm") return false;
  if (!isNonEmptyString(v.transferId)) return false;
  return typeof v.accepted === "boolean";
}

export function isV11ClipBlockMsg(v: unknown): v is V11ClipBlockMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clip.block") return false;
  if (!isNonEmptyString(v.transferId) || !isNonEmptyString(v.mime)) return false;
  if (!isIntInRange(v.index, 0, MAX_SAFE_INT)) return false;
  if (!optIntInRange(v.totalIndexes, 1, MAX_SAFE_INT)) return false;
  if (!isString(v.dataB64)) return false;
  if (!optSha256(v.sha256)) return false;
  return true;
}

export function isV11ClipBlockConfirmMsg(v: unknown): boolean {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clip.block_confirm") return false;
  if (!isNonEmptyString(v.transferId) && !isNonEmptyString(v.blockKey)) return false;
  const idx = v.index !== undefined ? v.index : v.blockId;
  if (!isIntInRange(idx, 0, MAX_SAFE_INT)) return false;
  if (!optBool(v.ok) || !optBool(v.complete)) return false;
  return true;
}

export function isV11ClipTextChangeMsg(v: unknown): v is V11ClipTextChangeMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "clip.text_change") return false;
  if (!isString(v.text)) return false;
  if (!optSha256(v.sha256)) return false;
  if (!optIntInRange(v.seq, 0, MAX_SAFE_INT)) return false;
  return true;
}

export function isV11FileOleDropMsg(v: unknown): v is V11FileOleDropMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "file.ole_drop") return false;
  if (!isNonEmptyString(v.transferId)) return false;
  if (!Array.isArray(v.files) || v.files.length > 256) return false;
  for (const f of v.files) if (!isOleFileEntry(f)) return false;
  if (!isNumInRange(v.x, 0, 1) || !isNumInRange(v.y, 0, 1)) return false;
  if (!optNonEmptyString(v.screenId)) return false;
  return true;
}

export function isV11FileParallelInitMsg(v: unknown): v is V11FileParallelInitMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "file.parallel.init") return false;
  if (!isNonEmptyString(v.transferId) || !isNonEmptyString(v.fileName)) return false;
  if (!isIntInRange(v.sizeBytes, 0, MAX_SAFE_INT)) return false;
  if (!isIntInRange(v.chunkSize, 1, MAX_SAFE_INT)) return false;
  if (!optIntInRange(v.parallelism, 1, 16)) return false;
  if (!optIntInRange(v.chunkCount, 0, MAX_SAFE_INT)) return false;
  if (!optNonEmptyString(v.mime) || !optSha256(v.sha256)) return false;
  return true;
}

export function isV11FileParallelChunkMsg(v: unknown): v is V11FileParallelChunkMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "file.parallel.chunk") return false;
  if (!isNonEmptyString(v.transferId)) return false;
  if (!isIntInRange(v.index, 0, MAX_SAFE_INT)) return false;
  if (!isIntInRange(v.offset, 0, MAX_SAFE_INT)) return false;
  if (!isString(v.dataB64)) return false;
  if (!optSha256(v.sha256)) return false;
  if (!optBool(v.isLast)) return false;
  return true;
}

export function isV11FileParallelAckMsg(v: unknown): v is V11FileParallelAckMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "file.parallel.ack") return false;
  if (!isNonEmptyString(v.transferId)) return false;
  if (!isIntInRange(v.index, -1, MAX_SAFE_INT)) return false;
  if (!optIntInRange(v.receivedBytes, 0, MAX_SAFE_INT)) return false;
  if (!optBool(v.ok)) return false;
  return true;
}

export function isV11FileParallelResumeMsg(v: unknown): v is V11FileParallelResumeMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "file.parallel.resume") return false;
  if (!isNonEmptyString(v.transferId)) return false;
  if (v.receivedIndexes !== undefined) {
    if (!Array.isArray(v.receivedIndexes) || v.receivedIndexes.length > 1_000_000) return false;
    if (!v.receivedIndexes.every((n) => isIntInRange(n, 0, MAX_SAFE_INT))) return false;
  }
  if (!optIntInRange(v.receivedBytes, 0, MAX_SAFE_INT)) return false;
  if (!optIntInRange(v.nextIndex, 0, MAX_SAFE_INT)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — audio
// ---------------------------------------------------------------------------

export function isV11AudioPrivacyMuteSetMsg(v: unknown): v is V11AudioPrivacyMuteSetMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "audio.privacy_mute.set") return false;
  return typeof v.muteHostSpeakers === "boolean";
}

export function isV11AudioDspConfigMsg(v: unknown): v is V11AudioDspConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "audio.dsp.config") return false;
  if (!(typeof v.hpf === "boolean" || isNumInRange(v.hpf, 0, 10000))) return false;
  for (const k of ["ans", "agc2", "aec", "vad", "dtx", "fec"] as const) {
    if (typeof v[k] !== "boolean") return false;
  }
  return isStringInSet(v.profile, DSP_PROFILE_SET);
}

export function isV11AudioRouteSetMsg(v: unknown): v is V11AudioRouteSetMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "audio.route.set") return false;
  if (!optNonEmptyString(v.playbackDeviceId) || !optNonEmptyString(v.captureDeviceId)) return false;
  if (v.scene !== undefined && !isStringInSet(v.scene, ROUTE_SCENE_SET)) return false;
  if (!optBool(v.muteHostSpeakers)) return false;
  return v.playbackDeviceId !== undefined || v.captureDeviceId !== undefined || v.scene !== undefined;
}

// ---------------------------------------------------------------------------
// Runtime validators — session windows
// ---------------------------------------------------------------------------

export function isV11SessionWindowListMsg(v: unknown): v is V11SessionWindowListMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "session.window.list") return false;
  return optNonEmptyString(v.requestId);
}

export function isV11SessionWindowListResMsg(v: unknown): v is V11SessionWindowListResMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "session.window.list.res") return false;
  if (!Array.isArray(v.windows) || v.windows.length > 1024) return false;
  for (const w of v.windows) if (!isWindowInfo(w)) return false;
  return optNonEmptyString(v.requestId);
}

export function isV11SessionWindowCaptureMsg(v: unknown): v is V11SessionWindowCaptureMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "session.window.capture") return false;
  if (!isNonEmptyString(v.windowId)) return false;
  if (v.mode !== undefined && !isStringInSet(v.mode, new Set(["window", "screen"]))) return false;
  return optNonEmptyString(v.activeScreenId);
}

// ---------------------------------------------------------------------------
// Dispatch table + family guards + top-level validator
// ---------------------------------------------------------------------------

/** Per-type runtime validator dispatch table for all 35 v11 control-plane message types. */
export const V11_VALIDATORS: Readonly<Record<V11MessageType, (v: unknown) => boolean>> = {
  "media.color.config": isV11MediaColorConfigMsg,
  "media.bitrate.set": isV11MediaBitrateSetMsg,
  "media.quirks.report": isV11MediaQuirksReportMsg,
  "media.qos.stats": isV11MediaQosStatsMsg,
  "display.topology.apply": isV11DisplayTopologyApplyMsg,
  "display.virtual.create": isV11DisplayVirtualCreateMsg,
  "display.virtual.remove": isV11DisplayVirtualRemoveMsg,
  "privacy.curtain.set": isV11PrivacyCurtainSetMsg,
  "privacy.curtain.state": isV11PrivacyCurtainStateMsg,
  "host.power.action": isV11HostPowerActionMsg,
  "host.wol.send": isV11HostWolSendMsg,
  "healthd.status": isV11HealthdStatusMsg,
  "input.fps_lock.set": isV11InputFpsLockSetMsg,
  "input.hotkeys.config": isV11InputHotkeysConfigMsg,
  "input.kbd.heartbeat": isV11InputKbdHeartbeatMsg,
  "input.pen": isV11InputPenMsg,
  "input.macro.run": isV11InputMacroRunMsg,
  "input.multitouch": isV11InputMultitouchMsg,
  "keymap.vkplan.sync": isV11KeymapVkplanSyncMsg,
  "clip.format_list": isV11ClipFormatListMsg,
  "clip.ask": isV11ClipAskMsg,
  "clip.confirm": isV11ClipConfirmMsg,
  "clip.block": isV11ClipBlockMsg,
  "clip.text_change": isV11ClipTextChangeMsg,
  "file.ole_drop": isV11FileOleDropMsg,
  "file.parallel.init": isV11FileParallelInitMsg,
  "file.parallel.chunk": isV11FileParallelChunkMsg,
  "file.parallel.ack": isV11FileParallelAckMsg,
  "file.parallel.resume": isV11FileParallelResumeMsg,
  "audio.privacy_mute.set": isV11AudioPrivacyMuteSetMsg,
  "audio.dsp.config": isV11AudioDspConfigMsg,
  "audio.route.set": isV11AudioRouteSetMsg,
  "session.window.list": isV11SessionWindowListMsg,
  "session.window.list.res": isV11SessionWindowListResMsg,
  "session.window.capture": isV11SessionWindowCaptureMsg,
};

/** Validate any v11 control-plane message via V11_VALIDATORS. */
export function isV11ControlMessage(v: unknown): v is V11ControlMessage {
  if (!isPlainObject(v) || !isV11MessageType(v.type)) return false;
  return V11_VALIDATORS[v.type](v);
}

export type V11MediaMessage = Extract<V11ControlMessage, { type: (typeof V11_MEDIA_MESSAGE_TYPES)[number] }>;
export type V11DisplayMessage = Extract<V11ControlMessage, { type: (typeof V11_DISPLAY_MESSAGE_TYPES)[number] }>;
export type V11InputMessage = Extract<V11ControlMessage, { type: (typeof V11_INPUT_MESSAGE_TYPES)[number] }>;
export type V11ClipboardMessage = Extract<V11ControlMessage, { type: (typeof V11_CLIPBOARD_MESSAGE_TYPES)[number] }>;
export type V11AudioMessage = Extract<V11ControlMessage, { type: (typeof V11_AUDIO_MESSAGE_TYPES)[number] }>;
export type V11SessionMessage = Extract<V11ControlMessage, { type: (typeof V11_SESSION_MESSAGE_TYPES)[number] }>;

export function isV11MediaMessage(v: unknown): v is V11MediaMessage {
  return isV11ControlMessage(v) && V11_MEDIA_SET.has(v.type);
}

export function isV11DisplayMessage(v: unknown): v is V11DisplayMessage {
  return isV11ControlMessage(v) && V11_DISPLAY_SET.has(v.type);
}

export function isV11InputMessage(v: unknown): v is V11InputMessage {
  return isV11ControlMessage(v) && V11_INPUT_SET.has(v.type);
}

export function isV11ClipboardMessage(v: unknown): v is V11ClipboardMessage {
  return isV11ControlMessage(v) && V11_CLIPBOARD_SET.has(v.type);
}

export function isV11AudioMessage(v: unknown): v is V11AudioMessage {
  return isV11ControlMessage(v) && V11_AUDIO_SET.has(v.type);
}

export function isV11SessionMessage(v: unknown): v is V11SessionMessage {
  return isV11ControlMessage(v) && V11_SESSION_SET.has(v.type);
}
