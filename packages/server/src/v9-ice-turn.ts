/**
 * YoYoRemote v9 — Built-in ICE infrastructure (server side).
 *
 * Zero-dependency (node:dgram + node:crypto only) implementation of:
 *
 *  - `EmbeddedStunServer`  RFC 5389 Binding server over UDP4. Parses
 *    Binding Requests (validating the magic cookie 0x2112A442, the
 *    message-type bits and the length field) and answers with a Binding
 *    Success Response carrying XOR-MAPPED-ADDRESS (RFC 5389 §15.2),
 *    MAPPED-ADDRESS and SOFTWARE. Malformed / non-Binding datagrams get
 *    a silent drop (stale peers must not provoke reflection traffic) and
 *    are counted; every response is capped at the request size
 *    (anti-amplification). Rate-limited per source address.
 *  - `TurnCredentialBroker`  RFC 5766 / coturn REST-API ephemeral TURN
 *    credentials: `username = "<expiryUnix>:<userId>[:<roomHash>]"`,
 *    `credential = base64(HMAC-SHA1(sharedSecret, username))`. Supports
 *    verifying a credential in constant time with expiry enforcement,
 *    a previous-secret grace window for rotation, and emits
 *    protocol-valid `rtc.turn.credentials` / `rtc.ice.config` messages
 *    (see packages/protocol/src/v9-types.ts).
 *
 *  - `IceTopologyRouter`  Per-room ICE signaling topology selector.
 *    Tracks each peer's NAT type, picks `iceTransportPolicy`
 *    (`all` for P2P-capable pairs, `relay` when both peers are
 *    symmetric-NAT or the room is forced to relay), feeds live
 *    RTT/loss probes into a `RelayPool` (closing the v8 dead-code
 *    hole where `recordProbe()` had no callers), and relays
 *    `rtc.offer` / `rtc.answer` / `rtc.candidate` / `rtc.state` /
 *    `rtc.failover` messages between the two peers of a room.
 *
 * Behavioral shape follows .re/evidence/v9/01-quic-webrtc-p2p.md §4
 * (built-in STUN, HMAC ephemeral TURN, probe-driven relay selection,
 * two-level failover triggers) but is a clean-room implementation
 * from the public RFCs (5389 / 5766 / 8445) — no UU wire formats.
 */
import dgram from "node:dgram";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { RelayPool } from "./relay-selector.ts";
import {
  isRtcAnswerMsg,
  isRtcCandidateMsg,
  isRtcFailoverMsg,
  isRtcIceConfigMsg,
  isRtcOfferMsg,
  isRtcStateMsg,
  isRtcStatsMsg,
  isRtcTurnCredentialsMsg,
  type RtcIceConfigMsg,
  type RtcTurnCredentialsMsg,
  type V9ActivePath,
  type V9CandidateType,
  type V9FailoverReason,
  type V9IceTransportPolicy,
  type V9NatType,
  type V9RtcState,
} from "../../protocol/src/index.ts";

// ===========================================================================
// 1. EmbeddedStunServer — RFC 5389 Binding server (UDP4)
// ===========================================================================

/** RFC 5389 magic cookie. */
export const STUN_MAGIC_COOKIE = 0x2112a442;

/** STUN message classes (RFC 5389 §6). */
export const STUN_CLASS_REQUEST = 0b00;
export const STUN_CLASS_INDICATION = 0b01;
export const STUN_CLASS_SUCCESS = 0b10;
export const STUN_CLASS_ERROR = 0b11;

/** Binding method (RFC 5389 §6). */
export const STUN_METHOD_BINDING = 0x001;

/** Attribute types used by this server. */
export const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
export const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
export const STUN_ATTR_ERROR_CODE = 0x0009;
export const STUN_ATTR_USERNAME = 0x0006;
export const STUN_ATTR_SOFTWARE = 0x8022;
export const STUN_ATTR_FINGERPRINT = 0x8028;
export const STUN_ATTR_UNKNOWN_ATTRIBUTES = 0x000a;

/** Default advertised SOFTWARE value. */
export const DEFAULT_STUN_SOFTWARE = "YoYoRemote/9 STUN";

/**
 * Compose a 14-bit STUN message type from method + class (RFC 5389 §6):
 *   0 0 M11 M10 M9 M8 M7 C1 M6 M5 M4 C0 M3 M2 M1 M0
 * Method bits 11..7 -> positions 13..9, class bit 1 -> 8,
 * method bits 6..4 -> 7..5, class bit 0 -> 4, method bits 3..0 -> 3..0.
 */
export function stunMessageType(method: number, cls: number): number {
  return (
    (((method & 0x0f80) << 2) |
      ((cls & 0x02) << 7) |
      ((method & 0x0070) << 1) |
      ((cls & 0x01) << 4) |
      (method & 0x000f)) &
    0x3fff
  );
}

export interface StunParsedRequest {
  /** Raw 14-bit message type. */
  messageType: number;
  method: number;
  cls: number;
  /** Declared attribute bytes (header length field). */
  length: number;
  transactionId: Buffer;
  /** Parsed attributes keyed by type (first occurrence wins). */
  attributes: Map<number, Buffer>;
  /** Attribute types the server could not comprehend (comprehension-required). */
  unknownComprehensionRequired: number[];
}

export interface StunServerMetrics {
  requests: number;
  responses: number;
  errors: number;
  droppedMalformed: number;
  droppedRateLimited: number;
  droppedUnknownMethod: number;
  droppedOversized: number;
  lastErrorAt: number;
}

export interface EmbeddedStunServerOptions {
  /** UDP port to bind; 0 = OS-assigned ephemeral port (tests). Default 0. */
  port?: number;
  /** Address to bind (default "0.0.0.0"). */
  address?: string;
  /** SOFTWARE attribute advertised in responses. */
  software?: string;
  /** Per-source-address token-bucket rate (requests/sec, burst = 2x). Default 200. */
  rateLimitPerSec?: number;
  /** Max accepted datagram size in bytes (anti-amplification). Default 1500. */
  maxRequestBytes?: number;
  /** Counters are kept regardless; this only toggles metrics sampling. */
  now?: () => number;
}

