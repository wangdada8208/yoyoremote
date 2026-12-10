/**
 * YoYoRemote Protocol (YRP) — v9 control-plane payloads.
 *
 * Additive-only over PROTOCOL_VERSION = 1 (flat JSON objects with `v: 1`),
 * extending v8 with:
 *
 *  - WebRTC P2P / ICE / STUN / TURN / Hot-Failover (`rtc.*`): ICE server
 *    config + ephemeral TURN credentials, SDP offer/answer with transport
 *    preference, trickle ICE candidates, connection state + selected pair,
 *    periodic transport stats, and make-before-break failover events
 *  - GPU HW Codecs, HDR & Glass-to-Glass Telemetry (`media.hw.*`,
 *    `media.pipeline.switch`, `media.hdr.config`, `media.datachannel.config`,
 *    `media.g2g.sample`): hardware encoder/decoder probing + reporting,
 *    pipeline codec/vendor/chroma/bit-depth switching, HDR transfer and
 *    color primaries, data-channel reliability config, and per-stage
 *    glass-to-glass latency samples
 *  - Native Tray, Service & OS Permissions (`host.*`): background service
 *    status, tray actions, driver/backend status, and OS permission report
 */

// ---------------------------------------------------------------------------
// 1. WebRTC P2P / ICE / STUN / TURN / Hot-Failover
// ---------------------------------------------------------------------------

export const V9_ICE_TRANSPORT_POLICIES = ["all", "relay"] as const;
export type V9IceTransportPolicy = (typeof V9_ICE_TRANSPORT_POLICIES)[number];

export const V9_NAT_TYPES = [
  "unknown",
  "open",
  "full_cone",
  "restricted_cone",
  "port_restricted",
  "symmetric",
] as const;
export type V9NatType = (typeof V9_NAT_TYPES)[number];

/** RTCIceServer shape (urls + optional long-term credential). */
export interface RtcIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface RtcIceConfigMsg {
  v: 1;
  type: "rtc.ice.config";
  iceServers: RtcIceServer[];
  iceTransportPolicy: V9IceTransportPolicy;
  natType: V9NatType;
  /** Credential TTL in seconds (1..604800). */
  ttlSec: number;
  /** Epoch ms when this ICE config was issued. */
  issuedAt: number;
}

export interface RtcTurnCredentialsMsg {
  v: 1;
  type: "rtc.turn.credentials";
  username: string;
  credential: string;
  urls: string[];
  /** Credential TTL in seconds (1..604800). */
  ttlSec: number;
  /** Epoch ms when the credential expires. */
  expiresAt: number;
  region: string;
}

export const V9_TRANSPORT_PREFS = ["webrtc_dc", "quic_dc", "ws_relay"] as const;
export type V9TransportPref = (typeof V9_TRANSPORT_PREFS)[number];

export interface RtcOfferMsg {
  v: 1;
  type: "rtc.offer";
  roomId: string;
  sdp: string;
  transportPref: V9TransportPref;
  /** Media/data streams may arrive out of order (unordered data channel). */
  mediaUnordered: boolean;
}

export interface RtcAnswerMsg {
  v: 1;
  type: "rtc.answer";
  roomId: string;
  sdp: string;
  acceptedTransport: V9TransportPref;
}

export const V9_CANDIDATE_TYPES = ["host", "srflx", "prflx", "relay"] as const;
export type V9CandidateType = (typeof V9_CANDIDATE_TYPES)[number];

export interface RtcCandidateMsg {
  v: 1;
  type: "rtc.candidate";
  roomId: string;
  /** ICE candidate string; "" signals end-of-candidates. */
  candidate: string;
  sdpMid: string;
  sdpMLineIndex: number;
  candidateType?: V9CandidateType;
}

export const V9_RTC_STATES = [
  "new",
  "gathering",
  "checking",
  "connected",
  "completed",
  "degraded",
  "relay_fallback",
  "disconnected",
  "failed",
] as const;
export type V9RtcState = (typeof V9_RTC_STATES)[number];

export const V9_ACTIVE_PATHS = ["p2p_direct", "p2p_stun", "turn_relay", "ws_relay"] as const;
export type V9ActivePath = (typeof V9_ACTIVE_PATHS)[number];

