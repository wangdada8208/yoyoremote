/**
 * WebSocket hub: agent connections (/ws/agent) and controller connections
 * (/ws/controller), room pairing, multi-viewer membership, guest assistance,
 * flat-by-roomId v2 signaling relay, and zero-knowledge binary media fan-out
 * with per-socket backpressure drop policy.
 *
 * Control plane: JSON messages (see packages/protocol/src/types.ts).
 * Media plane:   binary frames relayed agent -> server -> every controller
 *                (and FILE_CHUNK uploads controller -> server -> agent).
 *
 * Drop policy under backpressure (ws.bufferedAmount > threshold):
 *   - video frames that are NOT keyframes are dropped
 *   - KEYFRAME / FILE_CHUNK / AUDIO_OPUS / E2EE_WRAPPED are never dropped
 */
import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import {
  decodeHeader,
  FrameType,
  FrameFlags,
  type AgentMessage,
  type ControllerMessage,
  ErrorCodes,
  isQuality,
  isInputEvent,
  isRoomCommand,
  isAgentV2Message,
  isControllerV2Message,
  isV6Message,
  V6_CONTROLLER_ONLY,
  isV7MessageType,
  type AgentHealthMsg,
  type AgentUpdateStatusMsg,
} from "@yoyoremote/protocol";
import type { StoreLike, DeviceRecord, SecurityEngineName } from "./store.ts";
import type { Auth } from "./auth.ts";
import { RoomRegistry, type Room } from "./rooms.ts";
import { SessionPolicyEngine, type SessionPolicySnapshot } from "./session-policy.ts";
import { DeviceShareEngine, type DeviceShareGrant, type SharePermissions } from "./device-share.ts";
import type { RelayPool } from "./relay-selector.ts";
import { roomIdHash } from "@yoyoremote/protocol";
import { ZeroTrustEngine } from "./v8-zero-trust.ts";
import { GuestAssistEngine, normalizeDeviceCode, type GuestAssistSnapshot, type GuestControlMode } from "./v8-guest-assist.ts";
import {
  authorizeAssistHost,
  buildAssistAuthDeniedAudit,
  buildAssistConfirmMismatchAudit,
  type AssistHostActor,
  type AssistHostOperation,
} from "./assist-host-auth.ts";
import {
  RemoteAppRegistry,
  FleetWallEngine,
  FleetError,
  RegistryError,
  checkerFromShareEngine,
  type AccessChecker,
  type AppLaunchRecord,
  type FleetJobLeg,
  type RemoteAppSnapshot,
} from "./v8-remoteapp-fleet.ts";
import {
  isV8MessageType,
  isAssistJoinMsg,
  isAssistConfirmMsg,
  isAssistControlModeMsg,
  isAssistCancelMsg,
  isAppCatalogReportMsg,
  isAppPinMsg,
  isAppLaunchMsg,
  isAppActionMsg,
  isFleetBroadcastInputMsg,
  isFleetJobDispatchMsg,
  isFleetJobStatusMsg,
  isE2eeRekeyMsg,
  isE2eeRekeyAckMsg,
  isSecurityWatermarkConfigMsg,
  isV9MessageType,
  V9_VALIDATORS,
  isV11ControlMessage,
  isV11MessageType,
  isV11ClipBlockConfirmMsg,
  isGamepadRumbleMsg,
  type GamepadRumbleMsg,
  type V9MessageType,
  type V9NatType,
} from "@yoyoremote/protocol";
import { TurnCredentialBroker, IceTopologyRouter } from "./v9-ice-turn.ts";
import { createHash, randomBytes } from "node:crypto";
import { LoginLockout, WsRateGuard } from "./v13-security.ts";
import { createRelayEngine, validateYrm1Frame, type RelayEngine } from "./v14-relay-engine.ts";

interface ControllerState {
  username: string;
  socketId: string;
  roomId: string | null;
  memberId: string | null;
  memberName: string;
  /** True when this socket joined as an unauthenticated guest (invite or assist) rather than a logged-in account. */
  isGuest?: boolean;
  /** Bearer token this socket authenticated with (WS `login` or `?token=` query), for revocation re-resolve/eviction (I4a). */
  token?: string;
}

type RoleSocket = WebSocket & {
  __role?: "agent" | "controller";
  __device?: DeviceRecord;
  __socketId?: string;
  __ip?: string;
  __guardKey?: string;
  __trackedIp?: string;
  __opsTracked?: boolean;
  __guardTripped?: boolean;
  __closeHandled?: boolean;
  /** Bearer token presented as `?token=` on the WS upgrade (controller sockets). */
  __authToken?: string;
};

const BACKPRESSURE_BYTES = 2 * 1024 * 1024; // 2 MiB bufferedAmount threshold
const STATS_INTERVAL_MS = 1000;

/** V13-15: ws `maxPayload` bound (larger of the text/binary caps; text cap enforced per-frame via WsRateGuard.checkFrameSize). */
export const WS_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
export const WS_MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const WS_MAX_BINARY_BYTES = 8 * 1024 * 1024;

/** Minimal structural view of v13-ops `Ops` / `metrics.yoyo` used by attachOps (all hooks optional). */
export interface HubOpsMetrics {
  wsOpened?: (role?: string) => void;
  wsClosed?: (role?: string) => void;
  frameRelayed?: (bytes: number, labels?: Record<string, string>) => void;
  authFailure?: (kind?: string) => void;
  setDevicesOnline?: (n: number) => void;
  setSessionsActive?: (n: number) => void;
}

export interface HubOpsLog {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
}

export interface HubOps {
  metrics?: { yoyo?: HubOpsMetrics } | HubOpsMetrics;
  log?: HubOpsLog;
  logger?: HubOpsLog;
  /** Graceful-shutdown coordinator (v13-ops `ops.shutdown`); used to track sockets for the 1012 drain. */
  shutdown?: { trackSocket?: (ws: never, role?: string) => unknown };
}

/**
 * Declarative WebSocket message authorization scopes.
 *
 * - `auth-entry`: unauthenticated credential-presenting entry points & keepalive.
 * - `device-scoped`: operations that may run without an active room and enforce
 *   their own device owner / share / assist-host authorization checks.
 * - `room-member`: room-scoped operations allowed for any verified room member
 *   (including read-only viewers), rejecting non-members with PERMISSION_DENIED.
 * - `room-controller`: room-scoped mutating/control operations requiring verified
 *   room membership AND non-view-only controller capability (fail-closed default
 *   for controller messages).
 * - `agent-owned-room`: room-scoped agent messages requiring `room.agent === ws`
 *   (fail-closed default for agent messages).
 */
export type WsAuthScope =
  | "auth-entry"
  | "device-scoped"
  | "room-member"
  | "room-controller"
  | "agent-owned-room";

export const WS_CONTROLLER_AUTH_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "ping",
  "login",
  "guest.join",
  "assist.join",
]);

export const WS_CONTROLLER_DEVICE_SCOPED_TYPES: ReadonlySet<string> = new Set([
  "devices.list",
  "room.join",
  "guest.create",
  "room.confirm.reply",
  "agent.update.apply",
  "agent.update.check",
  "update",
  "assist.info",
  "assist.refresh",
  "assist.confirm",
  "assist.control_mode",
  "assist.cancel",
  "app.catalog.query",
  "app.pin",
  "fleet.broadcast.input",
  "fleet.job.dispatch",
  "rtc.ice.config",
  "rtc.turn.credentials",
]);

export const WS_CONTROLLER_ROOM_MEMBER_TYPES: ReadonlySet<string> = new Set([
  "e2ee.hello",
  "chat.message",
  "chat.ack",
  "chat.typing",
  "relay.nodes",
  "room.control_mode",
  "session.window.list",
  "session.window.list.res",
  "media.qos.stats",
]);

export const WS_AGENT_AUTH_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "ping",
  "hello",
]);

export const WS_AGENT_DEVICE_SCOPED_TYPES: ReadonlySet<string> = new Set([
  "heartbeat",
  "device.thumbnail",
  "room.confirm.reply",
  "agent.health",
  "agent.update.status",
  "app.catalog.report",
  "fleet.job.status",
  "host.service.status",
  "host.driver.status",
  "host.permissions.report",
  "rtc.ice.config",
  "rtc.turn.credentials",
]);

/**
 * Classify a controller WebSocket message type into its authorization scope.
 * Fail-closed: any unenumerated message type defaults to `room-controller`.
 */
export function classifyControllerMessageAuth(type: string): WsAuthScope {
  if (WS_CONTROLLER_AUTH_ENTRY_TYPES.has(type)) return "auth-entry";
  if (WS_CONTROLLER_DEVICE_SCOPED_TYPES.has(type)) return "device-scoped";
  if (WS_CONTROLLER_ROOM_MEMBER_TYPES.has(type)) return "room-member";
  return "room-controller";
}

/**
 * Classify an agent WebSocket message type into its authorization scope.
 * Fail-closed: any unenumerated message type defaults to `agent-owned-room`.
 */
export function classifyAgentMessageAuth(type: string): WsAuthScope {
  if (WS_AGENT_AUTH_ENTRY_TYPES.has(type)) return "auth-entry";
  if (WS_AGENT_DEVICE_SCOPED_TYPES.has(type)) return "device-scoped";
  return "agent-owned-room";
}

/** V13-13: read-only types a view-only (viewer) session may still use. */
const VIEW_ONLY_READ_ONLY_TYPES = new Set<string>([
  "session.window.list",
  "session.window.list.res",
  "media.qos.stats",
]);

/** V13-13: mutating v11/v12 controller->agent types blocked for viewer-role sessions. */
function isViewOnlyMutatingType(type: string): boolean {
  if (VIEW_ONLY_READ_ONLY_TYPES.has(type)) return false;
  return (
    type === "host.power.action" ||
    type === "host.wol.send" ||
    type === "privacy.curtain.set" ||
    type === "session.window.capture" ||
    type === "keymap.vkplan.sync" ||
    type.startsWith("input.") ||
    type.startsWith("display.") ||
    type.startsWith("audio.") ||
    type.startsWith("clip.") ||
    type.startsWith("file.") ||
    type.startsWith("media.")
  );
}

/** Byte length of a ws `data` payload (Buffer / ArrayBuffer / Buffer[] / string). */
function frameByteLength(data: unknown): number {
  if (Buffer.isBuffer(data)) return data.length;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (Array.isArray(data)) return data.reduce<number>((n, part) => n + frameByteLength(part), 0);
  if (typeof data === "string") return Buffer.byteLength(data);
  return 0;
}

/**
 * Chaos-hardening: a protocol field that must be a string when present.
 * `asStr` is the single coercion gate before any value reaches
 * store/auth/rooms — a non-string (object/array/number from a malformed
 * or hostile client) must never reach SQLite binds or scrypt, where it
 * throws `TypeError` / `ERR_INVALID_ARG_TYPE` and spams `[hub] handler
 * error:`. Returns the string unchanged, or null for any non-string.
 */