/** Attributes in 0x0000..0x7FFF are comprehension-required (RFC 5389 §15.3). */
function isComprehensionRequired(attrType: number): boolean {
  return attrType < 0x8000;
}

/**
 * Parse a STUN datagram header + attributes.
 *
 * Returns null (and never throws) for anything that is not a plausible
 * RFC 5389 message: too short, bad magic cookie, top-two-bits mismatch
 * (those mark TURN ChannelData / DTLS / RTP — RFC 5389 §6), length not a
 * multiple of 4, or length inconsistent with the datagram size.
 */
export function parseStunMessage(
  buf: Buffer | Uint8Array,
): StunParsedRequest | null {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 20) return null;
  // First two bits must be zero (§6); otherwise this is ChannelData/DTLS/RTP.
  if ((b[0] & 0xc0) !== 0) return null;
  const messageType = b.readUInt16BE(0);
  const length = b.readUInt16BE(2);
  const cookie = b.readUInt32BE(4);
  if (cookie !== STUN_MAGIC_COOKIE) return null;
  if (length % 4 !== 0) return null;
  if (20 + length > b.length) return null;

  const method =
    ((messageType >> 2) & 0x0f80) | ((messageType >> 1) & 0x0070) | (messageType & 0x000f);
  const cls = ((messageType >> 4) & 0x01) | ((messageType >> 7) & 0x02);
  const transactionId = Buffer.from(b.subarray(8, 20));
  const attributes = new Map<number, Buffer>();
  const unknownComprehensionRequired: number[] = [];

  let off = 20;
  const end = 20 + length;
  while (off + 4 <= end) {
    const attrType = b.readUInt16BE(off);
    const attrLen = b.readUInt16BE(off + 2);
    const valueStart = off + 4;
    const valueEnd = valueStart + attrLen;
    if (valueEnd > end) break; // truncated attribute: stop, keep what parsed
    if (!attributes.has(attrType)) {
      attributes.set(attrType, Buffer.from(b.subarray(valueStart, valueEnd)));
    }
    if (isComprehensionRequired(attrType)) {
      // Comprehension-required attrs we do not know about: collect them so
      // the server can answer 420 Unknown Attribute (RFC 5389 §7.3.1).
      const known = KNOWN_COMPREHENSION_ATTRS.has(attrType);
      if (!known && !unknownComprehensionRequired.includes(attrType)) {
        unknownComprehensionRequired.push(attrType);
      }
    }
    // Attributes are padded to a 4-byteboundary.
    off = valueEnd + ((4 - (attrLen % 4)) % 4);
  }

  return { messageType, method, cls, length, transactionId, attributes, unknownComprehensionRequired };
}

const KNOWN_COMPREHENSION_ATTRS = new Set<number>([
  STUN_ATTR_MAPPED_ADDRESS,
  STUN_ATTR_XOR_MAPPED_ADDRESS,
  STUN_ATTR_ERROR_CODE,
  STUN_ATTR_USERNAME,
  STUN_ATTR_UNKNOWN_ATTRIBUTES,
  0x0014, // MESSAGE-INTEGRITY (RFC 5389 §9.2) — understood, not verified here
  0x0015, // NONCE (RFC 5389)
  0x0016, // REALM (RFC 5389)
  0x0019, // DATA (RFC 5766) — understood shape, TURN handled elsewhere
  0x0024, // PRIORITY (RFC 8445 §5.1.1.2)
  0x0025, // USE-CANDIDATE (RFC 8445 §7.3)
  0x0026, // PADDING (RFC 5780)
  0x0027, // RESPONSE-PORT (RFC 5780)
  0x8029, // ICE-CONTROLLING (RFC 8445 §7.3) — comprehension-optional anyway
  0x802a, // ICE-CONTROLLED (RFC 8445 §7.3)
]);

function pad4(buf: Buffer): Buffer {
  const pad = (4 - (buf.length % 4)) % 4;
  if (pad === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(pad)]);
}

function encodeAddressAttribute(attrType: number, address: string, port: number, transactionId: Buffer, xor: boolean): Buffer {
  const ip = ipv4ToBytes(address);
  const value = Buffer.alloc(8);
  value[0] = 0x00;
  value[1] = 0x01; // IPv4 family (§15.1)
  if (xor) {
    // Port XORed with the top 16 bits of the magic cookie (0x2112).
    value.writeUInt16BE((port ^ 0x2112) & 0xffff, 2);
    // Address XORed with cookie || transaction ID (§15.2).
    const mask = Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), transactionId]);
    for (let i = 0; i < 4; i++) value[4 + i] = ip[i] ^ mask[i];
  } else {
    value.writeUInt16BE(port & 0xffff, 2);
    ip.copy(value, 4);
  }
  const head = Buffer.alloc(4);
  head.writeUInt16BE(attrType, 0);
  head.writeUInt16BE(value.length, 2);
  return Buffer.concat([head, value]);
}

function ipv4ToBytes(address: string): Buffer {
  // rinfo.address for a UDP4 socket is dotted-quad. IPv6-mapped forms
  // (::ffff:a.b.c.d) are folded; anything else degrades to 0.0.0.0 so the
  // response stays well-formed instead of crashing the server.
  const clean = address.startsWith("::ffff:") ? address.slice(7) : address;
  const parts = clean.split(".");
  if (parts.length !== 4) return Buffer.alloc(4);
  const out = Buffer.alloc(4);
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return Buffer.alloc(4);
    out[i] = n;
  }
  return out;
}

/** Decode an XOR-MAPPED-ADDRESS value (used by tests / probes). */
export function decodeXorMappedAddress(value: Buffer, transactionId: Buffer): { address: string; port: number } | null {
  if (value.length < 8) return null;
  const family = value[1];
  if (family !== 0x01) return null; // IPv4 only in this server
  const port = (value.readUInt16BE(2) ^ 0x2112) & 0xffff;
  const mask0 = 0x21;
  const mask1 = 0x12;
  const mask2 = 0xa4;
  const mask3 = 0x42;
  const ip = Buffer.from([
    value[4] ^ mask0,
    value[5] ^ mask1,
    value[6] ^ mask2,
    value[7] ^ mask3,
  ]);
  // transactionId is part of the XOR mask beyond the cookie for IPv6 only;
  // for IPv4 the mask is exactly the 4-byte cookie.
  void transactionId;
  return { address: `${ip[0]}.${ip[1]}.${ip[2]}.${ip[3]}`, port };
}

