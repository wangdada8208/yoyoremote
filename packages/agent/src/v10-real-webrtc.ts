/**
 * YoYoRemote v10 — 100% REAL UDP WebRTC P2P engine (Node.js, `werift`).
 *
 * Real RFC 8445 ICE (host/srflx/relay via STUN/TURN `iceServers`) + real
 * DTLS 1.2 + real SCTP dual DataChannels, inter-operable with a real
 * Chromium `RTCPeerConnection` (standard WebRTC datachannel SDP, BUNDLE,
 * trickle ICE):
 *
 *  - `yoyo-media`: `{ ordered: false, maxRetransmits: 0 }` — zero
 *    head-of-line blocking for binary YRP video/audio/cursor frames.
 *    Frames <= 16 KiB are sent directly. Larger frames are split into
 *    <= 16 KiB SCTP messages carrying a tiny 8-byte reassembly header
 *    (`"YC"` magic | totalLen u24BE | chunkIdx u16BE | frameSeq u8) so the
 *    peer's advertised `a=max-message-size` is NEVER exceeded, and the
 *    receiver reassembles out-of-order chunks byte-for-byte.
 *  - `yoyo-ctrl`: `{ ordered: true }` — reliable ordered JSON control /
 *    input channel (large JSON payloads reuse the same chunking).
 *
 * Roles: BOTH ends are supported by the same class.
 *  - Offerer (Controller / test): `new RealWebRtcPeer({ role: "offerer" })`,
 *    channels are created locally, then `await peer.start()` emits
 *    `rtc.offer` (+ trickle `rtc.candidate`) via `onSignal`.
 *  - Answerer (Agent): default role; `await peer.handleOffer(sdp)` (or
 *    `handleSignal(rtcOfferMsg)`) emits `rtc.answer`.
 *
 * Signaling emitted through `onSignal` is protocol-valid v9 JSON:
 * `rtc.offer` / `rtc.answer` / `rtc.candidate` / `rtc.state` /
 * `rtc.failover` (see `packages/protocol/src/v9-types.ts`).
 *
 * Trickle ICE: inbound `rtc.candidate` messages arriving before
 * `setRemoteDescription()` completes are queued and flushed in order
 * afterwards. String candidates (`"candidate:..."`) and
 * `{ candidate, sdpMid, sdpMLineIndex }` objects are both accepted.
 *
 * Zero-downtime WS standby: `sendMedia()` / `sendControl()` use the SCTP
 * DataChannel when it is `open`; otherwise (connecting/closed/failed)
 * they synchronously fall back to `wsFallbackSend` (< 5 ms switchover —
 * measured and reported via `rtc.failover`).
 *
 * `close()` closes channels + the `RTCPeerConnection` (all UDP sockets)
 * and is idempotent; after it resolves the process holds no handles for
 * this peer.
 */
import { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } from "werift";
import {
  decodeHeader,
  FrameFlags,
  FrameType,
  MediaFeedbackKind,
} from "../../protocol/src/frame.ts";
import type {
  RtcOfferMsg,
  RtcAnswerMsg,
  RtcCandidateMsg,
  RtcStateMsg,
  RtcFailoverMsg,
  V9ActivePath,
  V9CandidateType,
  V9FailoverReason,
} from "../../protocol/src/v9-types.ts";

export const V10_MEDIA_LABEL = "yoyo-media";
export const V10_CTRL_LABEL = "yoyo-ctrl";
export const V10_KEYFRAME_LABEL = "yoyo-keyframe";
export const V10_KEYFRAME_MAX_RETRANSMITS = 2;
export const V10_MEDIA_HIGH_WATER_BYTES = 1024 * 1024;
export const V10_MEDIA_LOW_WATER_BYTES = 256 * 1024;
export const V10_HEARTBEAT_INTERVAL_MS = 20;
export const V10_HEARTBEAT_TIMEOUT_MS = 60;
export const V10_MAX_SWITCHES_PER_WINDOW = 3;
export const V10_SWITCH_WINDOW_MS = 60_000;

/** YRP frames up to this size go over SCTP directly, larger ones chunk. */
export const V10_MEDIA_DIRECT_MAX = 16 * 1024;
/** Total SCTP message size (reassembly header + payload) for chunks. */
export const V10_CHUNK_WIRE_MAX = 16 * 1024;
export const V10_REASSEMBLY_HEADER_LEN = 8;
const CHUNK_PAYLOAD_MAX = V10_CHUNK_WIRE_MAX - V10_REASSEMBLY_HEADER_LEN;
const REASSEMBLY_MAGIC_0 = 0x59; // "Y"
const REASSEMBLY_MAGIC_1 = 0x43; // "C"
const MAX_ASSEMBLED_LEN = 16 * 1024 * 1024;
export const V10_ASSEMBLY_TTL_MS = 400;
export const V10_MAX_ASSEMBLIES = 32;
const ASSEMBLY_TTL_MS = V10_ASSEMBLY_TTL_MS;

export interface RtcStandbyOfferMsg {
  v: 1;
  type: "rtc.standby.offer";
  roomId: string;
  sdp: string;
  transportPref: "webrtc_dc";
  mediaUnordered: boolean;
}

export interface RtcStandbyAnswerMsg {
  v: 1;
  type: "rtc.standby.answer";
  roomId: string;
  sdp: string;
  acceptedTransport: "webrtc_dc";
}

export interface RtcStandbyCandidateMsg {
  v: 1;
  type: "rtc.standby.candidate";
  roomId: string;
  candidate: string;
  sdpMid: string;
  sdpMLineIndex: number;
  candidateType?: V9CandidateType;
}

export type RtcSignalMsg =
  | RtcOfferMsg
  | RtcAnswerMsg
  | RtcCandidateMsg
  | RtcStateMsg
  | RtcFailoverMsg
  | RtcStandbyOfferMsg
  | RtcStandbyAnswerMsg
  | RtcStandbyCandidateMsg;