function asStr(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/**
 * First field in `fields` that is present (non-null/undefined) but not a
 * string, or null when all present fields are strings. Null/undefined are
 * treated as absent (handlers already fall back for those), so legitimate
 * clients that send explicit nulls keep working.
 */
function badStringField(msg: Record<string, unknown>, fields: readonly string[]): string | null {
  for (const field of fields) {
    const v = msg[field];
    if (v !== undefined && v !== null && typeof v !== "string") return field;
  }
  return null;
}

/**
 * String-typed protocol fields validated centrally at dispatch (agent +
 * controller) before any handler passes them to store/auth/rooms.
 * Credential fields (`username`/`password`/`token`) are deliberately
 * excluded: their handlers validate via `asStr` and answer `auth.fail`.
 */
const COMMON_STRING_FIELDS: readonly string[] = [
  "roomId",
  "deviceId",
  "deviceName",
  "os",
  "mac",
  "code",
  "deviceCode",
  "guestId",
  "guestName",
  "name",
  "invite",
  "pin",
  "requestId",
  "targetNodeId",
  "targetVersion",
  "credential",
  "appId",
  "reason",
  "mode",
];

function wsMaxConnectionsPerIp(): number {
  const raw = process.env.YOYO_WS_MAX_CONNECTIONS_PER_IP?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : 32;
}

/** v2+v3 controller -> agent messages that mutate host state (controller-only). */
const CONTROLLER_ONLY_V2 = new Set<string>([
  "display.select",
  "clipboard.sync",
  "clipboard.image",
  "file.list.req",
  "file.offer",
  "file.accept",
  "file.complete",
  "file.cancel",
  "file.error",
  "file.pause",
  "file.resume",
  "record.control",
  "pty.open",
  "pty.data",
  "pty.resize",
  "pty.close",
  "pty.detach",
  "pty.attach",
  "pty.list",
  "gamepad.state",
  "input.shortcut",
  "codec.select",
  "tunnel.open",
  "tunnel.close",
  "audio.config",
  "keymap.sync",
  ...V6_CONTROLLER_ONLY,
  // v7 controller-only mutating messages
  "input.stylus",
  "clipboard.files",
  "clipboard.history.pin",
  "quality.custom",
  "relay.switch",
  "share.grant",
  "share.revoke",
  "agent.update.apply",
  "update",
]);

/** Optional v8 engines accepted by the hub (all default-constructed). */
export interface HubV8Options {
  zeroTrust?: ZeroTrustEngine;
  guestAssist?: GuestAssistEngine;
  remoteApps?: RemoteAppRegistry;
  fleetWall?: FleetWallEngine;
  /** v9 ICE/TURN engines + broker configuration (all optional). */
  v9?: HubV9Options;
  /** V13-06: shared login lockout (defaults to a hub-owned instance, exposed as `hub.loginLockout`). */
  loginLockout?: LoginLockout;
  /** V13-15: per-socket WS frame/rate guard (defaults constructed with the per-IP connection cap). */
  wsRateGuard?: WsRateGuard;
  /** Max simultaneous WS connections per IP for the default guard. Default 32 (env YOYO_WS_MAX_CONNECTIONS_PER_IP). */
  maxConnectionsPerIp?: number;
  /** v13 ops handle (see attachOps); may also be attached later via hub.attachOps(ops). */
  ops?: HubOps;
}

/** v9 ICE/TURN engines accepted by the hub (all default-constructed). */
export interface HubV9Options {
  turnBroker?: TurnCredentialBroker;
  iceRouter?: IceTopologyRouter;
  turnSecret?: string;
  turnPreviousSecret?: string;
  turnUrls?: string[];
  stunUrls?: string[];
  turnTtlSec?: number;
  turnRegion?: string;
  /** Extra STUN URLs merged into every issued rtc.ice.config (e.g. embedded STUN). */
  extraStunUrls?: string[];
}

/** v9 candidate types that mutate host media state (active controller only). */
const V9_CONTROLLER_MUTATING = new Set<string>([
  "media.pipeline.switch",
  "media.hdr.config",
  "media.datachannel.config",
  "host.tray.action",
]);

/** v11 types the controller originates for the agent (config / command plane). */
const V11_CONTROLLER_TO_AGENT_TYPES = new Set<string>([
  "media.bitrate.set",
  "display.topology.apply",
  "display.virtual.create",
  "display.virtual.remove",
  "privacy.curtain.set",
  "host.power.action",
  "host.wol.send",
  "input.fps_lock.set",
  "input.hotkeys.config",
  "input.kbd.heartbeat",
  "input.pen",
  "input.macro.run",
  "input.multitouch",
  "keymap.vkplan.sync",
  "audio.privacy_mute.set",
  "audio.dsp.config",
  "audio.route.set",
  "session.window.list",
  "session.window.capture",
  "file.ole_drop",
]);

/** v11 types the agent originates for the room controller(s) (report plane). */
const V11_AGENT_TO_CONTROLLER_TYPES = new Set<string>([
  "media.quirks.report",
  "media.qos.stats",
  "privacy.curtain.state",
  "healthd.status",
  "session.window.list.res",
]);

/** v11 types either peer may originate; relayed to the opposite side only. */
const V11_BIDIRECTIONAL_TYPES = new Set<string>([
  "media.color.config",
  "clip.format_list",
  "clip.ask",
  "clip.confirm",
  "clip.block",
  "clip.block_confirm",
  "clip.text_change",
  "file.parallel.init",
  "file.parallel.chunk",
  "file.parallel.ack",
  "file.parallel.resume",
]);

function isV9NatType(v: unknown): v is V9NatType {
  return (
    v === "unknown" ||
    v === "open" ||
    v === "full_cone" ||
    v === "restricted_cone" ||
    v === "port_restricted" ||
    v === "symmetric"
  );
}

function envList(name: string): string[] | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function defaultTurnSecret(): string {
  const fromEnv = process.env.YOYO_TURN_SECRET?.trim();
  if (fromEnv) return fromEnv;
  // Ephemeral per-process secret: credentials only verify while this server
  // lives, which is exactly the coturn static-auth-secret lifetime contract.
  return randomBytes(32).toString("hex");
}

/**
 * Room-scoped v8 control types that are relayed verbatim (controller <->
 * agent direction decided by the sender socket role); engine-backed types
 * (`assist.*`, `app.*`, `fleet.*`, `e2ee.rekey*`, `security.watermark.config`)
 * are intercepted before this fallback.
 */
const V8_RELAY_TYPES = new Set<string>([
  "fs.list", "fs.list.res", "fs.mkdir", "fs.rename", "fs.remove", "fs.stat", "fs.op.res",
  "file.transfer.config",
  "pty.window.new", "pty.window.close", "pty.pane.split", "pty.pane.close", "pty.pane.focus",
  "pty.layout.sync", "pty.capture",
  "input.mouse_mode", "cursor.shape.meta",
  "audio.mic.state", "audio.mixer.set",
  "media.codec.offer", "media.codec.answer", "media.nack", "media.pli", "media.fec.config",
  "app.catalog.query",
  "keymap.profile.sync", "keymap.share.code",
  "proc.list.req", "proc.list.res", "proc.kill", "proc.kill.res",
  "plugin.list", "plugin.list.res", "plugin.command", "plugin.command.res",
]);

/** v8 types the agent may originate (replies) in the relay fallback. */
const V8_AGENT_ORIGIN_TYPES = new Set<string>([
  "fs.list.res", "fs.op.res", "pty.layout.sync", "cursor.shape.meta",
  "input.mouse_mode", "audio.mic.state", "audio.mixer.set",
  "media.codec.offer", "media.codec.answer", "media.fec.config",
  "proc.list.res", "proc.kill.res", "keymap.share.code",
  "plugin.list.res", "plugin.command.res",
]);

/** v8 types the controller may originate in the relay fallback. */
const V8_CONTROLLER_ORIGIN_TYPES = new Set<string>([
  "fs.list", "fs.mkdir", "fs.rename", "fs.remove", "fs.stat", "file.transfer.config",
  "pty.window.new", "pty.window.close", "pty.pane.split", "pty.pane.close", "pty.pane.focus",
  "pty.capture", "input.mouse_mode", "audio.mic.state", "audio.mixer.set", "media.codec.offer",
  "media.codec.answer", "media.nack", "media.pli", "media.fec.config", "app.catalog.query",
  "keymap.profile.sync", "keymap.share.code", "proc.list.req", "proc.kill",
  "plugin.list", "plugin.command",
]);

/** Controller-originated v8 types that mutate host state (active controller + share perm). */
const V8_CONTROLLER_ONLY = new Set<string>([
  "fs.mkdir", "fs.rename", "fs.remove", "file.transfer.config",
  "pty.window.new", "pty.window.close", "pty.pane.split", "pty.pane.close", "pty.capture",
  "audio.mixer.set", "media.fec.config", "keymap.profile.sync", "keymap.share.code",
  "proc.kill", "proc.list.req", "plugin.command",
]);

/** v12 latest live thumbnail per device (agent-originated, owner-only fan-out). */
export interface DeviceThumbnail {
  dataUrl: string;
  width: number;
  height: number;
  sha256: string;
  updatedAt: number;
}

const DEVICE_THUMBNAIL_MAX_BYTES = 256 * 1024; // 262144, per-thumbnail cap
const DEVICE_THUMBNAIL_MAX_COUNT = 512;

export interface RelayStats {
  bytesPerSec: number;
  framesPerSec: number;
  totalBytes: number;
  totalFrames: number;
  droppedFrames: number;
}

export class RelayHub {
  readonly wss: WebSocketServer;
  readonly policy = new SessionPolicyEngine();
  readonly shares = new DeviceShareEngine();
  private readonly access: AccessChecker;
  /** v8 zero-trust facade (TOTP / sessions / CIDR / audit / rekey / watermark). */
  readonly zeroTrust: ZeroTrustEngine;
  /** v8 guest quick-assist engine (9-digit code, dual PIN, confirm flow). */
  readonly guestAssist: GuestAssistEngine;
  /** v8 seamless RemoteApp catalog/pin/launch registry. */
  readonly remoteApps: RemoteAppRegistry;
  /** v8 multi-device fleet wall + broadcast + batch jobs. */
  readonly fleetWall: FleetWallEngine;
  /** v9 TURN credential broker (HMAC ephemeral coturn-style credentials). */
  readonly turnBroker: TurnCredentialBroker;
  /** v9 ICE topology router (NAT policy + probe feed + rtc.* relay). */
  readonly iceRouter: IceTopologyRouter;
  /** Alias matching the brief name for the ICE/TURN pair. */
  readonly iceTurn: { broker: TurnCredentialBroker; router: IceTopologyRouter };
  /** V13-06: shared per-user/per-IP login lockout (agent hello; index.ts REST login reuses this instance). */
  readonly loginLockout: LoginLockout;
  /** V13-15: per-socket WS frame-size/rate guard + per-IP connection cap. */
  readonly wsRateGuard: WsRateGuard;
  /**
   * V13-15 binary tier: media/file binary frames keep the size cap but get a
   * high rate budget (live sessions legitimately exceed the text budget:
   * 60fps video + 50/s audio alone is >600 frames/10s). Text/control frames
   * use wsRateGuard's default budget above.
   */
  private readonly wsBinaryRateGuard = new WsRateGuard({
    maxTextBytes: WS_MAX_BINARY_BYTES,
    maxBinaryBytes: WS_MAX_BINARY_BYTES,
    maxMessagesPerWindow: 20_000,
  });
  /**
   * v14 relay engine (Arena #2 winner, `v14-relay-engine.ts`): zero-copy
   * shared-buffer fanout with two-tier watermark backpressure for the
   * droppable (non-keyframe, non-never-drop) agent->controller media path.
   * Never-drop frame types keep the legacy direct fanout below.
   */
  readonly relayEngine: RelayEngine = createRelayEngine();
  /** roomId -> engine viewer ids currently registered (updated on join/leave/close). */
  private relayEngineViewers = new Map<string, Set<string>>();
  /** v13 ops handle attached via attachOps() (null until attached). */
  private opsHandle: HubOps | null = null;
  /** v9 latest host.* telemetry per deviceId (agent-originated). */
  private hostServiceStatus = new Map<string, Record<string, unknown>>();
  private hostDriverStatus = new Map<string, Record<string, unknown>>();
  private hostPermissionsReport = new Map<string, Record<string, unknown>>();
  /** v8 assist.join ticketId parked per guest socket (zero-account guests). */
  private assistGuestTickets = new Map<RoleSocket, string>();
  /** v8 pending assist.join sockets keyed by requestId (awaiting host confirm). */
  private pendingAssistSockets = new Map<string, { ws: RoleSocket; guestName: string }>();
  /** v8 frame roomIdHash -> roomId index for binary routing. */
  private roomIdByHash = new Map<number, string>();
  /** v8 engines supplied (or default-constructed) at boot. */
  private v8Opts: HubV8Options;
  /** deviceId -> live agent socket */
  private agents = new Map<string, RoleSocket>();
  /** controller socket -> state */
  private controllers = new Map<RoleSocket, ControllerState>();
  /** input key `${roomId}:${seq}` -> send timestamp, for RTT */
  private pendingInput = new Map<string, number>();
  /** guestId -> parked guest socket awaiting room.confirm.reply */
  private pendingGuestSockets = new Map<string, { ws: RoleSocket; name: string; code: string }>();
  /** active v3 tunnels: `${roomId}:${tunnelId}` -> metadata */
  private activeTunnels = new Map<string, { roomId: string; tunnelId: string; openedAt: number }>();
  /** v7 latest agent health telemetry per deviceId */
  private agentHealth = new Map<string, AgentHealthMsg>();
  /** v7 latest agent remote update status per deviceId */
  private agentUpdateStatus = new Map<string, AgentUpdateStatusMsg>();
  /** v7 active pinned relay node per roomId */
  private roomRelayNode = new Map<string, string>();
  /** v12 latest thumbnail per deviceId (in-memory, <=256 KiB each) */
  private deviceThumbnails = new Map<string, DeviceThumbnail>();
  /** relay byte counters for tunnel frames */
  private tunnelBytes = 0;
  private tunnelFrames = 0;

  private store: StoreLike;
  private auth: Auth;
  private rooms: RoomRegistry;
  private relayPool?: RelayPool;
  private pendingSnapshotEngines = new Set<SecurityEngineName>();

  private stats = { bytes: 0, frames: 0, lastBytesPerSec: 0, lastFramesPerSec: 0, totalBytes: 0, totalFrames: 0, dropped: 0 };

  constructor(server: Server, store: StoreLike, auth: Auth, rooms: RoomRegistry, relayPool?: RelayPool, v8Opts: HubV8Options = {}) {
    this.store = store;
    this.auth = auth;
    this.rooms = rooms;
    this.relayPool = relayPool;
    this.v8Opts = v8Opts;
    this.zeroTrust = v8Opts.zeroTrust ?? new ZeroTrustEngine();
    this.guestAssist = v8Opts.guestAssist ?? new GuestAssistEngine();
    this.access = checkerFromShareEngine(this.shares, (id) => store.getDeviceById(id)?.ownerId ?? null);
    this.remoteApps =
      v8Opts.remoteApps ??
      new RemoteAppRegistry({
        access: this.access,
        onAudit: (kind, actor, detail) => this.zeroTrust.auditEvent(kind, actor, { detail }),
      });
    this.fleetWall =
      v8Opts.fleetWall ??
      new FleetWallEngine({
        access: this.access,
        isOnline: (id) => this.agents.has(id),
        onAudit: (kind, actor, detail) => this.zeroTrust.auditEvent(kind, actor, { detail }),
      });
    // v9: TURN broker + ICE router default-constructed, wired to relayPool so
    // rtc.stats probes feed RelayPool.recordProbe (closing the v8 dead-code hole).
    const v9Opts: HubV9Options = (v8Opts as HubV8Options & { v9?: HubV9Options }).v9 ?? (v8Opts as unknown as HubV9Options);
    const extraStun = [...(v9Opts.extraStunUrls ?? []), ...(envList("YOYO_STUN_URLS") ?? [])];
    const brokerStunUrls = [...(v9Opts.stunUrls ?? envList("YOYO_STUN_URLS") ?? [])];
    for (const u of extraStun) if (!brokerStunUrls.includes(u)) brokerStunUrls.push(u);
    this.turnBroker =
      v9Opts.turnBroker ??
      new TurnCredentialBroker({
        secret: v9Opts.turnSecret ?? defaultTurnSecret(),
        previousSecret: v9Opts.turnPreviousSecret ?? process.env.YOYO_TURN_PREVIOUS_SECRET?.trim() ?? undefined,
        ttlSec: v9Opts.turnTtlSec,
        turnUrls: v9Opts.turnUrls ?? envList("YOYO_TURN_URLS"),
        stunUrls: brokerStunUrls.length > 0 ? brokerStunUrls : undefined,
        region: v9Opts.turnRegion ?? process.env.YOYO_REGION ?? process.env.YOYO_TURN_REGION ?? "local",
      });
    const defaultProbeNodeId = relayPool?.listNodes()[0]?.id ?? "self-hosted-primary";
    this.iceRouter =
      v9Opts.iceRouter ??
      new IceTopologyRouter({
        relayPool,
        probeNodeId: defaultProbeNodeId,
      });
    this.iceTurn = { broker: this.turnBroker, router: this.iceRouter };
    this.loginLockout = v8Opts.loginLockout ?? new LoginLockout();
    this.wsRateGuard =
      v8Opts.wsRateGuard ??
      new WsRateGuard({
        maxTextBytes: WS_MAX_TEXT_BYTES,
        maxBinaryBytes: WS_MAX_BINARY_BYTES,
        maxConnectionsPerIp: v8Opts.maxConnectionsPerIp ?? wsMaxConnectionsPerIp(),
      });
    if (v8Opts.ops) this.opsHandle = v8Opts.ops;
    // Relay callbacks fan rtc.* out by room membership (sender role resolved
    // at dispatch time; see onV9Message). Callbacks alone are insufficient
    // without sender context, so dispatch routes directly and also uses
    // these for any server-originated relay calls.
    this.iceRouter.onCallbacks({
      offer: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "agent"),
      answer: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "controller"),
      candidate: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "both"),
      state: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "both"),
      failover: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "both"),
      stats: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "controller"),
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

    // v18: Hydrate all four security engines before accepting HTTP/WS traffic.
    // Fails closed (throws) if any persisted security snapshot is unreadable or corrupt.
    this.hydrateSecurityEngines();
    this.attachSecurityPersistenceHooks();

    server.on("upgrade", (req, socket, head) => {
      const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
      if (pathname !== "/ws/agent" && pathname !== "/ws/controller") {
        socket.destroy();
        return;
      }
      const ip = this.zeroTrust.clientIp(req);
      const hasCidrRules =
        this.zeroTrust.cidr.getAllowlist().length > 0 ||
        this.zeroTrust.cidr.getDenylist().length > 0;
      if (hasCidrRules || ip !== "unknown") {
        const cidrResult = this.zeroTrust.cidr.evaluate(ip);
        if (!cidrResult.allowed) {
          this.zeroTrust.auditEvent("security.cidr.denied", "-", {
            ip: cidrResult.ip,
            result: cidrResult.reason,
            detail: `ws ${pathname}${cidrResult.matchedCidr ? ` matched=${cidrResult.matchedCidr}` : ""}`,
          });
          this.logOps("warn", "ws upgrade denied by CIDR policy", {
            ip: cidrResult.ip,
            pathname,
            reason: cidrResult.reason,
          });
          try {
            const body = JSON.stringify({ ok: false, error: "IP_DENIED", reason: cidrResult.reason });
            socket.write(
              `HTTP/1.1 403 Forbidden\r\n` +
                `Content-Type: application/json; charset=utf-8\r\n` +
                `Content-Length: ${Buffer.byteLength(body)}\r\n` +
                `Connection: close\r\n\r\n` +
                body,
            );
          } catch {}
          socket.destroy();
          return;
        }
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        (ws as RoleSocket).__role = pathname === "/ws/agent" ? "agent" : "controller";
        (ws as RoleSocket).__socketId = Math.random().toString(36).slice(2, 10);
        (ws as RoleSocket).__authToken = searchParams.get("token") ?? undefined;
        this.wss.emit("connection", ws, req);
      });
    });

    this.wss.on("connection", (ws, req) => {
      const sock = ws as RoleSocket;
      const remote = (req as { socket?: { remoteAddress?: string } } | undefined)?.socket?.remoteAddress ?? "unknown";
      const ip = remote.startsWith("::ffff:") ? remote.slice("::ffff:".length) : remote;
      sock.__ip = ip;
      sock.__guardKey = sock.__socketId ?? `sock-${Math.random().toString(36).slice(2, 12)}`;
      // V13-15: per-IP connection cap (released in onClose).
      if (!this.wsRateGuard.trackConnection(ip)) {
        this.logOps("warn", "ws connection rejected: per-IP cap", { ip, role: sock.__role ?? "unknown" });
        try {
          ws.close(1013, "too many connections");
        } catch {}
        return;
      }
      sock.__trackedIp = ip;
      // I4a: a controller that presented `?token=` on the upgrade is bound
      // immediately (the web controller does this and also sends `login`).
      // The token is stored on ControllerState so later revocation can be
      // re-resolved per message and evicted (see evictToken/onControllerMessage).
      if (sock.__role === "controller" && sock.__authToken) {
        try {
          const queryUsername = this.auth.resolve(sock.__authToken);
          if (queryUsername) {
            this.controllers.set(sock, {
              username: queryUsername,
              socketId: sock.__socketId ?? "",
              roomId: null,
              memberId: null,
              memberName: queryUsername,
              token: sock.__authToken,
            });
          }
        } catch {}
      }
      // Ops graceful-shutdown tracking (1012 drain). trackSocket also fires
      // wsOpened metrics, so skip noteWsOpened when it took over.
      this.trackOpsSocket(sock);
      if (!sock.__opsTracked) this.noteWsOpened(sock.__role ?? "unknown");
      ws.on("message", (data, isBinary) => {
        const byteLength = frameByteLength(data);
        // V13-15: frame-size ceiling BEFORE any parsing (text bound 2 MiB,
        // binary bound 8 MiB; ws maxPayload above is the larger bound).
        if (!this.wsRateGuard.checkFrameSize(byteLength, isBinary)) {
          if (!sock.__guardTripped) {
            sock.__guardTripped = true;
            this.logOps("warn", "ws frame too large", { ip: sock.__ip, role: sock.__role ?? "unknown", bytes: byteLength, binary: isBinary });
          }
          try {
            ws.close(1008, "frame too large");
          } catch {}
          return;
        }
        const verdict = isBinary
          ? this.wsBinaryRateGuard.accept(`${sock.__guardKey ?? "unknown"}:bin`, byteLength, true)
          : this.wsRateGuard.accept(sock.__guardKey ?? "unknown", byteLength, isBinary);
        if (!verdict.allowed) {
          if (!sock.__guardTripped) {
            sock.__guardTripped = true;
            this.logOps("warn", "ws rate limited", { ip: sock.__ip, role: sock.__role ?? "unknown", reason: verdict.reason ?? "rate-limited" });
          }
          try {
            ws.close(verdict.reason === "too-large" ? 1008 : 1013, verdict.reason === "too-large" ? "frame too large" : "rate limited");
          } catch {}
          return;
        }
        try {
          if (isBinary) {
            this.onBinaryFrame(sock, data as Buffer);
            return;
          }
          // Chaos-hardening #1: malformed JSON gets a clean BAD_JSON reply
          // (its own try/catch — never routed to the `[hub] handler error` log).
          let msg: unknown;
          try {
            msg = JSON.parse(data.toString());
          } catch {
            this.send(sock, { v: 1, type: "error", code: "BAD_JSON", message: "invalid JSON" });
            return;
          }
          // Non-object JSON (`null`, arrays, scalars, missing/non-string
          // `type`) gets a clean BAD_MESSAGE reply — this eliminates the
          // `Cannot read properties of null (reading 'type')` handler spew.
          if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof (msg as { type?: unknown }).type !== "string") {
            this.send(sock, { v: 1, type: "error", code: "BAD_MESSAGE", message: "message must be an object with string type" });
            return;
          }
          // Strip dangerous prototype keys if present as own properties, so
          // later `{ ...msg }` relays can never smuggle them downstream.
          const msgRecord = msg as Record<string, unknown>;
          for (const dangerousKey of ["__proto__", "constructor", "prototype"]) {
            if (Object.prototype.hasOwnProperty.call(msgRecord, dangerousKey)) delete msgRecord[dangerousKey];
          }
          if (sock.__role === "agent") this.onAgentMessage(sock, msg as AgentMessage);
          else this.onControllerMessage(sock, msg as ControllerMessage);
        } catch (err) {
          console.error("[hub] handler error:", err);
        }
      });
      const bye = () => this.onClose(sock);
      ws.on("close", bye);
      ws.on("error", bye);
    });

    const statsTimer = setInterval(() => this.flushStats(), STATS_INTERVAL_MS);
    statsTimer.unref?.();
  }

  // --- v13 ops wiring -------------------------------------------------------

  /** Ops handle attached via attachOps() (null until then). */
  get ops(): HubOps | null {
    return this.opsHandle;
  }

  /**
   * Attach the v13 ops handle (`createOps()` in v13-ops.ts, or any structural
   * equivalent). All hooks are optional-chained / try-caught: the hub keeps
   * working with no ops attached, and metrics/logging can never crash it.
   */
  attachOps(ops?: HubOps | null): void {
    this.opsHandle = ops ?? null;
    if (this.opsHandle) {
      // Track sockets accepted before attachOps ran (late attach) so the
      // shutdown drain sees them too.
      try {
        for (const client of this.wss.clients) this.trackOpsSocket(client as RoleSocket);
      } catch {}
      this.syncOpsGauges();
      this.logOps("info", "hub ops attached", {});
    }
  }

  /** Register a socket with ops.shutdown (for the 1012 drain); no-op without it. */
  private trackOpsSocket(sock: RoleSocket): void {
    if (sock.__opsTracked) return;
    const shutdown = this.opsHandle?.shutdown;
    if (!shutdown || typeof shutdown.trackSocket !== "function") return;
    try {
      shutdown.trackSocket(sock as never, sock.__role ?? "unknown");
      sock.__opsTracked = true;
    } catch {}
  }

  private yoyoMetrics(): HubOpsMetrics | null {
    const metrics = this.opsHandle?.metrics as (HubOpsMetrics & { yoyo?: HubOpsMetrics }) | undefined;
    if (!metrics) return null;
    return metrics.yoyo ?? metrics;
  }

  private logOps(level: "info" | "warn" | "error" | "debug", msg: string, fields: Record<string, unknown>): void {
    try {
      const log = this.opsHandle?.log ?? this.opsHandle?.logger;
      log?.[level]?.(msg, fields);
    } catch {}
  }

  private noteWsOpened(role: string): void {
    try {
      this.yoyoMetrics()?.wsOpened?.(role);
    } catch {}
  }

  private noteWsClosed(role: string): void {
    try {
      this.yoyoMetrics()?.wsClosed?.(role);
    } catch {}
  }

  private noteFrameRelayed(bytes: number): void {
    try {
      this.yoyoMetrics()?.frameRelayed?.(bytes);
    } catch {}
  }

  private noteAuthFailure(kind: string): void {
    try {
      this.yoyoMetrics()?.authFailure?.(kind);
    } catch {}
  }

  private syncOpsGauges(): void {
    try {
      this.yoyoMetrics()?.setDevicesOnline?.(this.agents.size);
    } catch {}
    try {
      this.yoyoMetrics()?.setSessionsActive?.(this.rooms.countRooms());
    } catch {}
  }

  /** True when a controller socket is authenticated (login, guest invite, or assist ticket). */
  private isControllerAuthenticated(ws: RoleSocket): boolean {
    return this.controllers.has(ws) || this.assistGuestTickets.has(ws);
  }

  /** True when `state` belongs to a verified logged-in account (never an unauthenticated guest socket). */
  private isAccountController(state: ControllerState | null | undefined): state is ControllerState {
    return Boolean(state && !state.isGuest);
  }

  private assistAuditActorLabel(ws: RoleSocket): string {
    if (ws.__role === "agent") return `agent:${ws.__device?.id ?? "unknown"}`;
    const state = this.controllers.get(ws);
    if (state && !state.isGuest) return state.username;
    if (state?.username) return state.username;
    if (this.assistGuestTickets.has(ws)) return ws.__socketId ? `guest:${ws.__socketId}` : "guest";
    return "-";
  }

  /**
   * Evaluate the unified Assist host authorization policy for a WebSocket
   * sender, emit structured audit + ops logs on denial, and reply with the
   * canonical error code.
   */
  private authorizeWsAssistHost(
    ws: RoleSocket,
    operation: AssistHostOperation,
    deviceId: string,
    room?: Room | null,
    deniedMessage?: string,
  ): boolean {
    const dev = deviceId ? this.store.getDeviceById(deviceId) : undefined;
    let actor: AssistHostActor;
    if (ws.__role === "agent") {
      const agentDeviceId = ws.__device?.id ?? null;
      const isTargetAgent = Boolean(
        deviceId &&
        agentDeviceId === deviceId &&
        (room?.agent === ws || this.agents.get(deviceId) === ws),
      );
      actor = { kind: "agent", agentDeviceId, isTargetAgent };
    } else {
      const state = this.controllers.get(ws);
      if (state && !state.isGuest) {
        actor = { kind: "account", username: state.username };
      } else if (this.assistGuestTickets.has(ws) || state?.isGuest) {
        actor = { kind: "guest", username: state?.username };
      } else {
        actor = { kind: "unauthenticated" };
      }
    }

    const decision = authorizeAssistHost({
      operation,
      deviceId,
      deviceOwnerId: dev?.ownerId,
      actor,
      shares: this.shares,
    });

    if (decision.allowed) return true;

    const audit = buildAssistAuthDeniedAudit({
      transport: "ws",
      operation,
      actor: this.assistAuditActorLabel(ws),
      deviceId: deviceId || undefined,
      roomId: room?.id,
      ip: ws.__ip,
      decision,
    });
    this.zeroTrust.auditEvent(audit.kind, audit.actor, {
      deviceId: audit.deviceId,
      ip: audit.ip,
      result: audit.result,
      detail: audit.detail,
    });
    this.logOps("warn", `${operation} denied`, {
      actor: audit.actor,
      deviceId: deviceId || "-",
      roomId: room?.id ?? "-",
      role: ws.__role ?? "unknown",
      reason: audit.result,
    });

    if (decision.reason === "UNAUTHENTICATED") {
      this.v8Error(ws, ErrorCodes.UNAUTHORIZED, "请先登录");
    } else if (decision.reason === "DEVICE_NOT_FOUND") {
      this.v8Error(ws, ErrorCodes.DEVICE_NOT_FOUND, "设备不存在");
    } else {
      this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, deniedMessage ?? "无权执行该协助操作");
    }
    return false;
  }

  /**
   * Verify that a guest-assist ticket is bound to `room` (device + roomId) and
   * that `ws` is an attached member of `room` with active input capability.
   */
  private canGuestHoldControlInRoom(ws: RoleSocket, room: Room, ticketId: string): boolean {
    if (!this.rooms.memberOf(room, ws)) return false;
    const ticket = this.guestAssist.getTicket(ticketId);
    if (!ticket || ticket.deviceId !== room.deviceId) return false;
    if (ticket.roomId && ticket.roomId !== room.id) return false;
    return this.guestAssist.canGuestInput(ticketId);
  }

  /** Whether `ws` has effective control capability for `room` (guest-assist input, owner, or share with canInput). */
  private canSocketHoldControl(ws: RoleSocket, room: Room): boolean {
    const ticketId = this.assistGuestTickets.get(ws);
    if (ticketId) return this.canGuestHoldControlInRoom(ws, room, ticketId);
    const state = this.controllers.get(ws);
    if (!this.isAccountController(state)) return false;
    const dev = this.store.getDeviceById(room.deviceId);
    const owner = dev?.ownerId ?? room.owner;
    if (state.username === owner) return true;
    return this.hasShareActionPermission(room.deviceId, state.username, "canInput");
  }

  /** V13-13: whether this sender is view-only for `room` (see guide in onControllerV11Message). */
  private isViewOnlySender(ws: RoleSocket, room: Room): boolean {
    const ticketId = this.assistGuestTickets.get(ws);
    if (ticketId) return !this.canGuestHoldControlInRoom(ws, room, ticketId);
    const member = this.rooms.memberOf(room, ws);
    if (!member || member.role === "viewer" || !this.rooms.isController(room, ws)) return true;
    return !this.canSocketHoldControl(ws, room);
  }

  /** Send the canonical view-only rejection (mirrors the v11 gate shape). */
  private sendViewOnly(ws: RoleSocket): void {
    this.send(ws, { v: 1, type: "error", code: "VIEW_ONLY", error: "VIEW_ONLY", message: "当前为观看模式，无法执行该操作" });
  }

  /**
   * Centralized fail-closed controller room resolver.
   * Resolves the target room from `msg.roomId` (or `state?.roomId`) and by
   * default requires `this.rooms.memberOf(room, ws)`, rejecting non-members
   * with `PERMISSION_DENIED`.
   */
  private resolveControllerRoom(
    ws: RoleSocket,
    msg: Record<string, unknown>,
    state?: ControllerState | null,
    opts: { requireMember?: boolean; notifyOnDenied?: boolean } = {},
  ): { room: Room | null; denied: boolean } {
    const { requireMember = true, notifyOnDenied = true } = opts;
    const roomId = typeof msg.roomId === "string" && msg.roomId ? msg.roomId : state?.roomId ?? "";
    const room = roomId ? this.rooms.get(roomId) : null;
    if (!room) return { room: null, denied: false };
    if (requireMember && !this.rooms.memberOf(room, ws)) {
      if (notifyOnDenied) {
        this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "非房间成员" });
      }
      return { room: null, denied: true };
    }
    return { room, denied: false };
  }

  /**
   * Centralized fail-closed agent room resolver.
   * Returns a room ONLY when `room.agent === ws`. If `msg.roomId` is supplied,
   * validates that exact room without falling back to another room on mismatch.
   */
  private resolveAgentRoom(ws: RoleSocket, msg: Record<string, unknown>): Room | null {
    const explicitRoomId = typeof msg.roomId === "string" && msg.roomId ? msg.roomId : "";
    const room = explicitRoomId ? this.rooms.get(explicitRoomId) : this.rooms.byAgent(ws);
    if (!room || room.agent !== ws) return null;
    return room;
  }

  /**
   * Viewer-escalation gate for device-scoped handlers: delegates to
   * `isViewOnlySender` whenever `ws` is a room member so controller promotion
   * can never bypass read-only enforcement. Room-scoped handlers must use
   * `resolveControllerRoom` + `blockNonControllerInRoom` instead.
   */
  private blockViewerIfMember(ws: RoleSocket, room: Room | null | undefined): boolean {
    if (!room) return false;
    if (!this.rooms.memberOf(room, ws)) return false;
    if (!this.isViewOnlySender(ws, room)) return false;
    this.sendViewOnly(ws);
    return true;
  }

  /**
   * Fail-closed room-controller gate: rejects non-members with
   * `PERMISSION_DENIED` and read-only room members with `VIEW_ONLY`.
   */
  private blockNonControllerInRoom(ws: RoleSocket, room: Room): boolean {
    if (!this.rooms.memberOf(room, ws)) {
      this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "非房间成员" });
      return true;
    }
    if (this.isViewOnlySender(ws, room)) {
      this.sendViewOnly(ws);
      return true;
    }
    return false;
  }

  /**
   * Role-aware cleanup of a controller socket's previous room before switching
   * to a new room: active controllers end their room; non-controller viewers
   * detach cleanly without terminating the owner's session.
   */
  private detachOrEndPreviousRoom(ws: RoleSocket, state: ControllerState, reason: string): void {
    const prevRoomId = state.roomId;
    if (!prevRoomId) return;
    const prevRoom = this.rooms.get(prevRoomId);
    state.roomId = null;
    state.memberId = null;
    if (!prevRoom) return;
    if (this.rooms.isController(prevRoom, ws)) {
      this.rooms.end(prevRoom.id, reason);
      this.unregisterRelayRoom(prevRoom.id);
      return;
    }
    const removed = this.rooms.removeMember(prevRoom, ws);
    if (removed?.wsId) {
      this.unregisterRelayViewer(prevRoom.id, removed.wsId);
    }
    if (this.rooms.get(prevRoom.id)) {
      this.broadcastMembers(prevRoom);
    }
  }

  // --- agent side ---------------------------------------------------------

  private onAgentMessage(ws: RoleSocket, msg: AgentMessage) {
    // V13-10 (agent side): hard auth gate — nothing except hello/ping is
    // processed before a successful hello sets __device.
    const agentMsgType = String((msg as { type?: unknown }).type ?? "");
    if (agentMsgType === "ping") {
      this.send(ws, { v: 1, type: "pong" });
      return;
    }
    // Chaos-hardening #2: string fields must be strings before any handler
    // passes them to store/auth/rooms (credential fields are exempt here
    // and validated with `auth.fail` semantics in the hello case below).
    const badAgentField = badStringField(msg as unknown as Record<string, unknown>, COMMON_STRING_FIELDS);
    if (badAgentField) {
      this.send(ws, { v: 1, type: "error", code: "BAD_FIELD", message: `field must be a string: ${badAgentField}` });
      return;
    }
    if (agentMsgType !== "hello" && !ws.__device) {
      this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
      return;
    }
    switch (msg.type) {
      case "hello": {
        const helloUsername = asStr(msg.username) ?? "";
        const helloPassword = asStr(msg.password);
        const helloIp = ws.__ip ?? "unknown";
        // Non-string password must never reach scrypt (ERR_INVALID_ARG_TYPE).
        if (helloPassword === null) {
          this.loginLockout.recordFailure(helloUsername, helloIp);
          this.noteAuthFailure("agent");
          this.logOps("warn", "agent hello failed", { username: helloUsername, ip: helloIp });
          this.send(ws, { v: 1, type: "auth.fail", reason: "用户名或密码错误" });
          ws.close(4001, "auth failed");
          return;
        }
        // V13-06: per-user + per-IP brute-force lockout on agent hello.
        const lockCheck = this.loginLockout.check(helloUsername, helloIp);
        if (!lockCheck.allowed) {
          this.noteAuthFailure("agent_lockout");
          this.logOps("warn", "agent hello locked out", { username: helloUsername, ip: helloIp, retryAfterMs: lockCheck.retryAfterMs });
          this.send(ws, { v: 1, type: "auth.fail", reason: "登录失败次数过多，请稍后再试", retryAfterMs: lockCheck.retryAfterMs });
          ws.close(4001, "auth failed");
          return;
        }
        // V13-06: demo/default agent credentials (agent CLI defaults alice/secret)
        // are refused unless the operator explicitly opts in.
        if (helloUsername === "alice" && helloPassword === "secret" && process.env.YOYO_ALLOW_DEFAULT_AGENT !== "1") {
          this.loginLockout.recordFailure(helloUsername, helloIp);
          this.noteAuthFailure("default_agent");
          this.logOps("warn", "agent hello rejected default credentials", { username: helloUsername, ip: helloIp });
          this.send(ws, { v: 1, type: "auth.fail", reason: "默认代理凭据不被允许，请设置强密码" });
          ws.close(4001, "auth failed");
          return;
        }
        const account = this.store.verifyAccount(helloUsername, helloPassword);
        if (!account) {
          this.loginLockout.recordFailure(helloUsername, helloIp);
          this.noteAuthFailure("agent");
          this.logOps("warn", "agent hello failed", { username: helloUsername, ip: helloIp });
          this.send(ws, { v: 1, type: "auth.fail", reason: "用户名或密码错误" });
          ws.close(4001, "auth failed");
          return;
        }
        this.loginLockout.recordSuccess(helloUsername, helloIp);
        const device = this.store.registerDevice(account.username, asStr(msg.deviceName) ?? "", asStr(msg.os) ?? "", {
          mac: asStr(msg.mac) ?? undefined,
        });
        // Chaos bug #3: re-hello on the SAME socket under a different
        // device must not orphan the previous agents-map entry (onlineAgents
        // would never drain to baseline on close). Detach the old device,
        // end its rooms, and drop its cached telemetry before rebinding.
        const prevDevice = ws.__device;
        if (prevDevice && prevDevice.id !== device.id) {
          if (this.agents.get(prevDevice.id) === ws) this.agents.delete(prevDevice.id);
          this.fleetWall.noteDeviceSeen(prevDevice.id, false);
          try {
            this.store.markOffline(prevDevice.id);
          } catch {}
          for (const oldRoom of this.rooms.roomsOfAgent(ws)) {
            if (oldRoom.deviceId !== device.id) {
              this.rooms.end(oldRoom.id, "agent re-hello: previous device session replaced");
              this.unregisterRelayRoom(oldRoom.id);
            }
          }
          const prevRoomByDevice = this.rooms.getByDevice(prevDevice.id);
          if (prevRoomByDevice) {
            this.rooms.end(prevRoomByDevice.id, "agent re-hello: previous device session replaced");
            this.unregisterRelayRoom(prevRoomByDevice.id);
          }
          this.agentHealth.delete(prevDevice.id);
          this.agentUpdateStatus.delete(prevDevice.id);
          this.hostServiceStatus.delete(prevDevice.id);
          this.hostDriverStatus.delete(prevDevice.id);
          this.hostPermissionsReport.delete(prevDevice.id);
          this.deviceThumbnails.delete(prevDevice.id);
          const freshPrev = this.store.getDeviceById(prevDevice.id);
          if (freshPrev) this.broadcastDeviceStatus(freshPrev);
        }
        const stale = this.agents.get(device.id);
        if (stale && stale !== ws) {
          try {
            stale.close(4000, "replaced by new connection");
          } catch {}
        }
        ws.__device = device;
        this.agents.set(device.id, ws);
        this.store.audit("agent.online", account.username, { deviceId: device.id, detail: device.name });
        // v8: register the guest-assist identity + fleet presence.
        try {
          this.guestAssist.registerIdentity({
            deviceId: device.id,
            hostName: device.name,
            platform: device.os,
          });
        } catch {}
        this.fleetWall.noteDeviceSeen(device.id, true);
        this.send(ws, {
          v: 1,
          type: "auth.ok",
          token: device.token,
          deviceId: device.id,
          pairingCode: device.pairingCode,
        });
        this.broadcastDeviceStatus(device);
        this.syncOpsGauges();
        this.logOps("info", "agent online", { deviceId: device.id, username: account.username });
        console.log(`[hub] agent online: ${device.name} (${device.id.slice(0, 8)}) code=${device.pairingCode}`);
        break;
      }
      case "heartbeat": {
        if (ws.__device) this.store.touch(ws.__device.id);
        break;
      }
      case "input.ack": {
        const room = this.rooms.byAgent(ws);
        if (!room) break;
        const key = `${room.id}:${msg.seq}`;
        const sentAt = this.pendingInput.get(key);
        if (sentAt !== undefined) this.pendingInput.delete(key);
        const rttMs = sentAt !== undefined ? Date.now() - sentAt : -1;
        const ctrl = room.controller;
        if (ctrl && ctrl.readyState === ctrl.OPEN) {
          ctrl.send(JSON.stringify({ v: 1, type: "input.ack", roomId: room.id, seq: msg.seq, applied: msg.applied, rttMs }));
        }
        break;
      }
      case "stats": {
        const room = this.rooms.byAgent(ws);
        if (!room) break;
        this.sendToMembers(room, { v: 1, type: "stats", fps: msg.fps, inputCount: msg.inputCount });
        break;
      }
      case "room.ready": {
        const room = this.resolveAgentRoom(ws, msg as unknown as Record<string, unknown>);
        if (!room) break;
        const meta = this.rooms.meta(room, msg.width, msg.height);
        for (const m of room.members.values()) {
          if (this.isOpen(m.ws)) {
            this.send(m.ws as RoleSocket, {
              v: 1,
              type: "room.joined",
              room: meta,
              memberId: m.id,
              role: m.role,
            });
          }
        }
        this.broadcastMembers(room);
        console.log(`[hub] room ${room.id.slice(0, 8)} ready: ${msg.width}x${msg.height} @${msg.fps}fps`);
        break;
      }
      case "room.ended": {
        const endedRoomId = asStr(msg.roomId);
        if (!endedRoomId) break;
        const room = this.resolveAgentRoom(ws, msg as unknown as Record<string, unknown>);
        if (!room) break;
        this.rooms.end(room.id, asStr(msg.reason) ?? "");
        this.unregisterRelayRoom(room.id);
        break;
      }
      case "room.command.ack": {
        const room = this.rooms.byAgent(ws);
        if (!room) break;
        this.sendToMembers(room, { v: 1, type: "room.command.ack", roomId: room.id, command: msg.command, applied: msg.applied });
        break;
      }
      default: {
        const msgType = (msg as { type?: unknown }).type;
        if (msgType === "device.thumbnail") {
          this.onDeviceThumbnail(ws, msg as unknown as Record<string, unknown>);
        } else if (msgType === "rtc.ice") {
          this.relayLegacyRtcIce(ws, msg as unknown as Record<string, unknown>);
        } else if (
          msgType === "rtc.standby.offer" ||
          msgType === "rtc.standby.answer" ||
          msgType === "rtc.standby.candidate"
        ) {
          this.relayStandbyRtc(ws, msg as unknown as Record<string, unknown>);
        } else if (msgType === "gamepad.rumble") {
          // Validated agent->controller haptics; invalid copies are dropped
          // here so they never fall through to the unvalidated V2 relay.
          this.relayGamepadRumbleAgent(ws, msg as unknown as Record<string, unknown>);
        } else if (isV11MessageType(msgType) || msgType === "clip.block_confirm") {
          this.onAgentV11Message(ws, msg as unknown as Record<string, unknown>);
        } else if (isV9MessageType(msgType)) {
          this.onAgentV9Message(ws, msg as unknown as Record<string, unknown>);
        } else if (
          isV8MessageType(msgType) ||
          msgType === "proc.kill.res" ||
          msgType === "ability.v8.report" ||
          msgType === "app.launch.ack" ||
          msgType === "app.action.ack" ||
          msgType === "plugin.list.res" ||
          msgType === "plugin.command.res"
        ) {
          this.onAgentV8Message(ws, msg as unknown as Record<string, unknown>);
        } else if (isAgentV2Message(msg) || isV6Message(msg) || isV7MessageType((msg as { type?: unknown }).type)) {
          this.onAgentV2Message(ws, msg as unknown as Record<string, unknown>);
        }
        break;
      }
    }
  }

  // --- controller side ----------------------------------------------------

  private onControllerMessage(ws: RoleSocket, msg: ControllerMessage) {
    const state = this.controllers.get(ws);
    // V13-10: hard auth gate at the top of dispatch. Unauthenticated sockets
    // may only reach the credential-presenting entry points (login token,
    // guest invite, assist code/PIN/invite — each verified by its own
    // handler) and ping; everything else (including the V2/V8 fallthroughs
    // below) requires login state or a live guest ticket bound to this socket.
    const controllerMsgType = String((msg as { type?: unknown }).type ?? "");
    if (controllerMsgType === "ping") {
      this.send(ws, { v: 1, type: "pong" });
      return;
    }
    // I4a: a token-bound socket whose bearer was revoked (logout,
    // logout-all, or direct auth.revoke) must not deliver anything else.
    if (state?.token && controllerMsgType !== "login" && this.evictIfTokenRevoked(ws, state)) return;
    // Chaos-hardening #2: string fields must be strings before dispatch
    // (the `token` credential field is exempt here and validated with
    // `auth.fail` semantics in the login case below).
    const badControllerField = badStringField(msg as unknown as Record<string, unknown>, COMMON_STRING_FIELDS);
    if (badControllerField) {
      this.send(ws, { v: 1, type: "error", code: "BAD_FIELD", message: `field must be a string: ${badControllerField}` });
      return;
    }
    const isAuthEntryPoint =
      controllerMsgType === "login" || controllerMsgType === "guest.join" || controllerMsgType === "assist.join";
    if (!isAuthEntryPoint && !state && !this.assistGuestTickets.has(ws)) {
      this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
      return;
    }
    switch (msg.type) {
      case "login": {
        const token = asStr((msg as { token?: unknown }).token);
        if (token === null) {
          this.noteAuthFailure("login");
          this.logOps("warn", "controller login failed", { ip: ws.__ip ?? "unknown" });
          this.send(ws, { v: 1, type: "auth.fail", reason: "token 无效或已过期" });
          ws.close(4001, "auth failed");
          return;
        }
        const username = this.auth.resolve(token);
        if (!username) {
          this.noteAuthFailure("login");
          this.logOps("warn", "controller login failed", { ip: ws.__ip ?? "unknown" });
          this.send(ws, { v: 1, type: "auth.fail", reason: "token 无效或已过期" });
          ws.close(4001, "auth failed");
          return;
        }
        this.controllers.set(ws, { username, socketId: ws.__socketId ?? "", roomId: null, memberId: null, memberName: username, token });
        this.store.audit("controller.login", username);
        this.send(ws, { v: 1, type: "auth.ok", user: { username } });
        this.sendDevices(ws, username);
        break;
      }
      case "devices.list": {
        if (!this.isAccountController(state)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
        }
        this.sendDevices(ws, state.username);
        break;
      }
      case "room.join": {
        if (!this.isAccountController(state)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
        }
        const badJoinField = badStringField(msg as unknown as Record<string, unknown>, ["deviceId", "code"]);
        if (badJoinField) {
          return this.send(ws, { v: 1, type: "error", code: "BAD_FIELD", message: `field must be a string: ${badJoinField}` });
        }
        const device = this.resolveDevice(state.username, msg);
        if (!device) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_NOT_FOUND, message: "设备不存在或验证码错误" });
        }
        const agentWs = this.agents.get(device.id);
        if (!agentWs || agentWs.readyState !== agentWs.OPEN) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_OFFLINE, message: "设备不在线" });
        }

        const canControlDevice =
          device.ownerId === state.username ||
          this.hasShareActionPermission(device.id, state.username, "canInput");

        // v6 UU session policy gate: remote toggle, busy conflict, takeover & multi-viewer.
        const existingRoom = this.rooms.getByDevice(device.id);
        const hasLiveExisting = Boolean(
          existingRoom &&
          existingRoom.controller &&
          existingRoom.controller.readyState === existingRoom.controller.OPEN &&
          existingRoom.controller !== ws,
        );
        const wantsTakeover = Boolean((msg as unknown as Record<string, unknown>).takeover);
        if (wantsTakeover && !canControlDevice) {
          return this.send(ws, {
            v: 1,
            type: "error",
            code: ErrorCodes.PERMISSION_DENIED,
            message: "共享权限不允许抢占当前远控会话",
          });
        }
        const decision = this.policy.canJoinDevice(device.id, {
          hasActiveRoom: hasLiveExisting,
          takeover: wantsTakeover,
          joinExisting: Boolean(msg.joinExisting),
        });
        if (!decision.allowed) {
          return this.send(ws, {
            v: 1,
            type: "error",
            code: decision.code ?? ErrorCodes.PERMISSION_DENIED,
            message: decision.message ?? "当前设备无法建立远控会话",
          });
        }

        // Multi-viewer join: if joinExisting is requested and room exists, attach as viewer.
        if (msg.joinExisting && existingRoom) {
          if (state.roomId && state.roomId !== existingRoom.id) {
            this.detachOrEndPreviousRoom(ws, state, "replaced by new room");
          }
          const member = this.rooms.addViewer(existingRoom, ws, state.memberName);
          this.registerRelayViewer(existingRoom, member);
          state.roomId = existingRoom.id;
          state.memberId = member.id;
          this.send(ws, { v: 1, type: "room.joined", room: this.rooms.meta(existingRoom, 0, 0), memberId: member.id, role: member.role });
          this.broadcastMembers(existingRoom);
          return;
        }

        if (hasLiveExisting && existingRoom && wantsTakeover) {
          this.store.audit("room.takeover", state.username, { deviceId: device.id, detail: `prevRoom=${existingRoom.id}` });
          this.rooms.end(existingRoom.id, "taken over by another controller");
          this.unregisterRelayRoom(existingRoom.id);
        }

        if (state.roomId) {
          this.detachOrEndPreviousRoom(ws, state, "replaced by new room");
        }
        const quality = msg.quality && isQuality(msg.quality) ? msg.quality : "hd";
        const room = this.rooms.create(device.id, device.name, device.ownerId, quality);
        this.registerRoomHash(room);
        const member = canControlDevice
          ? this.rooms.addController(room, ws, state.memberName)
          : this.rooms.addViewer(room, ws, state.memberName);
        this.registerRelayViewer(room, member);
        this.rooms.attachAgent(room, agentWs);
        state.roomId = room.id;
        state.memberId = member.id;
        this.store.audit("room.start", state.username, {
          deviceId: device.id,
          detail: `room=${room.id} quality=${quality}${canControlDevice ? "" : " viewOnly=true"}`,
        });
        this.send(agentWs, {
          v: 1,
          type: "room.request",
          roomId: room.id,
          quality,
          ...(canControlDevice ? {} : { viewOnly: true }),
        });
        console.log(`[hub] room ${room.id.slice(0, 8)} -> ${device.name}`);
        break;
      }
      case "room.quality": {
        const room = this.rooms.get(msg.roomId);
        if (!room || room.controller !== ws || !isQuality(msg.quality)) return;
        room.quality = msg.quality;
        if (room.agent && room.agent.readyState === room.agent.OPEN) {
          this.send(room.agent, { v: 1, type: "room.quality.set", roomId: room.id, quality: msg.quality });
        }
        break;
      }
      case "room.command": {
        const { room, denied } = this.resolveControllerRoom(ws, msg as unknown as Record<string, unknown>, state);
        if (denied || !room) return;
        if (this.isViewOnlySender(ws, room)) {
          return this.sendViewOnly(ws);
        }
        const cmdKind = (msg.command as { kind?: unknown } | undefined)?.kind;
        if (cmdKind === "power") {
          if (this.isAccountController(state) && !this.hasShareActionPermission(room.deviceId, state.username, "canPowerControl")) {
            return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不允许电源控制" });
          }
        } else {
          if (this.isAccountController(state) && !this.hasShareActionPermission(room.deviceId, state.username, "canInput")) {
            return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不允许控制命令" });
          }
        }
        if (!isRoomCommand(msg.command)) return;
        if (room.agent && room.agent.readyState === room.agent.OPEN) {
          this.send(room.agent, { v: 1, type: "room.command.set", roomId: room.id, command: msg.command });
        }
        break;
      }
      case "input": {
        const { room, denied } = this.resolveControllerRoom(ws, msg as unknown as Record<string, unknown>, state);
        if (denied || !room) return;
        if (this.isViewOnlySender(ws, room)) {
          return this.sendViewOnly(ws);
        }
        if (this.isAccountController(state) && !this.hasShareActionPermission(room.deviceId, state.username, "canInput")) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不允许远程输入" });
        }
        if (!room.agent || room.agent.readyState !== room.agent.OPEN) return;
        if (!isInputEvent(msg.event)) return;
        room.inputCount++;
        const key = `${room.id}:${msg.seq}`;
        this.pendingInput.set(key, Date.now());
        if (this.pendingInput.size > 4096) {
          const oldest = this.pendingInput.keys().next().value;
          if (oldest !== undefined) this.pendingInput.delete(oldest);
        }
        this.send(room.agent, { v: 1, type: "input", roomId: room.id, seq: msg.seq, event: msg.event });
        break;
      }
      case "room.end": {
        const room = this.rooms.get(msg.roomId);
        if (room && (room.controller === ws || room.agent === ws)) {
          this.maybeLockOnDisconnect(room, state?.username ?? "-");
          this.store.audit("room.end", state?.username ?? "-", { deviceId: room.deviceId, detail: `room=${room.id}` });
          this.rooms.end(room.id, "ended by controller");
          this.unregisterRelayRoom(room.id);
          if (state) {
            state.roomId = null;
            state.memberId = null;
          }
        }
        break;
      }
      default: {
        if ((msg as { type?: unknown }).type === "rtc.ice") {
          this.relayLegacyRtcIce(ws, msg as unknown as Record<string, unknown>);
        } else if (
          (msg as { type?: unknown }).type === "rtc.standby.offer" ||
          (msg as { type?: unknown }).type === "rtc.standby.answer" ||
          (msg as { type?: unknown }).type === "rtc.standby.candidate"
        ) {
          this.relayStandbyRtc(ws, msg as unknown as Record<string, unknown>);
        } else if ((msg as { type?: unknown }).type === "gamepad.rumble") {
          // Validated controller->agent haptics; invalid copies are dropped
          // here so they never fall through to the unvalidated V2 relay.
          this.relayGamepadRumbleController(ws, msg as unknown as Record<string, unknown>);
        } else if (
          isV11MessageType((msg as { type?: unknown }).type) ||
          (msg as { type?: unknown }).type === "clip.block_confirm"
        ) {
          this.onControllerV11Message(ws, msg as unknown as Record<string, unknown>);
        } else if (isV9MessageType((msg as { type?: unknown }).type)) {
          this.onControllerV9Message(ws, msg as unknown as Record<string, unknown>);
        } else if (
          isV8MessageType((msg as { type?: unknown }).type) ||
          (msg as { type?: unknown }).type === "plugin.list" ||
          (msg as { type?: unknown }).type === "plugin.command"
        ) {
          this.onV8Message(ws, msg as unknown as Record<string, unknown>);
        } else if (isControllerV2Message(msg) || isV6Message(msg) || isV7MessageType((msg as { type?: unknown }).type)) {
          this.onV2Message(ws, msg as unknown as Record<string, unknown>);
        }
        break;
      }
    }
  }

  // --- v2 relay: flat control messages routed by roomId -------------------

  private onV2Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = String(msg.type ?? "");
    const state = this.controllers.get(ws);
    const authScope = classifyControllerMessageAuth(type);
    // V13-10 defense in depth: the V2 fallthrough must not process
    // unauthenticated sockets (guest.join is the invite-presenting entry).
    if (authScope !== "auth-entry" && !this.isControllerAuthenticated(ws)) {
      return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
    }
    const isRoomScoped = authScope === "room-member" || authScope === "room-controller";
    const resolved = isRoomScoped
      ? this.resolveControllerRoom(ws, msg, state, { requireMember: true, notifyOnDenied: true })
      : this.resolveControllerRoom(ws, msg, state, { requireMember: true, notifyOnDenied: false });
    if (resolved.denied) return;
    const room = resolved.room;

    switch (type) {
      case "guest.create": {
        if (!this.isAccountController(state)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
        }
        if (this.blockViewerIfMember(ws, room)) return;
        const deviceId = asStr(msg.deviceId) || room?.deviceId;
        if (!deviceId) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_NOT_FOUND, message: "缺少目标设备" });
        }
        // V13-09: only the device owner may mint guest invites (mirrors REST).
        const guestDevice = this.store.getDeviceById(deviceId);
        if (!guestDevice) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_NOT_FOUND, message: "设备不存在" });
        }
        if (guestDevice.ownerId !== state.username) {
          this.store.audit("guest.create.denied", state.username, { deviceId });
          this.logOps("warn", "guest.create denied for non-owner", { username: state.username, deviceId });
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "仅设备所有者可创建访客邀请" });
        }
        const inv = this.store.createGuestInvite(deviceId, state.username, {
          requiresConfirmation: Boolean(msg.confirmRequired),
        });
        this.store.audit("guest.create", state.username, { deviceId, detail: `code=${inv.code} confirm=${inv.requiresConfirmation}` });
        this.send(ws, {
          v: 1,
          type: "guest.created",
          guestId: inv.token,
          code: inv.code,
          token: inv.token,
          expiresAt: inv.expiresAt,
          confirmRequired: inv.requiresConfirmation,
        });
        return;
      }

      case "guest.join": {
        const key = asStr(msg.token) ?? asStr(msg.code) ?? "";
        const inv = this.store.getGuestInvite(key);
        if (!inv) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_NOT_FOUND, message: "邀请码无效或已过期" });
        }
        const agentWs = this.agents.get(inv.deviceId);
        if (!agentWs || agentWs.readyState !== agentWs.OPEN) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_OFFLINE, message: "设备不在线" });
        }
        let targetRoom = this.rooms.getByDevice(inv.deviceId);
        const guestName = asStr(msg.name) ?? state?.username ?? "guest";
        if (!targetRoom) {
          const dev = this.store.getDeviceById(inv.deviceId);
          targetRoom = this.rooms.create(inv.deviceId, dev?.name ?? "remote", inv.ownerId, "hd");
          this.registerRoomHash(targetRoom);
          this.rooms.attachAgent(targetRoom, agentWs);
          this.send(agentWs, { v: 1, type: "room.request", roomId: targetRoom.id, quality: "hd" });
        }
        if (inv.requiresConfirmation) {
          const req = this.rooms.requestConfirm(targetRoom.id, guestName, inv.code);
          this.pendingGuestSockets.set(req.guestId, { ws, name: guestName, code: inv.code });
          const confirmMsg = {
            v: 1,
            type: "room.confirm.request",
            roomId: targetRoom.id,
            guestId: req.guestId,
            from: guestName,
            code: inv.code,
            guestName,
            fromName: guestName,
          };
          if (targetRoom.agent && this.isOpen(targetRoom.agent)) this.send(targetRoom.agent, confirmMsg);
          this.sendToMembers(targetRoom, confirmMsg);
          return;
        }
        this.store.markGuestInviteUsed(inv.token);
        this.attachGuest(targetRoom, ws, guestName);
        return;
      }

      case "room.confirm.reply": {
        this.handleConfirmReply(asStr(msg.guestId) ?? "", Boolean(msg.approved), typeof msg.reason === "string" ? msg.reason : undefined, ws);
        return;
      }

      case "room.control_mode": {
        if (!room) return;
        const member = this.rooms.memberOf(room, ws);
        if (!member) return;
        const mode = msg.mode === "view" ? "view" : "control";
        if (mode === "control") {
          const targetId = typeof msg.controllerId === "string" && msg.controllerId ? msg.controllerId : member.id;
          const target = this.rooms.findMember(room, targetId);
          const senderCanControl = this.canSocketHoldControl(ws, room);
          const targetCanControl = target ? this.canSocketHoldControl(target.ws as RoleSocket, room) : false;
          // Only control-capable members may claim or receive the controller seat.
          if ((room.controller === ws || room.controller === null) && senderCanControl && targetCanControl) {
            this.rooms.setControl(room, targetId);
          } else {
            return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "无权切换控制权" });
          }
        } else if (room.controller === ws) {
          // Current controller steps down to viewer.
          member.role = "viewer";
          room.controller = null;
          room.controllerId = null;
        }
        this.broadcastMembers(room);
        this.sendToMembers(room, {
          v: 1,
          type: "room.control_mode",
          roomId: room.id,
          controllerId: room.controllerId,
          mode: room.controllerId ? "control" : "view",
        });
        return;
      }

      case "host.unlock": {
        if (!room) return;
        // Viewer gate: non-members (PERMISSION_DENIED) and read-only members
        // (VIEW_ONLY) may never unlock the host — mirrors the v11 gate.
        if (this.blockNonControllerInRoom(ws, room)) return;
        const devPolicy = this.policy.getPolicy(room.deviceId);
        const credential = typeof msg.credential === "string" ? msg.credential : "";
        const verifyOnly = Boolean(msg.verifyOnly);
        if (devPolicy.requireUnlockPin) {
          const verdict = this.policy.verifyUnlockCredential(room.deviceId, credential);
          this.store.audit("host.unlock", state?.username ?? "-", {
            deviceId: room.deviceId,
            detail: `ok=${verdict.ok} verifyOnly=${verifyOnly}`,
          });
          this.send(ws, {
            v: 1,
            type: "host.unlock.ack",
            roomId: room.id,
            ok: verdict.ok,
            unlocked: verdict.ok && !verifyOnly,
            message: verdict.message,
          });
          if (verdict.ok && !verifyOnly && room.agent && this.isOpen(room.agent)) {
            this.send(room.agent, { v: 1, type: "host.unlock", roomId: room.id, credential: "", verifyOnly: false });
          }
          return;
        }
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, { ...msg, v: 1, roomId: room.id });
        }
        return;
      }

      case "power.cancel": {
        if (!room) return;
        if (!this.rooms.isController(room, ws)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权执行此操作" });
        }
        const cancelResult = this.policy.cancelPower(room.deviceId);
        this.store.audit("power.cancel", state?.username ?? "-", { deviceId: room.deviceId, detail: cancelResult.message });
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, { v: 1, type: "power.cancel", roomId: room.id });
        }
        this.sendToMembers(room, {
          v: 1,
          type: "room.command.ack",
          roomId: room.id,
          command: "power.cancel",
          applied: cancelResult.cancelled,
          message: cancelResult.message,
        });
        return;
      }

      case "annotate.stroke":
      case "annotate.clear":
      case "annotate.mode": {
        if (!room) return;
        if (state && !this.hasShareActionPermission(room.deviceId, state.username, "canAnnotate")) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不允许屏幕批注" });
        }
        if (CONTROLLER_ONLY_V2.has(type) && !this.rooms.isController(room, ws)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权执行此操作" });
        }
        const payload = { ...msg, v: 1, roomId: room.id };
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, payload);
        }
        // Multi-viewer whiteboard fan-out to peer controllers (excluding sender)
        for (const m of room.members.values()) {
          if (m.ws !== ws && this.isOpen(m.ws as RoleSocket)) {
            this.send(m.ws as RoleSocket, payload);
          }
        }
        return;
      }

      case "clipboard.history.sync": {
        if (!room) return;
        if (this.blockNonControllerInRoom(ws, room)) return;
        const payload = { ...msg, v: 1, roomId: room.id };
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, payload);
        }
        for (const m of room.members.values()) {
          if (m.ws !== ws && this.isOpen(m.ws as RoleSocket)) {
            this.send(m.ws as RoleSocket, payload);
          }
        }
        return;
      }

      case "chat.message":
      case "chat.ack":
      case "chat.typing": {
        if (!room) return;
        const payload = { ...msg, v: 1, roomId: room.id };
        if (room.agent && this.isOpen(room.agent)) {
          this.send(room.agent, payload);
        }
        for (const m of room.members.values()) {
          if (m.ws !== ws && this.isOpen(m.ws as RoleSocket)) {
            this.send(m.ws as RoleSocket, payload);
          }
        }
        return;
      }

      case "relay.nodes": {
        if (!room) return;
        const nodes = this.listRelayNodes(room.id);
        this.send(ws, {
          v: 1,
          type: "relay.nodes",
          roomId: room.id,
          currentNodeId: this.roomRelayNode.get(room.id) ?? nodes[0]?.id ?? "self-hosted-primary",
          nodes,
        });
        return;
      }

      case "relay.switch": {
        if (!room) return;
        if (!this.rooms.isController(room, ws)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权切换中转节点" });
        }
        const targetNodeId = typeof msg.targetNodeId === "string" ? msg.targetNodeId : "";
        const previousNodeId = this.roomRelayNode.get(room.id) ?? "self-hosted-primary";
        const selected = this.relayPool ? this.relayPool.select({ preferredId: targetNodeId }) : null;
        const ok = Boolean(targetNodeId) && (!this.relayPool || selected?.id === targetNodeId || this.relayPool.listNodes().some((n) => n.id === targetNodeId));
        const activeNodeId = ok ? targetNodeId : previousNodeId;
        if (ok) {
          this.roomRelayNode.set(room.id, activeNodeId);
          this.store.audit("relay.switch", state?.username ?? "-", { deviceId: room.deviceId, detail: `${previousNodeId}->${activeNodeId}` });
        }
        const ack = {
          v: 1,
          type: "relay.switch.ack",
          roomId: room.id,
          ok,
          activeNodeId,
          previousNodeId,
          estimatedRttMs: selected?.rttMs ?? 0,
          message: ok ? `已切换至中转节点 ${activeNodeId}` : `目标节点 ${targetNodeId} 不可用`,
        };
        this.sendToMembers(room, ack);
        if (room.agent && this.isOpen(room.agent)) this.send(room.agent, ack);
        return;
      }

      case "agent.update.apply":
      case "agent.update.check":
      case "update": {
        if (!this.isAccountController(state)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.UNAUTHORIZED, message: "请先登录" });
        }
        const updateDeviceId = asStr(msg.deviceId);
        const updateRoom = room ?? (updateDeviceId ? this.rooms.getByDevice(updateDeviceId) : null) ?? (state.roomId ? this.rooms.get(state.roomId) : null);
        if (this.blockViewerIfMember(ws, updateRoom)) return;
        const targetDeviceId = updateDeviceId || room?.deviceId || "";
        const dev = targetDeviceId ? this.store.getDeviceById(targetDeviceId) : null;
        if (!dev || dev.ownerId !== state.username) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "仅设备所有者可触发远程更新" });
        }
        const agentWs = this.agents.get(dev.id);
        if (!agentWs || !this.isOpen(agentWs)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.DEVICE_OFFLINE, message: "设备不在线" });
        }
        this.store.audit(type, state.username, { deviceId: dev.id, detail: String(msg.targetVersion ?? "") });
        this.send(agentWs, { ...msg, v: 1, deviceId: dev.id });
        return;
      }

      case "e2ee.hello": {
        if (!room || !room.agent || !this.isOpen(room.agent)) return;
        const member = this.rooms.memberOf(room, ws);
        if (!member) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "非房间成员" });
        }
        // Exempt verified room members (including read-only viewers) from
        // blockViewerIfMember so they can negotiate a pairwise KEK with the
        // agent and receive the wrapped room media key. Stamp memberId so
        // e2ee.ack and room key rotation updates route unicast back.
        this.send(room.agent, { ...msg, v: 1, roomId: room.id, memberId: member.id });
        return;
      }

      default: {
        if (type === "gamepad.rumble" && this.relayGamepadRumbleController(ws, msg)) {
          return;
        }
        if (!room || !room.agent || !this.isOpen(room.agent)) return;
        if (CONTROLLER_ONLY_V2.has(type) && !this.rooms.isController(room, ws)) {
          return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权执行此操作" });
        }
        if (this.isAccountController(state)) {
          const permKey = this.requiredSharePermissionFor(type);
          if (permKey && !this.hasShareActionPermission(room.deviceId, state.username, permKey)) {
            return this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "共享权限不足" });
          }
        }
        // Viewer gate (audit): no remaining default-relayed type may reach
        // the agent from a non-member or read-only room member.
        if (this.blockNonControllerInRoom(ws, room)) return;
        const tunnelId = typeof msg.tunnelId === "string" ? msg.tunnelId : "";
        if (type === "tunnel.open" && tunnelId) {
          this.activeTunnels.set(`${room.id}:${tunnelId}`, { roomId: room.id, tunnelId, openedAt: Date.now() });
        } else if (type === "tunnel.close" && tunnelId) {
          this.activeTunnels.delete(`${room.id}:${tunnelId}`);
        }
        // Flat relay controller -> agent (ensure roomId & v:1 are stamped).
        this.send(room.agent, { ...msg, v: 1, roomId: room.id });
        return;
      }
    }
  }

  /**
   * Agent -> controller haptics: a valid v7 `gamepad.rumble` must reach the
   * room's controllers verbatim (agent is the source; controllers vibrate).
   * Returns true when handled. Validation via isGamepadRumbleMsg; room is
   * resolved from msg.roomId, else the agent's live room.
   */
  private relayGamepadRumbleAgent(ws: RoleSocket, msg: Record<string, unknown>): boolean {
    if (!isGamepadRumbleMsg(msg)) return false;
    const rumble = msg as unknown as GamepadRumbleMsg;
    const room =
      (rumble.roomId ? this.rooms.get(rumble.roomId) : null) ?? this.rooms.byAgent(ws);
    if (!room || room.agent !== ws) return false;
    this.sendToMembers(room, { ...msg, v: 1, roomId: room.id });
    return true;
  }

  /** Controller-held pad slot (0..3) when msg carries otherwise-valid rumble fields. */
  private relayGamepadRumbleController(ws: RoleSocket, msg: Record<string, unknown>): boolean {
    if (!isGamepadRumbleMsg(msg)) return false;
    const rumble = msg as unknown as GamepadRumbleMsg;
    const state = this.controllers.get(ws) ?? null;
    const roomId = rumble.roomId || state?.roomId || "";
    const room = roomId ? this.rooms.get(roomId) : null;
    if (!room || !this.rooms.memberOf(room, ws)) return false;
    if (room.agent && this.isOpen(room.agent)) {
      this.send(room.agent as RoleSocket, { ...msg, v: 1, roomId: room.id });
    }
    return true;
  }

  private onAgentV2Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = String(msg.type ?? "");
    if (type === "gamepad.rumble" && this.relayGamepadRumbleAgent(ws, msg)) {
      return;
    }
    if (type === "room.confirm.reply") {
      this.handleConfirmReply(asStr(msg.guestId) ?? "", Boolean(msg.approved), typeof msg.reason === "string" ? msg.reason : undefined, ws);
      return;
    }
    // v7 device-scoped telemetry & update status (works even when no room is active)
    const deviceId = ws.__device?.id ?? "";
    if (type === "agent.health" && deviceId) {
      const snap = { ...msg, v: 1, deviceId } as unknown as AgentHealthMsg;
      this.agentHealth.set(deviceId, snap);
      const room = this.resolveAgentRoom(ws, msg);
      if (room) this.sendToMembers(room, { ...snap, roomId: room.id });
      return;
    }
    if (type === "agent.update.status" && deviceId) {
      const st = { ...msg, v: 1, deviceId } as unknown as AgentUpdateStatusMsg;
      this.agentUpdateStatus.set(deviceId, st);
      const room = this.rooms.byAgent(ws);
      if (room) this.sendToMembers(room, st);
      const dev = this.store.getDeviceById(deviceId);
      if (dev) {
        for (const [cws, cstate] of this.controllers) {
          if (this.isAccountController(cstate) && cstate.username === dev.ownerId && this.isOpen(cws)) this.send(cws, st);
        }
      }
      return;
    }
    const room = this.resolveAgentRoom(ws, msg);
    if (!room) return;
    const tunnelId = typeof msg.tunnelId === "string" ? msg.tunnelId : "";
    if ((type === "tunnel.close" || type === "tunnel.error") && tunnelId) {
      this.activeTunnels.delete(`${room.id}:${tunnelId}`);
    }
    if ((type === "e2ee.ack" || type === "e2ee.room_key") && typeof msg.memberId === "string" && msg.memberId) {
      const target = this.rooms.findMember(room, msg.memberId);
      if (target && this.isOpen(target.ws)) {
        this.send(target.ws as RoleSocket, { ...msg, v: 1, roomId: room.id });
      }
      return;
    }
    this.sendToMembers(room, { ...msg, v: 1, roomId: room.id });
  }

  private handleConfirmReply(guestId: string, approved: boolean, reason?: string, sender?: RoleSocket) {
    // V13-08: only the room's agent socket or the device owner may resolve a
    // confirm; a guest can never approve itself (or another guest). Peek
    // first so a denied attempt does not consume the pending request.
    const peek = this.rooms.getConfirm(guestId);
    if (!peek) return;
    const peekRoom = this.rooms.get(peek.roomId);
    // Viewer gate: a read-only room member may not approve guests, even
    // when it happens to be the device owner's second socket.
    if (sender && sender.__role === "controller" && peekRoom && this.rooms.memberOf(peekRoom, sender) && !this.rooms.isController(peekRoom, sender)) {
      this.sendViewOnly(sender);
      this.logOps("warn", "room.confirm.reply denied for viewer", { guestId, roomId: peek.roomId });
      return;
    }
    const parkedPeek = this.pendingGuestSockets.get(guestId);
    const peekDevice = peekRoom ? this.store.getDeviceById(peekRoom.deviceId) : null;
    const ownerName = peekDevice?.ownerId ?? peekRoom?.owner ?? "";
    const senderState = sender ? this.controllers.get(sender) : undefined;
    const isAgentSender = !!(
      sender &&
      peekRoom &&
      (peekRoom.agent === sender ||
        (sender.__device?.id === peekRoom.deviceId && this.agents.get(peekRoom.deviceId) === sender))
    );
    const isOwnerSender = !!(this.isAccountController(senderState) && ownerName && senderState.username === ownerName);
    const isSelfApproval = !!(sender && parkedPeek && parkedPeek.ws === sender);
    if (!sender || isSelfApproval || (!isAgentSender && !isOwnerSender)) {
      if (sender) {
        this.send(sender, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "无权确认访客请求" });
      }
      this.store.audit(
        "room.confirm.reply.denied",
        senderState?.username ?? (sender?.__device ? `agent:${sender.__device.id}` : "-"),
        { deviceId: peekRoom?.deviceId, detail: `guestId=${guestId}` },
      );
      this.logOps("warn", "room.confirm.reply denied", { guestId, roomId: peek.roomId });
      return;
    }
    const req = this.rooms.resolveConfirm(guestId);
    if (!req) return;
    const room = this.rooms.get(req.roomId);
    const parked = this.pendingGuestSockets.get(guestId);
    this.pendingGuestSockets.delete(guestId);

    if (room && room.agent && this.isOpen(room.agent)) {
      this.send(room.agent, { v: 1, type: "room.confirm.reply", roomId: room.id, guestId, approved, reason });
    }
    if (!parked) return;
    if (approved && room) {
      this.store.markGuestInviteUsed(req.code);
      this.attachGuest(room, parked.ws, parked.name);
    } else {
      this.send(parked.ws, {
        v: 1,
        type: "error",
        code: ErrorCodes.PERMISSION_DENIED,
        message: reason || "远端拒绝了协助请求",
      });
    }
  }

  private attachGuest(room: Room, ws: RoleSocket, guestName: string) {
    let state = this.controllers.get(ws);
    if (!state) {
      const socketId = ws.__socketId ?? "";
      state = {
        username: `guest:${socketId || "anon"}`,
        socketId,
        roomId: null,
        memberId: null,
        memberName: guestName,
        isGuest: true,
      };
      this.controllers.set(ws, state);
    }
    const member = room.controller === null ? this.rooms.addController(room, ws, guestName) : this.rooms.addViewer(room, ws, guestName);
    this.registerRelayViewer(room, member);
    state.roomId = room.id;
    state.memberId = member.id;
    state.memberName = guestName;
    this.send(ws, { v: 1, type: "room.joined", room: this.rooms.meta(room, 0, 0), memberId: member.id, role: member.role });
    this.broadcastMembers(room);
  }

  // --- binary media relay -------------------------------------------------

  private onBinaryFrame(ws: RoleSocket, buf: Buffer) {
    const header = decodeHeader(buf);
    if (!header) return;
    // v14 graft: fast zero-copy YRM1 validation (magic + bounds + room hash)
    // before any routing work; decodeHeader above already parsed the fields.
    if (!validateYrm1Frame(buf, header.roomId)) return;

    // v8 binary types routed by direction (FrameType 9..13).
    const isV8AgentToController =
      header.type === FrameType.VIDEO_H265 ||
      header.type === FrameType.VIDEO_AV1 ||
      header.type === FrameType.CURSOR_SHAPE ||
      header.type === FrameType.MEDIA_FEEDBACK;
    const isV8ControllerToAgent =
      header.type === FrameType.MEDIA_FEEDBACK || header.type === FrameType.AUDIO_MIC_OPUS;

    // Controller -> Agent binary frames: FILE_CHUNK uploads, v3 TUNNEL_DATA,
    // v8 MEDIA_FEEDBACK (NACK/PLI/FIR/FEC) + AUDIO_MIC_OPUS, and bidirectional E2EE_WRAPPED.
    if (ws.__role === "controller") {
      const allowedTypes = new Set<number>([FrameType.FILE_CHUNK, FrameType.TUNNEL_DATA, FrameType.E2EE_WRAPPED]);
      if (isV8ControllerToAgent) allowedTypes.add(header.type);
      if (!allowedTypes.has(header.type)) return;
      // V13-10: unauthenticated controller sockets must not relay binary either.
      if (!this.isControllerAuthenticated(ws)) return;
      const state = this.controllers.get(ws);
      // I4a (binary twin): a revoked-token socket must not relay binary either.
      if (state?.token && this.evictIfTokenRevoked(ws, state)) return;
      const keyed = this.roomByFrameHash(header.roomId);
      const room = keyed ?? (state?.roomId ? this.rooms.get(state.roomId) : null);
      if (!room || !room.agent || !this.isOpen(room.agent)) return;
      // Membership is mandatory — never relay into a room the sender is not in.
      if (!room.members.has(ws.__socketId ?? "")) {
        // Legacy fallback: state roomId membership via roomsOfController.
        if (!this.rooms.roomsOfController(ws).some((r) => r.id === room.id)) return;
      }
      if (header.type === FrameType.FILE_CHUNK) {
        if (this.isViewOnlySender(ws, room)) return;
        if (!this.rooms.isController(room, ws)) return;
        if (this.isAccountController(state) && !this.hasShareActionPermission(room.deviceId, state.username, "canTransferFiles")) return;
      } else if (header.type === FrameType.TUNNEL_DATA) {
        if (this.isViewOnlySender(ws, room)) return;
        if (!this.rooms.isController(room, ws)) return;
        if (this.isAccountController(state) && !this.hasShareActionPermission(room.deviceId, state.username, "canInput")) return;
      } else if (header.type === FrameType.AUDIO_MIC_OPUS || header.type === FrameType.E2EE_WRAPPED) {
        // Mic and E2EE_WRAPPED require a non-view-only sender (handles guest-assist
        // tickets with canGuestInput, active controller check, owner, and share canInput).
        if (this.isViewOnlySender(ws, room)) return;
      }
      room.agent.send(buf, { binary: true });
      this.stats.bytes += buf.length;
      this.stats.frames++;
      this.noteFrameRelayed(buf.length);
      if (header.type === FrameType.TUNNEL_DATA) {
        this.tunnelBytes += buf.length;
        this.tunnelFrames++;
      }
      return;
    }

    // Agent -> Controllers binary fan-out (v1..v8).
    if (ws.__role !== "agent" || !ws.__device) return;
    const keyedRoom = this.roomByFrameHash(header.roomId);
    const room = keyedRoom ?? this.rooms.byAgent(ws);
    if (!room) return;
    if (keyedRoom && room.agent !== ws) return;
    // AUDIO_MIC_OPUS is controller->agent only; drop agent-originated copies.
    if (header.type === FrameType.AUDIO_MIC_OPUS) return;
    void isV8AgentToController;

    const isKeyframe = (header.flags & FrameFlags.KEYFRAME) !== 0;
    const isTunnel = header.type === FrameType.TUNNEL_DATA;
    const isNonDroppableE2ee =
      header.type === FrameType.E2EE_WRAPPED &&
      (header.flags & FrameFlags.DROPPABLE) === 0;
    const neverDrop = isKeyframe || isTunnel || header.type === FrameType.FILE_CHUNK || header.type === FrameType.AUDIO_OPUS || isNonDroppableE2ee || header.type === FrameType.CURSOR_SHAPE || header.type === FrameType.MEDIA_FEEDBACK;
    let delivered = 0;

    // Legacy-compatible fanout (never-drop types + engine-invalid fallback).
    const fanoutLegacy = (): number => {
      let n = 0;
      for (const m of room.members.values()) {
        const sock = m.ws as RoleSocket;
        if (sock.readyState !== sock.OPEN) continue;
        if (sock.bufferedAmount > BACKPRESSURE_BYTES && !neverDrop) {
          this.stats.dropped++;
          continue;
        }
        try {
          sock.send(buf, { binary: true });
        } catch {
          continue;
        }
        n++;
      }
      return n;
    };

    if (!neverDrop) {
      // v14 relay engine (Arena #2): zero-copy shared-buffer fanout with
      // two-tier watermark backpressure. Over-hard slow readers are evicted
      // (close 1013) by the engine after consecutive over-hard frames.
      const routed = this.relayEngine.routeBinaryFrame(room.id, buf);
      if (!routed.invalid) {
        delivered = routed.delivered;
        if (routed.dropped > 0) this.stats.dropped += routed.dropped;
      } else {
        // Engine exact-length contract rejected (e.g. trailing bytes):
        // preserve decodeHeader-compatible routing via the legacy loop.
        delivered = fanoutLegacy();
      }
    } else {
      delivered = fanoutLegacy();
    }

    this.stats.bytes += buf.length;
    this.stats.frames++;
    this.noteFrameRelayed(buf.length);
    if (isTunnel) {
      this.tunnelBytes += buf.length;
      this.tunnelFrames++;
    }
    room.frameCount++;
    if (delivered === 0) this.stats.dropped++;
  }

  // --- observability ------------------------------------------------------

  getStats(): RelayStats {
    return {
      bytesPerSec: this.stats.lastBytesPerSec || this.stats.bytes,
      framesPerSec: this.stats.lastFramesPerSec || this.stats.frames,
      totalBytes: this.stats.totalBytes + this.stats.bytes,
      totalFrames: this.stats.totalFrames + this.stats.frames,
      droppedFrames: this.stats.dropped,
    };
  }

  getMetrics() {
    return {
      onlineAgents: this.agents.size,
      connectedControllers: this.controllers.size,
      activeRooms: this.rooms.countRooms(),
      registeredDevices: this.store.countDevices(),
      activeTunnels: this.activeTunnels.size,
      tunnelBytes: this.tunnelBytes,
      tunnelFrames: this.tunnelFrames,
      relay: this.getStats(),
    };
  }

  /**
   * I4a eviction: close every controller socket bound to `token` with
   * code 4001 (`session_revoked`), cleaning up room memberships. Returns
   * the number of sockets evicted. Called from REST logout.
   */
  evictToken(token: string): number {
    if (typeof token !== "string" || !token) return 0;
    let evicted = 0;
    for (const [ws, state] of [...this.controllers]) {
      if (state.token !== token) continue;
      evicted++;
      this.evictControllerSocket(ws, state);
    }
    return evicted;
  }

  /**
   * I4a eviction by user: close every token-bound controller socket for
   * `username` with code 4001 (`session_revoked`). Called from REST
   * logout-all. Returns the number of sockets evicted.
   */
  evictUser(username: string): number {
    if (typeof username !== "string" || !username) return 0;
    let evicted = 0;
    for (const [ws, state] of [...this.controllers]) {
      if (state.username !== username || !state.token) continue;
      evicted++;
      this.evictControllerSocket(ws, state);
    }
    return evicted;
  }

  /** True (and evicts) when the socket's stored bearer no longer resolves. */
  private evictIfTokenRevoked(ws: RoleSocket, state: ControllerState): boolean {
    if (!state.token) return false;
    let valid = false;
    try {
      valid = !!this.auth.resolve(state.token);
    } catch {
      valid = false;
    }
    if (valid) return false;
    this.evictControllerSocket(ws, state);
    return true;
  }

  /** Notify + detach + close (4001) one bound controller socket. */
  private evictControllerSocket(ws: RoleSocket, state: ControllerState): void {
    try {
      this.send(ws, { v: 1, type: "auth.fail", reason: "token_revoked" });
    } catch {}
    const affected = this.rooms.roomsOfController(ws);
    for (const r of affected) {
      const member = this.rooms.memberOf(r, ws);
      if (member?.wsId) {
        this.unregisterRelayViewer(r.id, member.wsId);
      }
    }
    for (const [gid, entry] of [...this.pendingGuestSockets]) {
      if (entry.ws === ws) this.pendingGuestSockets.delete(gid);
    }
    for (const [rid, entry] of [...this.pendingAssistSockets]) {
      if (entry.ws === ws) this.pendingAssistSockets.delete(rid);
    }
    const ticketId = this.assistGuestTickets.get(ws);
    if (ticketId) {
      this.assistGuestTickets.delete(ws);
      try {
        this.guestAssist.revokeTicket(ticketId, "session_revoked");
      } catch {}
    }
    this.controllers.delete(ws);
    for (const r of affected) {
      if (r.members.size <= 1) this.maybeLockOnDisconnect(r, state.username);
    }
    this.rooms.detachController(ws, (r, member) => this.canSocketHoldControl(member.ws as RoleSocket, r));
    for (const r of affected) {
      if (this.rooms.get(r.id)) this.broadcastMembers(r);
      else this.unregisterRelayRoom(r.id);
    }
    try {
      ws.close(4001, "session_revoked");
    } catch {}
    this.syncOpsGauges();
  }

  private flushStats() {
    // Prune relay-engine rooms whose hub room has ended.
    for (const relayRoomId of [...this.relayEngineViewers.keys()]) {
      if (!this.rooms.get(relayRoomId)) {
        try {
          this.relayEngine.unregisterRoom(relayRoomId);
        } catch {}
        this.relayEngineViewers.delete(relayRoomId);
      }
    }
    this.stats.lastBytesPerSec = this.stats.bytes;
    this.stats.lastFramesPerSec = this.stats.frames;
    this.stats.totalBytes += this.stats.bytes;
    this.stats.totalFrames += this.stats.frames;
    this.stats.bytes = 0;
    this.stats.frames = 0;
    // Periodic gauge refresh so devicesOnline/sessionsActive track room churn
    // that happens outside hello/close (joins, ends, takeovers).
    this.syncOpsGauges();
  }

  getAgentHealth(deviceId: string): AgentHealthMsg | null {
    return this.agentHealth.get(deviceId) ?? null;
  }

  getAgentUpdateStatus(deviceId: string): AgentUpdateStatusMsg | null {
    return this.agentUpdateStatus.get(deviceId) ?? null;
  }

  /** v12: latest cached thumbnail for a device (copy), or null if none yet. */
  getDeviceThumbnail(deviceId: string): DeviceThumbnail | null {
    const thumb = this.deviceThumbnails.get(deviceId);
    return thumb ? { ...thumb } : null;
  }

  /**
   * v12: handle an agent-originated `device.thumbnail`. Only authenticated
   * agents (hello set `__device`) may publish, only for their own deviceId,
   * and only `data:image/...` payloads up to 256 KiB are cached/broadcast
   * to the device owner's connected controller clients.
   */
  private onDeviceThumbnail(ws: RoleSocket, msg: Record<string, unknown>) {
    const device = ws.__device;
    if (!device) return;
    const claimed = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : device.id;
    if (claimed !== device.id) return;
    const dataUrl =
      typeof msg.dataUrl === "string" ? msg.dataUrl : typeof msg.thumbnail === "string" ? msg.thumbnail : "";
    if (!dataUrl.startsWith("data:image/") || dataUrl.length > DEVICE_THUMBNAIL_MAX_BYTES) return;
    const toDim = (v: unknown): number =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(16384, Math.round(v)) : 0;
    const width = toDim(msg.width);
    const height = toDim(msg.height);
    const updatedAt =
      typeof msg.updatedAt === "number" && Number.isFinite(msg.updatedAt) && msg.updatedAt > 0
        ? Math.round(msg.updatedAt)
        : Date.now();
    const thumb: DeviceThumbnail = {
      dataUrl,
      width,
      height,
      sha256: createHash("sha256").update(dataUrl).digest("hex"),
      updatedAt,
    };
    this.deviceThumbnails.set(device.id, thumb);
    while (this.deviceThumbnails.size > DEVICE_THUMBNAIL_MAX_COUNT) {
      let evicted = false;
      for (const key of this.deviceThumbnails.keys()) {
        if (key !== device.id) {
          this.deviceThumbnails.delete(key);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
    const out = { v: 1, type: "device.thumbnail", deviceId: device.id, dataUrl, width, height, updatedAt };
    for (const [cws, cstate] of this.controllers) {
      if (this.isAccountController(cstate) && cstate.username === device.ownerId && this.isOpen(cws)) this.send(cws, out);
    }
  }

  sendAgentUpdate(deviceId: string, msg: Record<string, unknown>): boolean {
    const agentWs = this.agents.get(deviceId);
    if (!agentWs || !this.isOpen(agentWs)) return false;
    this.send(agentWs, { ...msg, v: 1, deviceId });
    return true;
  }

  // --- v8 public helpers (REST layer in index.ts) --------------------------

  /** Whether an agent socket is live for a device. */
  isAgentOnline(deviceId: string): boolean {
    const ws = this.agents.get(deviceId);
    return !!ws && this.isOpen(ws);
  }

  /** Send an arbitrary control message to a live agent by deviceId. */
  sendToAgent(deviceId: string, msg: Record<string, unknown>): boolean {
    const agentWs = this.agents.get(deviceId);
    if (!agentWs || !this.isOpen(agentWs)) return false;
    this.send(agentWs, { ...msg, v: 1, deviceId });
    return true;
  }

  /** Attach a controller socket to an existing room as viewer (REST fleet/wall). */
  attachControllerToRoom(roomId: string, ws: RoleSocket, name: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const member = this.rooms.addViewer(room, ws, name);
    this.registerRelayViewer(room, member);
    const state = this.controllers.get(ws);
    if (state) {
      state.roomId = room.id;
      state.memberId = member.id;
    }
    this.broadcastMembers(room);
    return true;
  }

  /** Room meta lookup for REST handlers. */
  getRoom(roomId: string): Room | null {
    return this.rooms.get(roomId);
  }

  getRoomByDevice(deviceId: string): Room | null {
    return this.rooms.getByDevice(deviceId);
  }

  /** Push a watermark config to room members + agent (REST /security/watermark). */
  pushWatermark(roomId: string, cfg: Record<string, unknown>): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const msg = { ...cfg, v: 1, roomId: room.id };
    this.sendToMembers(room, msg);
    if (room.agent && this.isOpen(room.agent)) this.send(room.agent, msg);
    return true;
  }

  /** Mirror a store audit event into the hash-chained v8 ledger. */
  mirrorAudit(kind: string, actor: string, opts?: { deviceId?: string; detail?: string; ip?: string }): void {
    try {
      this.zeroTrust.auditEvent(kind, actor, {
        ...(opts?.deviceId ? { deviceId: opts.deviceId } : {}),
        ...(opts?.ip ? { ip: opts.ip } : {}),
        ...(opts?.detail !== undefined ? { detail: opts.detail } : {}),
      });
    } catch {}
  }

  listRelayNodes(roomId?: string) {
    const poolNodes = this.relayPool ? this.relayPool.listNodes() : [];
    const currentId = roomId ? this.roomRelayNode.get(roomId) : undefined;
    return poolNodes.map((n, idx) => ({
      id: n.id,
      region: n.region,
      label: `${n.region} (${n.id})`,
      endpoint: `${n.protocol}://${n.host}`,
      rttMs: Math.round(n.rttMs),
      lossPct: n.healthy ? 0 : 100,
      loadPct: n.capacity ? Math.min(100, Math.round((n.activeSessions / n.capacity) * 100)) : 0,
      available: n.healthy,
      recommended: currentId ? n.id === currentId : idx === 0,
    }));
  }

  private hasShareActionPermission(deviceId: string, username: string, action: keyof SharePermissions): boolean {
    const dev = this.store.getDeviceById(deviceId);
    if (!dev) return false;
    return this.shares.canPerformAction(deviceId, username, dev.ownerId, action);
  }

  private requiredSharePermissionFor(type: string): keyof SharePermissions | null {
    if (
      type === "input.stylus" ||
      type === "input.touch" ||
      type === "input.shortcut" ||
      type === "gamepad.state" ||
      type === "tunnel.open" ||
      type === "tunnel.close" ||
      type === "clipboard.sync" ||
      type === "clipboard.image" ||
      type === "clipboard.history.pin"
    ) {
      return "canInput";
    }
    if (type.startsWith("file.") || type === "clipboard.files") return "canTransferFiles";
    if (type.startsWith("pty.")) return "canRunTerminal";
    if (type === "power.cancel") return "canPowerControl";
    return null;
  }

  // --- helpers ------------------------------------------------------------

  private resolveDevice(username: string, msg: { deviceId?: string; code?: string }): DeviceRecord | null {
    const deviceIdStr = asStr(msg.deviceId);
    const codeStr = asStr(msg.code);
    if (deviceIdStr) {
      const d = this.store.getDeviceById(deviceIdStr);
      if (!d) return null;
      if (d.ownerId === username) return d;
      if (this.shares.getEffectiveAccess(d.id, username, d.ownerId).allowed) return d;
      return null;
    }
    if (codeStr) {
      return this.store.findDeviceByCode(codeStr);
    }
    return null;
  }

  private sendToMembers(room: Room, obj: unknown) {
    const raw = JSON.stringify(obj);
    for (const m of room.members.values()) {
      if (this.isOpen(m.ws)) m.ws.send(raw);
    }
  }

  private broadcastMembers(room: Room) {
    const members = this.rooms.membersList(room);
    const payload = {
      v: 1,
      type: "room.members",
      roomId: room.id,
      members,
      count: members.length,
      controllerId: room.controllerId,
    };
    this.sendToMembers(room, payload);
    if (room.agent && this.isOpen(room.agent)) {
      this.send(room.agent as RoleSocket, payload);
    }
  }

  private broadcastDeviceStatus(device: DeviceRecord) {
    const info = {
      id: device.id,
      name: device.name,
      os: device.os,
      online: device.online,
      lastSeen: device.lastSeen,
      pairingCode: device.pairingCode,
    };
    for (const [ws, state] of this.controllers) {
      if (this.isAccountController(state) && state.username === device.ownerId && this.isOpen(ws)) {
        this.send(ws, { v: 1, type: "device.status", device: info });
      }
    }
  }

  private sendDevices(ws: RoleSocket, username: string) {
    const owned = this.store.listDevices(username).map((d) => ({
      id: d.id,
      name: d.name,
      os: d.os,
      online: d.online,
      lastSeen: d.lastSeen,
      pairingCode: d.pairingCode,
      shared: false,
    }));
    const seen = new Set(owned.map((d) => d.id));
    const sharedItems = [];
    for (const grant of this.shares.listSharedDevicesForUser(username)) {
      if (seen.has(grant.deviceId)) continue;
      const d = this.store.getDeviceById(grant.deviceId);
      if (!d) continue;
      seen.add(d.id);
      sharedItems.push({
        id: d.id,
        name: d.name,
        os: d.os,
        online: d.online,
        lastSeen: d.lastSeen,
        pairingCode: d.pairingCode,
        shared: true,
        shareRole: grant.role,
        shareOwner: grant.ownerId,
        permissions: grant.permissions,
      });
    }
    this.send(ws, { v: 1, type: "devices", items: [...owned, ...sharedItems] });
  }

  private isOpen(ws: unknown): ws is WebSocket {
    return !!ws && typeof (ws as WebSocket).readyState === "number" && (ws as WebSocket).readyState === WebSocket.OPEN;
  }

  private send(sock: RoleSocket, obj: unknown) {
    if (this.isOpen(sock)) sock.send(JSON.stringify(obj));
  }

  private maybeLockOnDisconnect(room: Room, actor: string) {
    const prefs = this.store.getDevicePreferences(room.deviceId);
    if (!prefs?.disconnectLock) return;
    if (room.agent && this.isOpen(room.agent)) {
      this.send(room.agent, { v: 1, type: "room.command.set", roomId: room.id, command: { kind: "lock" } });
    }
    this.store.audit("device.disconnect_lock", actor, { deviceId: room.deviceId, detail: `room=${room.id}` });
  }

  private onClose(sock: RoleSocket) {
    // V13-15 + ops: release the per-IP slot and guard state exactly once
    // (ws fires both "error" and "close" for a dying socket).
    if (sock.__closeHandled) return;
    sock.__closeHandled = true;
    if (sock.__trackedIp) {
      this.wsRateGuard.releaseConnection(sock.__trackedIp);
      sock.__trackedIp = undefined;
    }
    if (sock.__guardKey) this.wsRateGuard.forgetSocket(sock.__guardKey);
    if (sock.__guardKey) this.wsBinaryRateGuard.forgetSocket(`${sock.__guardKey}:bin`);
    // If ops.shutdown tracked this socket it fires wsClosed on untrack;
    // only count here when it did not.
    if (!sock.__opsTracked) this.noteWsClosed(sock.__role ?? "unknown");
    // Clean up any pending guest request held by this socket.
    for (const [gid, entry] of this.pendingGuestSockets) {
      if (entry.ws === sock) this.pendingGuestSockets.delete(gid);
    }
    // v8: clean up pending assist joins + revoke the guest ticket.
    for (const [rid, entry] of [...this.pendingAssistSockets]) {
      if (entry.ws === sock) this.pendingAssistSockets.delete(rid);
    }
    const assistTicketId = this.assistGuestTickets.get(sock);
    if (assistTicketId) {
      this.assistGuestTickets.delete(sock);
      this.guestAssist.revokeTicket(assistTicketId, "guest disconnected");
    }
    const cState = this.controllers.get(sock);
    if (cState) {
      this.controllers.delete(sock);
      const affected = this.rooms.roomsOfController(sock);
      for (const r of affected) {
        if (r.members.size <= 1) {
          this.maybeLockOnDisconnect(r, cState.username);
        }
      }
      for (const r of affected) {
        const member = this.rooms.memberOf(r, sock);
        if (member?.wsId) {
          this.unregisterRelayViewer(r.id, member.wsId);
        }
      }
      this.rooms.detachController(sock, (r, member) => this.canSocketHoldControl(member.ws as RoleSocket, r));
      for (const r of affected) {
        if (this.rooms.get(r.id)) this.broadcastMembers(r);
        else this.unregisterRelayRoom(r.id);
      }
      this.syncOpsGauges();
      return;
    }
    const device = sock.__device;
    if (device) {
      if (this.agents.get(device.id) === sock) this.agents.delete(device.id);
      this.fleetWall.noteDeviceSeen(device.id, false);
      this.store.markOffline(device.id);
      const fresh = this.store.getDeviceById(device.id);
      if (fresh) this.broadcastDeviceStatus(fresh);
      const agentRooms = this.rooms.roomsOfAgent(sock);
      this.rooms.detachAgent(sock);
      for (const r of agentRooms) {
        if (!this.rooms.get(r.id)) this.unregisterRelayRoom(r.id);
      }
      console.log(`[hub] agent offline: ${device.name}`);
    }
    this.syncOpsGauges();
  }

  // --- v8 routing (Wave 2C): assist.* / app.* / fleet.* / relay / rekey ---
  // Inserted before handleConfirmReply; see onControllerV8 below.

  private v8Error(ws: RoleSocket, code: string, message: string, extra: Record<string, unknown> = {}) {
    this.send(ws, { v: 1, type: "error", code, message, ...extra });
  }

  // --- v9 routing ----------------------------------------------------------
  // All 18 v9 types are validated via V9_VALIDATORS before any relay.
  // rtc.* room-scoped types go through IceTopologyRouter (which tracks
  // state and feeds rtc.stats probes into RelayPool.recordProbe) and are
  // fanned out excluding the sender. media.* mutating commands require the
  // active controller; agent replies go to all room members. host.* types
  // are device-scoped: agent replies fan out to the device's room (or its
  // owner/shared controllers), host.tray.action requires access + room.

  private v9Error(ws: RoleSocket, code: string, message: string) {
    this.v8Error(ws, code, message);
  }

  /** Room for a v9 message: explicit roomId (validated against the room), else caller fallbacks. */
  private v9RoomFor(msg: Record<string, unknown>, opts: { agentWs?: RoleSocket; state?: ControllerState | null }): Room | null {
    const roomId = typeof msg.roomId === "string" && msg.roomId ? msg.roomId : opts.state?.roomId ?? "";
    let room: Room | null = roomId ? this.rooms.get(roomId) : null;
    if (!room && opts.agentWs) room = this.rooms.byAgent(opts.agentWs);
    if (!room && opts.state?.username) {
      // Device-scoped host.* may carry no roomId: use the device's live room.
      const deviceId = typeof msg.deviceId === "string" ? msg.deviceId : "";
      if (deviceId) room = this.rooms.getByDevice(deviceId);
    }
    if (room && typeof msg.roomId === "string" && msg.roomId && room.id !== msg.roomId) return null;
    return room;
  }

  private v9Validate(ws: RoleSocket, msg: Record<string, unknown>): V9MessageType | null {
    const type = String(msg.type ?? "");
    if (!isV9MessageType(type)) return null;
    if (!V9_VALIDATORS[type](msg)) {
      this.v9Error(ws, ErrorCodes.BAD_REQUEST, `invalid ${type}`);
      return null;
    }
    return type;
  }

  /** Fan a validated rtc.* message out to peers (never echo to sender). */
  private v9FanoutRtc(msg: Record<string, unknown>, target: "agent" | "controller" | "both", exclude?: RoleSocket) {
    const roomId = typeof msg.roomId === "string" ? msg.roomId : "";
    const room = roomId ? this.rooms.get(roomId) : null;
    if (!room) return;
    if (target === "agent" || target === "both") {
      if (room.agent && this.isOpen(room.agent) && room.agent !== exclude) this.send(room.agent as RoleSocket, msg);
    }
    if (target === "controller" || target === "both") {
      for (const m of room.members.values()) {
        const sock = m.ws as RoleSocket;
        if (sock === exclude) continue;
        if (this.isOpen(sock)) this.send(sock, msg);
      }
    }
  }

  /** Sender-aware fanout used by the router callbacks during dispatch. */
  private v9DispatchFanout(msg: Record<string, unknown>, from: RoleSocket) {
    const type = String(msg.type ?? "");
    const target: "agent" | "controller" | "both" =
      type === "rtc.offer"
        ? "agent"
        : type === "rtc.answer" || type === "rtc.stats"
          ? "controller"
          : "both";
    this.v9FanoutRtc(msg, target, from);
  }

  /**
   * Legacy v1 `rtc.ice` trickle candidate relay (apps/controller/rtc.js
   * emits `rtc.ice`, not v9 `rtc.candidate`). Relayed verbatim to the other
   * room peer. Offer/answer/state ride the v9 paths above; `rtc.ice` has
   * no v9 validator, so the v1 envelope is checked here.
   */
  private relayLegacyRtcIce(ws: RoleSocket, msg: Record<string, unknown>): boolean {
    if (msg.type !== "rtc.ice") return false;
    if (typeof msg.roomId !== "string" || !msg.roomId) return false;
    if (typeof msg.candidate !== "string" || msg.candidate.length > 4096) return false;
    if (!(msg.sdpMid === null || typeof msg.sdpMid === "string")) return false;
    if (!(msg.sdpMLineIndex === null || (typeof msg.sdpMLineIndex === "number" && Number.isInteger(msg.sdpMLineIndex) && msg.sdpMLineIndex >= 0 && msg.sdpMLineIndex <= 65535))) return false;
    const room = this.rooms.get(msg.roomId);
    if (!room) return false;
    const stamped = { ...msg, v: 1, roomId: room.id };
    // Never echo to sender; offer/answer use the v9 paths, ice fans both ways.
    if (ws.__role === "agent") {
      if (room.agent !== ws) return false;
      this.sendToMembers(room, stamped);
      return true;
    }
    if (!this.rooms.memberOf(room, ws)) return false;
    if (!this.rooms.isController(room, ws)) {
      this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权建立 P2P 连接" });
      return false;
    }
    if (room.agent && room.agent !== ws && this.isOpen(room.agent)) {
      this.send(room.agent as RoleSocket, stamped);
    }
    return true;
  }

  /**
   * Relay v9 TURN standby PeerConnection signaling (`rtc.standby.offer`,
   * `rtc.standby.answer`, `rtc.standby.candidate`) between controller and
   * agent in the same room without colliding with primary `rtc.offer` counts.
   */
  private relayStandbyRtc(ws: RoleSocket, msg: Record<string, unknown>): boolean {
    const type = msg.type;
    if (type !== "rtc.standby.offer" && type !== "rtc.standby.answer" && type !== "rtc.standby.candidate") {
      return false;
    }
    if (typeof msg.roomId !== "string" || !msg.roomId) return false;
    const room = this.rooms.get(msg.roomId);
    if (!room) return false;
    if (type === "rtc.standby.offer" || type === "rtc.standby.answer") {
      if (typeof msg.sdp !== "string" || msg.sdp.length === 0 || msg.sdp.length > 1_048_576) return false;
    } else {
      if (typeof msg.candidate !== "string" || msg.candidate.length > 4096) return false;
    }
    const stamped = { ...msg, v: 1, roomId: room.id };
    if (ws.__role === "agent") {
      if (room.agent !== ws) return false;
      this.sendToMembers(room, stamped);
      return true;
    }
    if (!this.rooms.memberOf(room, ws)) return false;
    if (!this.rooms.isController(room, ws)) {
      this.send(ws, { v: 1, type: "error", code: ErrorCodes.PERMISSION_DENIED, message: "当前为观看模式，无权建立 P2P 连接" });
      return false;
    }
    if (room.agent && room.agent !== ws && this.isOpen(room.agent)) {
      this.send(room.agent as RoleSocket, stamped);
    }
    return true;
  }

  /** Relay one validated rtc.* message through the IceTopologyRouter. */
  private v9RelayRtc(ws: RoleSocket, msg: Record<string, unknown>, type: V9MessageType): boolean {
    // Route via router callbacks so state tracking + probe feed stay in one
    // place. Temporarily point callbacks at this sender for exclusion.
    const prev = (this.iceRouter as unknown as { callbacks?: unknown }).callbacks;
    this.iceRouter.onCallbacks({
      offer: (m) => this.v9DispatchFanout(m as Record<string, unknown>, ws),
      answer: (m) => this.v9DispatchFanout(m as Record<string, unknown>, ws),
      candidate: (m) => this.v9DispatchFanout(m as Record<string, unknown>, ws),
      state: (m) => this.v9DispatchFanout(m as Record<string, unknown>, ws),
      failover: (m) => this.v9DispatchFanout(m as Record<string, unknown>, ws),
      stats: (m) => this.v9DispatchFanout(m as Record<string, unknown>, ws),
    });
    try {
      switch (type) {
        case "rtc.offer":
          return this.iceRouter.relayOffer(msg) !== null;
        case "rtc.answer":
          return this.iceRouter.relayAnswer(msg) !== null;
        case "rtc.candidate":
          return this.iceRouter.relayCandidate(msg) !== null;
        case "rtc.state":
          return this.iceRouter.relayState(msg) !== null;
        case "rtc.failover":
          return this.iceRouter.relayFailover(msg) !== null;
        case "rtc.stats":
          return this.iceRouter.relayStats(msg) !== null;
        default:
          return false;
      }
    } finally {
      if (prev) this.iceRouter.onCallbacks(prev as never);
      else
        this.iceRouter.onCallbacks({
          offer: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "agent"),
          answer: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "controller"),
          candidate: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "both"),
          state: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "both"),
          failover: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "both"),
          stats: (m) => this.v9FanoutRtc(m as Record<string, unknown>, "controller"),
        });
    }
  }

  private v9RegisterPeer(room: Room, ws: RoleSocket, msg: Record<string, unknown>) {
    const nat =
      (msg as { natType?: unknown }).natType && isV9NatType((msg as { natType?: unknown }).natType)
        ? ((msg as { natType?: unknown }).natType as V9NatType)
        : "unknown";
    const peerId =
      ws.__role === "agent"
        ? `agent:${room.deviceId}`
        : `controller:${ws.__socketId ?? this.controllers.get(ws)?.socketId ?? "unknown"}`;
    try {
      this.iceRouter.registerPeer(room.id, { peerId, natType: nat });
    } catch {}
  }

  /** Controller-originated v9 messages. */
  private onControllerV9Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = this.v9Validate(ws, msg);
    if (!type) return;
    const state = this.controllers.get(ws) ?? null;
    if (!state) return this.v9Error(ws, ErrorCodes.UNAUTHORIZED, "请先登录");

    // Server-issued config/credentials: controllers and agents may request
    // fresh ones peer-to-peer through the hub; answer from the broker.
    if (type === "rtc.ice.config" || type === "rtc.turn.credentials") {
      const room = this.v9RoomFor(msg, { state });
      const userId = state.username;
      if (type === "rtc.turn.credentials") {
        const out = this.turnBroker.toTurnCredentialsMsg(userId, room ? { roomId: room.id } : {});
        return this.send(ws, out);
      }
      const natRaw = (msg as { natType?: unknown }).natType;
      const natType: V9NatType = isV9NatType(natRaw) ? natRaw : "unknown";
      const policy = room ? this.iceRouter.policyFor(room.id) : { iceTransportPolicy: "all" as const };
      const out = this.buildIceConfigMsg({ userId, roomId: room?.id, natType, iceTransportPolicy: policy.iceTransportPolicy as "all" | "relay" });
      return this.send(ws, out);
    }

    if (type.startsWith("rtc.")) {
      const room = this.v9RoomFor(msg, { state });
      if (!room) return this.v9Error(ws, ErrorCodes.ROOM_NOT_FOUND, "房间不存在");
      if (!this.rooms.memberOf(room, ws)) {
        return this.v9Error(ws, ErrorCodes.PERMISSION_DENIED, "非房间成员");
      }
      if (!this.rooms.isController(room, ws)) {
        return this.v9Error(ws, ErrorCodes.PERMISSION_DENIED, "当前为观看模式，无权建立 P2P 连接");
      }
      this.v9RegisterPeer(room, ws, msg);
      this.v9RelayRtc(ws, { ...msg, v: 1, roomId: room.id }, type);
      return;
    }

    if (type.startsWith("media.")) {
      const room = this.v9RoomFor(msg, { state });
      if (!room) return this.v9Error(ws, ErrorCodes.ROOM_NOT_FOUND, "房间不存在");
      if (!this.rooms.memberOf(room, ws)) {
        return this.v9Error(ws, ErrorCodes.PERMISSION_DENIED, "非房间成员");
      }
      if (V9_CONTROLLER_MUTATING.has(type) || type === "media.hw.probe") {
        if (!this.rooms.isController(room, ws)) {
          return this.v9Error(ws, ErrorCodes.PERMISSION_DENIED, "当前为观看模式，无权执行此操作");
        }
      }
      if (room.agent && this.isOpen(room.agent)) {
        this.send(room.agent as RoleSocket, { ...msg, v: 1, roomId: room.id });
      }
      return;
    }

    if (type.startsWith("host.")) {
      // host.tray.action is the only controller-originated host.* type.
      if (type !== "host.tray.action") return; // agent replies from controllers: drop
      const deviceId = String(msg.deviceId ?? "");
      const room = deviceId ? this.rooms.getByDevice(deviceId) : this.v9RoomFor(msg, { state });
      if (!room || room.deviceId !== deviceId) {
        return this.v9Error(ws, ErrorCodes.ROOM_NOT_FOUND, "房间不存在");
      }
      if (!this.rooms.memberOf(room, ws)) {
        return this.v9Error(ws, ErrorCodes.PERMISSION_DENIED, "非房间成员");
      }
      if (this.blockViewerIfMember(ws, room)) return;
      if (!this.requireV9DeviceAccess(ws, state, deviceId)) return;
      if (room.agent && this.isOpen(room.agent)) {
        this.send(room.agent as RoleSocket, { ...msg, v: 1, deviceId });
      }
      return;
    }
  }

  private requireV9DeviceAccess(ws: RoleSocket, state: ControllerState | null, deviceId: string): boolean {
    if (!this.isAccountController(state)) {
      this.v9Error(ws, ErrorCodes.UNAUTHORIZED, "请先登录");
      return false;
    }
    const dev = this.store.getDeviceById(deviceId);
    if (!dev) {
      this.v9Error(ws, ErrorCodes.DEVICE_NOT_FOUND, "设备不存在");
      return false;
    }
    if (dev.ownerId !== state.username && !this.shares.getEffectiveAccess(deviceId, state.username, dev.ownerId).allowed) {
      this.v9Error(ws, ErrorCodes.PERMISSION_DENIED, "无权访问该设备");
      return false;
    }
    return true;
  }

  /** Agent-originated v9 messages. */
  private onAgentV9Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = this.v9Validate(ws, msg);
    if (!type) return;
    const deviceId = ws.__device?.id ?? (typeof msg.deviceId === "string" ? String(msg.deviceId) : "");

    if (type === "rtc.ice.config" || type === "rtc.turn.credentials") {
      // Agent self-requesting fresh config: answer from the broker.
      const room = this.v9RoomFor(msg, { agentWs: ws });
      const userId = deviceId || ws.__device?.name || "agent";
      if (type === "rtc.turn.credentials") {
        return this.send(ws, this.turnBroker.toTurnCredentialsMsg(userId, room ? { roomId: room.id } : {}));
      }
      const policy = room ? this.iceRouter.policyFor(room.id) : { iceTransportPolicy: "all" as const };
      return this.send(ws, this.buildIceConfigMsg({ userId, roomId: room?.id, natType: "unknown", iceTransportPolicy: policy.iceTransportPolicy as "all" | "relay" }));
    }

    if (type.startsWith("rtc.")) {
      const room = this.v9RoomFor(msg, { agentWs: ws });
      if (!room || room.agent !== ws) return;
      this.v9RegisterPeer(room, ws, msg);
      this.v9RelayRtc(ws, { ...msg, v: 1, roomId: room.id }, type);
      return;
    }

    if (type.startsWith("media.")) {
      const room = this.v9RoomFor(msg, { agentWs: ws });
      if (!room || room.agent !== ws) return;
      // Agent replies (hw.report, pipeline/HDR/datachannel echoes, g2g
      // samples) go to every room member.
      this.sendToMembers(room, { ...msg, v: 1, roomId: room.id });
      return;
    }

    if (type.startsWith("host.")) {
      if (type === "host.tray.action") {
        // Tray actions are controller->agent only; drop agent-originated copies.
        return;
      }
      const hostMsg = { ...msg, v: 1, deviceId: deviceId || String(msg.deviceId ?? "") };
      this.cacheHostTelemetry(type, hostMsg);
      const room = this.rooms.byAgent(ws) ?? (deviceId ? this.rooms.getByDevice(deviceId) : null);
      if (room) {
        this.sendToMembers(room, hostMsg);
        return;
      }
      if (deviceId) {
        const dev = this.store.getDeviceById(deviceId);
        if (dev) {
          for (const [cws, cstate] of this.controllers) {
            if (this.isAccountController(cstate) && (cstate.username === dev.ownerId || this.shares.getEffectiveAccess(deviceId, cstate.username, dev.ownerId).allowed) && this.isOpen(cws)) {
              this.send(cws, hostMsg);
            }
          }
        }
      }
      return;
    }
  }

  // --- v11 routing ----------------------------------------------------------
  // All 35 v11 types are validated via isV11ControlMessage before any relay.
  // Dispatch intercepts isV11MessageType ahead of the v9/v8/V2 fallbacks, so
  // a malformed v11 packet is dropped cleanly and never reaches the
  // unvalidated V2 relay. Direction is enforced per type set:
  // controller-only -> agent, agent-only -> room members, bidirectional ->
  // the peer side(s) only (never echoed back to the sender). Sender
  // membership in the resolved room is required in both directions.

  private onControllerV11Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = String(msg.type ?? "");
    if (!V11_CONTROLLER_TO_AGENT_TYPES.has(type) && !V11_BIDIRECTIONAL_TYPES.has(type)) return; // agent-only report from a controller: drop
    const state = this.controllers.get(ws) ?? null;
    if (!state) {
      this.v8Error(ws, ErrorCodes.UNAUTHORIZED, "请先登录");
      return;
    }
    const room = this.v9RoomFor(msg, { state });
    if (!room) {
      this.v8Error(ws, ErrorCodes.ROOM_NOT_FOUND, "房间不存在");
      return;
    }
    if (!this.rooms.memberOf(room, ws)) {
      this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "非房间成员");
      return;
    }
    // V13-13: viewer-role (view-only) sessions must not relay mutating
    // v11/v12 types to the agent; read-only types (session.window.list,
    // media.qos.stats) still pass. Checked BEFORE payload validation so a
    // viewer probe always gets the structured VIEW_ONLY error (and never a
    // validation oracle). The sender gets code VIEW_ONLY. Agent->controller
    // reports (e.g. media.qos.stats receive) are unaffected — this gate is
    // controller->agent only.
    if (isViewOnlyMutatingType(type) && this.isViewOnlySender(ws, room)) {
      this.send(ws, { v: 1, type: "error", code: "VIEW_ONLY", error: "VIEW_ONLY", message: "当前为观看模式，无法执行该操作" });
      this.logOps("warn", "view-only sender blocked", { type, roomId: room.id, username: state.username });
      return;
    }
    if (!isV11ControlMessage(msg) && !(type === "clip.block_confirm" && isV11ClipBlockConfirmMsg(msg))) {
      this.v8Error(ws, ErrorCodes.BAD_REQUEST, `invalid ${type}`);
      return;
    }
    if (room.agent && room.agent !== ws && this.isOpen(room.agent)) {
      this.send(room.agent as RoleSocket, { ...msg, v: 1, roomId: room.id });
    }
  }

  private onAgentV11Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = String(msg.type ?? "");
    if (!isV11ControlMessage(msg) && !(type === "clip.block_confirm" && isV11ClipBlockConfirmMsg(msg))) return; // drop malformed cleanly (never fall through to V2)
    if (!V11_AGENT_TO_CONTROLLER_TYPES.has(type) && !V11_BIDIRECTIONAL_TYPES.has(type)) return; // controller-only command from the agent: drop
    const room = this.v9RoomFor(msg, { agentWs: ws });
    if (!room || room.agent !== ws) return;
    this.sendToMembers(room, { ...msg, v: 1, roomId: room.id });
  }

  private cacheHostTelemetry(type: string, msg: Record<string, unknown>) {
    const deviceId = typeof msg.deviceId === "string" ? msg.deviceId : "";
    if (!deviceId) return;
    if (type === "host.service.status") this.hostServiceStatus.set(deviceId, msg);
    else if (type === "host.driver.status") this.hostDriverStatus.set(deviceId, msg);
    else if (type === "host.permissions.report") this.hostPermissionsReport.set(deviceId, msg);
  }

  /** Build a protocol-valid rtc.ice.config via the broker (embedded STUN already in broker URLs). */
  buildIceConfigMsg(opts: {
    userId: string;
    roomId?: string;
    natType: V9NatType;
    iceTransportPolicy: "all" | "relay";
    ttlSec?: number;
  }) {
    return this.turnBroker.toIceConfigMsg({
      userId: opts.userId,
      natType: opts.natType,
      iceTransportPolicy: opts.iceTransportPolicy,
      roomId: opts.roomId,
      ttlSec: opts.ttlSec,
    });
  }

  /** Issue fresh protocol-valid rtc.turn.credentials via the broker. */
  buildTurnCredentialsMsg(opts: { userId: string; roomId?: string; ttlSec?: number }) {
    return this.turnBroker.toTurnCredentialsMsg(opts.userId, { roomId: opts.roomId, ttlSec: opts.ttlSec });
  }

  /** Latest cached host telemetry for REST/topology consumers. */
  getHostServiceStatus(deviceId: string): Record<string, unknown> | null {
    return this.hostServiceStatus.get(deviceId) ?? null;
  }

  getHostDriverStatus(deviceId: string): Record<string, unknown> | null {
    return this.hostDriverStatus.get(deviceId) ?? null;
  }

  getHostPermissionsReport(deviceId: string): Record<string, unknown> | null {
    return this.hostPermissionsReport.get(deviceId) ?? null;
  }

  /** Topology snapshot for GET /api/v1/rtc/topology. */
  getIceTopology() {
    return {
      rooms: this.iceRouter.roomCount(),
      switchCounters: { ...this.iceRouter.switchCounters },
      turnUrls: this.turnBroker.turnUrlList,
      stunUrls: this.turnBroker.stunUrlList,
    };
  }

  /** Live ICE room state lookup (REST topology). */
  getIceRoom(roomId: string) {
    return this.iceRouter.getRoom(roomId) ?? null;
  }

  /** Tracked ICE room ids derived from the router's own bookkeeping. */
  listIceRooms(): string[] {
    const rooms = (this.iceRouter as unknown as { rooms?: Map<string, unknown> }).rooms;
    return rooms instanceof Map ? [...rooms.keys()] : [];
  }

  /** Snapshot of every tracked ICE room (topology endpoint). */
  listIceRoomStates() {
    return this.listIceRooms()
      .map((id) => this.iceRouter.getRoom(id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined);
  }

  /** Check whether an authenticated user may inspect ICE topology for `roomId`. */
  canAccessIceRoom(roomId: string, userId: string): boolean {
    if (!roomId || !userId) return false;
    const room = this.rooms.get(roomId);
    if (!room) return false;
    return this.access.getPermissions(room.deviceId, userId) !== null;
  }

  /** User-scoped live ICE room state lookup (returns null when unknown or unauthorized). */
  getIceRoomForUser(roomId: string, userId: string) {
    if (!this.canAccessIceRoom(roomId, userId)) return null;
    return this.iceRouter.getRoom(roomId) ?? null;
  }

  /** User-scoped snapshot of tracked ICE rooms accessible to `userId`. */
  listIceRoomStatesForUser(userId: string) {
    if (!userId) return [];
    return this.listIceRooms()
      .filter((id) => this.canAccessIceRoom(id, userId))
      .map((id) => this.iceRouter.getRoom(id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined);
  }

  private v8RoomFor(
    ws: RoleSocket,
    msg: Record<string, unknown>,
    state?: ControllerState | null,
    opts: { requireMember?: boolean; notifyOnDenied?: boolean } = {},
  ): { room: Room | null; denied: boolean } {
    return this.resolveControllerRoom(ws, msg, state, opts);
  }

  /** Map engine pinMode (incl. "both") onto the 3-value wire AssistInfo pinMode. */
  private v8AssistPinMode(identityPinMode: unknown): "none" | "temporary" | "custom" {
    if (identityPinMode === "none") return "none";
    if (identityPinMode === "custom") return "custom";
    return "temporary"; // "temporary" | "both" | unknown
  }

  private v8AssistInfoPayload(deviceId: string): Record<string, unknown> | null {
    const identity = this.guestAssist.getIdentity(deviceId);
    if (!identity) return null;
    const dev = this.store.getDeviceById(deviceId);
    return {
      v: 1,
      type: "assist.info",
      deviceId,
      deviceCode: identity.deviceCode,
      hostName: identity.hostName || dev?.name || "",
      platform: identity.platform || dev?.os || "",
      pinMode: this.v8AssistPinMode(identity.pinMode),
      controlMode: identity.defaultControlMode,
      confirmTimeoutSec: identity.confirmTimeoutSec,
      ...(identity.codeExpiresAt !== undefined ? { expiresAt: identity.codeExpiresAt } : {}),
      maxGuests: identity.maxGuests,
    };
  }

  /** Send the current assist.info (+ host-only PIN display fields) to owner or agent. */
  private sendAssistInfo(ws: RoleSocket, deviceId: string) {
    const info = this.v8AssistInfoPayload(deviceId);
    if (!info) return;
    const identity = this.guestAssist.getIdentity(deviceId);
    const extra: Record<string, unknown> = {};
    if (identity?.temporaryPin) extra.pin = identity.temporaryPin;
    if (identity?.customPinHash) extra.customPinSet = true;
    this.send(ws, { ...info, ...extra });
  }

  private requireV8DeviceAccess(ws: RoleSocket, state: ControllerState | null, deviceId: string): boolean {
    if (!this.isAccountController(state)) {
      this.v8Error(ws, ErrorCodes.UNAUTHORIZED, "请先登录");
      return false;
    }
    const dev = this.store.getDeviceById(deviceId);
    if (!dev) {
      this.v8Error(ws, ErrorCodes.DEVICE_NOT_FOUND, "设备不存在");
      return false;
    }
    if (dev.ownerId !== state.username && !this.shares.getEffectiveAccess(deviceId, state.username, dev.ownerId).allowed) {
      this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "无权访问该设备");
      return false;
    }
    return true;
  }

  private handleAssistJoin(ws: RoleSocket, msg: Record<string, unknown>) {
    const badAssistJoinField = badStringField(msg, ["deviceCode", "code", "guestId", "guestName", "invite", "token", "pin"]);
    if (badAssistJoinField) {
      this.v8Error(ws, "BAD_FIELD", `field must be a string: ${badAssistJoinField}`);
      return;
    }
    const code = typeof msg.deviceCode === "string" ? msg.deviceCode : typeof msg.code === "string" ? msg.code : "";
    const guestId = typeof msg.guestId === "string" && msg.guestId ? msg.guestId : `guest-${ws.__socketId ?? Math.random().toString(36).slice(2, 10)}`;
    const guestName = typeof msg.guestName === "string" && msg.guestName ? msg.guestName : "guest";
    const invite = typeof msg.invite === "string" ? msg.invite : typeof msg.token === "string" ? msg.token : undefined;
    const pin = typeof msg.pin === "string" ? msg.pin : undefined;
    const requestedMode = (msg.requestedMode === "view" || msg.requestedMode === "control" || msg.requestedMode === "disabled"
      ? msg.requestedMode
      : undefined) as GuestControlMode | undefined;
    const result = invite
      ? this.guestAssist.requestJoinByInvite(invite, { guestId, guestName, requestedMode })
      : this.guestAssist.requestJoin({ deviceCode: code, pin, guestId, guestName, requestedMode });
    if (!result.ok) {
      this.zeroTrust.auditEvent("assist.join.denied", guestId, { result: result.code, detail: result.message });
      return this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, result.message, {
        assistCode: result.code,
        ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
      });
    }
    const deviceId = result.deviceId;
    let room: Room | null = this.rooms.getByDevice(deviceId);
    const agentWs = this.agents.get(deviceId);
    if (!room) {
      if (!agentWs || !this.isOpen(agentWs)) {
        return this.v8Error(ws, ErrorCodes.DEVICE_OFFLINE, "设备不在线");
      }
      const dev = this.store.getDeviceById(deviceId);
      room = this.rooms.create(deviceId, dev?.name ?? "remote", dev?.ownerId ?? guestId, "hd");
      this.rooms.attachAgent(room, agentWs);
      this.registerRoomHash(room);
      this.send(agentWs, { v: 1, type: "room.request", roomId: room.id, quality: "hd" });
    }
    if (result.state === "pending_confirm" && result.pending) {
      const pending = result.pending;
      // Park the guest socket keyed by requestId for accept/reject delivery.
      this.pendingAssistSockets.set(pending.requestId, { ws, guestName });
      const confirmMsg = {
        v: 1,
        type: "assist.confirm.request",
        roomId: room.id,
        requestId: pending.requestId,
        deviceId,
        guestId: pending.guestId,
        guestName: pending.guestName ?? guestName,
        from: pending.guestName ?? guestName,
        requestedMode: pending.requestedMode,
        countdownSec: pending.countdownSec,
      };
      if (room.agent && this.isOpen(room.agent)) this.send(room.agent, confirmMsg);
      this.sendToMembers(room, confirmMsg);
      this.send(ws, { v: 1, type: "assist.join.pending", requestId: pending.requestId, roomId: room.id, deviceId, countdownSec: pending.countdownSec });
      return;
    }
    const ticket = result.ticket!;
    this.guestAssist.bindTicketToRoom(ticket.ticketId, room.id);
    this.assistGuestTickets.set(ws, ticket.ticketId);
    this.attachAssistGuest(room, ws, guestName, ticket.controlMode);
    this.zeroTrust.auditEvent("assist.join", guestId, { deviceId, result: "joined", detail: `room=${room.id}` });
  }

  private attachAssistGuest(room: Room, ws: RoleSocket, guestName: string, controlMode: GuestControlMode) {
    let state = this.controllers.get(ws);
    if (!state) {
      const socketId = ws.__socketId ?? "";
      state = {
        username: `guest:${socketId || "anon"}`,
        socketId,
        roomId: null,
        memberId: null,
        memberName: guestName,
        isGuest: true,
      };
      this.controllers.set(ws, state);
    }
    const member = controlMode === "control" && room.controller === null
      ? this.rooms.addController(room, ws, guestName)
      : this.rooms.addViewer(room, ws, guestName);
    this.registerRelayViewer(room, member);
    state.roomId = room.id;
    state.memberId = member.id;
    state.memberName = guestName;
    this.send(ws, { v: 1, type: "room.joined", room: this.rooms.meta(room, 0, 0), memberId: member.id, role: member.role });
    this.broadcastMembers(room);
  }

  private handleAssistConfirm(ws: RoleSocket, msg: Record<string, unknown>, fromAgent: Room | null) {
    const body = msg as unknown as { requestId?: string; guestId?: string; roomId?: string; deviceId?: string; approved?: boolean; mode?: string; reason?: string };
    const room =
      fromAgent ??
      (typeof body.roomId === "string" && body.roomId ? this.rooms.get(body.roomId) : null) ??
      this.v8RoomFor(ws, msg, this.controllers.get(ws) ?? null, { requireMember: false, notifyOnDenied: false }).room ??
      (typeof body.deviceId === "string" && body.deviceId ? this.rooms.getByDevice(body.deviceId) : null);
    if (!room) return;
    if (!this.authorizeWsAssistHost(ws, "assist.confirm", room.deviceId, room, "无权确认协助请求")) {
      return;
    }
    const explicitDeviceId = typeof body.deviceId === "string" && body.deviceId ? body.deviceId : "";
    if (explicitDeviceId && explicitDeviceId !== room.deviceId) {
      const audit = buildAssistConfirmMismatchAudit({
        transport: "ws",
        actor: this.assistAuditActorLabel(ws),
        requestId: typeof body.requestId === "string" ? body.requestId : "",
        expectedDeviceId: room.deviceId,
        pendingDeviceId: explicitDeviceId,
        roomId: room.id,
        ip: ws.__ip,
      });
      this.zeroTrust.auditEvent(audit.kind, audit.actor, {
        deviceId: audit.deviceId,
        ip: audit.ip,
        result: audit.result,
        detail: audit.detail,
      });
      this.logOps("warn", "assist.confirm device mismatch", audit.detail);
      this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "协助请求与目标设备不匹配");
      return;
    }
    // Accept either pending requestId (engine) or legacy guestId (room.confirm).
    let requestId = typeof body.requestId === "string" ? body.requestId : "";
    if (!requestId) {
      const gid = typeof body.guestId === "string" ? body.guestId : "";
      for (const p of this.guestAssist.listPendingByDevice(room.deviceId)) {
        if (p.guestId === gid) { requestId = p.requestId; break; }
      }
    }
    if (!requestId) return;
    const pending = this.guestAssist.getPending(requestId);
    if (!pending) {
      this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "请求不存在");
      return;
    }
    if (pending.deviceId !== room.deviceId) {
      const audit = buildAssistConfirmMismatchAudit({
        transport: "ws",
        actor: this.assistAuditActorLabel(ws),
        requestId,
        expectedDeviceId: room.deviceId,
        pendingDeviceId: pending.deviceId,
        roomId: room.id,
        ip: ws.__ip,
      });
      this.zeroTrust.auditEvent(audit.kind, audit.actor, {
        deviceId: audit.deviceId,
        ip: audit.ip,
        result: audit.result,
        detail: audit.detail,
      });
      this.logOps("warn", "assist.confirm cross-device mismatch", audit.detail);
      this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "协助请求与目标设备不匹配");
      return;
    }
    const approved = body.approved === true;
    const mode = (body.mode === "view" || body.mode === "control" || body.mode === "disabled" ? body.mode : undefined) as GuestControlMode | undefined;
    if (!approved) {
      const rejected = this.guestAssist.rejectPending(requestId, {
        expectedDeviceId: room.deviceId,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      if (!rejected.ok) {
        this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, rejected.message);
        return;
      }
      const parked = this.pendingAssistSockets.get(requestId);
      this.pendingAssistSockets.delete(requestId);
      if (parked && this.isOpen(parked.ws)) {
        this.send(parked.ws, { v: 1, type: "assist.cancel", deviceId: room.deviceId, guestId: typeof body.guestId === "string" ? body.guestId : "", reason: body.reason ?? "被控端拒绝了远程协助请求" });
        this.v8Error(parked.ws, ErrorCodes.PERMISSION_DENIED, body.reason ?? "被控端拒绝了远程协助请求");
      }
      return;
    }
    const accepted = this.guestAssist.acceptPending(requestId, {
      expectedDeviceId: room.deviceId,
      ...(mode ? { mode } : {}),
    });
    if (!accepted.ok) {
      this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, accepted.message);
      return;
    }
    const ticket = accepted.ticket;
    this.guestAssist.bindTicketToRoom(ticket.ticketId, room.id);
    const parked = this.pendingAssistSockets.get(requestId);
    this.pendingAssistSockets.delete(requestId);
    const pinned = parked?.ws ?? this.findControllerByGuestId(ticket.guestId);
    if (pinned) {
      this.assistGuestTickets.set(pinned, ticket.ticketId);
      this.attachAssistGuest(room, pinned, ticket.guestName ?? ticket.guestId, ticket.controlMode);
    }
    const confirmMsg = {
      v: 1,
      type: "assist.confirm",
      roomId: room.id,
      deviceId: room.deviceId,
      guestId: ticket.guestId,
      approved: true,
      mode: ticket.controlMode,
    };
    if (room.agent && this.isOpen(room.agent)) this.send(room.agent, confirmMsg);
    if (pinned && this.isOpen(pinned)) this.send(pinned, confirmMsg);
  }

  private findControllerByGuestId(guestId: string): RoleSocket | null {
    for (const [ws, state] of this.controllers) {
      if (state.username === guestId) return ws;
    }
    return null;
  }

  private handleAssistControlMode(ws: RoleSocket, msg: Record<string, unknown>, fromAgent: Room | null) {
    const guestId = typeof msg.guestId === "string" ? msg.guestId : "";
    const mode = msg.mode as GuestControlMode | undefined;
    if (mode !== "view" && mode !== "control" && mode !== "disabled") return;
    const room =
      fromAgent ??
      this.v8RoomFor(ws, msg, this.controllers.get(ws) ?? null, { requireMember: false, notifyOnDenied: false }).room ??
      (typeof msg.deviceId === "string" && msg.deviceId ? this.rooms.getByDevice(msg.deviceId) : null);
    if (!room) return;
    if (!this.authorizeWsAssistHost(ws, "assist.control_mode", room.deviceId, room, "无权修改协助控制模式")) {
      return;
    }
    const explicitTicketId = typeof msg.ticketId === "string" && msg.ticketId ? msg.ticketId : undefined;
    const ticketId =
      explicitTicketId ??
      (guestId ? this.ticketIdForGuest(room, guestId) : this.guestAssist.listLiveTicketsByRoom(room.id)[0]?.ticketId);
    if (!ticketId) return this.v8Error(ws, ErrorCodes.NOT_SUPPORTED, "assist ticket not found");
    const existingTicket = this.guestAssist.getTicket(ticketId);
    if (!existingTicket || existingTicket.deviceId !== room.deviceId) {
      return this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "无权修改该协助票据");
    }
    const res = this.guestAssist.setControlMode(ticketId, mode);
    if (!res.ok || !res.ticket) return this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, res.message);
    // Keep room roles consistent with the granted mode on the target guest socket.
    let targetWs: RoleSocket | null = null;
    for (const [sock, sockTicketId] of this.assistGuestTickets) {
      if (sockTicketId === ticketId) {
        targetWs = sock;
        break;
      }
    }
    const member = targetWs ? this.rooms.memberOf(room, targetWs) : null;
    if (member && targetWs) {
      if (mode === "control") {
        if (room.controller === null) this.rooms.setControl(room, member.id);
      } else if (room.controller === targetWs) {
        member.role = "viewer";
        room.controller = null;
        room.controllerId = null;
      }
      this.broadcastMembers(room);
    }
    const out = {
      v: 1,
      type: "assist.control_mode",
      roomId: room.id,
      deviceId: room.deviceId,
      guestId: res.ticket.guestId,
      mode: res.ticket.controlMode,
      previousMode: res.previousMode,
    };
    this.sendToMembers(room, out);
    if (room.agent && this.isOpen(room.agent)) this.send(room.agent, out);
    this.zeroTrust.auditEvent("assist.control_mode", res.ticket.guestId, { deviceId: room.deviceId, detail: `mode=${res.ticket.controlMode}` });
  }

  private ticketIdForGuest(room: Room, guestId: string): string | undefined {
    return this.guestAssist.listLiveTicketsByRoom(room.id).find((t) => t.guestId === guestId)?.ticketId;
  }

  private handleAssistCancel(ws: RoleSocket, msg: Record<string, unknown>, fromAgent: Room | null) {
    const roomId = typeof msg.roomId === "string" && msg.roomId ? msg.roomId : fromAgent?.id;
    const explicitDeviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : undefined;
    const cancelRoom = (roomId ? this.rooms.get(roomId) : null) ?? fromAgent;
    const roomDeviceId = cancelRoom?.deviceId ?? (roomId ? this.guestAssist.resolveDeviceIdByRoom(roomId) : undefined);
    if (explicitDeviceId && roomDeviceId && explicitDeviceId !== roomDeviceId) {
      this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "房间与设备不匹配");
      this.logOps("warn", "assist.cancel denied: device mismatch", { deviceId: explicitDeviceId, roomId: roomId ?? "-" });
      return;
    }
    const deviceId = explicitDeviceId ?? roomDeviceId;
    if (!deviceId) {
      this.v8Error(ws, ErrorCodes.DEVICE_NOT_FOUND, "无法解析目标设备");
      return;
    }
    if (!this.authorizeWsAssistHost(ws, "assist.cancel", deviceId, cancelRoom, "无权取消该设备协助")) {
      return;
    }
    const res = this.guestAssist.cancelRemoteAssist({
      roomId,
      deviceId,
      reason: typeof msg.reason === "string" ? msg.reason : undefined,
    });
    const out = { v: 1, type: "assist.cancel", ...(roomId ? { roomId } : {}), ...(deviceId ? { deviceId } : {}) };
    if (roomId) {
      const room = this.rooms.get(roomId);
      if (room) {
        this.sendToMembers(room, out);
        if (room.agent && this.isOpen(room.agent)) this.send(room.agent, out);
      }
    }
    // Detach guest sockets whose tickets were revoked.
    for (const [sock, ticketId] of [...this.assistGuestTickets]) {
      const ticket = this.guestAssist.getTicket(ticketId);
      if (ticket?.revoked) {
        this.assistGuestTickets.delete(sock);
        if (this.isOpen(sock)) this.send(sock, out);
      }
    }
    for (const [, parked] of [...this.pendingAssistSockets]) {
      void parked;
    }
    this.zeroTrust.auditEvent("assist.cancel", deviceId ?? roomId ?? "-", { deviceId, detail: `revoked=${res.revokedTickets} pendings=${res.cancelledPendings}` });
  }

  private handleAssistRefresh(ws: RoleSocket, msg: Record<string, unknown>) {
    const state = this.controllers.get(ws) ?? null;
    const lookedUpRoom = this.v8RoomFor(ws, msg, state, { requireMember: false, notifyOnDenied: false }).room;
    const deviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : lookedUpRoom?.deviceId ?? "";
    const refreshRoom = lookedUpRoom ?? (deviceId ? this.rooms.getByDevice(deviceId) : null);
    if (!this.authorizeWsAssistHost(ws, "assist.refresh", deviceId, refreshRoom, "无权刷新该设备的协助凭据")) return;
    // pinMode toggle (UI) vs plain code rotation (button).
    const pinModeRaw = typeof msg.pinMode === "string" ? msg.pinMode : undefined;
    if (pinModeRaw !== undefined && pinModeRaw !== "") {
      const wireMode = pinModeRaw === "none" ? "none" : pinModeRaw === "custom" ? "custom" : "temporary";
      const identity = this.guestAssist.getIdentity(deviceId);
      if (identity && this.v8AssistPinMode(identity.pinMode) !== wireMode) {
        // Keep engine semantics: temporary <-> custom; "both" only via customPin set.
        this.guestAssist.registerIdentity({ deviceId, pinMode: wireMode as never });
      }
    }
    let identity: ReturnType<GuestAssistEngine["getIdentity"]>;
    try {
      identity = this.guestAssist.refreshDeviceCode(deviceId);
    } catch (err) {
      return this.v8Error(ws, ErrorCodes.DEVICE_NOT_FOUND, err instanceof Error ? err.message : "设备不存在");
    }
    const refresh = {
      v: 1,
      type: "assist.refresh",
      deviceId,
      deviceCode: identity.deviceCode,
      pinMode: this.v8AssistPinMode(identity.pinMode),
      controlMode: identity.defaultControlMode,
      confirmTimeoutSec: identity.confirmTimeoutSec,
      ...(identity.codeExpiresAt !== undefined ? { expiresAt: identity.codeExpiresAt } : {}),
    };
    this.send(ws, refresh);
    // Host display PIN (if any) arrives on assist.info right after.
    this.sendAssistInfo(ws, deviceId);
    this.zeroTrust.auditEvent("assist.refresh", state?.username ?? "-", { deviceId, detail: `code=${identity.deviceCode}` });
  }

  private forwardAppDispatch(record: AppLaunchRecord) {
    const audio = record.kind === "launch"
      ? { v: 1, type: "app.launch", roomId: record.roomId, deviceId: record.deviceId, appId: record.appId, ...(record.args ? { args: record.args } : {}), ...(record.cwd ? { cwd: record.cwd } : {}) }
      : { v: 1, type: "app.action", roomId: record.roomId, deviceId: record.deviceId, appId: record.appId, action: record.action ?? "focus", ...(record.params ? { params: record.params } : {}) };
    const room = record.roomId ? this.rooms.get(record.roomId) : this.rooms.getByDevice(record.deviceId);
    const agentWs = room?.agent ?? this.agents.get(record.deviceId);
    if (agentWs && this.isOpen(agentWs as RoleSocket)) this.send(agentWs as RoleSocket, audio);
  }

  private forwardFleetBroadcast(deviceId: string, msg: Record<string, unknown>) {
    const agentWs = this.agents.get(deviceId);
    if (agentWs && this.isOpen(agentWs)) this.send(agentWs, { ...msg, v: 1 });
  }

  private forwardFleetJob(leg: FleetJobLeg) {
    const agentWs = this.agents.get(leg.deviceId);
    if (!agentWs || !this.isOpen(agentWs)) return;
    this.send(agentWs, {
      v: 1,
      type: "fleet.job.dispatch",
      fleetId: leg.fleetId,
      jobId: leg.jobId,
      deviceId: leg.deviceId,
      jobType: leg.jobType,
      ...(leg.payload ? { payload: leg.payload } : {}),
      ...(leg.timeoutMs !== undefined ? { timeoutMs: leg.timeoutMs } : {}),
    });
  }

  /**
   * Register a newly joined room member with the v14 relay engine.
   * Existing viewers are NOT re-added: re-registration in the engine resets
   * `overHardStreak`, which would defeat slow-reader eviction. Transport
   * errors from `sock.send` propagate directly to `routeBinaryFrame` so the
   * engine counts failed sends as `dropped` without stalling healthy viewers.
   */
  private registerRelayViewer(room: Room, member: { wsId: string; ws: WebSocket }): void {
    try {
      let tracked = this.relayEngineViewers.get(room.id);
      if (!tracked) {
        this.relayEngine.registerRoom(room.id, roomIdHash(room.id));
        tracked = new Set<string>();
        this.relayEngineViewers.set(room.id, tracked);
      }
      if (tracked.has(member.wsId)) return;
      const sock = member.ws as RoleSocket;
      this.relayEngine.addViewer(room.id, {
        id: member.wsId,
        send: (b) => {
          sock.send(b as Buffer, { binary: true });
        },
        getBufferedAmount: () => {
          try {
            return sock.bufferedAmount ?? 0;
          } catch {
            return 0;
          }
        },
        isOpen: () => this.isOpen(sock),
        close: (code, reason) => {
          try {
            sock.close(code, reason);
          } catch {}
        },
      });
      tracked.add(member.wsId);
    } catch {}
  }

  private unregisterRelayViewer(roomId: string, viewerId: string): void {
    try {
      this.relayEngine.removeViewer(roomId, viewerId);
    } catch {}
    this.relayEngineViewers.get(roomId)?.delete(viewerId);
  }

  private unregisterRelayRoom(roomId: string): void {
    try {
      this.relayEngine.unregisterRoom(roomId);
    } catch {}
    this.relayEngineViewers.delete(roomId);
  }

  private registerRoomHash(room: Room) {
    this.roomIdByHash.set(roomIdHash(room.id), room.id);
    try {
      this.relayEngine.registerRoom(room.id, roomIdHash(room.id));
    } catch {}
  }

  private roomByFrameHash(hash: number): Room | null {
    const id = this.roomIdByHash.get(hash);
    return id ? this.rooms.get(id) : null;
  }

  /** Controller-originated v8 messages. Returns true when handled. */
  private onV8Message(ws: RoleSocket, msg: Record<string, unknown>): boolean {
    const type = String(msg.type ?? "");
    const state = this.controllers.get(ws) ?? null;
    // V13-10 defense in depth: the V8 fallthrough must not process
    // unauthenticated sockets (assist.join is the code/PIN-presenting entry).
    if (type !== "assist.join" && !this.isControllerAuthenticated(ws)) {
      this.v8Error(ws, ErrorCodes.UNAUTHORIZED, "请先登录");
      return true;
    }

    if (type === "assist.join") {
      this.handleAssistJoin(ws, msg);
      return true;
    }

    if (type === "assist.info") {
      const lookedUpRoom = this.v8RoomFor(ws, msg, state, { requireMember: false, notifyOnDenied: false }).room;
      const deviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : lookedUpRoom?.deviceId ?? "";
      const infoRoom = lookedUpRoom ?? (deviceId ? this.rooms.getByDevice(deviceId) : null);
      if (!this.authorizeWsAssistHost(ws, "assist.info", deviceId, infoRoom, "无权查看该设备的协助凭据")) return true;
      this.sendAssistInfo(ws, deviceId);
      return true;
    }

    if (type === "assist.refresh") {
      this.handleAssistRefresh(ws, msg);
      return true;
    }

    if (type === "assist.confirm") {
      // Host-side controller confirming a pending guest (socket may be the owner).
      this.handleAssistConfirm(ws, msg, null);
      return true;
    }

    if (type === "assist.control_mode") {
      this.handleAssistControlMode(ws, msg, null);
      return true;
    }

    if (type === "assist.cancel") {
      this.handleAssistCancel(ws, msg, null);
      return true;
    }

    if (type === "app.catalog.query") {
      const deviceId = typeof msg.deviceId === "string" ? msg.deviceId : "";
      if (!deviceId || !this.requireV8DeviceAccess(ws, state, deviceId)) return true;
      const agentWs = this.agents.get(deviceId);
      if (!agentWs || !this.isOpen(agentWs)) return this.v8Error(ws, ErrorCodes.DEVICE_OFFLINE, "设备不在线"), true;
      this.send(agentWs, { ...msg, v: 1, deviceId });
      return true;
    }

    if (type === "app.pin") {
      if (!isAppPinMsg(msg)) return this.v8Error(ws, ErrorCodes.BAD_REQUEST, "invalid app.pin"), true;
      const deviceId = asStr(msg.deviceId) ?? "";
      const pinRoom =
        this.v8RoomFor(ws, msg, state, { requireMember: true, notifyOnDenied: false }).room ??
        (deviceId ? this.rooms.getByDevice(deviceId) : null);
      if (this.blockViewerIfMember(ws, pinRoom)) return true;
      if (!this.requireV8DeviceAccess(ws, state, deviceId)) return true;
      try {
        const pins = this.remoteApps.handlePin(msg as never, state?.username ?? "");
        const out = { v: 1, type: "app.pin", deviceId, appId: String(msg.appId), pinned: Boolean(msg.pinned), pins };
        this.send(ws, out);
        const agentWs = this.agents.get(deviceId);
        if (agentWs && this.isOpen(agentWs)) this.send(agentWs, out);
      } catch (err) {
        const status = err instanceof RegistryError ? err.status : 400;
        this.v8Error(ws, status === 403 ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.BAD_REQUEST, err instanceof Error ? err.message : String(err));
      }
      return true;
    }

    if (type === "app.launch" || type === "app.action") {
      const isLaunch = type === "app.launch";
      if (isLaunch ? !isAppLaunchMsg(msg) : !isAppActionMsg(msg)) {
        return this.v8Error(ws, ErrorCodes.BAD_REQUEST, isLaunch ? "invalid app.launch" : "invalid app.action"), true;
      }
      const { room, denied } = this.v8RoomFor(ws, msg, state);
      if (denied) return true;
      if (!room) return this.v8Error(ws, ErrorCodes.ROOM_NOT_FOUND, "房间不存在"), true;
      const deviceId = typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : room.deviceId;
      if (this.blockNonControllerInRoom(ws, room)) return true;
      if (room.deviceId !== deviceId) {
        return this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "device mismatch for room"), true;
      }
      try {
        const record = isLaunch
          ? this.remoteApps.dispatchLaunch(msg as never, state?.username ?? "")
          : this.remoteApps.dispatchAction(msg as never, state?.username ?? "");
        this.forwardAppDispatch(record);
        // Echo to the requesting controller for UI bookkeeping.
        this.send(ws, { ...msg, v: 1, roomId: room.id });
      } catch (err) {
        if (err instanceof RegistryError) {
          const code = err.code === "FORBIDDEN" ? ErrorCodes.PERMISSION_DENIED : err.code === "APP_NOT_FOUND" || err.code === "DEVICE_NOT_FOUND" ? ErrorCodes.DEVICE_NOT_FOUND : ErrorCodes.BAD_REQUEST;
          this.v8Error(ws, code, err.message);
        } else {
          this.v8Error(ws, ErrorCodes.BAD_REQUEST, err instanceof Error ? err.message : String(err));
        }
      }
      return true;
    }

    if (type === "fleet.broadcast.input") {
      if (!isFleetBroadcastInputMsg(msg)) return this.v8Error(ws, ErrorCodes.BAD_REQUEST, "invalid fleet.broadcast.input"), true;
      if (!this.isAccountController(state)) return this.v8Error(ws, ErrorCodes.UNAUTHORIZED, "请先登录"), true;
      try {
        const broadcastRoom = this.v8RoomFor(ws, msg, state, { requireMember: true, notifyOnDenied: false }).room;
        if (this.blockViewerIfMember(ws, broadcastRoom)) return true;
        const result = this.fleetWall.broadcastInput(msg as never, state.username);
        for (const deliveredId of result.delivered) this.forwardFleetBroadcast(deliveredId, msg);
        const out = { v: 1, type: "fleet.broadcast.result", fleetId: result.fleetId, accepted: result.accepted, rejected: result.rejected, delivered: result.delivered };
        this.send(ws, out);
        // Also fan out to the originating room members (only when sender is a member).
        if (broadcastRoom) this.sendToMembers(broadcastRoom, out);
      } catch (err) {
        const code = err instanceof FleetError && err.code === "FORBIDDEN" ? ErrorCodes.PERMISSION_DENIED : ErrorCodes.BAD_REQUEST;
        this.v8Error(ws, code, err instanceof Error ? err.message : String(err));
      }
      return true;
    }

    if (type === "fleet.job.dispatch") {
      if (!isFleetJobDispatchMsg(msg)) return this.v8Error(ws, ErrorCodes.BAD_REQUEST, "invalid fleet.job.dispatch"), true;
      if (!this.isAccountController(state)) return this.v8Error(ws, ErrorCodes.UNAUTHORIZED, "请先登录"), true;
      try {
        const jobRoom = this.v8RoomFor(ws, msg, state, { requireMember: true, notifyOnDenied: false }).room;
        if (this.blockViewerIfMember(ws, jobRoom)) return true;
        const leg = this.fleetWall.dispatchJobFromMsg(msg as never, state.username);
        const statusMsg = {
          v: 1,
          type: "fleet.job.status",
          fleetId: leg.fleetId,
          jobId: leg.jobId,
          deviceId: leg.deviceId,
          status: leg.status,
          progressPct: leg.progressPct,
          ...(leg.message ? { message: leg.message } : {}),
          ...(leg.error ? { message: leg.error } : {}),
          timestamp: Date.now(),
        };
        this.send(ws, statusMsg);
        if (jobRoom) this.sendToMembers(jobRoom, statusMsg);
        if (leg.status === "queued") this.forwardFleetJob(leg);
      } catch (err) {
        const code = err instanceof FleetError && err.code === "DUPLICATE_JOB" ? ErrorCodes.BAD_REQUEST : ErrorCodes.BAD_REQUEST;
        this.v8Error(ws, code, err instanceof Error ? err.message : String(err));
      }
      return true;
    }

    if (type === "e2ee.rekey" || type === "e2ee.rekey.ack" || type === "security.watermark.config") {
      const { room, denied } = this.v8RoomFor(ws, msg, state);
      if (denied) return true;
      if (!room) return this.v8Error(ws, ErrorCodes.ROOM_NOT_FOUND, "房间不存在"), true;
      if (this.blockNonControllerInRoom(ws, room)) return true;
      if (type === "e2ee.rekey") {
        if (!isE2eeRekeyMsg(msg)) return this.v8Error(ws, ErrorCodes.BAD_REQUEST, "invalid e2ee.rekey"), true;
        if (!this.rooms.isController(room, ws)) return this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "当前为观看模式，无权执行此操作"), true;
        try {
          if (!this.zeroTrust.rekey.hasRoom(room.id)) {
            this.zeroTrust.rekey.establish(room.id, `yoyoremote-room:${room.id}`);
          }
          const ack = this.zeroTrust.rekey.handleRekey(room.id, msg);
          // Relay the validated rekey to the agent, ack back to controllers.
          if (room.agent && this.isOpen(room.agent)) this.send(room.agent, { ...msg, v: 1, roomId: room.id });
          this.sendToMembers(room, ack);
          if (!ack.ok) this.v8Error(ws, ErrorCodes.BAD_REQUEST, ack.message ?? "rekey rejected");
        } catch (err) {
          this.v8Error(ws, ErrorCodes.BAD_REQUEST, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      if (type === "e2ee.rekey.ack") {
        if (!isE2eeRekeyAckMsg(msg)) return this.v8Error(ws, ErrorCodes.BAD_REQUEST, "invalid e2ee.rekey.ack"), true;
        const res = this.zeroTrust.rekey.handleRekeyAck(room.id, msg);
        if (room.agent && this.isOpen(room.agent)) this.send(room.agent, { ...msg, v: 1, roomId: room.id });
        this.sendToMembers(room, { v: 1, type: "e2ee.rekey.ack", roomId: room.id, epoch: typeof msg.epoch === "number" ? msg.epoch : 0, ok: res.ok, ...(res.message ? { message: res.message } : {}) });
        return true;
      }
      // security.watermark.config from controller = policy push to agent+peers.
      if (!isSecurityWatermarkConfigMsg(msg)) return this.v8Error(ws, ErrorCodes.BAD_REQUEST, "invalid security.watermark.config"), true;
      if (room.agent && this.isOpen(room.agent)) this.send(room.agent, { ...msg, v: 1, roomId: room.id });
      this.sendToMembers(room, { ...msg, v: 1, roomId: room.id });
      return true;
    }

    if (V8_RELAY_TYPES.has(type)) {
      if (!V8_CONTROLLER_ORIGIN_TYPES.has(type)) return true; // agent-only replies from controllers: drop
      const { room, denied } = this.v8RoomFor(ws, msg, state);
      if (denied) return true;
      if (!room) return this.v8Error(ws, ErrorCodes.ROOM_NOT_FOUND, "房间不存在"), true;
      if (this.isViewOnlySender(ws, room)) {
        this.sendViewOnly(ws);
        return true;
      }
      if (V8_CONTROLLER_ONLY.has(type) && !this.rooms.isController(room, ws)) {
        return this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "当前为观看模式，无权执行此操作"), true;
      }
      if (this.isAccountController(state)) {
        const permKey = this.requiredSharePermissionFor(type) ?? this.v8SharePermissionFor(type);
        if (permKey && !this.hasShareActionPermission(room.deviceId, state.username, permKey)) {
          return this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "共享权限不足"), true;
        }
      }
      if (room.agent && this.isOpen(room.agent)) this.send(room.agent, { ...msg, v: 1, roomId: room.id });
      return true;
    }

    return false;
  }

  private v8SharePermissionFor(type: string): keyof SharePermissions | null {
    if (type.startsWith("fs.") || type === "file.transfer.config") return "canTransferFiles";
    if (type.startsWith("pty.") || type === "proc.list.req" || type === "proc.kill") return "canRunTerminal";
    if (type === "input.mouse_mode" || type === "audio.mixer.set" || type === "keymap.profile.sync") return "canInput";
    if (type === "app.catalog.query" || type === "plugin.command") return "canInput";
    return null;
  }

  /** Agent-originated v8 messages. */
  private onAgentV8Message(ws: RoleSocket, msg: Record<string, unknown>) {
    const type = String(msg.type ?? "");
    const deviceId = ws.__device?.id ?? "";
    if (!deviceId) return;

    if (type === "app.catalog.report") {
      if (!isAppCatalogReportMsg(msg)) return;
      if (typeof msg.deviceId === "string" && msg.deviceId && msg.deviceId !== deviceId) return;
      const report = { ...(msg as unknown as Record<string, unknown>), deviceId };
      this.remoteApps.ingestCatalogReport(report as never);
      // Fan the normalized catalog out to controllers that can see this device.
      const room = this.rooms.byAgent(ws);
      const catalogMsg = { ...report, v: 1, deviceId };
      if (room) {
        this.sendToMembers(room, catalogMsg);
      } else {
        const dev = this.store.getDeviceById(deviceId);
        if (dev) {
          for (const [cws, cstate] of this.controllers) {
            if (this.isAccountController(cstate) && (cstate.username === dev.ownerId || this.shares.getEffectiveAccess(deviceId, cstate.username, dev.ownerId).allowed) && this.isOpen(cws)) {
              this.send(cws, catalogMsg);
            }
          }
        }
      }
      return;
    }

    if (type === "assist.confirm") {
      if (!isAssistConfirmMsg(msg)) return;
      const room = this.resolveAgentRoom(ws, msg);
      if (!room) {
        if (typeof msg.roomId === "string" && msg.roomId) {
          this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "无权确认协助请求");
        }
        return;
      }
      this.handleAssistConfirm(ws, msg, room);
      return;
    }

    if (type === "assist.control_mode") {
      if (!isAssistControlModeMsg(msg)) return;
      const room = this.resolveAgentRoom(ws, msg);
      if (!room) {
        if (typeof msg.roomId === "string" && msg.roomId) {
          this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "无权修改协助控制模式");
        }
        return;
      }
      this.handleAssistControlMode(ws, msg, room);
      return;
    }

    if (type === "assist.cancel") {
      if (!isAssistCancelMsg(msg)) return;
      const hasExplicitRoom = typeof msg.roomId === "string" && msg.roomId.length > 0;
      const room = this.resolveAgentRoom(ws, msg);
      if (hasExplicitRoom && !room) {
        this.v8Error(ws, ErrorCodes.PERMISSION_DENIED, "无权取消该设备协助");
        return;
      }
      this.handleAssistCancel(ws, msg, room);
      return;
    }

    if (type === "fleet.job.status") {
      if (!isFleetJobStatusMsg(msg)) return;
      if (typeof msg.deviceId === "string" && msg.deviceId && msg.deviceId !== deviceId) {
        this.logOps("warn", "fleet.job.status rejected: deviceId mismatch", {
          authDeviceId: deviceId,
          claimedDeviceId: msg.deviceId,
        });
        return;
      }
      const sanitized = { ...msg, deviceId };
      const leg = this.fleetWall.applyJobStatus(sanitized as never);
      const out = { ...sanitized, v: 1, ...(leg ? { status: leg.status, progressPct: leg.progressPct } : {}) };
      const room = this.rooms.getByDevice(deviceId);
      if (room) this.sendToMembers(room, out);
      // Authorized controllers observing this device also receive the status.
      const dev = this.store.getDeviceById(deviceId);
      if (dev) {
        for (const [cws, cstate] of this.controllers) {
          if (room && room.members.has(cws.__socketId ?? "")) continue;
          if (this.isAccountController(cstate) && (cstate.username === dev.ownerId || this.shares.getEffectiveAccess(dev.id, cstate.username, dev.ownerId).allowed) && this.isOpen(cws)) {
            this.send(cws, out);
          }
        }
      }
      return;
    }

    if (type === "e2ee.rekey.ack") {
      if (!isE2eeRekeyAckMsg(msg)) return;
      const room = this.resolveAgentRoom(ws, msg);
      if (!room) return;
      const res = this.zeroTrust.rekey.handleRekeyAck(room.id, msg);
      this.sendToMembers(room, { v: 1, type: "e2ee.rekey.ack", roomId: room.id, epoch: typeof msg.epoch === "number" ? msg.epoch : 0, ok: res.ok, ...(res.message ? { message: res.message } : {}) });
      return;
    }

    if (type === "e2ee.rekey") {
      if (!isE2eeRekeyMsg(msg)) return;
      const room = this.resolveAgentRoom(ws, msg);
      if (!room) return;
      if (!this.zeroTrust.rekey.hasRoom(room.id)) this.zeroTrust.rekey.establish(room.id, `yoyoremote-room:${room.id}`);
      const ack = this.zeroTrust.rekey.handleRekey(room.id, msg);
      this.sendToMembers(room, ack);
      return;
    }

    if (V8_RELAY_TYPES.has(type)) {
      if (!V8_AGENT_ORIGIN_TYPES.has(type)) return;
      const room = this.resolveAgentRoom(ws, msg);
      if (!room) return;
      this.sendToMembers(room, { ...msg, v: 1, roomId: room.id });
      return;
    }
    // Unknown/other v8 types: room relay as last resort (agent reply, strictly agent-owned room).
    const room = this.resolveAgentRoom(ws, msg);
    if (room) this.sendToMembers(room, { ...msg, v: 1, roomId: room.id });
  }

  // ---- v18: Security engine snapshot hydration & persistence ----------------

  private hydrateSecurityEngines(): void {
    // 1. SessionPolicyEngine (policies, scrypt PIN hashes/salts, lockouts, power jobs)
    const rawPolicy = this.store.getEngineSnapshot?.("session_policy");
    if (rawPolicy !== undefined && rawPolicy !== null) {
      this.policy.importSnapshot(rawPolicy as SessionPolicySnapshot);
    }

    // 2. DeviceShareEngine (hydrated from share_grants table / JSON array)
    const rawGrants = this.store.listShareGrants?.();
    if (rawGrants !== undefined) {
      if (!Array.isArray(rawGrants)) {
        throw new Error("[hub] corrupt share_grants store state: expected an array");
      }
      for (const grant of rawGrants) {
        if (
          !grant ||
          typeof grant !== "object" ||
          typeof grant.shareId !== "string" ||
          !grant.shareId ||
          typeof grant.deviceId !== "string" ||
          !grant.deviceId ||
          typeof grant.ownerId !== "string" ||
          typeof grant.targetUser !== "string" ||
          (grant.role !== "controller" && grant.role !== "viewer") ||
          !grant.permissions ||
          typeof grant.permissions !== "object" ||
          typeof grant.createdAtMs !== "number" ||
          !Number.isFinite(grant.createdAtMs)
        ) {
          throw new Error("[hub] corrupt share_grants record: invalid grant entry");
        }
      }
      this.shares.importSnapshot(rawGrants as DeviceShareGrant[]);
    }

    // 3. GuestAssistEngine (9-digit codes, custom/temp PIN hashes, tickets, pendings, lockouts)
    const rawAssist = this.store.getEngineSnapshot?.("guest_assist");
    if (rawAssist !== undefined && rawAssist !== null) {
      validateGuestAssistSnapshot(rawAssist);
      this.guestAssist.importSnapshot(rawAssist);
    }

    // 4. RemoteAppRegistry (pins + whitelist policy; ephemeral catalogs excluded)
    const rawRemoteApps = this.store.getEngineSnapshot?.("remote_apps");
    if (rawRemoteApps !== undefined && rawRemoteApps !== null) {
      validateRemoteAppSnapshot(rawRemoteApps);
      this.remoteApps.importSnapshot(rawRemoteApps);
    }
  }

  private attachSecurityPersistenceHooks(): void {
    this.policy.setOnChange(() => {
      this.persistEngineSnapshot("session_policy", () => this.policy.exportSnapshot());
    });
    this.guestAssist.setOnChange(() => {
      this.persistEngineSnapshot("guest_assist", () => this.guestAssist.exportSnapshot());
    });
    this.remoteApps.setOnChange(() => {
      this.persistEngineSnapshot("remote_apps", () => this.remoteApps.exportSnapshot());
    });
    this.shares.setOnChange((ev) => {
      try {
        if (ev.type === "grant") {
          this.store.putShareGrant?.(ev.grant);
        } else if (ev.type === "revoke") {
          this.store.deleteShareGrant?.(ev.shareId);
        }
        this.store.flush?.();
      } catch (err) {
        console.error(
          `[hub] failed to persist share_grants mutation (${ev.type}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  private persistEngineSnapshot(engine: SecurityEngineName, exportFn: () => unknown): void {
    this.pendingSnapshotEngines.add(engine);
    try {
      this.store.saveEngineSnapshot?.(engine, exportFn());
      this.store.flush?.();
      this.pendingSnapshotEngines.delete(engine);
    } catch (err) {
      console.error(
        `[hub] failed to persist ${engine} snapshot: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Flush any pending security engine snapshots and sync the store (called during graceful shutdown). */
  flushSecuritySnapshots(): void {
    const enginesToFlush = new Set<SecurityEngineName>(this.pendingSnapshotEngines);
    for (const engine of enginesToFlush) {
      try {
        if (engine === "session_policy") {
          this.store.saveEngineSnapshot?.("session_policy", this.policy.exportSnapshot());
        } else if (engine === "guest_assist") {
          this.store.saveEngineSnapshot?.("guest_assist", this.guestAssist.exportSnapshot());
        } else if (engine === "remote_apps") {
          this.store.saveEngineSnapshot?.("remote_apps", this.remoteApps.exportSnapshot());
        }
        this.pendingSnapshotEngines.delete(engine);
      } catch (err) {
        console.error(
          `[hub] failed to flush ${engine} snapshot on shutdown: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    try {
      this.store.flush?.();
    } catch (err) {
      console.error(
        `[hub] failed to flush store on shutdown: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateGuestAssistSnapshot(raw: unknown): asserts raw is GuestAssistSnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error("[hub] corrupt guest_assist snapshot: expected an object");
  }
  if (raw.version !== 1) {
    throw new Error(`[hub] corrupt guest_assist snapshot: unsupported version ${String(raw.version)}`);
  }
  for (const field of ["identities", "principals", "tickets", "pendings", "usedInviteJtis", "attempts"] as const) {
    if (!Array.isArray(raw[field])) {
      throw new Error(`[hub] corrupt guest_assist snapshot: ${field} must be an array`);
    }
  }
  for (const identity of raw.identities as unknown[]) {
    if (
      !isPlainRecord(identity) ||
      typeof identity.deviceId !== "string" ||
      identity.deviceId.length === 0 ||
      typeof identity.deviceCode !== "string" ||
      !normalizeDeviceCode(identity.deviceCode)
    ) {
      throw new Error("[hub] corrupt guest_assist snapshot: invalid identity entry");
    }
  }
  for (const attempt of raw.attempts as unknown[]) {
    if (
      !isPlainRecord(attempt) ||
      typeof attempt.deviceId !== "string" ||
      attempt.deviceId.length === 0 ||
      typeof attempt.failed !== "number" ||
      !Number.isFinite(attempt.failed) ||
      attempt.failed < 0 ||
      typeof attempt.lockedUntilMs !== "number" ||
      !Number.isFinite(attempt.lockedUntilMs) ||
      attempt.lockedUntilMs < 0
    ) {
      throw new Error("[hub] corrupt guest_assist snapshot: invalid attempt entry");
    }
  }
}

function validateRemoteAppSnapshot(raw: unknown): asserts raw is RemoteAppSnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error("[hub] corrupt remote_apps snapshot: expected an object");
  }
  if (!Array.isArray(raw.pins)) {
    throw new Error("[hub] corrupt remote_apps snapshot: pins must be an array");
  }
  for (const pin of raw.pins as unknown[]) {
    if (
      !isPlainRecord(pin) ||
      typeof pin.userId !== "string" ||
      pin.userId.length === 0 ||
      typeof pin.deviceId !== "string" ||
      pin.deviceId.length === 0 ||
      typeof pin.appId !== "string" ||
      pin.appId.length === 0 ||
      typeof pin.order !== "number" ||
      !Number.isFinite(pin.order)
    ) {
      throw new Error("[hub] corrupt remote_apps snapshot: invalid pin entry");
    }
  }
  if (!isPlainRecord(raw.policy)) {
    throw new Error("[hub] corrupt remote_apps snapshot: policy must be an object");
  }
  if (typeof raw.policy.enabled !== "boolean") {
    throw new Error("[hub] corrupt remote_apps snapshot: policy.enabled must be boolean");
  }
  if (!Array.isArray(raw.policy.allow) || !raw.policy.allow.every((x) => typeof x === "string")) {
    throw new Error("[hub] corrupt remote_apps snapshot: policy.allow must be string[]");
  }
  if (!Array.isArray(raw.policy.deny) || !raw.policy.deny.every((x) => typeof x === "string")) {
    throw new Error("[hub] corrupt remote_apps snapshot: policy.deny must be string[]");
  }
}

export { RelayHub as Hub };