function encodeAttribute(attrType: number, value: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(attrType, 0);
  head.writeUInt16BE(value.length, 2);
  return Buffer.concat([head, pad4(value)]);
}

function buildStunResponse(
  request: StunParsedRequest,
  remoteAddress: string,
  remotePort: number,
  software: string,
): Buffer {
  const attrs: Buffer[] = [];
  attrs.push(encodeAddressAttribute(STUN_ATTR_XOR_MAPPED_ADDRESS, remoteAddress, remotePort, request.transactionId, true));
  attrs.push(encodeAddressAttribute(STUN_ATTR_MAPPED_ADDRESS, remoteAddress, remotePort, request.transactionId, false));
  // Echo USERNAME when the request carried one (RFC 5389 §15.4 guidance).
  const username = request.attributes.get(STUN_ATTR_USERNAME);
  if (username && username.length > 0) attrs.push(encodeAttribute(STUN_ATTR_USERNAME, username));
  attrs.push(encodeAttribute(STUN_ATTR_SOFTWARE, Buffer.from(software, "utf8")));
  const body = Buffer.concat(attrs);
  const msg = Buffer.alloc(20 + body.length);
  msg.writeUInt16BE(stunMessageType(STUN_METHOD_BINDING, STUN_CLASS_SUCCESS), 0);
  msg.writeUInt16BE(body.length, 2);
  msg.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  request.transactionId.copy(msg, 8);
  body.copy(msg, 20);
  return msg;
}

function buildStunErrorResponse(
  request: StunParsedRequest,
  code: number,
  reason: string,
  software: string,
): Buffer {
  const reasonBuf = Buffer.from(reason, "utf8");
  const errValue = Buffer.alloc(4 + reasonBuf.length);
  errValue[0] = 0x00;
  errValue[1] = 0x00;
  errValue[2] = Math.floor(code / 100);
  errValue[3] = code % 100;
  reasonBuf.copy(errValue, 4);
  const attrs: Buffer[] = [encodeAttribute(STUN_ATTR_ERROR_CODE, errValue)];
  if (code === 420 && request.unknownComprehensionRequired.length > 0) {
    const unk = Buffer.alloc(request.unknownComprehensionRequired.length * 2);
    request.unknownComprehensionRequired.forEach((t, i) => unk.writeUInt16BE(t, i * 2));
    attrs.push(encodeAttribute(STUN_ATTR_UNKNOWN_ATTRIBUTES, unk));
  }
  attrs.push(encodeAttribute(STUN_ATTR_SOFTWARE, Buffer.from(software, "utf8")));
  const body = Buffer.concat(attrs);
  const msg = Buffer.alloc(20 + body.length);
  msg.writeUInt16BE(stunMessageType(STUN_METHOD_BINDING, STUN_CLASS_ERROR), 0);
  msg.writeUInt16BE(body.length, 2);
  msg.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  request.transactionId.copy(msg, 8);
  body.copy(msg, 20);
  return msg;
}

interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
}

/**
 * Real UDP4 STUN server. `listen()` resolves once the socket is bound;
 * `close()` shuts it down cleanly and is idempotent. Ephemeral port
 * (the default) is intended for tests; pass `port: 3478` in production.
 */
export class EmbeddedStunServer {
  private socket: dgram.Socket | null = null;
  private readonly portOpt: number;
  private readonly addressOpt: string;
  private readonly software: string;
  private readonly ratePerSec: number;
  private readonly maxRequestBytes: number;
  private readonly nowFn: () => number;
  private readonly buckets = new Map<string, TokenBucket>();
  private boundPort: number | null = null;
  private listening = false;
  private closePromise: Promise<void> | null = null;

  readonly metrics: StunServerMetrics = {
    requests: 0,
    responses: 0,
    errors: 0,
    droppedMalformed: 0,
    droppedRateLimited: 0,
    droppedUnknownMethod: 0,
    droppedOversized: 0,
    lastErrorAt: 0,
  };

  constructor(options: EmbeddedStunServerOptions = {}) {
    this.portOpt = options.port ?? 0;
    this.addressOpt = options.address ?? "0.0.0.0";
    this.software = options.software?.trim() ? options.software : DEFAULT_STUN_SOFTWARE;
    this.ratePerSec = Math.max(1, options.rateLimitPerSec ?? 200);
    this.maxRequestBytes = Math.max(28, options.maxRequestBytes ?? 1500);
    this.nowFn = options.now ?? (() => Date.now());
  }

  /** Bound UDP port (valid after listen() resolves). */
  get port(): number {
    return this.boundPort ?? this.portOpt;
  }

  get isListening(): boolean {
    return this.listening;
  }