export interface RtcSelectedPair {
  localType: V9CandidateType;
  remoteType: V9CandidateType;
  /** Transport protocol of the selected pair (e.g. "udp", "tcp"). */
  protocol: string;
  rttMs: number;
}

export interface RtcStateMsg {
  v: 1;
  type: "rtc.state";
  roomId: string;
  state: V9RtcState;
  activePath: V9ActivePath;
  selectedPair?: RtcSelectedPair;
}

export interface RtcStatsMsg {
  v: 1;
  type: "rtc.stats";
  roomId: string;
  rttMs: number;
  jitterMs: number;
  /** Packet loss percentage (0..100). */
  lossPct: number;
  bitrateKbps: number;
  bytesSent: number;
  bytesReceived: number;
  packetsLost: number;
  candidateType: V9CandidateType;
  activePath: V9ActivePath;
  /** Epoch ms when the stats were sampled. */
  timestamp: number;
}

export const V9_FAILOVER_REASONS = [
  "ice_failed",
  "loss_spike",
  "rtt_spike",
  "manual",
  "standby_ready",
] as const;
export type V9FailoverReason = (typeof V9_FAILOVER_REASONS)[number];

export interface RtcFailoverMsg {
  v: 1;
  type: "rtc.failover";
  roomId: string;
  fromPath: V9ActivePath;
  toPath: V9ActivePath;
  reason: V9FailoverReason;
  /** Measured switchover time in ms. */
  switchoverMs: number;
  /** New path was established before the old path was dropped. */
  makeBeforeBreak: boolean;
}

// ---------------------------------------------------------------------------
// 2. GPU HW Codecs, HDR & Glass-to-Glass Telemetry
// ---------------------------------------------------------------------------

export interface MediaHwProbeMsg {
  v: 1;
  type: "media.hw.probe";
  roomId: string;
  /** Restrict probing to these encoder vendors (empty/absent = all). */
  vendors?: string[];
  includeDecoders?: boolean;
}

export interface MediaHwCodecEntry {
  vendor: string;
  codec: string;
  pixelFormats: string[];
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
  hwAccelerated: boolean;
  verified: boolean;
}

export interface MediaHwReportMsg {
  v: 1;
  type: "media.hw.report";
  roomId: string;
  platform: string;
  encoders: MediaHwCodecEntry[];
  decoders: MediaHwCodecEntry[];
  /** Epoch ms when the probe ran. */
  checkedAt: number;
}

export const V9_PIPELINE_CODECS = ["av1", "h265", "h264", "tile"] as const;
export type V9PipelineCodec = (typeof V9_PIPELINE_CODECS)[number];

export const V9_ENCODER_VENDORS = [
  "nvenc",
  "vaapi",
  "qsv",
  "amf",
  "videotoolbox",
  "software",
  "tile",
] as const;
export type V9EncoderVendor = (typeof V9_ENCODER_VENDORS)[number];

export const V9_CHROMAS = [420, 444] as const;
export type V9Chroma = (typeof V9_CHROMAS)[number];

export const V9_BIT_DEPTHS = [8, 10] as const;
export type V9BitDepth = (typeof V9_BIT_DEPTHS)[number];

export interface MediaPipelineSwitchMsg {
  v: 1;
  type: "media.pipeline.switch";
  roomId: string;
  codec: V9PipelineCodec;
  encoderVendor: V9EncoderVendor;
  chroma: V9Chroma;
  bitDepth: V9BitDepth;
  bitrateKbps: number;
  fps: number;
  keyframeIntervalSec?: number;
  zeroLatency?: boolean;
}

export const V9_HDR_TRANSFERS = ["sdr", "pq_hdr10", "hlg"] as const;
export type V9HdrTransfer = (typeof V9_HDR_TRANSFERS)[number];

export const V9_COLOR_PRIMARIES = ["bt709", "bt2020"] as const;
export type V9ColorPrimaries = (typeof V9_COLOR_PRIMARIES)[number];