export interface IceServerLike {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RealWebRtcPeerOptions {
  roomId: string;
  /** `"offerer"` (Controller/test) creates channels + `start()` offers. */
  role?: "offerer" | "answerer";
  iceServers?: IceServerLike[];
  iceTransportPolicy?: "all" | "relay";
  /**
   * Opt-in to werift's built-in public STUN server when no STUN URL is
   * configured. Defaults to `false`: with no `iceServers` the peer gathers
   * host candidates only (fast loop on loopback/LAN); with STUN/TURN given,
   * exactly those servers are used.
   */
  useDefaultStunServer?: boolean;
  onSignal?: (msg: RtcSignalMsg) => void;
  onMediaFrame?: (buf: Uint8Array) => void;
  onControlMsg?: (msg: Record<string, unknown>) => void;
  onChannelOpen?: (label: string) => void;
  onConnectionStateChange?: (state: string) => void;
  /** WS standby sink used when P2P is not open. Receives raw bytes / msg. */
  wsFallbackSend?: (data: Uint8Array | Record<string, unknown>) => void | Promise<void>;
  onError?: (err: unknown) => void;
  /** ICE transport policy for the pre-connected TURN standby PC (default "relay"). */
  standbyIceTransportPolicy?: "relay" | "all";
  /** Heartbeat probe interval in ms (default 20ms). */
  heartbeatIntervalMs?: number;
  /** Heartbeat miss timeout in ms (default 60ms). */
  heartbeatTimeoutMs?: number;
  /** Enable automatic 20ms heartbeat timer when channels open (default false unless standby is used). */
  enableHeartbeat?: boolean;
  /** Flap guard: max path switches per switchWindowMs before latching (default 3). */
  maxSwitchesPerWindow?: number;
  /** Flap guard sliding window in ms (default 60_000). */
  switchWindowMs?: number;
  /** SCTP media DataChannel high-water mark in bytes before shedding droppable frames (default 1 MiB). */
  mediaHighWaterBytes?: number;
  /** SCTP media DataChannel low-water mark in bytes (bufferedAmountLowThreshold) to resume sending (default 256 KiB). */
  mediaLowWaterBytes?: number;
  /** Injectable clock for deterministic heartbeat/flap-guard/reassembly tests. */
  now?: () => number;
}

export interface RealWebRtcStats {
  bytesSentViaSctp: number;
  bytesSentViaWs: number;
  mediaFramesSent: number;
  mediaFramesShed: number;
  keyframeChannelFramesSent: number;
  controlMsgsSent: number;
  mediaFramesReceived: number;
  controlMsgsReceived: number;
  candidatesQueued: number;
  candidatesApplied: number;
  candidatesDropped: number;
  /** ms from start()/handleOffer() until connected + both channels open. */
  handshakeMs: number | null;
  failovers: number;
  lastSwitchoverMs: number | null;
}

interface Assembly {
  total: number;
  parts: Map<number, Uint8Array>;
  createdAt: number;
}

function candidateTypeOf(candidate: string): V9CandidateType | undefined {
  const m = candidate.match(/\btyp\s+(host|srflx|prflx|relay)\b/);
  return m ? (m[1] as V9CandidateType) : undefined;
}

function withCandidatePrefix(candidate: string): string {
  if (candidate === "") return candidate;
  return candidate.startsWith("candidate:") ? candidate : `candidate:${candidate}`;
}

function toWeriftDescription(type: "offer" | "answer", sdp: string): unknown {
  try {
    const d = new (RTCSessionDescription as never as new (init: unknown) => { sdp?: string; type?: string })({ type, sdp });
    if (d && d.sdp === sdp && d.type === type) return d;
  } catch { /* fall through */ }
  try {
    const d = new (RTCSessionDescription as never as new (sdp: string, type: string) => { sdp?: string; type?: string })(sdp, type);
    if (d && d.sdp === sdp && d.type === type) return d;
  } catch { /* fall through */ }
  return { type, sdp };
}

function toWeriftCandidate(init: { candidate: string; sdpMid?: string; sdpMLineIndex?: number }): unknown {
  try {
    const c = new RTCIceCandidate(init) as unknown as { candidate?: string };
    if (c && c.candidate === init.candidate) return c;
  } catch { /* fall through */ }
  return init;
}

/**
 * Normalize any candidate-ish input into
 * `{ candidate, sdpMid?, sdpMLineIndex? }`. Accepts a bare candidate
 * string, an `RTCIceCandidateInit`, an `RTCIceCandidate` (via fields or
 * `toJSON()`), or a full `rtc.candidate` protocol message. Returns null
 * for anything without a string `candidate`. Exported for interop tests
 * (e.g. mirroring a real Chromium `RTCPeerConnection`'s candidates).
 */
export function normalizeIceCandidateInput(
  input: unknown,
): { candidate: string; sdpMid?: string; sdpMLineIndex?: number } | null {
  if (typeof input === "string") return { candidate: input };
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  let candidate: string | null = typeof o.candidate === "string" ? o.candidate : null;
  let sdpMid = typeof o.sdpMid === "string" ? o.sdpMid : undefined;
  let sdpMLineIndex = typeof o.sdpMLineIndex === "number" ? o.sdpMLineIndex : undefined;
  if (candidate === null && typeof (o as { toJSON?: unknown }).toJSON === "function") {
    try {
      const j = ((o as { toJSON: () => unknown }).toJSON() ?? {}) as Record<string, unknown>;
      if (typeof j.candidate === "string") candidate = j.candidate;
      if (sdpMid === undefined && typeof j.sdpMid === "string") sdpMid = j.sdpMid;
      if (sdpMLineIndex === undefined && typeof j.sdpMLineIndex === "number") sdpMLineIndex = j.sdpMLineIndex;
    } catch { /* keep null */ }
  }
  if (candidate === null) return null;
  return {
    candidate,
    ...(sdpMid !== undefined ? { sdpMid } : {}),
    ...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
  };
}

function toBytes(data: unknown): Uint8Array | null {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    const v = data as ArrayBufferView;
    return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  }
  return null;
}

export class RealWebRtcPeer {
  readonly roomId: string;
  readonly role: "offerer" | "answerer";

  private readonly opts: RealWebRtcPeerOptions;
  private readonly pc: RTCPeerConnection;
  private readonly normalizedIceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  private readonly nowFn: () => number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxSwitchesPerWindow: number;
  private readonly switchWindowMs: number;
  private readonly mediaHighWaterBytes: number;
  private readonly mediaLowWaterBytes: number;

  private mediaDc: (RTCPeerConnection["createDataChannel"] extends (...a: never) => infer R ? R : never) | null = null;
  private ctrlDc: (RTCPeerConnection["createDataChannel"] extends (...a: never) => infer R ? R : never) | null = null;
  private keyframeDc: (RTCPeerConnection["createDataChannel"] extends (...a: never) => infer R ? R : never) | null = null;
  private readonly attached = new Set<object>();

  // Pre-connected TURN standby RTCPeerConnection (iceTransportPolicy: "relay")
  private standbyPc: RTCPeerConnection | null = null;
  private standbyMediaDc: (RTCPeerConnection["createDataChannel"] extends (...a: never) => infer R ? R : never) | null = null;
  private standbyCtrlDc: (RTCPeerConnection["createDataChannel"] extends (...a: never) => infer R ? R : never) | null = null;
  private standbyKeyframeDc: (RTCPeerConnection["createDataChannel"] extends (...a: never) => infer R ? R : never) | null = null;
  private standbyMediaOpen = false;
  private standbyCtrlOpen = false;
  private standbyKeyframeOpen = false;
  private standbyRemoteDescriptionSet = false;
  private readonly standbyPendingCandidates: Array<{ candidate: string; sdpMid?: string; sdpMLineIndex?: number }> = [];
  private readonly standbyMediaAssembly = new Map<string, Assembly>();
  private readonly standbyCtrlAssembly = new Map<string, Assembly>();
  private readonly standbyKeyframeAssembly = new Map<string, Assembly>();

  private activeTransport: "primary" | "turn_standby" | "ws_relay" = "primary";
  private primaryTornDown = false;
  private mediaBackpressureActive = false;
  private readonly switchTimestamps: number[] = [];
  private flapLatched = false;

  // 20ms heartbeat state
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private hbSeq = 0;
  private primaryHbPendingSeq = 0;
  private primaryHbLastSentAt = 0;
  private standbyHbPendingSeq = 0;
  private standbyHbLastSentAt = 0;

  private remoteDescriptionSet = false;
  private remoteCandidatesEnded = false;
  private readonly pendingCandidates: Array<{ candidate: string; sdpMid?: string; sdpMLineIndex?: number }> = [];

  private mediaOpen = false;
  private ctrlOpen = false;
  private keyframeOpen = false;
  private closedByUser = false;
  private closePromise: Promise<void> | null = null;
  private startedAt: number | null = null;
  private connectedAt: number | null = null;
  private wasEverConnected = false;
  private wsActivePath = false;
  private outageNotified = false;
  private sawSrflxCandidate = false;
  private sawRelayCandidate = false;
  private remoteCandidateType: V9CandidateType | undefined;
  private localCandidateType: V9CandidateType | undefined;
  private lastEmittedStateKey = "";

  private mediaFrameSeq = 0;
  private ctrlFrameSeq = 0;
  private keyframeFrameSeq = 0;
  private readonly mediaAssembly = new Map<string, Assembly>();
  private readonly ctrlAssembly = new Map<string, Assembly>();
  private readonly keyframeAssembly = new Map<string, Assembly>();