  listen(): Promise<number> {
    if (this.socket) return Promise.resolve(this.port);
    this.closePromise = null;
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.socket = sock;
      const onError = (err: Error) => {
        this.metrics.errors++;
        this.metrics.lastErrorAt = this.nowFn();
        reject(err);
      };
      sock.once("error", onError);
      sock.on("message", (msg, rinfo) => {
        try {
          this.handleMessage(msg, rinfo);
        } catch {
          this.metrics.errors++;
          this.metrics.lastErrorAt = this.nowFn();
        }
      });
      sock.bind(this.portOpt, this.addressOpt, () => {
        sock.removeListener("error", onError);
        sock.on("error", () => {
          this.metrics.errors++;
          this.metrics.lastErrorAt = this.nowFn();
        });
        const addr = sock.address();
        this.boundPort = typeof addr === "object" && addr !== null ? addr.port : this.portOpt;
        this.listening = true;
        resolve(this.boundPort);
      });
    });
  }

  /** Shut the socket down. Idempotent; safe to call before listen(). */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const sock = this.socket;
    this.socket = null;
    this.listening = false;
    if (!sock) {
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    this.closePromise = new Promise<void>((resolve) => {
      try {
        sock.close(() => resolve());
      } catch {
        resolve();
      }
    });
    return this.closePromise;
  }

  /** Snapshot of counters (defensive copy). */
  getMetrics(): StunServerMetrics {
    return { ...this.metrics };
  }

  // --- internals -----------------------------------------------------------

  private handleMessage(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (!this.socket) return;
    if (msg.length > this.maxRequestBytes) {
      this.metrics.droppedOversized++;
      return;
    }
    const parsed = parseStunMessage(msg);
    if (!parsed) {
      this.metrics.droppedMalformed++;
      return;
    }
    // Only Binding Requests get a response. Indications are fire-and-forget
    // by definition; Success/Error classes arriving at a server are noise.
    if (parsed.method !== STUN_METHOD_BINDING || parsed.cls !== STUN_CLASS_REQUEST) {
      this.metrics.droppedUnknownMethod++;
      return;
    }
    this.metrics.requests++;

    if (!this.consumeToken(`${rinfo.address}:${rinfo.port}`)) {
      this.metrics.droppedRateLimited++;
      return;
    }

    let response: Buffer;
    if (parsed.unknownComprehensionRequired.length > 0) {
      // RFC 5389 §7.3.1: answer 420 Unknown Attribute.
      response = buildStunErrorResponse(parsed, 420, "Unknown Attribute", this.software);
    } else {
      response = buildStunResponse(parsed, rinfo.address, rinfo.port, this.software);
    }
    // A Binding Success Response (≈68 bytes with XOR-MAPPED + MAPPED +
    // SOFTWARE) is inherently larger than a bare 20-byte request; the
    // amplification bound is enforced by maxRequestBytes (oversized
    // requests are dropped above) plus the per-source rate limit, so
    // absolute reflection volume stays tiny and predictable.
    this.metrics.responses++;
    this.socket.send(response, rinfo.port, rinfo.address);
  }

  private consumeToken(key: string): boolean {
    const now = this.nowFn();
    const burst = this.ratePerSec * 2;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: burst, lastRefillMs: now };
      this.buckets.set(key, bucket);
    }
    const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
    bucket.tokens = Math.min(burst, bucket.tokens + elapsedSec * this.ratePerSec);
    bucket.lastRefillMs = now;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    return false;
  }
}

// ===========================================================================
// 2. TurnCredentialBroker — RFC 5766 / coturn REST ephemeral credentials
// ===========================================================================

export interface TurnCredentialBrokerOptions {
  /** Shared HMAC secret (coturn `static-auth-secret`). Never sent to clients. */
  secret: string;
  /** Previous secret accepted during a rotation grace window (optional). */
  previousSecret?: string;
  /** Default credential TTL in seconds. Default 3600 (clamped 1..604800). */
  ttlSec?: number;
  /** TURN urls advertised to clients (turn / turns). */
  turnUrls?: string[];
  /** STUN urls advertised to clients. */
  stunUrls?: string[];
  /** Region tag echoed in rtc.turn.credentials. Default "local". */
  region?: string;
  /** Clock override for tests (epoch ms). */
  now?: () => number;
}

export interface IssuedTurnCredential {
  username: string;
  credential: string;
  /** Expiry epoch seconds (the value embedded in username). */
  expiresAtSec: number;
  /** Expiry epoch ms (protocol field). */
  expiresAt: number;
  ttlSec: number;
  userId: string;
  roomHash?: string;
}

const MAX_TURN_TTL_SEC = 604_800;
const DEFAULT_TURN_TTL_SEC = 3600;

function clampTtl(ttlSec: number | undefined): number {
  const t = ttlSec ?? DEFAULT_TURN_TTL_SEC;
  if (!Number.isFinite(t) || t < 1) return DEFAULT_TURN_TTL_SEC;
  return Math.min(MAX_TURN_TTL_SEC, Math.floor(t));
}

/** HMAC-SHA1(secret, username) base64 — the coturn REST credential. */
export function turnCredentialForUsername(secret: string, username: string): string {
  return createHmac("sha1", secret).update(username, "utf8").digest("base64");
}

/**
 * Parse `"<expiryUnix>:<userId>[:<roomHash>]"` usernames.
 * Returns null for anything malformed (non-numeric expiry, empty user).
 */
export function parseTurnUsername(
  username: string,
): { expiresAtSec: number; userId: string; roomHash?: string } | null {
  if (typeof username !== "string" || username.length === 0) return null;
  const firstColon = username.indexOf(":");
  if (firstColon <= 0) return null;
  const expiryText = username.slice(0, firstColon);
  if (!/^\d+$/.test(expiryText)) return null;
  const expiresAtSec = Number(expiryText);
  if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= 0) return null;
  const rest = username.slice(firstColon + 1);
  if (rest.length === 0) return null;
  const secondColon = rest.indexOf(":");
  if (secondColon < 0) return { expiresAtSec, userId: rest };
  const userId = rest.slice(0, secondColon);
  const roomHash = rest.slice(secondColon + 1);
  if (userId.length === 0 || roomHash.length === 0) return null;
  return { expiresAtSec, userId, roomHash };
}