export interface MediaHdrConfigMsg {
  v: 1;
  type: "media.hdr.config";
  roomId: string;
  enabled: boolean;
  transfer: V9HdrTransfer;
  colorPrimaries: V9ColorPrimaries;
  /** Content max light level in nits (optional). */
  maxCll?: number;
  /** Frame-average max fall in nits (optional). */
  maxFall?: number;
  /** Fall back to tonemapped SDR when HDR path is unavailable. */
  tonemapFallback?: boolean;
}

export interface MediaDataChannelConfigMsg {
  v: 1;
  type: "media.datachannel.config";
  roomId: string;
  /** Media channel delivers in-order (ordered data channel). */
  mediaOrdered: boolean;
  /** Max retransmits for the media channel (0 = unreliable). */
  maxRetransmits: number;
  fecInterleaveDepth?: number;
  /** Adaptive FEC redundancy (K) enabled. */
  adaptiveK?: boolean;
}

export interface MediaG2gSampleMsg {
  v: 1;
  type: "media.g2g.sample";
  roomId: string;
  seq: number;
  captureMs: number;
  encodeMs: number;
  packetizeMs: number;
  networkMs: number;
  dejitterMs: number;
  decodeMs: number;
  renderMs: number;
  e2eeMs: number;
  /** Total glass-to-glass latency in ms. */
  totalMs: number;
  /** Epoch ms when the sample was taken. */
  timestamp: number;
}

// ---------------------------------------------------------------------------
// 3. Native Tray, Service & OS Permissions
// ---------------------------------------------------------------------------

export const V9_SERVICE_MANAGERS = ["systemd", "launchd", "windows_scm", "standalone"] as const;
export type V9ServiceManager = (typeof V9_SERVICE_MANAGERS)[number];

export interface HostServiceStatusMsg {
  v: 1;
  type: "host.service.status";
  deviceId: string;
  installed: boolean;
  running: boolean;
  serviceManager: V9ServiceManager;
  autoStart: boolean;
  version: string;
  uptimeSec: number;
}

export const V9_TRAY_ACTIONS = [
  "show_main",
  "toggle_remote",
  "copy_assist_code",
  "lock_screen",
  "disconnect_all",
  "check_update",
  "restart_service",
  "quit",
] as const;
export type V9TrayAction = (typeof V9_TRAY_ACTIONS)[number];

export interface HostTrayActionMsg {
  v: 1;
  type: "host.tray.action";
  deviceId: string;
  action: V9TrayAction;
}

export interface HostDriverEntry {
  name: string;
  kind: string;
  available: boolean;
  version?: string;
  detail?: string;
}

export interface HostDriverStatusMsg {
  v: 1;
  type: "host.driver.status";
  deviceId: string;
  platform: string;
  captureBackend: string;
  inputBackend: string;
  audioBackend: string;
  displayBackend: string;
  drivers: HostDriverEntry[];
}

export const V9_PERMISSION_STATUSES = ["granted", "denied", "unknown", "not_required"] as const;
export type V9PermissionStatus = (typeof V9_PERMISSION_STATUSES)[number];

export interface HostPermissionsReportMsg {
  v: 1;
  type: "host.permissions.report";
  deviceId: string;
  platform: string;
  screenRecording: V9PermissionStatus;
  accessibility: V9PermissionStatus;
  microphone: V9PermissionStatus;
  inputDevice: V9PermissionStatus;
  /** Human-readable remediation steps for denied grants. */
  remediation?: string[];
}

// ---------------------------------------------------------------------------
// Discriminated union & type registry
// ---------------------------------------------------------------------------

export type V9ControlMessage =
  | RtcIceConfigMsg
  | RtcTurnCredentialsMsg
  | RtcOfferMsg
  | RtcAnswerMsg
  | RtcCandidateMsg
  | RtcStateMsg
  | RtcStatsMsg
  | RtcFailoverMsg
  | MediaHwProbeMsg
  | MediaHwReportMsg
  | MediaPipelineSwitchMsg
  | MediaHdrConfigMsg
  | MediaDataChannelConfigMsg
  | MediaG2gSampleMsg
  | HostServiceStatusMsg
  | HostTrayActionMsg
  | HostDriverStatusMsg
  | HostPermissionsReportMsg;