  private readonly openWaiters: Array<{ resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  private readonly statsData: RealWebRtcStats = {
    bytesSentViaSctp: 0,
    bytesSentViaWs: 0,
    mediaFramesSent: 0,
    mediaFramesShed: 0,
    keyframeChannelFramesSent: 0,
    controlMsgsSent: 0,
    mediaFramesReceived: 0,
    controlMsgsReceived: 0,
    candidatesQueued: 0,
    candidatesApplied: 0,
    candidatesDropped: 0,
    handshakeMs: null,
    failovers: 0,
    lastSwitchoverMs: null,
  };

  constructor(opts: RealWebRtcPeerOptions) {
    if (!opts || typeof opts.roomId !== "string" || opts.roomId.length === 0) {
      throw new Error("RealWebRtcPeer: opts.roomId (non-empty string) is required");
    }
    this.opts = opts;
    this.roomId = opts.roomId;
    this.role = opts.role ?? "answerer";

    const iceServers = (opts.iceServers ?? []).map((s) => ({
      urls: Array.isArray(s.urls) ? [...s.urls] : [s.urls],
      ...(s.username !== undefined ? { username: s.username } : {}),
      ...(s.credential !== undefined ? { credential: s.credential } : {}),
    }));
    this.normalizedIceServers = iceServers;
    this.nowFn = opts.now ?? (() => Date.now());
    this.heartbeatIntervalMs = Math.max(5, opts.heartbeatIntervalMs ?? V10_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimeoutMs = Math.max(this.heartbeatIntervalMs, opts.heartbeatTimeoutMs ?? V10_HEARTBEAT_TIMEOUT_MS);
    this.maxSwitchesPerWindow = Math.max(1, opts.maxSwitchesPerWindow ?? V10_MAX_SWITCHES_PER_WINDOW);
    this.switchWindowMs = Math.max(1000, opts.switchWindowMs ?? V10_SWITCH_WINDOW_MS);
    this.mediaHighWaterBytes = Math.max(1, opts.mediaHighWaterBytes ?? V10_MEDIA_HIGH_WATER_BYTES);
    this.mediaLowWaterBytes = Math.max(
      0,
      Math.min(this.mediaHighWaterBytes, opts.mediaLowWaterBytes ?? V10_MEDIA_LOW_WATER_BYTES),
    );
    const hasStun = iceServers.some((s) => s.urls.some((u) => u.startsWith("stun:")));
    void hasStun;
    this.pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: opts.iceTransportPolicy ?? "all",
      // Only the configured STUN/TURN servers (or none) — never silently
      // add a public STUN server that would stall gathering for ~5 s.
      iceUseDefaultStunServer: opts.useDefaultStunServer ?? false,
    } as never);

    this.pc.onicecandidate = (ev: { candidate?: { candidate: string; sdpMid?: string; sdpMLineIndex?: number } }) => {
      const c = ev?.candidate;
      if (!c || typeof c.candidate !== "string") {
        // End-of-candidates (werift fires with an undefined candidate).
        const msg: RtcCandidateMsg = {
          v: 1, type: "rtc.candidate", roomId: this.roomId,
          candidate: "", sdpMid: "0", sdpMLineIndex: 0,
        };
        this.emitSignal(msg);
        return;
      }
      const type = candidateTypeOf(c.candidate);
      if (type) {
        this.localCandidateType = type;
        if (type === "srflx" || type === "prflx") this.sawSrflxCandidate = true;
        if (type === "relay") this.sawRelayCandidate = true;
      }
      const msg: RtcCandidateMsg = {
        v: 1, type: "rtc.candidate", roomId: this.roomId,
        candidate: withCandidatePrefix(c.candidate),
        sdpMid: typeof c.sdpMid === "string" && c.sdpMid.length > 0 ? c.sdpMid : "0",
        sdpMLineIndex: typeof c.sdpMLineIndex === "number" ? c.sdpMLineIndex : 0,
        ...(type ? { candidateType: type } : {}),
      };
      this.emitSignal(msg);
    };

    this.pc.ondatachannel = (ev: { channel: NonNullable<RealWebRtcPeer["mediaDc"]> }) => {
      this.attachChannel(ev.channel);
    };

    this.pc.onconnectionstatechange = () => {
      const st = (this.pc as unknown as { connectionState?: string }).connectionState ?? "new";
      this.noteConnectionState(st, true);
    };
    this.pc.oniceconnectionstatechange = () => {
      const st = (this.pc as unknown as { iceConnectionState?: string }).iceConnectionState ?? "new";
      this.noteConnectionState(st, false);
    };

    if (this.role === "offerer") this.ensureLocalChannels();
  }

  // ------------------------------------------------------------- getters

  get peerConnection(): RTCPeerConnection { return this.pc; }
  /** Alias for `peerConnection`. */
  get pcRef(): RTCPeerConnection { return this.pc; }
  get standbyPeerConnection(): RTCPeerConnection | null { return this.standbyPc; }
  get mediaChannel(): NonNullable<typeof this.mediaDc> | null {
    return this.activeTransport === "turn_standby" ? this.standbyMediaDc : this.mediaDc;
  }
  get controlChannel(): NonNullable<typeof this.mediaDc> | null {
    return this.activeTransport === "turn_standby" ? this.standbyCtrlDc : this.ctrlDc;
  }
  get keyframeChannel(): NonNullable<typeof this.mediaDc> | null {
    return this.activeTransport === "turn_standby" ? this.standbyKeyframeDc : this.keyframeDc;
  }
  get standbyMediaChannel(): NonNullable<typeof this.mediaDc> | null { return this.standbyMediaDc; }
  get standbyControlChannel(): NonNullable<typeof this.mediaDc> | null { return this.standbyCtrlDc; }
  get standbyKeyframeChannel(): NonNullable<typeof this.mediaDc> | null { return this.standbyKeyframeDc; }
  get currentTransport(): "primary" | "turn_standby" | "ws_relay" { return this.activeTransport; }
  get isKeyframeChannelOpen(): boolean {
    if (this.activeTransport === "turn_standby") return this.standbyKeyframeOpen;
    if (this.activeTransport === "ws_relay") return false;
    return this.keyframeOpen;
  }
  get isMediaBackpressured(): boolean { return this.mediaBackpressureActive; }
  /** Return active media DataChannel bufferedAmount in bytes (primary or TURN standby). */
  getMediaBufferedAmount(): number {
    if (this.closedByUser || this.activeTransport === "ws_relay") return 0;
    const mediaDc = this.activeTransport === "turn_standby" ? this.standbyMediaDc : this.mediaDc;
    const keyframeDc = this.activeTransport === "turn_standby" ? this.standbyKeyframeDc : this.keyframeDc;
    return readBufferedAmount(mediaDc) + readBufferedAmount(keyframeDc);
  }
  get connectionState(): string {
    if (this.activeTransport === "turn_standby" && this.standbyPc) {
      return (this.standbyPc as unknown as { connectionState?: string }).connectionState ?? "closed";
    }
    return (this.pc as unknown as { connectionState?: string }).connectionState ?? "closed";
  }
  get isOpen(): boolean {
    if (this.activeTransport === "turn_standby") return this.standbyMediaOpen && this.standbyCtrlOpen;
    if (this.activeTransport === "ws_relay") return false;
    return this.mediaOpen && this.ctrlOpen;
  }
  get isStandbyOpen(): boolean { return this.standbyMediaOpen && this.standbyCtrlOpen; }
  get isFlapLatched(): boolean { return this.flapLatched; }
  get switchCount(): number { return this.switchTimestamps.length; }
  get handshakeMs(): number | null { return this.statsData.handshakeMs; }
  getStats(): RealWebRtcStats { return { ...this.statsData }; }

  // ---------------------------------------------------------- negotiation

  private ensureLocalChannels(): void {
    if (!this.mediaDc) {
      this.mediaDc = this.pc.createDataChannel(V10_MEDIA_LABEL, { ordered: false, maxRetransmits: 0 });
      this.attachChannel(this.mediaDc);
    }
    if (!this.ctrlDc) {
      this.ctrlDc = this.pc.createDataChannel(V10_CTRL_LABEL, { ordered: true });
      this.attachChannel(this.ctrlDc);
    }
    if (!this.keyframeDc) {
      this.keyframeDc = this.pc.createDataChannel(V10_KEYFRAME_LABEL, {
        ordered: false,
        maxRetransmits: V10_KEYFRAME_MAX_RETRANSMITS,
      });
      this.attachChannel(this.keyframeDc);
    }
  }

  private markStarted(): void {
    if (this.startedAt === null) this.startedAt = performance.now();
  }

  /** Offerer flow: create offer, set local, emit `rtc.offer`. Returns SDP. */
  async start(): Promise<string> {
    this.ensureLocalChannels();
    this.markStarted();
    this.emitState("gathering", this.activePath());
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    const local = this.pc.localDescription as unknown as { sdp?: string } | null;
    const sdp = local?.sdp ?? (offer as unknown as { sdp: string }).sdp;
    const msg: RtcOfferMsg = {
      v: 1, type: "rtc.offer", roomId: this.roomId, sdp,
      transportPref: "webrtc_dc", mediaUnordered: true,
    };
    this.emitSignal(msg);
    return sdp;
  }

  /** Answerer flow: apply remote offer, create+set answer, emit it. */
  async handleOffer(sdp: string): Promise<string> {
    if (typeof sdp !== "string" || sdp.length === 0) throw new Error("handleOffer: sdp string required");
    this.markStarted();
    this.emitState("gathering", this.activePath());
    await this.pc.setRemoteDescription(toWeriftDescription("offer", sdp) as never);
    this.remoteDescriptionSet = true;
    await this.flushPendingCandidates();
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    const local = this.pc.localDescription as unknown as { sdp?: string } | null;
    const outSdp = local?.sdp ?? (answer as unknown as { sdp: string }).sdp;
    const msg: RtcAnswerMsg = {
      v: 1, type: "rtc.answer", roomId: this.roomId, sdp: outSdp,
      acceptedTransport: "webrtc_dc",
    };
    this.emitSignal(msg);
    return outSdp;
  }

  /** Offerer flow: apply remote answer. */
  async handleAnswer(sdp: string): Promise<void> {
    if (typeof sdp !== "string" || sdp.length === 0) throw new Error("handleAnswer: sdp string required");
    this.markStarted();
    await this.pc.setRemoteDescription(toWeriftDescription("answer", sdp) as never);
    this.remoteDescriptionSet = true;
    await this.flushPendingCandidates();
  }