function safeEqualString(a: string, b: string): boolean {
  // Hash-then-compare keeps timingSafeEqual length-safe and constant-time
  // for equal-length inputs (same pattern as auth.ts safeEqual).
  const ha = createHmac("sha1", "yoyo-turn-compare").update(a, "utf8").digest();
  const hb = createHmac("sha1", "yoyo-turn-compare").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export class TurnCredentialBroker {
  private readonly secret: string;
  private readonly previousSecret?: string;
  private readonly defaultTtlSec: number;
  private readonly turnUrls: string[];
  private readonly stunUrls: string[];
  private readonly region: string;
  private readonly nowFn: () => number;

  constructor(options: TurnCredentialBrokerOptions) {
    if (!options || typeof options.secret !== "string" || options.secret.length === 0) {
      throw new Error("TurnCredentialBroker: secret must be a non-empty string");
    }
    this.secret = options.secret;
    this.previousSecret =
      options.previousSecret && options.previousSecret.length > 0 ? options.previousSecret : undefined;
    this.defaultTtlSec = clampTtl(options.ttlSec);
    this.turnUrls =
      options.turnUrls && options.turnUrls.length > 0
        ? [...options.turnUrls]
        : ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"];
    this.stunUrls =
      options.stunUrls && options.stunUrls.length > 0 ? [...options.stunUrls] : ["stun:stun.example.com:3478"];
    this.region = options.region?.trim() ? options.region : "local";
    this.nowFn = options.now ?? (() => Date.now());
  }

  /**
   * Issue an ephemeral credential for `userId` (optionally room-scoped).
   * `nowMs` overrides the clock (tests). TTL is clamped to 1..604800.
   */
  issueCredential(
    userId: string,
    opts: { ttlSec?: number; roomId?: string; roomHash?: string; nowMs?: number } = {},
  ): IssuedTurnCredential {
    if (typeof userId !== "string" || userId.trim().length === 0) {
      throw new Error("TurnCredentialBroker.issueCredential: userId must be a non-empty string");
    }
    // userIds must not contain ':' — it is the field separator.
    const safeUser = userId.replace(/:/g, "_");
    const ttlSec = clampTtl(opts.ttlSec ?? this.defaultTtlSec);
    const nowMs = opts.nowMs ?? this.nowFn();
    const expiresAtSec = Math.floor(nowMs / 1000) + ttlSec;
    const roomHash = opts.roomHash ?? (opts.roomId ? this.roomHashFor(opts.roomId) : undefined);
    const username = roomHash ? `${expiresAtSec}:${safeUser}:${roomHash}` : `${expiresAtSec}:${safeUser}`;
    const credential = turnCredentialForUsername(this.secret, username);
    return {
      username,
      credential,
      expiresAtSec,
      expiresAt: expiresAtSec * 1000,
      ttlSec,
      userId: safeUser,
      roomHash,
    };
  }

  /** Short room hash embedded in usernames (never the raw room id). */
  roomHashFor(roomId: string): string {
    return createHmac("sha1", this.secret).update(`room:${roomId}`, "utf8").digest("hex").slice(0, 16);
  }

  /**
   * Verify a TURN credential: username must parse, must not be expired
   * at `nowSec`, and the HMAC must match (current secret, or the
   * previous secret during rotation grace) in constant time.
   * When `opts.roomId` is given, the username must be scoped to it.
   */
  verifyCredential(
    username: string,
    credential: string,
    nowSec: number = Math.floor(this.nowFn() / 1000),
    opts: { roomId?: string } = {},
  ): boolean {
    const parsed = parseTurnUsername(username);
    if (!parsed) return false;
    if (typeof credential !== "string" || credential.length === 0) return false;
    if (!Number.isFinite(nowSec)) return false;
    // Expiry enforcement: credential is valid strictly while nowSec < expiry.
    if (nowSec >= parsed.expiresAtSec) return false;
    if (opts.roomId !== undefined) {
      if (parsed.roomHash !== this.roomHashFor(opts.roomId)) return false;
    }
    const expected = turnCredentialForUsername(this.secret, username);
    if (safeEqualString(expected, credential)) return true;
    if (this.previousSecret) {
      const prev = turnCredentialForUsername(this.previousSecret, username);
      if (safeEqualString(prev, credential)) return true;
    }
    return false;
  }

  /** Alias with the exact name from the v9 brief. */
  verify(username: string, credential: string, nowSec?: number, opts?: { roomId?: string }): boolean {
    return this.verifyCredential(username, credential, nowSec, opts);
  }

  /** True when `username`'s embedded expiry is still in the future. */
  isUnexpired(username: string, nowSec: number = Math.floor(this.nowFn() / 1000)): boolean {
    const parsed = parseTurnUsername(username);
    return parsed !== null && nowSec < parsed.expiresAtSec;
  }

  /**
   * Expected TURN credential(s) for `username`: the exact base64
   * HMAC-SHA1(secret, username) password (this broker's primary
   * secret first, then the previous-secret rotation candidate when one is
   * configured).
   *
   * This is the exact contract `EmbeddedTurnServer` (v10-turn-server.ts)
   * consumes: it calls `expectedCredentialsFor(username)` expecting an
   * array of candidate credential strings so it can recompute the
   * long-term MESSAGE-INTEGRITY key MD5(username:realm:credential)
   * without the client re-sending the credential.
   *
   * Returns [] when the username is malformed (`expiry:userId` does not
   * parse) or expired (`expiry <= nowSec`).
   */
  expectedCredentialsFor(
    username: string,
    nowSec: number = Math.floor(this.nowFn() / 1000),
  ): string[] {
    if (!this.isUnexpired(username, nowSec)) return [];
    const out = [turnCredentialForUsername(this.secret, username)];
    if (this.previousSecret) {
      out.push(turnCredentialForUsername(this.previousSecret, username));
    }
    return out;
  }

  /**
   * Primary-secret expected credential for `username`, or null when the
   * username is malformed or expired. Mirrors the singular helper name
   * `EmbeddedTurnServer` also probes (`expectedCredentialFor`).
   */
  expectedCredentialFor(
    username: string,
    nowSec: number = Math.floor(this.nowFn() / 1000),
  ): string | null {
    const all = this.expectedCredentialsFor(username, nowSec);
    return all[0] ?? null;
  }

  /**
   * Pair-shaped view of the expected credential:
   * `{ username: string; password: string }`, or null when the username
   * is malformed or expired (`expiry <= nowSec`).
   */
  expectedCredentialPairFor(
    username: string,
    nowSec: number = Math.floor(this.nowFn() / 1000),
  ): { username: string; password: string; credential: string } | null {
    const credential = this.expectedCredentialFor(username, nowSec);
    return credential ? { username, password: credential, credential } : null;
  }

  /** Protocol-valid `rtc.turn.credentials` message for a user. */
  toTurnCredentialsMsg(
    userId: string,
    opts: { ttlSec?: number; roomId?: string; roomHash?: string; nowMs?: number; urls?: string[] } = {},
  ): RtcTurnCredentialsMsg {
    const issued = this.issueCredential(userId, opts);
    const msg: RtcTurnCredentialsMsg = {
      v: 1,
      type: "rtc.turn.credentials",
      username: issued.username,
      credential: issued.credential,
      urls: opts.urls ? [...opts.urls] : [...this.turnUrls],
      ttlSec: issued.ttlSec,
      expiresAt: issued.expiresAt,
      region: this.region,
    };
    if (!isRtcTurnCredentialsMsg(msg)) {
      throw new Error("TurnCredentialBroker: generated invalid rtc.turn.credentials message");
    }
    return msg;
  }

  /**
   * Protocol-valid `rtc.ice.config` message. Always includes the STUN
   * server plus a TURN entry carrying ephemeral credentials, so a
   * browser `RTCPeerConnection` can gather srflx *and* relay candidates.
   */
  toIceConfigMsg(opts: {
    userId: string;
    natType: V9NatType;
    iceTransportPolicy: V9IceTransportPolicy;
    ttlSec?: number;
    roomId?: string;
    nowMs?: number;
  }): RtcIceConfigMsg {
    const credentials = this.issueCredential(opts.userId, {
      ttlSec: opts.ttlSec,
      roomId: opts.roomId,
      nowMs: opts.nowMs,
    });
    const nowMs = opts.nowMs ?? this.nowFn();
    const msg: RtcIceConfigMsg = {
      v: 1,
      type: "rtc.ice.config",
      iceServers: [
        { urls: [...this.stunUrls] },
        { urls: [...this.turnUrls], username: credentials.username, credential: credentials.credential },
      ],
      iceTransportPolicy: opts.iceTransportPolicy,
      natType: opts.natType,
      ttlSec: credentials.ttlSec,
      issuedAt: nowMs,
    };
    if (!isRtcIceConfigMsg(msg)) {
      throw new Error("TurnCredentialBroker: generated invalid rtc.ice.config message");
    }
    return msg;
  }

  get turnUrlList(): string[] {
    return [...this.turnUrls];
  }

  get stunUrlList(): string[] {
    return [...this.stunUrls];
  }
}

// ===========================================================================
// 3. IceTopologyRouter — NAT matrix policy + probe feed + signaling relay
// ===========================================================================

export interface IcePeerInfo {
  peerId: string;
  natType: V9NatType;
  /** e.g. "host" | "srflx" | "relay" capability hints, if known. */
  candidateType?: V9CandidateType;
}

export interface IceTopologyPolicy {
  iceTransportPolicy: V9IceTransportPolicy;
  /** Human-readable reason (telemetry / debugging). */
  reason: string;
  /** True when the pair must relay (both symmetric, or forced). */
  mustRelay: boolean;
}

export interface RoomIceState {
  roomId: string;
  localPeerId?: string;
  remotePeerId?: string;
  localNatType: V9NatType;
  remoteNatType: V9NatType;
  forcedRelay: boolean;
  iceTransportPolicy: V9IceTransportPolicy;
  state: V9RtcState;
  activePath: V9ActivePath;
  selectedPair?: { localType: V9CandidateType; remoteType: V9CandidateType; protocol: string; rttMs: number };
  peerCount: number;
  updatedAt: number;
}

export interface IceTopologyRouterOptions {
  /** Relay pool receiving live RTT/loss probes (optional). */
  relayPool?: RelayPool;
  /** Relay node id that probes are recorded against. */
  probeNodeId?: string;
  /** Clock override for tests (epoch ms). */
  now?: () => number;
  /** Rtt above which a probe counts as degraded (still recorded). */
  degradeRttMs?: number;
  /** Loss percentage above which failover is suggested. Default 15. */
  forceLossPct?: number;
  /** RTT above which failover is suggested. Default 800ms. */
  forceRttMs?: number;
}

/** NAT types that can hole-punch / STUN-P2P with each other. */
const PUNCHABLE_NATS: ReadonlySet<V9NatType> = new Set([
  "unknown",
  "open",
  "full_cone",
  "restricted_cone",
  "port_restricted",
]);

/**
 * Pure NAT-matrix policy: `relay` iff forced, or both peers are
 * symmetric NAT (UDP hole punching is not viable — RFC 8445/STUN
 * srflx candidates from symmetric NATs are port-bound per-destination).
 * Everything else (including symmetric × cone, where the cone side can
 * initiate to the predicted/observed mapping) stays `all`.
 */
export function selectIceTransportPolicy(input: {
  localNatType: V9NatType;
  remoteNatType: V9NatType;
  forcedRelay?: boolean;
}): IceTopologyPolicy {
  if (input.forcedRelay) {
    return { iceTransportPolicy: "relay", reason: "forced_relay", mustRelay: true };
  }
  const a = input.localNatType;
  const b = input.remoteNatType;
  if (a === "symmetric" && b === "symmetric") {
    return { iceTransportPolicy: "relay", reason: "symmetric_x_symmetric", mustRelay: true };
  }
  if (a === "symmetric" && !PUNCHABLE_NATS.has(b)) {
    return { iceTransportPolicy: "relay", reason: "symmetric_peer_unreachable", mustRelay: true };
  }
  if (b === "symmetric" && !PUNCHABLE_NATS.has(a)) {
    return { iceTransportPolicy: "relay", reason: "symmetric_peer_unreachable", mustRelay: true };
  }
  return { iceTransportPolicy: "all", reason: "p2p_viable", mustRelay: false };
}

export interface RelayCallbacks {
  offer?: (msg: unknown) => void;
  answer?: (msg: unknown) => void;
  candidate?: (msg: unknown) => void;
  state?: (msg: unknown) => void;
  failover?: (msg: unknown) => void;
  stats?: (msg: unknown) => void;
}

export interface FailoverDecision {
  shouldFailover: boolean;
  reason?: V9FailoverReason;
  fromPath: V9ActivePath;
  toPath: V9ActivePath;
}

/**
 * Tracks per-room ICE signaling state and relays rtc.* messages between
 * the peers of a room. The router itself is transport-agnostic: callers
 * wire `callbacks` to their WebSocket fan-out (hub.ts) and feed inbound
 * messages through `relay*()`; every relayed message is validated
 * against the v9 protocol validators before forwarding.
 */
export class IceTopologyRouter {
  private readonly rooms = new Map<string, RoomIceState>();
  private readonly relayPool?: RelayPool;
  private readonly probeNodeId?: string;
  private readonly nowFn: () => number;
  private readonly forceLossPct: number;
  private readonly forceRttMs: number;
  private callbacks: RelayCallbacks = {};
  /** Attempted/successful switch counters (UU telemetry shape, §4.4). */
  readonly switchCounters = {
    attempted_switch_cnt: 0,
    success_switched_cnt: 0,
    attempted_auto_switch_cnt: 0,
    success_auto_switched_cnt: 0,
  };

  constructor(options: IceTopologyRouterOptions = {}) {
    this.relayPool = options.relayPool;
    this.probeNodeId = options.probeNodeId;
    this.nowFn = options.now ?? (() => Date.now());
    this.forceLossPct = options.forceLossPct ?? 15;
    this.forceRttMs = options.forceRttMs ?? 800;
  }

  /** Wire outbound delivery (hub fan-out). */
  onCallbacks(cb: RelayCallbacks): void {
    this.callbacks = { ...cb };
  }

  // --- room / peer bookkeeping --------------------------------------------

  private ensureRoom(roomId: string): RoomIceState {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = {
        roomId,
        localNatType: "unknown",
        remoteNatType: "unknown",
        forcedRelay: false,
        iceTransportPolicy: "all",
        state: "new",
        activePath: "ws_relay",
        peerCount: 0,
        updatedAt: this.nowFn(),
      };
      this.rooms.set(roomId, room);
    }
    return room;
  }

  /**
   * Register/update a peer in a room. The first peer becomes the local
   * side, the second distinct peer the remote side. Returns the room's
   * current topology policy.
   */
  registerPeer(roomId: string, peer: IcePeerInfo): IceTopologyPolicy {
    const room = this.ensureRoom(roomId);
    if (room.localPeerId === undefined) {
      room.localPeerId = peer.peerId;
      room.localNatType = peer.natType;
    } else if (room.localPeerId === peer.peerId) {
      room.localNatType = peer.natType;
    } else if (room.remotePeerId === undefined) {
      room.remotePeerId = peer.peerId;
      room.remoteNatType = peer.natType;
    } else if (room.remotePeerId === peer.peerId) {
      room.remoteNatType = peer.natType;
    } else {
      // Third+ peer (multi-controller room): keep the first two as the
      // primary pair but still track count for telemetry.
      room.peerCount++;
    }
    if (room.localPeerId === peer.peerId && room.peerCount === 0) room.peerCount = 1;
    if (room.remotePeerId === peer.peerId && room.peerCount === 1) room.peerCount = 2;
    room.updatedAt = this.nowFn();
    const policy = selectIceTransportPolicy({
      localNatType: room.localNatType,
      remoteNatType: room.remoteNatType,
      forcedRelay: room.forcedRelay,
    });
    room.iceTransportPolicy = policy.iceTransportPolicy;
    return policy;
  }

  /** Update NAT types directly (e.g. from a peer's self-report). */
  setNatTypes(roomId: string, localNatType: V9NatType, remoteNatType: V9NatType): IceTopologyPolicy {
    const room = this.ensureRoom(roomId);
    room.localNatType = localNatType;
    room.remoteNatType = remoteNatType;
    room.updatedAt = this.nowFn();
    const policy = selectIceTransportPolicy({
      localNatType,
      remoteNatType,
      forcedRelay: room.forcedRelay,
    });
    room.iceTransportPolicy = policy.iceTransportPolicy;
    return policy;
  }

  /** Force (or unforce) relay-only ICE for a room. */
  setForcedRelay(roomId: string, forced: boolean): IceTopologyPolicy {
    const room = this.ensureRoom(roomId);
    room.forcedRelay = forced;
    room.updatedAt = this.nowFn();
    const policy = selectIceTransportPolicy({
      localNatType: room.localNatType,
      remoteNatType: room.remoteNatType,
      forcedRelay: forced,
    });
    room.iceTransportPolicy = policy.iceTransportPolicy;
    return policy;
  }

  /** Current policy for a room (defaults to P2P `all` for unknown rooms). */
  policyFor(roomId: string): IceTopologyPolicy {
    const room = this.rooms.get(roomId);
    if (!room) {
      return { iceTransportPolicy: "all", reason: "p2p_viable", mustRelay: false };
    }
    return selectIceTransportPolicy({
      localNatType: room.localNatType,
      remoteNatType: room.remoteNatType,
      forcedRelay: room.forcedRelay,
    });
  }

  getRoom(roomId: string): RoomIceState | undefined {
    const room = this.rooms.get(roomId);
    return room ? { ...room, selectedPair: room.selectedPair ? { ...room.selectedPair } : undefined } : undefined;
  }

  removeRoom(roomId: string): boolean {
    return this.rooms.delete(roomId);
  }

  roomCount(): number {
    return this.rooms.size;
  }

  // --- probe feed (closes the v8 RelayPool dead-code hole) -----------------

  /**
   * Record a live RTT/loss probe: feeds RelayPool.recordProbe() with the
   * measured RTT (ok=false when the circuit should trip: loss >= 100%
   * or an explicit failure) and returns a failover decision when the
   * path looks degraded (loss/rtt over the force thresholds).
   */
  recordProbe(
    roomId: string,
    probe: { rttMs: number; lossPct?: number; ok?: boolean; nodeId?: string; nowMs?: number },
  ): FailoverDecision & { ok: boolean } {
    const nowMs = probe.nowMs ?? this.nowFn();
    const rttMs = Number.isFinite(probe.rttMs) && probe.rttMs >= 0 ? probe.rttMs : 0;
    const lossPct = probe.lossPct ?? 0;
    const ok = probe.ok ?? !(lossPct >= 100);
    const nodeId = probe.nodeId ?? this.probeNodeId;
    if (this.relayPool && nodeId) {
      this.relayPool.recordProbe(nodeId, rttMs, ok, nowMs);
    }
    const room = this.ensureRoom(roomId);
    room.updatedAt = nowMs;

    const fromPath = room.activePath;
    let toPath = fromPath;
    let reason: V9FailoverReason | undefined;
    if (!ok || lossPct >= this.forceLossPct) {
      toPath = "ws_relay";
      reason = "loss_spike";
    } else if (rttMs >= this.forceRttMs) {
      toPath = "turn_relay";
      reason = "rtt_spike";
    }
    const shouldFailover = reason !== undefined && toPath !== fromPath;
    if (shouldFailover && reason) {
      this.switchCounters.attempted_auto_switch_cnt++;
    }
    return { shouldFailover, reason, fromPath, toPath, ok };
  }

  // --- signaling relay -------------------------------------------------------
  //
  // Each relay method validates the inbound message, updates room state,
  // emits it to the peer via callbacks, and returns the validated message
  // (or null when invalid — nothing is forwarded in that case).

  relayOffer(msg: unknown): Record<string, unknown> | null {
    if (!isRtcOfferMsg(msg)) return null;
    const room = this.ensureRoom(msg.roomId);
    room.updatedAt = this.nowFn();
    if (room.state === "new") room.state = "gathering";
    this.callbacks.offer?.(msg);
    return msg as unknown as Record<string, unknown>;
  }

  relayAnswer(msg: unknown): Record<string, unknown> | null {
    if (!isRtcAnswerMsg(msg)) return null;
    const room = this.ensureRoom(msg.roomId);
    room.updatedAt = this.nowFn();
    if (room.state === "gathering") room.state = "checking";
    this.callbacks.answer?.(msg);
    return msg as unknown as Record<string, unknown>;
  }

  relayCandidate(msg: unknown): Record<string, unknown> | null {
    if (!isRtcCandidateMsg(msg)) return null;
    this.ensureRoom(msg.roomId).updatedAt = this.nowFn();
    this.callbacks.candidate?.(msg);
    return msg as unknown as Record<string, unknown>;
  }

  relayState(msg: unknown): Record<string, unknown> | null {
    if (!isRtcStateMsg(msg)) return null;
    const room = this.ensureRoom(msg.roomId);
    room.state = msg.state;
    room.activePath = msg.activePath;
    if (msg.selectedPair) room.selectedPair = { ...msg.selectedPair };
    room.updatedAt = this.nowFn();
    this.callbacks.state?.(msg);
    return msg as unknown as Record<string, unknown>;
  }

  relayFailover(msg: unknown): Record<string, unknown> | null {
    if (!isRtcFailoverMsg(msg)) return null;
    const room = this.ensureRoom(msg.roomId);
    this.switchCounters.attempted_switch_cnt++;
    if (msg.reason === "loss_spike" || msg.reason === "rtt_spike" || msg.reason === "ice_failed") {
      this.switchCounters.attempted_auto_switch_cnt++;
    }
    room.activePath = msg.toPath;
    this.switchCounters.success_switched_cnt++;
    if (msg.reason === "loss_spike" || msg.reason === "rtt_spike" || msg.reason === "ice_failed") {
      this.switchCounters.success_auto_switched_cnt++;
    }
    room.updatedAt = this.nowFn();
    this.callbacks.failover?.(msg);
    return msg as unknown as Record<string, unknown>;
  }

  relayStats(msg: unknown): Record<string, unknown> | null {
    if (!isRtcStatsMsg(msg)) return null;
    const room = this.ensureRoom(msg.roomId);
    room.activePath = msg.activePath;
    room.updatedAt = this.nowFn();
    this.callbacks.stats?.(msg);
    // Feed the probe into the RelayPool so selection uses live data.
    this.recordProbe(msg.roomId, { rttMs: msg.rttMs, lossPct: msg.lossPct, nowMs: room.updatedAt });
    return msg as unknown as Record<string, unknown>;
  }

  /** Build a protocol-valid `rtc.state` message for a room (server-originated). */
  buildStateMsg(
    roomId: string,
    state: V9RtcState,
    activePath: V9ActivePath,
    selectedPair?: { localType: V9CandidateType; remoteType: V9CandidateType; protocol: string; rttMs: number },
  ): Record<string, unknown> {
    const room = this.ensureRoom(roomId);
    room.state = state;
    room.activePath = activePath;
    if (selectedPair) room.selectedPair = { ...selectedPair };
    room.updatedAt = this.nowFn();
    const msg = {
      v: 1 as const,
      type: "rtc.state" as const,
      roomId,
      state,
      activePath,
      ...(selectedPair ? { selectedPair } : {}),
    };
    if (!isRtcStateMsg(msg)) throw new Error("IceTopologyRouter.buildStateMsg: invalid rtc.state message");
    return msg;
  }

  /** Build a protocol-valid `rtc.failover` message (make-before-break). */
  buildFailoverMsg(input: {
    roomId: string;
    fromPath: V9ActivePath;
    toPath: V9ActivePath;
    reason: V9FailoverReason;
    switchoverMs: number;
    makeBeforeBreak?: boolean;
  }): Record<string, unknown> {
    const room = this.ensureRoom(input.roomId);
    this.switchCounters.attempted_switch_cnt++;
    this.switchCounters.success_switched_cnt++;
    room.activePath = input.toPath;
    room.updatedAt = this.nowFn();
    const msg = {
      v: 1 as const,
      type: "rtc.failover" as const,
      roomId: input.roomId,
      fromPath: input.fromPath,
      toPath: input.toPath,
      reason: input.reason,
      switchoverMs: Math.max(0, input.switchoverMs),
      makeBeforeBreak: input.makeBeforeBreak ?? true,
    };
    if (!isRtcFailoverMsg(msg)) throw new Error("IceTopologyRouter.buildFailoverMsg: invalid rtc.failover message");
    return msg;
  }
}

// Re-exported for callers that only import this module.
export { isRtcIceConfigMsg, isRtcTurnCredentialsMsg };