export const V9_MESSAGE_TYPES = [
  "rtc.ice.config",
  "rtc.turn.credentials",
  "rtc.offer",
  "rtc.answer",
  "rtc.candidate",
  "rtc.state",
  "rtc.stats",
  "rtc.failover",
  "media.hw.probe",
  "media.hw.report",
  "media.pipeline.switch",
  "media.hdr.config",
  "media.datachannel.config",
  "media.g2g.sample",
  "host.service.status",
  "host.tray.action",
  "host.driver.status",
  "host.permissions.report",
] as const;

export type V9MessageType = (typeof V9_MESSAGE_TYPES)[number];

const V9_TYPE_SET: ReadonlySet<string> = new Set(V9_MESSAGE_TYPES);

/** Fast membership check for whether a control-plane message type is a v9 extension. */
export function isV9MessageType(type: unknown): type is V9MessageType {
  return typeof type === "string" && V9_TYPE_SET.has(type);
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

const ICE_TRANSPORT_POLICY_SET: ReadonlySet<string> = new Set(V9_ICE_TRANSPORT_POLICIES);
const NAT_TYPE_SET: ReadonlySet<string> = new Set(V9_NAT_TYPES);
const TRANSPORT_PREF_SET: ReadonlySet<string> = new Set(V9_TRANSPORT_PREFS);
const CANDIDATE_TYPE_SET: ReadonlySet<string> = new Set(V9_CANDIDATE_TYPES);
const RTC_STATE_SET: ReadonlySet<string> = new Set(V9_RTC_STATES);
const ACTIVE_PATH_SET: ReadonlySet<string> = new Set(V9_ACTIVE_PATHS);
const FAILOVER_REASON_SET: ReadonlySet<string> = new Set(V9_FAILOVER_REASONS);
const PIPELINE_CODEC_SET: ReadonlySet<string> = new Set(V9_PIPELINE_CODECS);
const ENCODER_VENDOR_SET: ReadonlySet<string> = new Set(V9_ENCODER_VENDORS);
const CHROMA_SET: ReadonlySet<number> = new Set(V9_CHROMAS);
const BIT_DEPTH_SET: ReadonlySet<number> = new Set(V9_BIT_DEPTHS);
const HDR_TRANSFER_SET: ReadonlySet<string> = new Set(V9_HDR_TRANSFERS);
const COLOR_PRIMARIES_SET: ReadonlySet<string> = new Set(V9_COLOR_PRIMARIES);
const SERVICE_MANAGER_SET: ReadonlySet<string> = new Set(V9_SERVICE_MANAGERS);
const TRAY_ACTION_SET: ReadonlySet<string> = new Set(V9_TRAY_ACTIONS);
const PERMISSION_STATUS_SET: ReadonlySet<string> = new Set(V9_PERMISSION_STATUSES);

const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

function isStringInSet(v: unknown, set: ReadonlySet<string>): boolean {
  return isString(v) && set.has(v);
}

function isNonEmptyStringArray(v: unknown, maxLen: number, maxItemLen = 4096): boolean {
  return (
    Array.isArray(v) &&
    v.length >= 1 &&
    v.length <= maxLen &&
    v.every((s) => isNonEmptyString(s) && s.length <= maxItemLen)
  );
}

function isIceServer(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isNonEmptyStringArray(v.urls, 16, 2048)) return false;
  if (!optNonEmptyString(v.username) || !optNonEmptyString(v.credential)) return false;
  return true;
}

function isSelectedPair(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isStringInSet(v.localType, CANDIDATE_TYPE_SET)) return false;
  if (!isStringInSet(v.remoteType, CANDIDATE_TYPE_SET)) return false;
  if (!isNonEmptyString(v.protocol) || (v.protocol as string).length > 32) return false;
  if (!isNumInRange(v.rttMs, 0, 1_000_000)) return false;
  return true;
}

function isHwCodecEntry(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isNonEmptyString(v.vendor) || !isNonEmptyString(v.codec)) return false;
  if (!Array.isArray(v.pixelFormats) || v.pixelFormats.length > 32) return false;
  if (!v.pixelFormats.every(isNonEmptyString)) return false;
  if (!isIntInRange(v.maxWidth, 1, 16384) || !isIntInRange(v.maxHeight, 1, 16384)) return false;
  if (!isNumInRange(v.maxFps, 0, 1000)) return false;
  if (typeof v.hwAccelerated !== "boolean" || typeof v.verified !== "boolean") return false;
  return true;
}