  /**
   * Generic signaling entry point. Accepts protocol messages
   * (`rtc.offer` / `rtc.answer` / `rtc.candidate`), a bare candidate
   * string, or a bare `{ candidate, sdpMid, sdpMLineIndex }` init.
   * Returns true when the message was consumed.
   */
  async handleSignal(msg: unknown): Promise<boolean> {
    try {
      if (typeof msg === "string") return this.addRemoteCandidate(msg);
      if (!msg || typeof msg !== "object") return false;
      const m = msg as Record<string, unknown>;
      if (m.type === "rtc.offer" && typeof m.sdp === "string") { await this.handleOffer(m.sdp); return true; }
      if (m.type === "rtc.answer" && typeof m.sdp === "string") { await this.handleAnswer(m.sdp); return true; }
      if (m.type === "rtc.candidate") return this.addRemoteCandidate(m);
      if (m.type === "rtc.standby.offer" && typeof m.sdp === "string") { await this.handleStandbyOffer(m.sdp); return true; }
      if (m.type === "rtc.standby.answer" && typeof m.sdp === "string") { await this.handleStandbyAnswer(m.sdp); return true; }
      if (m.type === "rtc.standby.candidate") return this.addStandbyCandidate(m);
      if (typeof m.candidate === "string") return this.addRemoteCandidate(m);
      return false;
    } catch (err) {
      this.reportError(err);
      return false;
    }
  }

  // --------------------------------------------------- TURN standby peer

  private ensureStandbyPc(): RTCPeerConnection {
    if (this.standbyPc) return this.standbyPc;
    const spc = new RTCPeerConnection({
      iceServers: this.normalizedIceServers,
      iceTransportPolicy: this.opts.standbyIceTransportPolicy ?? "relay",
      iceUseDefaultStunServer: this.opts.useDefaultStunServer ?? false,
    } as never);
    this.standbyPc = spc;
    this.standbyRemoteDescriptionSet = false;

    spc.onicecandidate = (ev: { candidate?: { candidate: string; sdpMid?: string; sdpMLineIndex?: number } }) => {
      const c = ev?.candidate;
      if (!c || typeof c.candidate !== "string") {
        this.emitSignal({
          v: 1, type: "rtc.standby.candidate", roomId: this.roomId,
          candidate: "", sdpMid: "0", sdpMLineIndex: 0,
        });
        return;
      }
      const type = candidateTypeOf(c.candidate);
      this.emitSignal({
        v: 1, type: "rtc.standby.candidate", roomId: this.roomId,
        candidate: withCandidatePrefix(c.candidate),
        sdpMid: typeof c.sdpMid === "string" && c.sdpMid.length > 0 ? c.sdpMid : "0",
        sdpMLineIndex: typeof c.sdpMLineIndex === "number" ? c.sdpMLineIndex : 0,
        ...(type ? { candidateType: type } : {}),
      });
    };

    spc.ondatachannel = (ev: { channel: NonNullable<RealWebRtcPeer["mediaDc"]> }) => {
      this.attachStandbyChannel(ev.channel);
    };

    spc.onconnectionstatechange = () => {
      const st = (spc as unknown as { connectionState?: string }).connectionState ?? "new";
      if ((st === "failed" || st === "closed") && this.activeTransport === "turn_standby" && !this.closedByUser) {
        this.failoverToWsRelay("ice_failed");
      }
    };
    return spc;
  }

  /** Offerer flow for the pre-connected TURN standby PC (iceTransportPolicy: "relay"). */
  async startStandby(): Promise<string> {
    const spc = this.ensureStandbyPc();
    if (!this.standbyMediaDc) {
      this.standbyMediaDc = spc.createDataChannel(V10_MEDIA_LABEL, { ordered: false, maxRetransmits: 0 });
      this.attachStandbyChannel(this.standbyMediaDc);
    }
    if (!this.standbyCtrlDc) {
      this.standbyCtrlDc = spc.createDataChannel(V10_CTRL_LABEL, { ordered: true });
      this.attachStandbyChannel(this.standbyCtrlDc);
    }
    if (!this.standbyKeyframeDc) {
      this.standbyKeyframeDc = spc.createDataChannel(V10_KEYFRAME_LABEL, {
        ordered: false,
        maxRetransmits: V10_KEYFRAME_MAX_RETRANSMITS,
      });
      this.attachStandbyChannel(this.standbyKeyframeDc);
    }
    const offer = await spc.createOffer();
    await spc.setLocalDescription(offer);
    const local = spc.localDescription as unknown as { sdp?: string } | null;
    const sdp = local?.sdp ?? (offer as unknown as { sdp: string }).sdp;
    this.emitSignal({
      v: 1, type: "rtc.standby.offer", roomId: this.roomId, sdp,
      transportPref: "webrtc_dc", mediaUnordered: true,
    });
    return sdp;
  }

  /** Answerer flow for the pre-connected TURN standby PC. */
  async handleStandbyOffer(sdp: string): Promise<string> {
    if (typeof sdp !== "string" || sdp.length === 0) throw new Error("handleStandbyOffer: sdp string required");
    const spc = this.ensureStandbyPc();
    await spc.setRemoteDescription(toWeriftDescription("offer", sdp) as never);
    this.standbyRemoteDescriptionSet = true;
    await this.flushStandbyCandidates();
    const answer = await spc.createAnswer();
    await spc.setLocalDescription(answer);
    const local = spc.localDescription as unknown as { sdp?: string } | null;
    const outSdp = local?.sdp ?? (answer as unknown as { sdp: string }).sdp;
    this.emitSignal({
      v: 1, type: "rtc.standby.answer", roomId: this.roomId, sdp: outSdp,
      acceptedTransport: "webrtc_dc",
    });
    return outSdp;
  }

  /** Offerer flow: apply remote answer for the standby PC. */
  async handleStandbyAnswer(sdp: string): Promise<void> {
    if (typeof sdp !== "string" || sdp.length === 0) throw new Error("handleStandbyAnswer: sdp string required");
    if (!this.standbyPc) throw new Error("handleStandbyAnswer: standby PC not started");
    await this.standbyPc.setRemoteDescription(toWeriftDescription("answer", sdp) as never);
    this.standbyRemoteDescriptionSet = true;
    await this.flushStandbyCandidates();
  }

  /** Queue or apply a remote ICE candidate for the standby PC. */
  async addStandbyCandidate(input: unknown): Promise<boolean> {
    const init = RealWebRtcPeer.normalizeCandidate(input);
    if (init === null) return false;
    if (init.candidate === "") {
      if (this.standbyPc && this.standbyRemoteDescriptionSet && !this.closedByUser) {
        try { await this.standbyPc.addIceCandidate(null as never); } catch { /* best-effort */ }
      }
      return true;
    }
    const normalized = {
      candidate: withCandidatePrefix(init.candidate),
      ...(init.sdpMid !== undefined ? { sdpMid: init.sdpMid } : {}),
      ...(init.sdpMLineIndex !== undefined ? { sdpMLineIndex: init.sdpMLineIndex } : {}),
    };
    if (!this.standbyPc || !this.standbyRemoteDescriptionSet || this.closedByUser) {
      this.standbyPendingCandidates.push(normalized);
      return true;
    }
    try {
      await this.standbyPc.addIceCandidate(toWeriftCandidate(normalized) as never);
    } catch (err) {
      this.reportError(err);
    }
    return true;
  }

  private async flushStandbyCandidates(): Promise<void> {
    if (!this.standbyPc) return;
    while (this.standbyPendingCandidates.length > 0 && !this.closedByUser) {
      const init = this.standbyPendingCandidates.shift()!;
      try {
        await this.standbyPc.addIceCandidate(toWeriftCandidate(init) as never);
      } catch (err) {
        this.reportError(err);
      }
    }
  }

  private attachStandbyChannel(dc: NonNullable<typeof this.mediaDc>): void {
    if (!dc || this.attached.has(dc as object)) return;
    this.attached.add(dc as object);
    const label = (dc as unknown as { label: string }).label;
    if (label === V10_MEDIA_LABEL && !this.standbyMediaDc) this.standbyMediaDc = dc;
    if (label === V10_CTRL_LABEL && !this.standbyCtrlDc) this.standbyCtrlDc = dc;
    if (label === V10_KEYFRAME_LABEL && !this.standbyKeyframeDc) this.standbyKeyframeDc = dc;

    const ch = dc as unknown as {
      label: string;
      readyState: string;
      bufferedAmountLowThreshold?: number;
      onbufferedamountlow?: () => void;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (ev: { data: unknown }) => void;
      onerror?: (ev: unknown) => void;
    };
    if (label === V10_MEDIA_LABEL || label === V10_KEYFRAME_LABEL) {
      try { ch.bufferedAmountLowThreshold = this.mediaLowWaterBytes; } catch { /* noop */ }
      if (label === V10_MEDIA_LABEL) {
        ch.onbufferedamountlow = () => {
          if (this.activeTransport === "turn_standby") {
            this.mediaBackpressureActive = false;
          }
        };
      }
    }
    ch.onopen = () => {
      if (label === V10_MEDIA_LABEL) this.standbyMediaOpen = true;
      if (label === V10_CTRL_LABEL) this.standbyCtrlOpen = true;
      if (label === V10_KEYFRAME_LABEL) this.standbyKeyframeOpen = true;
      if (this.standbyCtrlOpen) this.startHeartbeat();
    };
    ch.onclose = () => {
      if (label === V10_MEDIA_LABEL) this.standbyMediaOpen = false;
      if (label === V10_CTRL_LABEL) this.standbyCtrlOpen = false;
      if (label === V10_KEYFRAME_LABEL) this.standbyKeyframeOpen = false;
    };
    ch.onerror = (ev: unknown) => this.reportError(ev);
    ch.onmessage = (ev: { data: unknown }) => {
      try { this.handleChannelMessage(label, ev?.data, "standby", dc); }
      catch (err) { this.reportError(err); }
    };
    if (ch.readyState === "open") {
      if (label === V10_MEDIA_LABEL) this.standbyMediaOpen = true;
      if (label === V10_CTRL_LABEL) this.standbyCtrlOpen = true;
      if (label === V10_KEYFRAME_LABEL) this.standbyKeyframeOpen = true;
      if (this.standbyCtrlOpen) this.startHeartbeat();
    }
  }

  // ------------------------------------------------ 20ms heartbeat checks

  startHeartbeat(): void {
    if (this.heartbeatTimer !== null || this.closedByUser) return;
    this.heartbeatTimer = setInterval(() => {
      this.checkHeartbeat();
    }, this.heartbeatIntervalMs);
    (this.heartbeatTimer as unknown as { unref?: () => void }).unref?.();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** Run one 20ms heartbeat probe/timeout tick on active primary or standby ctrl channel. */
  checkHeartbeat(): void {
    if (this.closedByUser) return;
    const now = this.nowFn();
    if (this.activeTransport === "primary") {
      const dc = this.ctrlDc as unknown as { readyState?: string; send?: (d: unknown) => void } | null;
      if (dc && dc.readyState === "open" && typeof dc.send === "function") {
        if (this.primaryHbPendingSeq > 0 && this.primaryHbLastSentAt > 0 &&
            now - this.primaryHbLastSentAt >= this.heartbeatTimeoutMs) {
          this.primaryHbPendingSeq = 0;
          this.failover("ice_failed");
        } else if (this.primaryHbPendingSeq === 0) {
          this.hbSeq++;
          this.primaryHbPendingSeq = this.hbSeq;
          this.primaryHbLastSentAt = now;
          try { dc.send(JSON.stringify({ __yoyoHb: "ping", seq: this.hbSeq, ts: now })); } catch { /* noop */ }
        }
      }
    }
    const sdc = this.standbyCtrlDc as unknown as { readyState?: string; send?: (d: unknown) => void } | null;
    if (sdc && sdc.readyState === "open" && typeof sdc.send === "function") {
      if (this.standbyHbPendingSeq > 0 && this.standbyHbLastSentAt > 0 &&
          now - this.standbyHbLastSentAt >= this.heartbeatTimeoutMs) {
        this.standbyHbPendingSeq = 0;
        if (this.activeTransport === "turn_standby") {
          this.failoverToWsRelay("ice_failed");
        }
      } else if (this.standbyHbPendingSeq === 0) {
        this.hbSeq++;
        this.standbyHbPendingSeq = this.hbSeq;
        this.standbyHbLastSentAt = now;
        try { sdc.send(JSON.stringify({ __yoyoHb: "ping", seq: this.hbSeq, ts: now })); } catch { /* noop */ }
      }
    }
  }

  private flapGuardAllows(now: number): boolean {
    const cutoff = now - this.switchWindowMs;
    while (this.switchTimestamps.length > 0 && this.switchTimestamps[0] <= cutoff) {
      this.switchTimestamps.shift();
    }
    if (this.switchTimestamps.length >= this.maxSwitchesPerWindow) {
      this.flapLatched = true;
      return false;
    }
    this.flapLatched = false;
    return true;
  }

  /**
   * Make-before-break failover: prefer pre-connected TURN standby PC when open,
   * otherwise fall back to WS relay. Protected by 3-switches/60s flap guard.
   */
  failover(reason: V9FailoverReason = "ice_failed", opts?: { force?: boolean; toPath?: V9ActivePath }): boolean {
    if (opts?.toPath === "ws_relay") {
      return this.failoverToWsRelay(reason, opts);
    }
    if (opts?.toPath === "turn_relay" || (this.activeTransport === "primary" && this.isStandbyOpen)) {
      if (this.failoverToStandby(reason, opts)) return true;
      if (opts?.toPath === "turn_relay") return false;
    }
    return this.failoverToWsRelay(reason, opts);
  }

  /** Promote the pre-connected TURN standby PC (makeBeforeBreak: true) and tear down degraded primary. */
  failoverToStandby(reason: V9FailoverReason = "ice_failed", opts?: { force?: boolean }): boolean {
    if (this.activeTransport === "turn_standby") return false;
    if (!this.isStandbyOpen && !this.standbyCtrlOpen) return false;
    const now = this.nowFn();
    if (!opts?.force && !this.flapGuardAllows(now)) return false;

    const t0 = performance.now();
    const fromPath = this.activePath();
    this.activeTransport = "turn_standby";
    this.mediaBackpressureActive = false;
    this.wsActivePath = false;
    this.outageNotified = false;
    const switchoverMs = Math.round((performance.now() - t0) * 1000) / 1000;

    this.switchTimestamps.push(now);
    if (this.switchTimestamps.length >= this.maxSwitchesPerWindow) this.flapLatched = true;
    this.statsData.failovers++;
    this.statsData.lastSwitchoverMs = switchoverMs;
    this.emitSignal({
      v: 1, type: "rtc.failover", roomId: this.roomId,
      fromPath, toPath: "turn_relay",
      reason, switchoverMs, makeBeforeBreak: true,
    });
    this.emitState("connected", "turn_relay");
    void this.teardownPrimary();
    return true;
  }

  /** Switch to WebSocket relay and tear down the degraded primary SCTP path. */
  failoverToWsRelay(reason: V9FailoverReason = "ice_failed", opts?: { force?: boolean }): boolean {
    if (this.activeTransport === "ws_relay") return false;
    const now = this.nowFn();
    if (!opts?.force && !this.flapGuardAllows(now)) return false;

    const t0 = performance.now();
    const fromPath = this.activePath();
    this.activeTransport = "ws_relay";
    this.mediaBackpressureActive = false;
    this.wsActivePath = true;
    this.outageNotified = true;
    const switchoverMs = Math.round((performance.now() - t0) * 1000) / 1000;

    this.switchTimestamps.push(now);
    if (this.switchTimestamps.length >= this.maxSwitchesPerWindow) this.flapLatched = true;
    this.statsData.failovers++;
    this.statsData.lastSwitchoverMs = switchoverMs;
    this.emitSignal({
      v: 1, type: "rtc.failover", roomId: this.roomId,
      fromPath, toPath: "ws_relay",
      reason, switchoverMs,
      makeBeforeBreak: typeof this.opts.wsFallbackSend === "function",
    });
    this.emitState("relay_fallback", "ws_relay");
    void this.teardownPrimary();
    return true;
  }

  /** Tear down the degraded primary SCTP channels/PC without disturbing the standby PC. */
  async teardownPrimary(): Promise<void> {
    if (this.primaryTornDown) return;
    this.primaryTornDown = true;
    for (const dc of [this.mediaDc, this.ctrlDc, this.keyframeDc]) {
      try { (dc as unknown as { close?: () => void } | null)?.close?.(); } catch { /* noop */ }
    }
    this.mediaDc = null;
    this.ctrlDc = null;
    this.keyframeDc = null;
    this.mediaOpen = false;
    this.ctrlOpen = false;
    this.keyframeOpen = false;
    this.pendingCandidates.length = 0;
    try {
      const r = (this.pc as unknown as { close: () => unknown }).close();
      if (r && typeof (r as { then?: unknown }).then === "function") {
        await Promise.race([
          r as Promise<unknown>,
          new Promise((res) => { const t = setTimeout(res, 500); (t as unknown as { unref?: () => void }).unref?.(); }),
        ]);
      }
    } catch { /* noop */ }
  }

  /**
   * Queue/apply a remote ICE candidate. Accepts a candidate string, a
   * `{ candidate, sdpMid, sdpMLineIndex }` init, an `RTCIceCandidate`
   * (via `toJSON()`), or a full `rtc.candidate` protocol message.
   * Candidates arriving before `setRemoteDescription()` are buffered.
   */
  async addRemoteCandidate(input: unknown): Promise<boolean> {
    const init = RealWebRtcPeer.normalizeCandidate(input);
    if (init === null) return false;
    if (init.candidate === "") {
      this.remoteCandidatesEnded = true;
      if (this.remoteDescriptionSet && !this.closedByUser) {
        try { await this.pc.addIceCandidate(null as never); } catch { /* end marker is best-effort */ }
      }
      return true;
    }
    const type = candidateTypeOf(init.candidate);
    if (type) {
      this.remoteCandidateType = type;
      if (type === "srflx" || type === "prflx") this.sawSrflxCandidate = true;
      if (type === "relay") this.sawRelayCandidate = true;
    }
    const normalized = {
      candidate: withCandidatePrefix(init.candidate),
      ...(init.sdpMid !== undefined ? { sdpMid: init.sdpMid } : {}),
      ...(init.sdpMLineIndex !== undefined ? { sdpMLineIndex: init.sdpMLineIndex } : {}),
    };
    if (!this.remoteDescriptionSet || this.closedByUser) {
      this.pendingCandidates.push(normalized);
      this.statsData.candidatesQueued++;
      return true;
    }
    try {
      await this.pc.addIceCandidate(toWeriftCandidate(normalized) as never);
      this.statsData.candidatesApplied++;
    } catch (err) {
      this.statsData.candidatesDropped++;
      this.reportError(err);
    }
    return true;
  }

  private static normalizeCandidate(input: unknown): { candidate: string; sdpMid?: string; sdpMLineIndex?: number } | null {
    return normalizeIceCandidateInput(input);
  }

  private async flushPendingCandidates(): Promise<void> {
    while (this.pendingCandidates.length > 0 && !this.closedByUser) {
      const init = this.pendingCandidates.shift()!;
      try {
        await this.pc.addIceCandidate(toWeriftCandidate(init) as never);
        this.statsData.candidatesApplied++;
      } catch (err) {
        this.statsData.candidatesDropped++;
        this.reportError(err);
      }
    }
  }

  // -------------------------------------------------------------- channels

  private attachChannel(dc: NonNullable<typeof this.mediaDc>): void {
    if (!dc || this.attached.has(dc as object)) return;
    this.attached.add(dc as object);
    const label = (dc as unknown as { label: string }).label;

    if (label === V10_MEDIA_LABEL && !this.mediaDc) this.mediaDc = dc;
    if (label === V10_CTRL_LABEL && !this.ctrlDc) this.ctrlDc = dc;
    if (label === V10_KEYFRAME_LABEL && !this.keyframeDc) this.keyframeDc = dc;

    const ch = dc as unknown as {
      label: string;
      readyState: string;
      bufferedAmountLowThreshold?: number;
      onbufferedamountlow?: () => void;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (ev: { data: unknown }) => void;
      onerror?: (ev: unknown) => void;
    };
    if (label === V10_MEDIA_LABEL || label === V10_KEYFRAME_LABEL) {
      try { ch.bufferedAmountLowThreshold = this.mediaLowWaterBytes; } catch { /* noop */ }
      if (label === V10_MEDIA_LABEL) {
        ch.onbufferedamountlow = () => {
          if (this.activeTransport === "primary") {
            this.mediaBackpressureActive = false;
          }
        };
      }
    }
    ch.onopen = () => {
      if (label === V10_MEDIA_LABEL) this.mediaOpen = true;
      if (label === V10_CTRL_LABEL) this.ctrlOpen = true;
      if (label === V10_KEYFRAME_LABEL) this.keyframeOpen = true;
      try { this.opts.onChannelOpen?.(label); } catch (err) { this.reportError(err); }
      if (this.mediaOpen && this.ctrlOpen) {
        this.wsActivePath = false;
        this.outageNotified = false;
        this.noteFullyConnected();
        this.resolveOpenWaiters();
        if (this.opts.enableHeartbeat) this.startHeartbeat();
      }
    };
    ch.onclose = () => {
      if (label === V10_MEDIA_LABEL) this.mediaOpen = false;
      if (label === V10_CTRL_LABEL) this.ctrlOpen = false;
      if (label === V10_KEYFRAME_LABEL) this.keyframeOpen = false;
    };
    ch.onerror = (ev: unknown) => this.reportError(ev);
    ch.onmessage = (ev: { data: unknown }) => {
      try { this.handleChannelMessage(label, ev?.data, "primary", dc); }
      catch (err) { this.reportError(err); }
    };
    // Already-open race: channel may have opened before handlers attached.
    if (ch.readyState === "open") {
      if (label === V10_MEDIA_LABEL) this.mediaOpen = true;
      if (label === V10_CTRL_LABEL) this.ctrlOpen = true;
      if (label === V10_KEYFRAME_LABEL) this.keyframeOpen = true;
      if (this.mediaOpen && this.ctrlOpen) { this.noteFullyConnected(); this.resolveOpenWaiters(); }
    }
  }

  private noteFullyConnected(): void {
    if (this.connectedAt !== null) return;
    this.connectedAt = performance.now();
    if (this.startedAt !== null) {
      this.statsData.handshakeMs = Math.round((this.connectedAt - this.startedAt) * 1000) / 1000;
    }
    this.wasEverConnected = true;
  }

  /** Resolves when BOTH datachannels are open (real DTLS+SCTP done). */
  waitForOpen(timeoutMs = 15000): Promise<void> {
    if (this.isOpen) return Promise.resolve();
    if (this.closedByUser) return Promise.reject(new Error("RealWebRtcPeer is closed"));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const ix = this.openWaiters.findIndex((w) => w.timer === timer);
        if (ix >= 0) this.openWaiters.splice(ix, 1);
        reject(new Error(`RealWebRtcPeer: channels not open within ${timeoutMs}ms (media=${this.mediaDc?.readyState ?? "none"} ctrl=${this.ctrlDc?.readyState ?? "none"} conn=${this.connectionState})`));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.openWaiters.push({ resolve, reject, timer });
      // Poll as a belt-and-braces path if an `open` event was missed.
      const poll = setInterval(() => {
        if (this.mediaDc?.readyState === "open") this.mediaOpen = true;
        if (this.ctrlDc?.readyState === "open") this.ctrlOpen = true;
        if (this.isOpen) { clearInterval(poll); this.noteFullyConnected(); this.resolveOpenWaiters(); }
        else if (this.closedByUser) clearInterval(poll);
      }, 25);
      (poll as unknown as { unref?: () => void }).unref?.();
    });
  }

  private resolveOpenWaiters(): void {
    const waiters = this.openWaiters.splice(0);
    for (const w of waiters) { clearTimeout(w.timer); w.resolve(); }
  }

  // ---------------------------------------------------------------- sending

  /**
   * Send a binary YRP frame. Over SCTP `yoyo-keyframe` (for keyframes and
   * FEC_REPAIR when open) or `yoyo-media` (chunked above 16 KiB), with
   * SCTP high-water/low-water backpressure shedding for droppable frames;
   * otherwise synchronously via `wsFallbackSend`.
   * Returns true when the frame was handed to either transport.
   */
  sendMedia(buf: Uint8Array): boolean {
    const t0 = performance.now();
    if (!buf || buf.length === 0) return false;
    const frameClass = classifyOutboundMediaFrame(buf);
    if (!this.closedByUser && this.activeTransport !== "ws_relay") {
      const sendViaActive = (isStandby: boolean): "sent" | "shed" | "unavailable" => {
        const mediaDc = (isStandby ? this.standbyMediaDc : this.mediaDc) as unknown as {
          readyState?: string;
          send?: (d: unknown) => void;
          bufferedAmount?: number;
          bufferedAmountLowThreshold?: number;
        } | null;
        const keyframeDc = (isStandby ? this.standbyKeyframeDc : this.keyframeDc) as unknown as {
          readyState?: string;
          send?: (d: unknown) => void;
          bufferedAmount?: number;
          bufferedAmountLowThreshold?: number;
        } | null;
        const mediaReady = Boolean(mediaDc && mediaDc.readyState === "open" && typeof mediaDc.send === "function");
        const keyframeReady = Boolean(keyframeDc && keyframeDc.readyState === "open" && typeof keyframeDc.send === "function");
        if (!mediaReady && !(frameClass.prefersKeyframeChannel && keyframeReady)) {
          return "unavailable";
        }
        // Ensure bufferedAmountLowThreshold is configured on the active media channel.
        if (mediaReady && mediaDc) {
          try {
            if (mediaDc.bufferedAmountLowThreshold !== this.mediaLowWaterBytes) {
              mediaDc.bufferedAmountLowThreshold = this.mediaLowWaterBytes;
            }
          } catch { /* noop */ }
        }
        const buffered = readBufferedAmount(mediaDc);
        if (buffered > this.mediaHighWaterBytes) {
          this.mediaBackpressureActive = true;
        } else if (buffered <= this.mediaLowWaterBytes) {
          this.mediaBackpressureActive = false;
        }
        if (this.mediaBackpressureActive && frameClass.isDroppable) {
          // Shed droppable non-keyframe video and best-effort FEC repair frames
          // without falling back to WS relay or triggering false failover.
          this.statsData.mediaFramesShed++;
          return "shed";
        }
        const useKeyframeDc = frameClass.prefersKeyframeChannel && keyframeReady;
        const targetDc = useKeyframeDc ? keyframeDc! : mediaDc!;
        const getSeq = useKeyframeDc ? () => this.keyframeFrameSeq : () => this.mediaFrameSeq;
        const setSeq = useKeyframeDc
          ? (v: number) => { this.keyframeFrameSeq = v; }
          : (v: number) => { this.mediaFrameSeq = v; };
        try {
          this.sendChunked(targetDc as never, new Uint8Array(buf), getSeq, setSeq);
          this.statsData.bytesSentViaSctp += buf.length;
          this.statsData.mediaFramesSent++;
          if (useKeyframeDc) this.statsData.keyframeChannelFramesSent++;
          return "sent";
        } catch (err) {
          this.reportError(err);
          return "unavailable";
        }
      };

      const res = sendViaActive(this.activeTransport === "turn_standby");
      if (res === "sent") return true;
      if (res === "shed") return false;

      // Primary degraded/closed while TURN standby is open: promote standby synchronously.
      if (this.activeTransport === "primary" && this.isStandbyOpen && this.failoverToStandby("ice_failed")) {
        const sres = sendViaActive(true);
        if (sres === "sent") return true;
        if (sres === "shed") return false;
      }
    }
    return this.fallbackMedia(buf, t0);
  }

  /** Send a JSON control/input message (SCTP `yoyo-ctrl`, else standby TURN, else WS). */
  sendControl(msg: Record<string, unknown>): boolean {
    const t0 = performance.now();
    let text: string;
    try { text = JSON.stringify(msg); } catch (err) { this.reportError(err); return false; }
    if (!this.closedByUser && this.activeTransport !== "ws_relay") {
      const activeDc = (this.activeTransport === "turn_standby" ? this.standbyCtrlDc : this.ctrlDc) as unknown as {
        readyState?: string; send?: (d: unknown) => void;
      } | null;
      if (activeDc && activeDc.readyState === "open" && typeof activeDc.send === "function") {
        try {
          const bytes = new TextEncoder().encode(text);
          this.sendChunked(activeDc as never, bytes, () => this.ctrlFrameSeq, (v) => { this.ctrlFrameSeq = v; });
          this.statsData.bytesSentViaSctp += bytes.length;
          this.statsData.controlMsgsSent++;
          return true;
        } catch (err) {
          this.reportError(err);
        }
      }
      if (this.activeTransport === "primary" && this.isStandbyOpen && this.failoverToStandby("ice_failed")) {
        const sdc = this.standbyCtrlDc as unknown as { readyState?: string; send?: (d: unknown) => void } | null;
        if (sdc && sdc.readyState === "open" && typeof sdc.send === "function") {
          try {
            const bytes = new TextEncoder().encode(text);
            this.sendChunked(sdc as never, bytes, () => this.ctrlFrameSeq, (v) => { this.ctrlFrameSeq = v; });
            this.statsData.bytesSentViaSctp += bytes.length;
            this.statsData.controlMsgsSent++;
            return true;
          } catch (err) {
            this.reportError(err);
          }
        }
      }
    }
    return this.fallbackControl(msg, text, t0);
  }

  private sendChunked(dc: { send: (d: never) => void }, payload: Uint8Array, getSeq: () => number, setSeq: (v: number) => void): void {
    const send = dc.send.bind(dc) as (d: Uint8Array) => void;
    if (payload.length <= V10_MEDIA_DIRECT_MAX) {
      send(payload);
      return;
    }
    const total = payload.length;
    const seq = getSeq() & 0xff;
    setSeq((seq + 1) & 0xff);
    for (let off = 0, idx = 0; off < total; off += CHUNK_PAYLOAD_MAX, idx++) {
      const slice = payload.subarray(off, Math.min(total, off + CHUNK_PAYLOAD_MAX));
      const wire = new Uint8Array(V10_REASSEMBLY_HEADER_LEN + slice.length);
      wire[0] = REASSEMBLY_MAGIC_0;
      wire[1] = REASSEMBLY_MAGIC_1;
      wire[2] = (total >> 16) & 0xff;
      wire[3] = (total >> 8) & 0xff;
      wire[4] = total & 0xff;
      wire[5] = (idx >> 8) & 0xff;
      wire[6] = idx & 0xff;
      wire[7] = seq;
      wire.set(slice, V10_REASSEMBLY_HEADER_LEN);
      send(wire);
    }
  }

  private fallbackMedia(buf: Uint8Array, t0: number): boolean {
    const sink = this.opts.wsFallbackSend;
    const switchoverMs = Math.round((performance.now() - t0) * 1000) / 1000;
    if (typeof sink !== "function") return false;
    try {
      const r = sink(Buffer.from(buf)) as unknown;
      if (r && typeof (r as { catch?: unknown }).catch === "function") {
        (r as Promise<unknown>).catch((e) => this.reportError(e));
      }
      this.statsData.bytesSentViaWs += buf.length;
      this.statsData.mediaFramesSent++;
      this.noteWsFallback(switchoverMs);
      return true;
    } catch (err) {
      this.reportError(err);
      return false;
    }
  }

  private fallbackControl(msg: Record<string, unknown>, text: string, t0: number): boolean {
    const sink = this.opts.wsFallbackSend;
    const switchoverMs = Math.round((performance.now() - t0) * 1000) / 1000;
    if (typeof sink !== "function") return false;
    try {
      const r = sink(msg) as unknown;
      if (r && typeof (r as { catch?: unknown }).catch === "function") {
        (r as Promise<unknown>).catch((e) => this.reportError(e));
      }
      this.statsData.bytesSentViaWs += Buffer.byteLength(text);
      this.statsData.controlMsgsSent++;
      this.noteWsFallback(switchoverMs);
      return true;
    } catch (err) {
      this.reportError(err);
      return false;
    }
  }

  private noteWsFallback(switchoverMs: number): void {
    const wasWs = this.wsActivePath;
    this.wsActivePath = true;
    if (!wasWs) {
      this.statsData.lastSwitchoverMs = switchoverMs;
      this.emitFailover(this.wasEverConnected ? "ice_failed" : "manual", switchoverMs);
      this.emitState(this.wasEverConnected ? "disconnected" : "gathering", "ws_relay");
    }
  }

  private emitFailover(reason: V9FailoverReason, switchoverMs: number): void {
    if (this.outageNotified) return;
    this.outageNotified = true;
    this.statsData.failovers++;
    this.statsData.lastSwitchoverMs = switchoverMs;
    const msg: RtcFailoverMsg = {
      v: 1, type: "rtc.failover", roomId: this.roomId,
      fromPath: this.activePath(), toPath: "ws_relay",
      reason, switchoverMs,
      makeBeforeBreak: typeof this.opts.wsFallbackSend === "function",
    };
    this.emitSignal(msg);
  }

  // -------------------------------------------------------------- receiving

  private handleChannelMessage(
    label: string,
    data: unknown,
    source: "primary" | "standby" = "primary",
    chRef?: unknown,
  ): void {
    const bytes = toBytes(data);
    if (bytes === null) return;
    if (label === V10_CTRL_LABEL) {
      const store = source === "standby" ? this.standbyCtrlAssembly : this.ctrlAssembly;
      const assembled = this.reassemble(store, bytes) ?? (isChunk(bytes) ? null : bytes);
      if (assembled === null) return;
      let parsed: Record<string, unknown>;
      try {
        const text = new TextDecoder().decode(assembled);
        const value = JSON.parse(text) as unknown;
        parsed = value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : { value };
      } catch {
        parsed = { _raw: new TextDecoder().decode(assembled) };
      }
      // Intercept internal 20ms heartbeat ping/pong before application callbacks.
      if (typeof parsed.__yoyoHb === "string") {
        if (parsed.__yoyoHb === "ping") {
          const dc = chRef as { readyState?: string; send?: (d: unknown) => void } | undefined;
          try {
            if (dc && dc.readyState === "open" && typeof dc.send === "function") {
              dc.send(JSON.stringify({ __yoyoHb: "pong", seq: parsed.seq, ts: parsed.ts }));
            }
          } catch { /* noop */ }
        } else if (parsed.__yoyoHb === "pong") {
          if (source === "standby") this.standbyHbPendingSeq = 0;
          else this.primaryHbPendingSeq = 0;
        }
        return;
      }
      this.statsData.controlMsgsReceived++;
      try { this.opts.onControlMsg?.(parsed); } catch (err) { this.reportError(err); }
      return;
    }
    // Media (yoyo-keyframe uses its own reassembly map; default for yoyo-media and any unknown binary channel).
    const mstore = label === V10_KEYFRAME_LABEL
      ? (source === "standby" ? this.standbyKeyframeAssembly : this.keyframeAssembly)
      : (source === "standby" ? this.standbyMediaAssembly : this.mediaAssembly);
    const assembled = this.reassemble(mstore, bytes) ?? (isChunk(bytes) ? null : bytes);
    if (assembled === null) return;
    this.statsData.mediaFramesReceived++;
    try { this.opts.onMediaFrame?.(new Uint8Array(assembled)); } catch (err) { this.reportError(err); }
  }

  /**
   * Returns the reassembled payload when `bytes` completes a chunked
   * frame, `bytes` itself when it is not a chunk, or null when it is a
   * chunk that is still incomplete (or invalid/expired).
   */
  private reassemble(store: Map<string, Assembly>, bytes: Uint8Array): Uint8Array | null {
    if (!isChunk(bytes)) return bytes;
    const total = (bytes[2] << 16) | (bytes[3] << 8) | bytes[4];
    const idx = (bytes[5] << 8) | bytes[6];
    const seq = bytes[7];
    if (total <= V10_MEDIA_DIRECT_MAX || total > MAX_ASSEMBLED_LEN) return null;
    const now = this.nowFn();
    for (const [k, a] of store) if (now - a.createdAt >= ASSEMBLY_TTL_MS) store.delete(k);
    const key = `${seq}:${total}`;
    let assembly = store.get(key);
    if (!assembly) {
      if (store.size >= V10_MAX_ASSEMBLIES) {
        let oldestKey: string | null = null;
        let oldestAt = Infinity;
        for (const [k, a] of store) {
          if (a.createdAt < oldestAt) {
            oldestAt = a.createdAt;
            oldestKey = k;
          }
        }
        if (oldestKey !== null) store.delete(oldestKey);
      }
      assembly = { total, parts: new Map(), createdAt: now };
      store.set(key, assembly);
    }
    assembly.parts.set(idx, bytes.subarray(V10_REASSEMBLY_HEADER_LEN));
    const expected = Math.ceil(total / CHUNK_PAYLOAD_MAX);
    if (assembly.parts.size < expected) return null;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < expected; i++) {
      const part = assembly.parts.get(i);
      if (!part) { store.delete(key); return null; }
      out.set(part, off);
      off += part.length;
    }
    store.delete(key);
    return off === total ? out : null;
  }

  // ------------------------------------------------------------------ state

  private activePath(): V9ActivePath {
    if (this.activeTransport === "ws_relay" || this.wsActivePath) return "ws_relay";
    if (this.activeTransport === "turn_standby" || this.sawRelayCandidate) return "turn_relay";
    if (this.sawSrflxCandidate) return "p2p_stun";
    return "p2p_direct";
  }

  private emitState(state: RtcStateMsg["state"], activePath: V9ActivePath): void {
    const key = `${state}|${activePath}`;
    if (key === this.lastEmittedStateKey) return;
    this.lastEmittedStateKey = key;
    const msg: RtcStateMsg = { v: 1, type: "rtc.state", roomId: this.roomId, state, activePath };
    this.emitSignal(msg);
  }

  private noteConnectionState(raw: string, isConnectionEvent: boolean): void {
    try { this.opts.onConnectionStateChange?.(raw); } catch (err) { this.reportError(err); }
    let state: RtcStateMsg["state"];
    switch (raw) {
      case "connected": state = "connected"; break;
      case "completed": state = "completed"; break;
      case "checking": state = "checking"; break;
      case "disconnected": state = "disconnected"; break;
      case "failed": state = "failed"; break;
      case "closed": state = "disconnected"; break;
      case "connecting": state = "checking"; break;
      case "new": state = this.startedAt === null ? "new" : "gathering"; break;
      default: state = "disconnected"; break;
    }
    if (raw === "connected" || raw === "completed") {
      this.wasEverConnected = true;
      if (isConnectionEvent) this.noteFullyConnected();
    }
    if ((raw === "failed" || raw === "closed" || raw === "disconnected") && this.wasEverConnected && !this.closedByUser && this.activeTransport === "primary") {
      if (this.isStandbyOpen && this.failoverToStandby("ice_failed")) {
        return;
      }
      if (raw === "failed" || raw === "closed") {
        this.emitFailover("ice_failed", 0);
        this.activeTransport = "ws_relay";
        this.wsActivePath = true;
      }
    }
    this.emitState(state, this.activePath());
  }

  // ------------------------------------------------------------------- misc

  private emitSignal(msg: RtcSignalMsg): void {
    try { this.opts.onSignal?.(msg); } catch (err) { this.reportError(err); }
  }

  private reportError(err: unknown): void {
    try { this.opts.onError?.(err); } catch { /* noop */ }
  }

  /**
   * Close channels + peer connection (all UDP sockets). Idempotent.
   * After the returned promise resolves, no handles remain for this peer.
   */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closedByUser = true;
    this.stopHeartbeat();
    this.closePromise = (async () => {
      const waiters = this.openWaiters.splice(0);
      for (const w of waiters) { clearTimeout(w.timer); w.reject(new Error("RealWebRtcPeer closed")); }
      if (this.wasEverConnected) {
        this.emitState("disconnected", "ws_relay");
      }
      for (const dc of [this.mediaDc, this.ctrlDc, this.keyframeDc, this.standbyMediaDc, this.standbyCtrlDc, this.standbyKeyframeDc]) {
        try { (dc as unknown as { close?: () => void } | null)?.close?.(); } catch { /* noop */ }
      }
      this.mediaDc = null;
      this.ctrlDc = null;
      this.keyframeDc = null;
      this.standbyMediaDc = null;
      this.standbyCtrlDc = null;
      this.standbyKeyframeDc = null;
      this.mediaOpen = false;
      this.ctrlOpen = false;
      this.keyframeOpen = false;
      this.standbyMediaOpen = false;
      this.standbyCtrlOpen = false;
      this.standbyKeyframeOpen = false;
      this.mediaBackpressureActive = false;
      this.pendingCandidates.length = 0;
      this.standbyPendingCandidates.length = 0;
      this.mediaAssembly.clear();
      this.ctrlAssembly.clear();
      this.keyframeAssembly.clear();
      this.standbyMediaAssembly.clear();
      this.standbyCtrlAssembly.clear();
      this.standbyKeyframeAssembly.clear();
      const pcs = [this.pc, this.standbyPc].filter((p): p is RTCPeerConnection => p !== null);
      this.standbyPc = null;
      for (const p of pcs) {
        try {
          const r = (p as unknown as { close: () => unknown }).close();
          if (r && typeof (r as { then?: unknown }).then === "function") {
            await Promise.race([
              r as Promise<unknown>,
              new Promise((res) => { const t = setTimeout(res, 2000); (t as unknown as { unref?: () => void }).unref?.(); }),
            ]);
          }
        } catch { /* noop */ }
      }
    })();
    return this.closePromise;
  }

  /** Alias for `close()`. */
  destroy(): Promise<void> { return this.close(); }
}