function isDriverEntry(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (!isNonEmptyString(v.name) || !isNonEmptyString(v.kind)) return false;
  if (typeof v.available !== "boolean") return false;
  if (!optString(v.version) || !optString(v.detail)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 1. WebRTC P2P / ICE / STUN / TURN / Hot-Failover
// ---------------------------------------------------------------------------

export function isRtcIceConfigMsg(v: unknown): v is RtcIceConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "rtc.ice.config") return false;
  if (!Array.isArray(v.iceServers) || v.iceServers.length > 64) return false;
  for (const s of v.iceServers) if (!isIceServer(s)) return false;
  if (!isStringInSet(v.iceTransportPolicy, ICE_TRANSPORT_POLICY_SET)) return false;
  if (!isStringInSet(v.natType, NAT_TYPE_SET)) return false;
  if (!isIntInRange(v.ttlSec, 1, 604_800)) return false;
  if (!isFiniteNumber(v.issuedAt) || v.issuedAt < 0) return false;
  return true;
}

export function isRtcTurnCredentialsMsg(v: unknown): v is RtcTurnCredentialsMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "rtc.turn.credentials") return false;
  if (!isNonEmptyString(v.username) || !isNonEmptyString(v.credential)) return false;
  if (!isNonEmptyStringArray(v.urls, 16, 2048)) return false;
  if (!isIntInRange(v.ttlSec, 1, 604_800)) return false;
  if (!isFiniteNumber(v.expiresAt) || v.expiresAt < 0) return false;
  if (!isNonEmptyString(v.region)) return false;
  return true;
}

export function isRtcOfferMsg(v: unknown): v is RtcOfferMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "rtc.offer") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isNonEmptyString(v.sdp) || (v.sdp as string).length > 1_048_576) return false;
  if (!isStringInSet(v.transportPref, TRANSPORT_PREF_SET)) return false;
  if (typeof v.mediaUnordered !== "boolean") return false;
  return true;
}

export function isRtcAnswerMsg(v: unknown): v is RtcAnswerMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "rtc.answer") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isNonEmptyString(v.sdp) || (v.sdp as string).length > 1_048_576) return false;
  if (!isStringInSet(v.acceptedTransport, TRANSPORT_PREF_SET)) return false;
  return true;
}

export function isRtcCandidateMsg(v: unknown): v is RtcCandidateMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "rtc.candidate") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  // "" is the WebRTC end-of-candidates signal; any other string is a candidate.
  if (!isString(v.candidate) || (v.candidate as string).length > 4096) return false;
  if (!isString(v.sdpMid) || (v.sdpMid as string).length > 256) return false;
  if (!isIntInRange(v.sdpMLineIndex, 0, 65535)) return false;
  if (v.candidateType !== undefined && !isStringInSet(v.candidateType, CANDIDATE_TYPE_SET)) return false;
  return true;
}

export function isRtcStateMsg(v: unknown): v is RtcStateMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "rtc.state") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isStringInSet(v.state, RTC_STATE_SET)) return false;
  if (!isStringInSet(v.activePath, ACTIVE_PATH_SET)) return false;
  if (v.selectedPair !== undefined && !isSelectedPair(v.selectedPair)) return false;
  return true;
}

export function isRtcStatsMsg(v: unknown): v is RtcStatsMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "rtc.stats") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isNumInRange(v.rttMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.jitterMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.lossPct, 0, 100)) return false;
  if (!isNumInRange(v.bitrateKbps, 0, 10_000_000)) return false;
  if (!isIntInRange(v.bytesSent, 0, MAX_SAFE_INT)) return false;
  if (!isIntInRange(v.bytesReceived, 0, MAX_SAFE_INT)) return false;
  if (!isIntInRange(v.packetsLost, 0, MAX_SAFE_INT)) return false;
  if (!isStringInSet(v.candidateType, CANDIDATE_TYPE_SET)) return false;
  if (!isStringInSet(v.activePath, ACTIVE_PATH_SET)) return false;
  if (!isFiniteNumber(v.timestamp) || v.timestamp < 0) return false;
  return true;
}