function isChunk(bytes: Uint8Array): boolean {
  return bytes.length >= V10_REASSEMBLY_HEADER_LEN
    && bytes[0] === REASSEMBLY_MAGIC_0
    && bytes[1] === REASSEMBLY_MAGIC_1;
}

function readBufferedAmount(dc: unknown): number {
  const n = (dc as { bufferedAmount?: unknown } | null | undefined)?.bufferedAmount;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
}

function isVideoFrameType(type: number): boolean {
  return (
    type === FrameType.VIDEO_RGBA
    || type === FrameType.VIDEO_TILE_DIFF
    || type === FrameType.VIDEO_JPEG
    || type === FrameType.VIDEO_H264
    || type === FrameType.VIDEO_H265
    || type === FrameType.VIDEO_AV1
  );
}

function classifyOutboundMediaFrame(buf: Uint8Array): {
  isDroppable: boolean;
  prefersKeyframeChannel: boolean;
} {
  const header = decodeHeader(buf);
  if (!header) {
    return { isDroppable: false, prefersKeyframeChannel: false };
  }
  const isKeyframe = (header.flags & FrameFlags.KEYFRAME) !== 0;
  const isFecRepair = header.type === FrameType.MEDIA_FEEDBACK
    && header.width === MediaFeedbackKind.FEC_REPAIR;
  const prefersKeyframeChannel = isKeyframe || isFecRepair;
  const isDroppable = !isKeyframe && (
    isFecRepair
    || isVideoFrameType(header.type)
    || (header.type === FrameType.E2EE_WRAPPED && (header.flags & FrameFlags.DROPPABLE) !== 0)
  );
  return { isDroppable, prefersKeyframeChannel };
}