export function isRtcFailoverMsg(v: unknown): v is RtcFailoverMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "rtc.failover") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isStringInSet(v.fromPath, ACTIVE_PATH_SET)) return false;
  if (!isStringInSet(v.toPath, ACTIVE_PATH_SET)) return false;
  if (!isStringInSet(v.reason, FAILOVER_REASON_SET)) return false;
  if (!isNumInRange(v.switchoverMs, 0, 600_000)) return false;
  if (typeof v.makeBeforeBreak !== "boolean") return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 2. GPU HW Codecs, HDR & Glass-to-Glass Telemetry
// ---------------------------------------------------------------------------

export function isMediaHwProbeMsg(v: unknown): v is MediaHwProbeMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.hw.probe") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (v.vendors !== undefined) {
    if (!Array.isArray(v.vendors) || v.vendors.length > 32) return false;
    if (!v.vendors.every(isNonEmptyString)) return false;
  }
  if (!optBool(v.includeDecoders)) return false;
  return true;
}

export function isMediaHwReportMsg(v: unknown): v is MediaHwReportMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.hw.report") return false;
  if (!isNonEmptyString(v.roomId) || !isNonEmptyString(v.platform)) return false;
  if (!Array.isArray(v.encoders) || v.encoders.length > 256) return false;
  for (const e of v.encoders) if (!isHwCodecEntry(e)) return false;
  if (!Array.isArray(v.decoders) || v.decoders.length > 256) return false;
  for (const d of v.decoders) if (!isHwCodecEntry(d)) return false;
  if (!isFiniteNumber(v.checkedAt) || v.checkedAt < 0) return false;
  return true;
}

export function isMediaPipelineSwitchMsg(v: unknown): v is MediaPipelineSwitchMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.pipeline.switch") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isStringInSet(v.codec, PIPELINE_CODEC_SET)) return false;
  if (!isStringInSet(v.encoderVendor, ENCODER_VENDOR_SET)) return false;
  if (!isFiniteNumber(v.chroma) || !CHROMA_SET.has(v.chroma)) return false;
  if (!isFiniteNumber(v.bitDepth) || !BIT_DEPTH_SET.has(v.bitDepth)) return false;
  if (!isIntInRange(v.bitrateKbps, 0, 1_000_000)) return false;
  if (!isNumInRange(v.fps, 0, 1000)) return false;
  if (v.keyframeIntervalSec !== undefined && !isNumInRange(v.keyframeIntervalSec, 0.01, 3600)) return false;
  if (!optBool(v.zeroLatency)) return false;
  return true;
}

export function isMediaHdrConfigMsg(v: unknown): v is MediaHdrConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.hdr.config") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (typeof v.enabled !== "boolean") return false;
  if (!isStringInSet(v.transfer, HDR_TRANSFER_SET)) return false;
  if (!isStringInSet(v.colorPrimaries, COLOR_PRIMARIES_SET)) return false;
  if (v.maxCll !== undefined && !isNumInRange(v.maxCll, 0, 100_000)) return false;
  if (v.maxFall !== undefined && !isNumInRange(v.maxFall, 0, 100_000)) return false;
  if (!optBool(v.tonemapFallback)) return false;
  return true;
}

export function isMediaDataChannelConfigMsg(v: unknown): v is MediaDataChannelConfigMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.datachannel.config") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (typeof v.mediaOrdered !== "boolean") return false;
  if (!isIntInRange(v.maxRetransmits, 0, 255)) return false;
  if (v.fecInterleaveDepth !== undefined && !isIntInRange(v.fecInterleaveDepth, 0, 65535)) return false;
  if (!optBool(v.adaptiveK)) return false;
  return true;
}

export function isMediaG2gSampleMsg(v: unknown): v is MediaG2gSampleMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "media.g2g.sample") return false;
  if (!isNonEmptyString(v.roomId)) return false;
  if (!isIntInRange(v.seq, 0, 4_294_967_295)) return false;
  if (!isNumInRange(v.captureMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.encodeMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.packetizeMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.networkMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.dejitterMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.decodeMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.renderMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.e2eeMs, 0, 1_000_000)) return false;
  if (!isNumInRange(v.totalMs, 0, 1_000_000)) return false;
  if (!isFiniteNumber(v.timestamp) || v.timestamp < 0) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Runtime validators — 3. Native Tray, Service & OS Permissions
// ---------------------------------------------------------------------------

export function isHostServiceStatusMsg(v: unknown): v is HostServiceStatusMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "host.service.status") return false;
  if (!isNonEmptyString(v.deviceId)) return false;
  if (typeof v.installed !== "boolean") return false;
  if (typeof v.running !== "boolean") return false;
  if (!isStringInSet(v.serviceManager, SERVICE_MANAGER_SET)) return false;
  if (typeof v.autoStart !== "boolean") return false;
  if (!isNonEmptyString(v.version)) return false;
  if (!isIntInRange(v.uptimeSec, 0, MAX_SAFE_INT)) return false;
  return true;
}

export function isHostTrayActionMsg(v: unknown): v is HostTrayActionMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "host.tray.action") return false;
  if (!isNonEmptyString(v.deviceId)) return false;
  if (!isStringInSet(v.action, TRAY_ACTION_SET)) return false;
  return true;
}

export function isHostDriverStatusMsg(v: unknown): v is HostDriverStatusMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "host.driver.status") return false;
  if (!isNonEmptyString(v.deviceId) || !isNonEmptyString(v.platform)) return false;
  if (!isNonEmptyString(v.captureBackend) || !isNonEmptyString(v.inputBackend)) return false;
  if (!isNonEmptyString(v.audioBackend) || !isNonEmptyString(v.displayBackend)) return false;
  if (!Array.isArray(v.drivers) || v.drivers.length > 256) return false;
  for (const d of v.drivers) if (!isDriverEntry(d)) return false;
  return true;
}

export function isHostPermissionsReportMsg(v: unknown): v is HostPermissionsReportMsg {
  if (!isPlainObject(v) || !hasV1(v) || v.type !== "host.permissions.report") return false;
  if (!isNonEmptyString(v.deviceId) || !isNonEmptyString(v.platform)) return false;
  if (!isStringInSet(v.screenRecording, PERMISSION_STATUS_SET)) return false;
  if (!isStringInSet(v.accessibility, PERMISSION_STATUS_SET)) return false;
  if (!isStringInSet(v.microphone, PERMISSION_STATUS_SET)) return false;
  if (!isStringInSet(v.inputDevice, PERMISSION_STATUS_SET)) return false;
  if (v.remediation !== undefined) {
    if (!Array.isArray(v.remediation) || v.remediation.length > 64) return false;
    if (!v.remediation.every(isString)) return false;
  }
  return true;
}

/** Per-type runtime validator dispatch table for all 18 v9 control-plane message types. */
export const V9_VALIDATORS: Readonly<Record<V9MessageType, (v: unknown) => boolean>> = {
  "rtc.ice.config": isRtcIceConfigMsg,
  "rtc.turn.credentials": isRtcTurnCredentialsMsg,
  "rtc.offer": isRtcOfferMsg,
  "rtc.answer": isRtcAnswerMsg,
  "rtc.candidate": isRtcCandidateMsg,
  "rtc.state": isRtcStateMsg,
  "rtc.stats": isRtcStatsMsg,
  "rtc.failover": isRtcFailoverMsg,
  "media.hw.probe": isMediaHwProbeMsg,
  "media.hw.report": isMediaHwReportMsg,
  "media.pipeline.switch": isMediaPipelineSwitchMsg,
  "media.hdr.config": isMediaHdrConfigMsg,
  "media.datachannel.config": isMediaDataChannelConfigMsg,
  "media.g2g.sample": isMediaG2gSampleMsg,
  "host.service.status": isHostServiceStatusMsg,
  "host.tray.action": isHostTrayActionMsg,
  "host.driver.status": isHostDriverStatusMsg,
  "host.permissions.report": isHostPermissionsReportMsg,
};

/** Validate any v9 control-plane message via V9_VALIDATORS. */
export function isV9ControlMessage(v: unknown): v is V9ControlMessage {
  if (!isPlainObject(v) || !isV9MessageType(v.type)) return false;
  return V9_VALIDATORS[v.type](v);
}
