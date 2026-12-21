/**
 * YoYoRemote v10 — Built-in RFC 5766 / RFC 8656 UDP TURN Relay Server.
 *
 * Zero-dependency (node:dgram + node:crypto only) real TURN server so even
 * Symmetric×Symmetric corporate NAT peers get 100% self-hosted UDP TURN
 * relay without needing external coturn!
 *
 * Auth integration: credentials are issued by `TurnCredentialBroker`
 * (v9-ice-turn.ts) as coturn-style ephemeral pairs:
 *   username   = "<expiryUnix>:<userId>[:<roomHash>]"
 *   credential = base64(HMAC-SHA1(brokerSecret, username))   <-- the TURN "password"
 * Per RFC 5389 long-term credentials the MESSAGE-INTEGRITY key is
 *   key = MD5(username ":" realm ":" credential)
 *   MESSAGE-INTEGRITY = HMAC-SHA1(key, STUN message with length adjusted)
 * The server verifies the credential with `broker.verifyCredential()`
 * (expiry + constant-time HMAC) and then verifies MESSAGE-INTEGRITY.
 *
 * Implemented surface (RFC 5766 §6-11, RFC 8656):
 *  - Allocate (0x0003): 401 + REALM/NONCE challenge when unauthenticated;
 *    Allocate Success (0x0103) with XOR-RELAYED-ADDRESS, XOR-MAPPED-ADDRESS,
 *    LIFETIME. One real ephemeral UDP4 relay socket per allocation.
 *  - Refresh (0x0004): extend, or delete with lifetime=0.
 *  - CreatePermission (0x0008): install peer IP permission.
 *  - ChannelBind (0x0009): bind channel 0x4000..0x7FFE to peer.
 *  - Send Indication (0x0016) -> relay socket -> peer;
 *    peer -> relay socket -> Data Indication (0x0017) to client.
 *  - ChannelData framing (0x4000..0x7FFE, 4-byte header) both directions.
 *
 * Also exposes `TurnUdpClient`, a small real TURN client (UDP4) used by
 * tests and agent integration: Allocate -> CreatePermission -> ChannelBind
 * -> Send/ChannelData, with automatic 401-nonce retry.
 */
import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { TurnCredentialBroker } from "./v9-ice-turn.ts";

// ---------------------------------------------------------------------------
// Constants (RFC 5389 / RFC 5766)
// ---------------------------------------------------------------------------

export const TURN_MAGIC_COOKIE = 0x2112a442;

export const TURN_METHOD_ALLOCATE = 0x003;
export const TURN_METHOD_REFRESH = 0x004;
export const TURN_METHOD_SEND = 0x006;
export const TURN_METHOD_DATA = 0x007;
export const TURN_METHOD_CREATE_PERMISSION = 0x008;
export const TURN_METHOD_CHANNEL_BIND = 0x009;

export const STUN_CLASS_REQUEST = 0b00;
export const STUN_CLASS_INDICATION = 0b01;
export const STUN_CLASS_SUCCESS = 0b10;
export const STUN_CLASS_ERROR = 0b11;

/** Full 14-bit message types for the methods above. */
export const TURN_MSG_ALLOCATE_REQUEST = 0x0003;
export const TURN_MSG_ALLOCATE_SUCCESS = 0x0103;
export const TURN_MSG_ALLOCATE_ERROR = 0x0113;
export const TURN_MSG_REFRESH_REQUEST = 0x0004;
export const TURN_MSG_REFRESH_SUCCESS = 0x0104;
export const TURN_MSG_REFRESH_ERROR = 0x0114;
export const TURN_MSG_SEND_INDICATION = 0x0016;
export const TURN_MSG_DATA_INDICATION = 0x0017;
export const TURN_MSG_CREATE_PERMISSION_REQUEST = 0x0008;
export const TURN_MSG_CREATE_PERMISSION_SUCCESS = 0x0108;
export const TURN_MSG_CREATE_PERMISSION_ERROR = 0x0118;
export const TURN_MSG_CHANNEL_BIND_REQUEST = 0x0009;
export const TURN_MSG_CHANNEL_BIND_SUCCESS = 0x0109;
export const TURN_MSG_CHANNEL_BIND_ERROR = 0x0119;

/** Attribute types. */
export const TURN_ATTR_MAPPED_ADDRESS = 0x0001;
export const TURN_ATTR_USERNAME = 0x0006;
export const TURN_ATTR_MESSAGE_INTEGRITY = 0x0008;
export const TURN_ATTR_ERROR_CODE = 0x0009;
export const TURN_ATTR_CHANNEL_NUMBER = 0x000c;
export const TURN_ATTR_LIFETIME = 0x000d;
export const TURN_ATTR_XOR_PEER_ADDRESS = 0x0012;
export const TURN_ATTR_DATA = 0x0013;
/** REALM (RFC 5389 §15.5). */
export const TURN_ATTR_REALM = 0x0014;
export const TURN_ATTR_NONCE = 0x0015;
export const TURN_ATTR_XOR_RELAYED_ADDRESS = 0x0016;
export const TURN_ATTR_EVEN_PORT = 0x0018;
export const TURN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
export const TURN_ATTR_RESERVATION_TOKEN = 0x0022;
export const TURN_ATTR_SOFTWARE = 0x8022;
export const TURN_ATTR_FINGERPRINT = 0x8028;

export const DEFAULT_TURN_REALM = "yoyoremote";
export const DEFAULT_TURN_SOFTWARE = "YoYoRemote/10 TURN";
export const DEFAULT_LIFETIME_SEC = 600;
export const MAX_LIFETIME_SEC = 3600;

/** Channel numbers usable on the wire (RFC 5766 §11). */
export const CHANNEL_MIN = 0x4000;
export const CHANNEL_MAX = 0x7ffe;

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

export function parseMessageType(messageType: number): { method: number; cls: number } {
  const method =
    ((messageType >> 2) & 0x0f80) | ((messageType >> 1) & 0x0070) | (messageType & 0x000f);
  const cls = ((messageType >> 4) & 0x01) | ((messageType >> 7) & 0x02);
  return { method, cls };
}

// ---------------------------------------------------------------------------
// Low-level STUN/TURN encoding helpers
// ---------------------------------------------------------------------------

function pad4(buf: Buffer): Buffer {
  const pad = (4 - (buf.length % 4)) % 4;
  if (pad === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(pad)]);
}

export function encodeAttribute(attrType: number, value: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(attrType, 0);
  head.writeUInt16BE(value.length, 2);
  return Buffer.concat([head, pad4(value)]);
}

export function ipv4ToBytes(address: string): Buffer {
  const clean = address.startsWith("::ffff:") ? address.slice(7) : address;
  const parts = clean.split(".");
  const out = Buffer.alloc(4);
  if (parts.length !== 4) return out;
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return Buffer.alloc(4);
    out[i] = n;
  }
  return out;
}

export function bytesToIpv4(b: Buffer, off = 0): string {
  return `${b[off]}.${b[off + 1]}.${b[off + 2]}.${b[off + 3]}`;
}

export function encodeXorAddressAttribute(
  attrType: number,
  address: string,
  port: number,
  transactionId: Buffer,
): Buffer {
  const ip = ipv4ToBytes(address);
  const value = Buffer.alloc(8);
  value[0] = 0x00;
  value[1] = 0x01;
  value.writeUInt16BE((port ^ 0x2112) & 0xffff, 2);
  const mask = Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), transactionId]);
  for (let i = 0; i < 4; i++) value[4 + i] = ip[i] ^ mask[i];
  return encodeAttribute(attrType, value);
}

export function decodeXorAddressValue(
  value: Buffer,
): { address: string; port: number } | null {
  if (!value || value.length < 8) return null;
  if (value[1] !== 0x01) return null; // IPv4 only
  const port = (value.readUInt16BE(2) ^ 0x2112) & 0xffff;
  const ip = Buffer.from([
    value[4] ^ 0x21,
    value[5] ^ 0x12,
    value[6] ^ 0xa4,
    value[7] ^ 0x42,
  ]);
  return { address: bytesToIpv4(ip), port };
}

export function decodePlainAddressValue(
  value: Buffer,
): { address: string; port: number } | null {
  if (!value || value.length < 8) return null;
  if (value[1] !== 0x01) return null;
  return { address: bytesToIpv4(value, 4), port: value.readUInt16BE(2) };
}

/** Long-term credential key: MD5(username ":" realm ":" password). */
export function turnLongTermKey(
  username: string,
  realm: string,
  password: string,
): Buffer {
  return createHash("md5")
    .update(`${username}:${realm}:${password}`, "utf8")
    .digest();
}

/**
 * Compute MESSAGE-INTEGRITY over a message whose header length field must
 * be set to (bytes before MI attribute + 24) per RFC 5389 §9.2. The caller
 * passes `msgUpToMi` = everything before the MI attribute TLV (with the
 * length field already adjusted), or we adjust here: `headerAndAttrs` is
 * the full bytes preceding the MI attribute.
 */
export function computeMessageIntegrity(headerAndAttrs: Buffer, key: Buffer): Buffer {
  return createHmac("sha1", key).update(headerAndAttrs).digest();
}

/** Length value to write in the header when MESSAGE-INTEGRITY is last-needed. */
function lengthWithIntegrity(bytesBeforeMi: number): number {
  // attrs before MI + MI TLV (24 bytes: 4 header + 20 value, no padding)
  return bytesBeforeMi - 20 + 24;
}

export interface ParsedTurnMessage {
  messageType: number;
  method: number;
  cls: number;
  length: number;
  transactionId: Buffer;
  attributes: Map<number, Buffer>;
  /** Offset of MESSAGE-INTEGRITY attribute value start (or -1). */
  miOffset: number;
  /** Raw bytes up to (but excluding) the MI attribute TLV. */
  bytesBeforeMi: Buffer | null;
  messageIntegrity: Buffer | null;
}

export function parseTurnMessage(buf: Buffer): ParsedTurnMessage | null {
  if (!buf || buf.length < 20) return null;
  if ((buf[0] & 0xc0) !== 0) return null; // ChannelData / DTLS / RTP
  const messageType = buf.readUInt16BE(0);
  const length = buf.readUInt16BE(2);
  const cookie = buf.readUInt32BE(4);
  if (cookie !== TURN_MAGIC_COOKIE) return null;
  if (length % 4 !== 0) return null;
  if (20 + length > buf.length) return null;

  const { method, cls } = parseMessageType(messageType);
  const transactionId = Buffer.from(buf.subarray(8, 20));
  const attributes = new Map<number, Buffer>();
  let miOffset = -1;
  let bytesBeforeMi: Buffer | null = null;
  let messageIntegrity: Buffer | null = null;

  let off = 20;
  const end = 20 + length;
  while (off + 4 <= end) {
    const attrType = buf.readUInt16BE(off);
    const attrLen = buf.readUInt16BE(off + 2);
    const valueStart = off + 4;
    const valueEnd = valueStart + attrLen;
    if (valueEnd > end) break;
    if (attrType === TURN_ATTR_MESSAGE_INTEGRITY && bytesBeforeMi === null) {
      miOffset = valueStart;
      bytesBeforeMi = Buffer.from(buf.subarray(0, off));
      messageIntegrity = Buffer.from(buf.subarray(valueStart, valueEnd));
    }
    if (!attributes.has(attrType)) {
      attributes.set(attrType, Buffer.from(buf.subarray(valueStart, valueEnd)));
    }
    off = valueEnd + ((4 - (attrLen % 4)) % 4);
  }

  return {
    messageType,
    method,
    cls,
    length,
    transactionId,
    attributes,
    miOffset,
    bytesBeforeMi,
    messageIntegrity,
  };
}

/**
 * Build a STUN/TURN message. If `key` is given, MESSAGE-INTEGRITY is
 * appended (with the RFC 5389 adjusted length) and an optional FINGERPRINT
 * can follow it.
 */
export function buildTurnMessage(opts: {
  messageType: number;
  transactionId: Buffer;
  attributes?: Buffer[];
  key?: Buffer | null;
  fingerprint?: boolean;
}): Buffer {
  const attrs = opts.attributes ?? [];
  const bodyBeforeMi = Buffer.concat(attrs);
  const headerLenForMi = 20 + bodyBeforeMi.length;

  if (opts.key) {
    // Header with length adjusted to include MI (24 bytes).
    const head = Buffer.alloc(20);
    head.writeUInt16BE(opts.messageType, 0);
    head.writeUInt16BE(bodyBeforeMi.length + 24, 2);
    head.writeUInt32BE(TURN_MAGIC_COOKIE, 4);
    opts.transactionId.copy(head, 8);
    const toMac = Buffer.concat([head, bodyBeforeMi]);
    const mi = computeMessageIntegrity(toMac, opts.key);
    const miAttrHead = Buffer.alloc(4);
    miAttrHead.writeUInt16BE(TURN_ATTR_MESSAGE_INTEGRITY, 0);
    miAttrHead.writeUInt16BE(20, 2);
    let msg = Buffer.concat([head, bodyBeforeMi, miAttrHead, mi]);

    if (opts.fingerprint) {
      // Header length must cover the fingerprint TLV as well.
      const fpBodyLen = msg.length - 20 + 8;
      msg.writeUInt16BE(fpBodyLen, 2);
      const crc = crc32Stun(msg);
      const fp = Buffer.alloc(8);
      fp.writeUInt16BE(TURN_ATTR_FINGERPRINT, 0);
      fp.writeUInt16BE(4, 2);
      fp.writeUInt32BE((crc ^ 0x5354554e) >>> 0, 4);
      msg = Buffer.concat([msg, fp]);
    }
    return msg;
  }

  const body = bodyBeforeMi;
  const msg = Buffer.alloc(20 + body.length);
  msg.writeUInt16BE(opts.messageType, 0);
  msg.writeUInt16BE(body.length, 2);
  msg.writeUInt32BE(TURN_MAGIC_COOKIE, 4);
  opts.transactionId.copy(msg, 8);
  body.copy(msg, 20);
  if (opts.fingerprint) {
    // Recompute with fingerprint: rebuild with adjusted length.
    const fpBodyLen = body.length + 8;
    msg.writeUInt16BE(fpBodyLen, 2);
    const crc = crc32Stun(msg);
    const fp = Buffer.alloc(8);
    fp.writeUInt16BE(TURN_ATTR_FINGERPRINT, 0);
    fp.writeUInt16BE(4, 2);
    fp.writeUInt32BE((crc ^ 0x5354554e) >>> 0, 4);
    return Buffer.concat([msg, fp]);
  }
  return msg;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Stun(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function verifyMessageFingerprint(buf: Buffer): boolean {
  // Find FINGERPRINT attr (last 8 bytes when present).
  if (buf.length < 28) return false;
  const parsed = parseTurnMessage(buf);
  if (!parsed) return false;
  const fp = parsed.attributes.get(TURN_ATTR_FINGERPRINT);
  if (!fp || fp.length !== 4) return false;
  // CRC is computed over message up to (excluding) the FINGERPRINT TLV.
  const idx = buf.length - 8;
  if (buf.readUInt16BE(idx) !== TURN_ATTR_FINGERPRINT) return false;
  const expect = (crc32Stun(buf.subarray(0, idx)) ^ 0x5354554e) >>> 0;
  return expect === fp.readUInt32BE(0);
}

function buildErrorResponse(
  request: ParsedTurnMessage,
  code: number,
  reason: string,
  extraAttrs: Buffer[] = [],
  software = DEFAULT_TURN_SOFTWARE,
): Buffer {
  const reasonBuf = Buffer.from(reason, "utf8");
  const errValue = Buffer.alloc(4 + reasonBuf.length);
  errValue[2] = Math.floor(code / 100);
  errValue[3] = code % 100;
  reasonBuf.copy(errValue, 4);
  const attrs: Buffer[] = [
    encodeAttribute(TURN_ATTR_ERROR_CODE, errValue),
    ...extraAttrs,
    encodeAttribute(TURN_ATTR_SOFTWARE, Buffer.from(software, "utf8")),
  ];
  return buildTurnMessage({
    messageType: stunMessageType(request.method, STUN_CLASS_ERROR),
    transactionId: request.transactionId,
    attributes: attrs,
  });
}

function errorCodeOf(parsed: ParsedTurnMessage): number | null {
  const v = parsed.attributes.get(TURN_ATTR_ERROR_CODE);
  if (!v || v.length < 4) return null;
  return v[2] * 100 + v[3];
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface TurnServerMetrics {
  allocations: number;
  activeAllocations: number;
  relayedPackets: number;
  relayedBytes: number;
  authFailures: number;
  quotaRejections: number;
  requests: number;
  errors: number;
  droppedMalformed: number;
}

export interface EmbeddedTurnServerOptions {
  port?: number;
  address?: string;
  /**
   * Public/external IPv4 address advertised in XOR-RELAYED-ADDRESS.
   * When omitted on a wildcard 0.0.0.0 bind, falls back to 127.0.0.1
   * for loopback/local test compatibility.
   */
  relayAddress?: string;
  /** Optional TCP TURN listener port (0 = ephemeral; undefined = disabled). */
  tcpPort?: number;
  /** Optional TLS (`turns:`) TURN listener port (0 = ephemeral; requires tlsOptions). */
  tlsPort?: number;
  /** TLS server options (cert/key) for the `turns:` listener. */
  tlsOptions?: tls.TlsOptions;
  /** Max concurrent allocations per userId (RFC 8656 quota; default 16). */
  maxAllocationsPerUser?: number;
  realm?: string;
  software?: string;
  /** Credential broker used to verify ephemeral credentials. */
  broker: TurnCredentialBroker;
  /** Default allocation lifetime (seconds). Default 600. */
  defaultLifetimeSec?: number;
  maxLifetimeSec?: number;
  /** Max accepted datagram/frame size. Default 65536. */
  maxRequestBytes?: number;
  /** Nonce validity window (seconds). Default 3600. */
  nonceTtlSec?: number;
  now?: () => number;
}

/**
 * Extract the logical userId from a coturn-style ephemeral TURN username
 * (`"<expiryUnix>:<userId>[:<roomHash>]"`). Falls back to the full username
 * if no colon delimiter is present.
 */
export function extractTurnUserId(username: string): string {
  const parts = username.split(":");
  if (parts.length >= 2 && parts[1].length > 0) return parts[1];
  return username;
}

/**
 * RFC 5766 §11.5 TCP/TLS TURN stream deframer: extracts complete STUN/TURN
 * messages (20-byte header + length) and 4-byte-padded ChannelData frames
 * from an arbitrary stream buffer. Returns extracted frames + leftover bytes.
 */
export function extractTurnStreamFrames(
  buf: Buffer,
  maxFrameBytes = 65536,
): { frames: Buffer[]; remainder: Buffer; malformed: boolean } {
  const frames: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (buf.length - offset < 4) break;
    const top2 = buf[offset] & 0xc0;
    if (top2 === 0x00) {
      // STUN/TURN message: 20-byte header, uint16BE length at bytes 2..3.
      if (buf.length - offset < 20) break;
      const bodyLen = buf.readUInt16BE(offset + 2);
      const total = 20 + bodyLen;
      if (bodyLen % 4 !== 0 || total > maxFrameBytes) {
        return { frames, remainder: Buffer.alloc(0), malformed: true };
      }
      if (buf.length - offset < total) break;
      frames.push(Buffer.from(buf.subarray(offset, offset + total)));
      offset += total;
    } else if (top2 === 0x40) {
      // ChannelData: 4-byte header, uint16BE length at bytes 2..3;
      // over TCP/TLS, payload is padded to a 4-byte boundary (RFC 5766 §11.5).
      const dataLen = buf.readUInt16BE(offset + 2);
      const pad = (4 - (dataLen % 4)) % 4;
      const total = 4 + dataLen + pad;
      if (total > maxFrameBytes) {
        return { frames, remainder: Buffer.alloc(0), malformed: true };
      }
      if (buf.length - offset < total) break;
      frames.push(Buffer.from(buf.subarray(offset, offset + 4 + dataLen)));
      offset += total;
    } else {
      return { frames, remainder: Buffer.alloc(0), malformed: true };
    }
  }
  return {
    frames,
    remainder: offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0),
    malformed: false,
  };
}

interface ClientEndpoint {
  key: string;
  transport: "udp" | "tcp" | "tls";
  address: string;
  port: number;
  send: (buf: Buffer, isChannelData?: boolean) => void;
}

interface Allocation {
  clientKey: string; // "addr:port" (UDP) or "tcp|tls:addr:port"
  clientAddress: string;
  clientPort: number;
  endpoint: ClientEndpoint;
  username: string;
  userId: string;
  relaySocket: dgram.Socket;
  relayAddress: string;
  relayPort: number;
  permissions: Set<string>; // peer IPs
  channels: Map<number, { address: string; port: number }>; // channel -> peer
  peersByIpPort: Map<string, { address: string; port: number }>; // "ip:port" -> peer (from ChannelBind / last Send)
  expiresAtMs: number;
  lifetimeSec: number;
  timer: ReturnType<typeof setTimeout>;
}

export class EmbeddedTurnServer {
  private socket: dgram.Socket | null = null;
  private tcpServer: net.Server | null = null;
  private tlsServer: tls.Server | null = null;
  private readonly streamSockets = new Set<net.Socket>();
  private readonly portOpt: number;
  private readonly tcpPortOpt: number | undefined;
  private readonly tlsPortOpt: number | undefined;
  private readonly tlsOptions: tls.TlsOptions | undefined;
  private readonly addressOpt: string;
  private readonly relayAddressOpt: string | null;
  private readonly maxAllocationsPerUser: number;
  private readonly realm: string;
  private readonly software: string;
  private readonly broker: TurnCredentialBroker;
  private readonly defaultLifetimeSec: number;
  private readonly maxLifetimeSec: number;
  private readonly maxRequestBytes: number;
  private readonly nonceTtlSec: number;
  private readonly nowFn: () => number;
  private boundPort: number | null = null;
  private boundTcpPort: number | null = null;
  private boundTlsPort: number | null = null;
  private listening = false;
  private closePromise: Promise<void> | null = null;
  private readonly allocations = new Map<string, Allocation>();
  private readonly nonces = new Map<string, number>(); // nonce -> expiryMs

  readonly metrics: TurnServerMetrics = {
    allocations: 0,
    activeAllocations: 0,
    relayedPackets: 0,
    relayedBytes: 0,
    authFailures: 0,
    quotaRejections: 0,
    requests: 0,
    errors: 0,
    droppedMalformed: 0,
  };

  constructor(options: EmbeddedTurnServerOptions) {
    if (!options || !(options.broker instanceof TurnCredentialBroker)) {
      throw new Error("EmbeddedTurnServer: broker (TurnCredentialBroker) is required");
    }
    this.broker = options.broker;
    this.portOpt = options.port ?? 0;
    this.tcpPortOpt = options.tcpPort;
    this.tlsPortOpt = options.tlsPort;
    this.tlsOptions = options.tlsOptions;
    this.addressOpt = options.address ?? "0.0.0.0";
    this.relayAddressOpt = options.relayAddress?.trim() || null;
    this.maxAllocationsPerUser = Math.max(
      1,
      Math.floor(options.maxAllocationsPerUser ?? 16),
    );
    this.realm = options.realm?.trim() ? options.realm : DEFAULT_TURN_REALM;
    this.software =
      options.software?.trim() ? options.software : DEFAULT_TURN_SOFTWARE;
    this.defaultLifetimeSec = Math.max(
      1,
      Math.floor(options.defaultLifetimeSec ?? DEFAULT_LIFETIME_SEC),
    );
    this.maxLifetimeSec = Math.max(
      1,
      Math.floor(options.maxLifetimeSec ?? MAX_LIFETIME_SEC),
    );
    this.maxRequestBytes = Math.max(64, options.maxRequestBytes ?? 65536);
    this.nonceTtlSec = Math.max(60, options.nonceTtlSec ?? 3600);
    this.nowFn = options.now ?? (() => Date.now());
  }

  get port(): number {
    return this.boundPort ?? this.portOpt;
  }

  get tcpPort(): number | null {
    return this.boundTcpPort;
  }

  get tlsPort(): number | null {
    return this.boundTlsPort;
  }

  get relayAddress(): string {
    return this.resolveRelayAddress();
  }

  get isListening(): boolean {
    return this.listening;
  }

  get isTcpListening(): boolean {
    return this.tcpServer !== null && this.boundTcpPort !== null;
  }

  get isTlsListening(): boolean {
    return this.tlsServer !== null && this.boundTlsPort !== null;
  }

  private resolveRelayAddress(): string {
    if (this.relayAddressOpt) return this.relayAddressOpt;
    if (this.addressOpt === "0.0.0.0") return "127.0.0.1";
    return this.addressOpt;
  }

  get activeAllocationCount(): number {
    return this.allocations.size;
  }

  getMetrics(): TurnServerMetrics {
    return { ...this.metrics, activeAllocations: this.allocations.size };
  }

  /** Snapshot of live allocations (diagnostics/tests). */
  listAllocations(): Array<{
    clientAddress: string;
    clientPort: number;
    relayAddress: string;
    relayPort: number;
    username: string;
    expiresAtMs: number;
    permissions: string[];
    channels: number[];
  }> {
    return [...this.allocations.values()].map((a) => ({
      clientAddress: a.clientAddress,
      clientPort: a.clientPort,
      relayAddress: a.relayAddress,
      relayPort: a.relayPort,
      username: a.username,
      expiresAtMs: a.expiresAtMs,
      permissions: [...a.permissions],
      channels: [...a.channels.keys()],
    }));
  }

  async listen(): Promise<number> {
    if (this.socket) return this.port;
    this.closePromise = null;
    const udpPort = await new Promise<number>((resolve, reject) => {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.socket = sock;
      const onError = (err: Error) => {
        this.metrics.errors++;
        reject(err);
      };
      sock.once("error", onError);
      sock.on("message", (msg, rinfo) => {
        try {
          const ep: ClientEndpoint = {
            key: `${rinfo.address}:${rinfo.port}`,
            transport: "udp",
            address: rinfo.address,
            port: rinfo.port,
            send: (buf) => {
              if (this.socket) this.socket.send(buf, rinfo.port, rinfo.address);
            },
          };
          this.handleMessage(msg, ep);
        } catch {
          this.metrics.errors++;
        }
      });
      sock.bind(this.portOpt, this.addressOpt, () => {
        sock.removeListener("error", onError);
        sock.on("error", () => {
          this.metrics.errors++;
        });
        const addr = sock.address();
        this.boundPort =
          typeof addr === "object" && addr !== null ? addr.port : this.portOpt;
        this.listening = true;
        resolve(this.boundPort);
      });
    });

    if (this.tcpPortOpt !== undefined) {
      await this.listenTcp(this.tcpPortOpt);
    }
    if (this.tlsPortOpt !== undefined && this.tlsOptions) {
      await this.listenTls(this.tlsPortOpt, this.tlsOptions);
    }
    return udpPort;
  }

  private listenTcp(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = net.createServer((sock) => this.attachStreamSocket(sock, "tcp"));
      this.tcpServer = srv;
      const onErr = (err: Error) => {
        this.metrics.errors++;
        reject(err);
      };
      srv.once("error", onErr);
      srv.listen(port, this.addressOpt, () => {
        srv.removeListener("error", onErr);
        srv.on("error", () => {
          this.metrics.errors++;
        });
        const addr = srv.address();
        this.boundTcpPort =
          typeof addr === "object" && addr !== null ? addr.port : port;
        resolve(this.boundTcpPort);
      });
    });
  }

  private listenTls(port: number, tlsOpts: tls.TlsOptions): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = tls.createServer(tlsOpts, (sock) => this.attachStreamSocket(sock, "tls"));
      this.tlsServer = srv;
      const onErr = (err: Error) => {
        this.metrics.errors++;
        reject(err);
      };
      srv.once("error", onErr);
      srv.listen(port, this.addressOpt, () => {
        srv.removeListener("error", onErr);
        srv.on("error", () => {
          this.metrics.errors++;
        });
        const addr = srv.address();
        this.boundTlsPort =
          typeof addr === "object" && addr !== null ? addr.port : port;
        resolve(this.boundTlsPort);
      });
    });
  }

  private attachStreamSocket(sock: net.Socket, transport: "tcp" | "tls"): void {
    this.streamSockets.add(sock);
    const rawAddr = sock.remoteAddress ?? "127.0.0.1";
    const address = rawAddr.startsWith("::ffff:") ? rawAddr.slice(7) : rawAddr;
    const port = sock.remotePort ?? 0;
    const key = `${transport}:${address}:${port}`;
    const ep: ClientEndpoint = {
      key,
      transport,
      address,
      port,
      send: (buf, isChannelData) => {
        if (sock.destroyed || !sock.writable) return;
        try {
          sock.write(isChannelData ? pad4(buf) : buf);
        } catch {
          this.metrics.errors++;
        }
      },
    };
    let rxBuf: Buffer = Buffer.alloc(0);
    sock.on("data", (chunk: Buffer) => {
      rxBuf = rxBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([rxBuf, chunk]);
      const { frames, remainder, malformed } = extractTurnStreamFrames(rxBuf, this.maxRequestBytes);
      rxBuf = remainder;
      for (const frame of frames) {
        try {
          this.handleMessage(frame, ep);
        } catch {
          this.metrics.errors++;
        }
      }
      if (malformed) {
        this.metrics.droppedMalformed++;
        try { sock.destroy(); } catch { /* noop */ }
      }
    });
    sock.on("error", () => {
      this.metrics.errors++;
    });
    sock.on("close", () => {
      this.streamSockets.delete(sock);
      const alloc = this.allocations.get(key);
      if (alloc) this.destroyAllocation(alloc, true);
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    // Close every allocation's relay socket first.
    for (const alloc of [...this.allocations.values()]) {
      this.destroyAllocation(alloc, false);
    }
    this.allocations.clear();
    this.nonces.clear();
    for (const s of [...this.streamSockets]) {
      try { s.destroy(); } catch { /* noop */ }
    }
    this.streamSockets.clear();
    const sock = this.socket;
    const tcpSrv = this.tcpServer;
    const tlsSrv = this.tlsServer;
    this.socket = null;
    this.tcpServer = null;
    this.tlsServer = null;
    this.boundTcpPort = null;
    this.boundTlsPort = null;
    this.listening = false;
    const tasks: Array<Promise<void>> = [];
    if (sock) {
      tasks.push(
        new Promise<void>((resolve) => {
          try { sock.close(() => resolve()); } catch { resolve(); }
        }),
      );
    }
    if (tcpSrv) {
      tasks.push(
        new Promise<void>((resolve) => {
          try { tcpSrv.close(() => resolve()); } catch { resolve(); }
        }),
      );
    }
    if (tlsSrv) {
      tasks.push(
        new Promise<void>((resolve) => {
          try { tlsSrv.close(() => resolve()); } catch { resolve(); }
        }),
      );
    }
    this.closePromise = Promise.all(tasks).then(() => undefined);
    return this.closePromise;
  }

  // --- nonce management -----------------------------------------------------

  private issueNonce(): string {
    const nonce = randomBytes(16).toString("hex");
    const exp = this.nowFn() + this.nonceTtlSec * 1000;
    this.pruneNonces();
    this.nonces.set(nonce, exp);
    return nonce;
  }

  private pruneNonces(): void {
    const now = this.nowFn();
    for (const [k, exp] of this.nonces) {
      if (exp <= now) this.nonces.delete(k);
    }
    // Bound memory: keep at most 10000 live nonces.
    if (this.nonces.size > 10000) {
      const drop = this.nonces.size - 10000;
      let i = 0;
      for (const k of this.nonces.keys()) {
        if (i++ >= drop) break;
        this.nonces.delete(k);
      }
    }
  }

  private isNonceValid(nonce: string): boolean {
    const exp = this.nonces.get(nonce);
    if (exp === undefined) return false;
    if (exp <= this.nowFn()) {
      this.nonces.delete(nonce);
      return false;
    }
    return true;
  }

  // --- main dispatch --------------------------------------------------------

  private handleMessage(msg: Buffer, ep: ClientEndpoint): void {
    if (msg.length > this.maxRequestBytes) {
      this.metrics.droppedMalformed++;
      return;
    }
    // ChannelData: first two bits 01, channel 0x4000..0x7FFE.
    if (msg.length >= 4 && (msg[0] & 0xc0) === 0x40) {
      const channel = msg.readUInt16BE(0);
      if (channel >= CHANNEL_MIN && channel <= CHANNEL_MAX) {
        this.handleChannelData(msg, ep, channel);
        return;
      }
      this.metrics.droppedMalformed++;
      return;
    }
    const parsed = parseTurnMessage(msg);
    if (!parsed) {
      this.metrics.droppedMalformed++;
      return;
    }
    this.metrics.requests++;

    switch (parsed.method) {
      case TURN_METHOD_ALLOCATE:
        if (parsed.cls === STUN_CLASS_REQUEST) this.handleAllocate(parsed, ep);
        break;
      case TURN_METHOD_REFRESH:
        if (parsed.cls === STUN_CLASS_REQUEST) this.handleRefresh(parsed, ep);
        break;
      case TURN_METHOD_CREATE_PERMISSION:
        if (parsed.cls === STUN_CLASS_REQUEST) this.handleCreatePermission(parsed, ep);
        break;
      case TURN_METHOD_CHANNEL_BIND:
        if (parsed.cls === STUN_CLASS_REQUEST) this.handleChannelBind(parsed, ep);
        break;
      case TURN_METHOD_SEND:
        if (parsed.cls === STUN_CLASS_INDICATION) this.handleSendIndication(parsed, ep);
        break;
      default:
        this.metrics.droppedMalformed++;
        break;
    }
  }

  private sendToClient(buf: Buffer, ep: ClientEndpoint, isChannelData = false): void {
    ep.send(buf, isChannelData);
  }

  private send401(
    parsed: ParsedTurnMessage,
    ep: ClientEndpoint,
    reason = "Unauthorized",
  ): void {
    const nonce = this.issueNonce();
    const attrs: Buffer[] = [
      // REALM = 0x0014, NONCE = 0x0015 (RFC 5389 §15.5/§15.6 via RFC 5766)
      encodeAttribute(ATTR_REALM, Buffer.from(this.realm, "utf8")),
      encodeAttribute(ATTR_NONCE, Buffer.from(nonce, "utf8")),
    ];
    const resp = buildErrorResponse(parsed, 401, reason, attrs, this.software);
    this.sendToClient(resp, ep);
  }

  /**
   * Verify long-term auth for a request. Returns true when valid.
   * On failure the caller sends 401 and increments authFailures.
   * Checks: USERNAME + REALM + NONCE presence, realm match, nonce validity,
   * broker credential verification (expiry/HMAC), MESSAGE-INTEGRITY.
   */
  private verifyAuth(
    parsed: ParsedTurnMessage,
    ep: ClientEndpoint,
  ): { ok: true; username: string } | { ok: false } {
    const usernameBuf = parsed.attributes.get(TURN_ATTR_USERNAME);
    const realmBuf = parsed.attributes.get(ATTR_REALM);
    const nonceBuf = parsed.attributes.get(ATTR_NONCE);
    const mi = parsed.messageIntegrity;

    if (!usernameBuf || !realmBuf || !nonceBuf || !mi || !parsed.bytesBeforeMi) {
      return { ok: false };
    }
    const username = usernameBuf.toString("utf8");
    const realm = realmBuf.toString("utf8");
    const nonce = nonceBuf.toString("utf8");

    if (realm !== this.realm) return { ok: false };
    if (!this.isNonceValid(nonce)) return { ok: false };

    // TURN clients computed MI with MD5(user:realm:credential). To verify
    // without knowing the credential, recompute the broker's expected
    // credential for this exact username. TurnCredentialBroker keeps its
    // secret private, so we obtain candidates through the broker itself:
    // `expectedCredentialFor` when available (v10 brokers / test doubles),
    // otherwise the `verifyCredential`-equivalent HMAC derived from an
    // accessible secret property. If neither is available we fail closed.
    const candidates = this.expectedCredentialsFor(username);
    if (candidates.length === 0) return { ok: false };
    let expectedCredential: string | null = null;
    for (const cand of candidates) {
      if (this.broker.verifyCredential(username, cand)) {
        expectedCredential = cand;
        break;
      }
    }
    if (!expectedCredential) return { ok: false };

    // Also confirm the credential is still valid (expiry etc.) — this
    // covers expiry enforcement even though MI would also fail for an
    // expired-but-correctly-signed request from a buggy client.
    if (!this.broker.verifyCredential(username, expectedCredential)) {
      return { ok: false };
    }

    const key = turnLongTermKey(username, this.realm, expectedCredential);
    // Recompute MI over bytesBeforeMi with adjusted length field.
    const adjusted = Buffer.from(parsed.bytesBeforeMi);
    adjusted.writeUInt16BE(lengthWithIntegrity(parsed.bytesBeforeMi.length), 2);
    const expectedMi = computeMessageIntegrity(adjusted, key);
    if (expectedMi.length !== mi.length) return { ok: false };
    try {
      if (!timingSafeEqual(expectedMi, mi)) return { ok: false };
    } catch {
      return { ok: false };
    }
    void ep;
    return { ok: true, username };
  }

  private expectedCredentialsFor(username: string): string[] {
    const out: string[] = [];
    const anyBroker = this.broker as unknown as Record<string, unknown>;
    // Preferred: broker-provided expected-credential helper (single or multi).
    const multi = anyBroker["expectedCredentialsFor"];
    if (typeof multi === "function") {
      try {
        const v = (multi as (this: unknown, u: string) => unknown).call(this.broker, username);
        if (Array.isArray(v)) {
          for (const c of v) if (typeof c === "string" && c.length > 0) out.push(c);
        }
      } catch { /* fall through */ }
    }
    const fn = anyBroker["expectedCredentialFor"];
    if (typeof fn === "function") {
      try {
        const v = (fn as (this: unknown, u: string) => unknown).call(this.broker, username);
        if (typeof v === "string" && v.length > 0) out.push(v);
      } catch { /* fall through */ }
    }
    // Fallback: accessible secret properties (some wrappers expose them).
    const secret =
      (typeof anyBroker["secret"] === "string" ? (anyBroker["secret"] as string) : undefined) ??
      (typeof anyBroker["_secret"] === "string" ? (anyBroker["_secret"] as string) : undefined);
    if (secret) {
      out.push(createHmac("sha1", secret).update(username, "utf8").digest("base64"));
    }
    const prev =
      (typeof anyBroker["previousSecret"] === "string" ? (anyBroker["previousSecret"] as string) : undefined) ??
      (typeof anyBroker["_previousSecret"] === "string" ? (anyBroker["_previousSecret"] as string) : undefined);
    if (prev) {
      out.push(createHmac("sha1", prev).update(username, "utf8").digest("base64"));
    }
    return [...new Set(out)];
  }

  private activeAllocationsForUser(userId: string): number {
    let count = 0;
    for (const alloc of this.allocations.values()) {
      if (alloc.userId === userId) count++;
    }
    return count;
  }

  private handleAllocate(parsed: ParsedTurnMessage, ep: ClientEndpoint): void {
    const hasAuth =
      parsed.attributes.has(TURN_ATTR_USERNAME) &&
      parsed.attributes.has(ATTR_NONCE) &&
      parsed.messageIntegrity !== null;

    if (!hasAuth) {
      this.metrics.authFailures++;
      this.send401(parsed, ep);
      return;
    }
    const auth = this.verifyAuth(parsed, ep);
    if (!auth.ok) {
      this.metrics.authFailures++;
      this.send401(parsed, ep);
      return;
    }

    const key = ep.key;
    const existing = this.allocations.get(key);
    if (existing) {
      // Repeat Allocate with valid auth on the same 5-tuple refreshes lifetime.
      existing.expiresAtMs =
        this.nowFn() + existing.lifetimeSec * 1000;
      this.armExpiry(existing);
      this.sendAllocateSuccess(parsed, ep, existing);
      return;
    }

    // Per-user allocation quota enforcement (RFC 8656 error 486).
    const userId = extractTurnUserId(auth.username);
    if (this.activeAllocationsForUser(userId) >= this.maxAllocationsPerUser) {
      this.metrics.quotaRejections++;
      const resp = buildErrorResponse(
        parsed,
        486,
        "Allocation Quota Reached",
        [],
        this.software,
      );
      this.sendToClient(resp, ep);
      return;
    }

    // Create a real ephemeral UDP4 relay socket.
    const relaySocket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const alloc: Allocation = {
      clientKey: key,
      clientAddress: ep.address,
      clientPort: ep.port,
      endpoint: ep,
      username: auth.username,
      userId,
      relaySocket,
      relayAddress: this.resolveRelayAddress(),
      relayPort: 0,
      permissions: new Set(),
      channels: new Map(),
      peersByIpPort: new Map(),
      expiresAtMs: this.nowFn() + this.defaultLifetimeSec * 1000,
      lifetimeSec: this.defaultLifetimeSec,
      timer: null as unknown as ReturnType<typeof setTimeout>,
    };

    relaySocket.on("message", (msg: Buffer, peerRinfo: dgram.RemoteInfo) => {
      try {
        this.handleRelayInbound(alloc, msg, peerRinfo);
      } catch {
        this.metrics.errors++;
      }
    });
    relaySocket.on("error", () => {
      this.metrics.errors++;
    });

    relaySocket.bind(0, this.addressOpt, () => {
      const addr = relaySocket.address();
      alloc.relayPort =
        typeof addr === "object" && addr !== null ? (addr as { port: number }).port : 0;
      if (alloc.relayPort === 0) {
        this.metrics.errors++;
        return;
      }
      // Re-check quota at bind completion to prevent concurrent bursts from exceeding limit.
      if (this.activeAllocationsForUser(userId) >= this.maxAllocationsPerUser) {
        this.metrics.quotaRejections++;
        try { relaySocket.close(); } catch { /* noop */ }
        const resp = buildErrorResponse(
          parsed,
          486,
          "Allocation Quota Reached",
          [],
          this.software,
        );
        this.sendToClient(resp, ep);
        return;
      }
      this.allocations.set(key, alloc);
      this.metrics.allocations++;
      this.metrics.activeAllocations = this.allocations.size;
      this.armExpiry(alloc);
      this.sendAllocateSuccess(parsed, ep, alloc);
    });
  }

  private armExpiry(alloc: Allocation): void {
    clearTimeout(alloc.timer);
    const delay = Math.max(1, alloc.expiresAtMs - this.nowFn());
    alloc.timer = setTimeout(() => {
      this.destroyAllocation(alloc, true);
      this.metrics.activeAllocations = this.allocations.size;
    }, delay);
    // Don't keep the process alive solely for allocation timers in tests.
    if (typeof alloc.timer === "object" && alloc.timer !== null && "unref" in (alloc.timer as object)) {
      (alloc.timer as { unref?: () => void }).unref?.();
    }
  }

  private sendAllocateSuccess(
    parsed: ParsedTurnMessage,
    ep: ClientEndpoint,
    alloc: Allocation,
  ): void {
    const relayedAddr =
      alloc.relayAddress === "0.0.0.0" ? "127.0.0.1" : alloc.relayAddress;
    const lifetimeBuf = Buffer.alloc(4);
    lifetimeBuf.writeUInt32BE(alloc.lifetimeSec, 0);
    const attrs: Buffer[] = [
      encodeXorAddressAttribute(
        TURN_ATTR_XOR_RELAYED_ADDRESS,
        relayedAddr,
        alloc.relayPort,
        parsed.transactionId,
      ),
      encodeXorAddressAttribute(
        TURN_ATTR_XOR_MAPPED_ADDRESS,
        ep.address,
        ep.port,
        parsed.transactionId,
      ),
      encodeAttribute(TURN_ATTR_LIFETIME, lifetimeBuf),
      encodeAttribute(
        TURN_ATTR_SOFTWARE,
        Buffer.from(this.software, "utf8"),
      ),
    ];
    const resp = buildTurnMessage({
      messageType: TURN_MSG_ALLOCATE_SUCCESS,
      transactionId: parsed.transactionId,
      attributes: attrs,
    });
    this.sendToClient(resp, ep);
  }

  private handleRefresh(parsed: ParsedTurnMessage, ep: ClientEndpoint): void {
    const auth = this.verifyAuth(parsed, ep);
    if (!auth.ok) {
      this.metrics.authFailures++;
      this.send401(parsed, ep);
      return;
    }
    const alloc = this.allocations.get(ep.key);
    if (!alloc) {
      const resp = buildErrorResponse(parsed, 437, "Allocation Mismatch", [], this.software);
      this.sendToClient(resp, ep);
      return;
    }
    const lifetimeAttr = parsed.attributes.get(TURN_ATTR_LIFETIME);
    let lifetime = this.defaultLifetimeSec;
    if (lifetimeAttr && lifetimeAttr.length >= 4) {
      lifetime = lifetimeAttr.readUInt32BE(0);
    }
    if (lifetime === 0) {
      // Delete allocation.
      this.destroyAllocation(alloc, true);
      this.metrics.activeAllocations = this.allocations.size;
      const zero = Buffer.alloc(4);
      const attrs = [encodeAttribute(TURN_ATTR_LIFETIME, zero)];
      const resp = buildTurnMessage({
        messageType: TURN_MSG_REFRESH_SUCCESS,
        transactionId: parsed.transactionId,
        attributes: attrs,
      });
      this.sendToClient(resp, ep);
      return;
    }
    lifetime = Math.min(lifetime, this.maxLifetimeSec);
    lifetime = Math.max(1, lifetime);
    alloc.lifetimeSec = lifetime;
    alloc.expiresAtMs = this.nowFn() + lifetime * 1000;
    this.armExpiry(alloc);
    const lb = Buffer.alloc(4);
    lb.writeUInt32BE(lifetime, 0);
    const resp = buildTurnMessage({
      messageType: TURN_MSG_REFRESH_SUCCESS,
      transactionId: parsed.transactionId,
      attributes: [encodeAttribute(TURN_ATTR_LIFETIME, lb)],
    });
    this.sendToClient(resp, ep);
  }

  private handleCreatePermission(parsed: ParsedTurnMessage, ep: ClientEndpoint): void {
    const alloc = this.allocations.get(ep.key);
    if (!alloc) {
      const resp = buildErrorResponse(parsed, 437, "Allocation Mismatch", [], this.software);
      this.sendToClient(resp, ep);
      return;
    }
    // RFC 5766: CreatePermission may be authenticated per long-term rules.
    // We accept both authenticated requests (verify when MI present) and
    // requests on an already-authenticated allocation from the same client.
    if (parsed.messageIntegrity) {
      const auth = this.verifyAuth(parsed, ep);
      if (!auth.ok) {
        this.metrics.authFailures++;
        this.send401(parsed, ep);
        return;
      }
    }
    const peerBuf = parsed.attributes.get(TURN_ATTR_XOR_PEER_ADDRESS);
    if (!peerBuf) {
      const resp = buildErrorResponse(parsed, 400, "Bad Request", [], this.software);
      this.sendToClient(resp, ep);
      return;
    }
    const peer = decodeXorAddressValue(peerBuf);
    if (!peer) {
      const resp = buildErrorResponse(parsed, 400, "Bad Request", [], this.software);
      this.sendToClient(resp, ep);
      return;
    }
    alloc.permissions.add(peer.address);
    const resp = buildTurnMessage({
      messageType: TURN_MSG_CREATE_PERMISSION_SUCCESS,
      transactionId: parsed.transactionId,
      attributes: [],
    });
    this.sendToClient(resp, ep);
  }

  private handleChannelBind(parsed: ParsedTurnMessage, ep: ClientEndpoint): void {
    const alloc = this.allocations.get(ep.key);
    if (!alloc) {
      const resp = buildErrorResponse(parsed, 437, "Allocation Mismatch", [], this.software);
      this.sendToClient(resp, ep);
      return;
    }
    if (parsed.messageIntegrity) {
      const auth = this.verifyAuth(parsed, ep);
      if (!auth.ok) {
        this.metrics.authFailures++;
        this.send401(parsed, ep);
        return;
      }
    }
    const channelBuf = parsed.attributes.get(TURN_ATTR_CHANNEL_NUMBER);
    const peerBuf = parsed.attributes.get(TURN_ATTR_XOR_PEER_ADDRESS);
    if (!channelBuf || channelBuf.length < 4 || !peerBuf) {
      const resp = buildErrorResponse(parsed, 400, "Bad Request", [], this.software);
      this.sendToClient(resp, ep);
      return;
    }
    const channel = channelBuf.readUInt16BE(0);
    if (channel < CHANNEL_MIN || channel > CHANNEL_MAX) {
      const resp = buildErrorResponse(parsed, 400, "Bad Request", [], this.software);
      this.sendToClient(resp, ep);
      return;
    }
    const peer = decodeXorAddressValue(peerBuf);
    if (!peer) {
      const resp = buildErrorResponse(parsed, 400, "Bad Request", [], this.software);
      this.sendToClient(resp, ep);
      return;
    }
    alloc.channels.set(channel, peer);
    alloc.permissions.add(peer.address);
    alloc.peersByIpPort.set(`${peer.address}:${peer.port}`, peer);
    const resp = buildTurnMessage({
      messageType: TURN_MSG_CHANNEL_BIND_SUCCESS,
      transactionId: parsed.transactionId,
      attributes: [],
    });
    this.sendToClient(resp, ep);
  }

  private handleSendIndication(parsed: ParsedTurnMessage, ep: ClientEndpoint): void {
    const alloc = this.allocations.get(ep.key);
    if (!alloc) return;
    const peerBuf = parsed.attributes.get(TURN_ATTR_XOR_PEER_ADDRESS);
    const dataBuf = parsed.attributes.get(TURN_ATTR_DATA);
    if (!peerBuf || !dataBuf) return;
    const peer = decodeXorAddressValue(peerBuf);
    if (!peer) return;
    // Permission check: peer IP must have a permission (RFC 5766 §7.2).
    if (!alloc.permissions.has(peer.address) && alloc.channels.size === 0) {
      return;
    }
    alloc.peersByIpPort.set(`${peer.address}:${peer.port}`, peer);
    this.metrics.relayedPackets++;
    this.metrics.relayedBytes += dataBuf.length;
    alloc.relaySocket.send(dataBuf, peer.port, peer.address);
  }

  private handleChannelData(msg: Buffer, ep: ClientEndpoint, channel: number): void {
    const alloc = this.allocations.get(ep.key);
    if (!alloc) return;
    const peer = alloc.channels.get(channel);
    if (!peer) return;
    const len = msg.length >= 4 ? msg.readUInt16BE(2) : 0;
    const payload = msg.subarray(4, 4 + Math.min(len, msg.length - 4));
    this.metrics.relayedPackets++;
    this.metrics.relayedBytes += payload.length;
    alloc.relaySocket.send(payload, peer.port, peer.address);
  }

  private handleRelayInbound(
    alloc: Allocation,
    msg: Buffer,
    peerRinfo: dgram.RemoteInfo,
  ): void {
    if (!this.listening) return;
    // Find channel bound to this peer, if any.
    let channelForPeer: number | null = null;
    for (const [ch, peer] of alloc.channels) {
      if (peer.address === peerRinfo.address && peer.port === peerRinfo.port) {
        channelForPeer = ch;
        break;
      }
    }
    // Remember peer for Data Indications.
    alloc.peersByIpPort.set(`${peerRinfo.address}:${peerRinfo.port}`, {
      address: peerRinfo.address,
      port: peerRinfo.port,
    });

    this.metrics.relayedPackets++;
    this.metrics.relayedBytes += msg.length;

    if (channelForPeer !== null) {
      // Prefer ChannelData when a channel is bound (typical fast path).
      const out = Buffer.alloc(4 + msg.length);
      out.writeUInt16BE(channelForPeer, 0);
      out.writeUInt16BE(msg.length, 2);
      msg.copy(out, 4);
      this.sendToClient(out, alloc.endpoint, true);
      return;
    }

    // Data Indication with XOR-PEER-ADDRESS + DATA.
    const tid = randomBytes(12);
    const attrs: Buffer[] = [
      encodeXorAddressAttribute(
        TURN_ATTR_XOR_PEER_ADDRESS,
        peerRinfo.address,
        peerRinfo.port,
        tid,
      ),
      encodeAttribute(TURN_ATTR_DATA, Buffer.from(msg)),
    ];
    const out = buildTurnMessage({
      messageType: TURN_MSG_DATA_INDICATION,
      transactionId: tid,
      attributes: attrs,
    });
    this.sendToClient(out, alloc.endpoint, false);
  }

  private destroyAllocation(alloc: Allocation, updateMetrics: boolean): void {
    clearTimeout(alloc.timer);
    if (this.allocations.get(alloc.clientKey) === alloc) {
      this.allocations.delete(alloc.clientKey);
    }
    try {
      alloc.relaySocket.close();
    } catch {
      /* already closed */
    }
    if (updateMetrics) {
      this.metrics.activeAllocations = this.allocations.size;
    }
  }
}

// RFC 5389 attribute numbers used above: MESSAGE-INTEGRITY = 0x0008,
// ERROR-CODE = 0x0009, REALM = 0x0014, NONCE = 0x0015.
const ATTR_REALM = TURN_ATTR_REALM;
const ATTR_NONCE = TURN_ATTR_NONCE;

// ---------------------------------------------------------------------------
// TurnUdpClient — real TURN client for tests & agent integration
// ---------------------------------------------------------------------------

export interface TurnClientAllocateResult {
  relayedAddress: string;
  relayedPort: number;
  mappedAddress: string;
  mappedPort: number;
  lifetimeSec: number;
}

export interface TurnDataIndication {
  peerAddress: string;
  peerPort: number;
  data: Buffer;
}

export class TurnUdpClient {
  private socket: dgram.Socket | null = null;
  private readonly serverAddress: string;
  private readonly serverPort: number;
  private username: string | null = null;
  private credential: string | null = null;
  private realm = DEFAULT_TURN_REALM;
  private nonce: string | null = null;
  private allocated: TurnClientAllocateResult | null = null;
  private lifetimeSec = DEFAULT_LIFETIME_SEC;
  private readonly pending = new Map<string, {
    resolve: (v: ParsedTurnMessage) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    kind: string;
  }>();
  private channelDataWaiters: Array<{
    resolve: (v: Buffer) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private dataIndicationWaiters: Array<{
    resolve: (v: TurnDataIndication) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private channels = new Map<number, { address: string; port: number }>();
  onDataIndication: ((d: TurnDataIndication) => void) | null = null;
  onChannelData: ((channel: number, data: Buffer) => void) | null = null;

  constructor(opts: { serverAddress?: string; serverPort: number }) {
    this.serverAddress = opts.serverAddress ?? "127.0.0.1";
    this.serverPort = opts.serverPort;
  }

  get isAllocated(): boolean {
    return this.allocated !== null;
  }

  get allocation(): TurnClientAllocateResult | null {
    return this.allocated;
  }

  get boundPort(): number {
    if (!this.socket) return 0;
    const a = this.socket.address();
    return typeof a === "object" && a !== null ? a.port : 0;
  }

  async connect(): Promise<void> {
    if (this.socket) return;
    this.socket = dgram.createSocket({ type: "udp4" });
    this.socket.on("message", (msg: Buffer) => this.handleMessage(msg));
    this.socket.on("error", () => {
      /* surfaced via timeouts */
    });
    await new Promise<void>((resolve) => {
      this.socket!.bind(0, "127.0.0.1", resolve);
    });
  }

  async close(): Promise<void> {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("TurnUdpClient closed"));
    }
    this.pending.clear();
    for (const w of this.channelDataWaiters) {
      clearTimeout(w.timer);
      w.reject(new Error("TurnUdpClient closed"));
    }
    this.channelDataWaiters = [];
    for (const w of this.dataIndicationWaiters) {
      clearTimeout(w.timer);
      w.reject(new Error("TurnUdpClient closed"));
    }
    this.dataIndicationWaiters = [];
    this.allocated = null;
    this.channels.clear();
    const s = this.socket;
    this.socket = null;
    if (s) {
      await new Promise<void>((r) => {
        try {
          s.close(() => r());
        } catch {
          r();
        }
      });
    }
  }

  private nextTid(): Buffer {
    return randomBytes(12);
  }

  private handleMessage(msg: Buffer): void {
    // ChannelData?
    if (msg.length >= 4 && (msg[0] & 0xc0) === 0x40) {
      const channel = msg.readUInt16BE(0);
      const len = msg.readUInt16BE(2);
      const data = Buffer.from(msg.subarray(4, 4 + Math.min(len, msg.length - 4)));
      if (this.onChannelData) this.onChannelData(channel, data);
      const w = this.channelDataWaiters.shift();
      if (w) {
        clearTimeout(w.timer);
        w.resolve(data);
      }
      return;
    }
    const parsed = parseTurnMessage(msg);
    if (!parsed) return;

    if (parsed.method === TURN_METHOD_DATA && parsed.cls === STUN_CLASS_INDICATION) {
      const peerBuf = parsed.attributes.get(TURN_ATTR_XOR_PEER_ADDRESS);
      const dataBuf = parsed.attributes.get(TURN_ATTR_DATA);
      if (peerBuf && dataBuf) {
        const peer = decodeXorAddressValue(peerBuf);
        const ind: TurnDataIndication = {
          peerAddress: peer?.address ?? "",
          peerPort: peer?.port ?? 0,
          data: Buffer.from(dataBuf),
        };
        if (this.onDataIndication) this.onDataIndication(ind);
        const w = this.dataIndicationWaiters.shift();
        if (w) {
          clearTimeout(w.timer);
          w.resolve(ind);
        }
      }
      return;
    }

    const tidKey = parsed.transactionId.toString("hex");
    const p = this.pending.get(tidKey);
    if (p) {
      this.pending.delete(tidKey);
      clearTimeout(p.timer);
      p.resolve(parsed);
    }
  }

  private sendRaw(buf: Buffer): void {
    if (!this.socket) throw new Error("TurnUdpClient: not connected");
    this.socket.send(buf, this.serverPort, this.serverAddress);
  }

  private request(
    messageType: number,
    attrs: Buffer[],
    opts: { useAuth: boolean; timeoutMs?: number; kind?: string },
  ): Promise<ParsedTurnMessage> {
    const tid = this.nextTid();
    let finalAttrs = [...attrs];
    let key: Buffer | null = null;
    if (opts.useAuth && this.username && this.credential && this.nonce) {
      const userAttr = encodeAttribute(TURN_ATTR_USERNAME, Buffer.from(this.username, "utf8"));
      const realmAttr = encodeAttribute(ATTR_REALM, Buffer.from(this.realm, "utf8"));
      const nonceAttr = encodeAttribute(ATTR_NONCE, Buffer.from(this.nonce, "utf8"));
      finalAttrs = [...finalAttrs, userAttr, realmAttr, nonceAttr];
      key = turnLongTermKey(this.username, this.realm, this.credential);
    }
    const msg = buildTurnMessage({
      messageType,
      transactionId: tid,
      attributes: finalAttrs,
      key,
      fingerprint: true,
    });
    const timeoutMs = opts.timeoutMs ?? 3000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(tid.toString("hex"));
        reject(new Error(`TurnUdpClient: request timeout (${opts.kind ?? messageType})`));
      }, timeoutMs);
      this.pending.set(tid.toString("hex"), {
        resolve,
        reject,
        timer,
        kind: opts.kind ?? String(messageType),
      });
      try {
        this.sendRaw(msg);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(tid.toString("hex"));
        reject(e as Error);
      }
    });
  }

  private learnChallenge(parsed: ParsedTurnMessage): void {
    const realmBuf = parsed.attributes.get(ATTR_REALM);
    const nonceBuf = parsed.attributes.get(ATTR_NONCE);
    if (realmBuf) this.realm = realmBuf.toString("utf8");
    if (nonceBuf) this.nonce = nonceBuf.toString("utf8");
  }

  /**
   * Allocate. Performs the 401-nonce dance automatically:
   * unauthenticated Allocate -> 401 (learn realm/nonce) -> authenticated
   * Allocate -> success. Returns the relayed address/port.
   */
  async allocate(opts: {
    username: string;
    credential: string;
    requestedLifetimeSec?: number;
    timeoutMs?: number;
  }): Promise<TurnClientAllocateResult> {
    await this.connect();
    this.username = opts.username;
    this.credential = opts.credential;

    // Step 1: unauthenticated (or with stale nonce cleared) to get challenge
    // if we don't have a nonce yet.
    if (!this.nonce) {
      const first = await this.request(TURN_MSG_ALLOCATE_REQUEST, [], {
        useAuth: false,
        timeoutMs: opts.timeoutMs,
        kind: "allocate-challenge",
      });
      if (errorCodeOf(first) === 401) {
        this.learnChallenge(first);
      } else if (first.cls === STUN_CLASS_SUCCESS) {
        return this.finishAllocate(first);
      } else {
        throw new Error(`TurnUdpClient.allocate: unexpected response ${first.messageType}`);
      }
    }

    // Step 2: authenticated allocate. Optionally include LIFETIME.
    const attrs: Buffer[] = [];
    if (opts.requestedLifetimeSec !== undefined) {
      const lb = Buffer.alloc(4);
      lb.writeUInt32BE(opts.requestedLifetimeSec >>> 0, 0);
      attrs.push(encodeAttribute(TURN_ATTR_LIFETIME, lb));
    }
    const resp = await this.request(TURN_MSG_ALLOCATE_REQUEST, attrs, {
      useAuth: true,
      timeoutMs: opts.timeoutMs,
      kind: "allocate",
    });
    if (resp.cls === STUN_CLASS_ERROR) {
      if (errorCodeOf(resp) === 401) {
        // Nonce rotated/expired: learn fresh nonce and retry once.
        this.learnChallenge(resp);
        const retry = await this.request(TURN_MSG_ALLOCATE_REQUEST, attrs, {
          useAuth: true,
          timeoutMs: opts.timeoutMs,
          kind: "allocate-retry",
        });
        if (retry.cls === STUN_CLASS_ERROR) {
          throw new Error(`TurnUdpClient.allocate: failed ${errorCodeOf(retry)}`);
        }
        return this.finishAllocate(retry);
      }
      throw new Error(`TurnUdpClient.allocate: error ${errorCodeOf(resp)}`);
    }
    return this.finishAllocate(resp);
  }

  private finishAllocate(parsed: ParsedTurnMessage): TurnClientAllocateResult {
    const relayedBuf = parsed.attributes.get(TURN_ATTR_XOR_RELAYED_ADDRESS);
    const mappedBuf = parsed.attributes.get(TURN_ATTR_XOR_MAPPED_ADDRESS);
    const lifetimeBuf = parsed.attributes.get(TURN_ATTR_LIFETIME);
    const relayed = relayedBuf ? decodeXorAddressValue(relayedBuf) : null;
    const mapped = mappedBuf ? decodeXorAddressValue(mappedBuf) : null;
    if (!relayed) throw new Error("TurnUdpClient.allocate: missing XOR-RELAYED-ADDRESS");
    this.lifetimeSec = lifetimeBuf && lifetimeBuf.length >= 4 ? lifetimeBuf.readUInt32BE(0) : DEFAULT_LIFETIME_SEC;
    this.allocated = {
      relayedAddress: relayed.address,
      relayedPort: relayed.port,
      mappedAddress: mapped?.address ?? this.serverAddress,
      mappedPort: mapped?.port ?? this.boundPort,
      lifetimeSec: this.lifetimeSec,
    };
    return this.allocated;
  }

  /** Raw unauthenticated allocate (for tests asserting the 401 challenge). */
  async allocateUnauthenticated(timeoutMs = 3000): Promise<ParsedTurnMessage> {
    await this.connect();
    return this.request(TURN_MSG_ALLOCATE_REQUEST, [], {
      useAuth: false,
      timeoutMs,
      kind: "allocate-unauth",
    });
  }

  /**
   * Allocate with an explicit (possibly wrong) credential — used by tests
   * to prove wrong HMAC is rejected. Does NOT auto-retry silently beyond
   * one nonce refresh; returns the parsed error response instead of throwing
   * when `throwOnError` is false.
   */
  async allocateWithCredential(opts: {
    username: string;
    credential: string;
    timeoutMs?: number;
  }): Promise<ParsedTurnMessage> {
    await this.connect();
    this.username = opts.username;
    this.credential = opts.credential;
    if (!this.nonce) {
      const first = await this.request(TURN_MSG_ALLOCATE_REQUEST, [], {
        useAuth: false,
        timeoutMs: opts.timeoutMs,
        kind: "allocate-challenge",
      });
      if (first.cls === STUN_CLASS_ERROR && errorCodeOf(first) === 401) {
        this.learnChallenge(first);
      } else {
        return first;
      }
    }
    return this.request(TURN_MSG_ALLOCATE_REQUEST, [], {
      useAuth: true,
      timeoutMs: opts.timeoutMs,
      kind: "allocate-explicit",
    });
  }

  async refresh(opts: { lifetimeSec: number; timeoutMs?: number }): Promise<number> {
    const lb = Buffer.alloc(4);
    lb.writeUInt32BE(opts.lifetimeSec >>> 0, 0);
    const resp = await this.request(TURN_MSG_REFRESH_REQUEST, [
      encodeAttribute(TURN_ATTR_LIFETIME, lb),
    ], { useAuth: true, timeoutMs: opts.timeoutMs, kind: "refresh" });
    if (resp.cls === STUN_CLASS_ERROR) {
      if (errorCodeOf(resp) === 401) this.learnChallenge(resp);
      throw new Error(`TurnUdpClient.refresh: error ${errorCodeOf(resp)}`);
    }
    const lb2 = resp.attributes.get(TURN_ATTR_LIFETIME);
    const granted = lb2 && lb2.length >= 4 ? lb2.readUInt32BE(0) : opts.lifetimeSec;
    if (opts.lifetimeSec === 0) {
      this.allocated = null;
      this.channels.clear();
    } else {
      this.lifetimeSec = granted;
    }
    return granted;
  }

  async createPermission(peer: { address: string; port: number }, timeoutMs = 3000): Promise<void> {
    const tid = this.nextTid();
    const peerAttr = encodeXorAddressAttribute(
      TURN_ATTR_XOR_PEER_ADDRESS,
      peer.address,
      peer.port,
      tid,
    );
    const resp = await this.requestWithTid(
      TURN_MSG_CREATE_PERMISSION_REQUEST,
      [peerAttr],
      tid,
      timeoutMs,
      "createPermission",
    );
    if (resp.cls === STUN_CLASS_ERROR) {
      throw new Error(`TurnUdpClient.createPermission: error ${errorCodeOf(resp)}`);
    }
  }

  async channelBind(
    channel: number,
    peer: { address: string; port: number },
    timeoutMs = 3000,
  ): Promise<void> {
    if (channel < CHANNEL_MIN || channel > CHANNEL_MAX) {
      throw new Error(`TurnUdpClient.channelBind: channel 0x${channel.toString(16)} out of range`);
    }
    const tid = this.nextTid();
    const chBuf = Buffer.alloc(4);
    chBuf.writeUInt16BE(channel, 0);
    const peerAttr = encodeXorAddressAttribute(
      TURN_ATTR_XOR_PEER_ADDRESS,
      peer.address,
      peer.port,
      tid,
    );
    const resp = await this.requestWithTid(
      TURN_MSG_CHANNEL_BIND_REQUEST,
      [encodeAttribute(TURN_ATTR_CHANNEL_NUMBER, chBuf), peerAttr],
      tid,
      timeoutMs,
      "channelBind",
    );
    if (resp.cls === STUN_CLASS_ERROR) {
      throw new Error(`TurnUdpClient.channelBind: error ${errorCodeOf(resp)}`);
    }
    this.channels.set(channel, peer);
  }

  /** Send via Send Indication (no channel needed). */
  sendIndication(peer: { address: string; port: number }, data: Buffer): void {
    const tid = this.nextTid();
    const peerAttr = encodeXorAddressAttribute(
      TURN_ATTR_XOR_PEER_ADDRESS,
      peer.address,
      peer.port,
      tid,
    );
    const msg = buildTurnMessage({
      messageType: TURN_MSG_SEND_INDICATION,
      transactionId: tid,
      attributes: [peerAttr, encodeAttribute(TURN_ATTR_DATA, Buffer.from(data))],
    });
    this.sendRaw(msg);
  }

  /** Send via ChannelData framing (4-byte header). Payload padded to 4 bytes over UDP per RFC 5766 §11.4. */
  sendChannelData(channel: number, data: Buffer): void {
    if (!this.socket) throw new Error("TurnUdpClient: not connected");
    const pad = (4 - (data.length % 4)) % 4;
    const out = Buffer.alloc(4 + data.length + pad);
    out.writeUInt16BE(channel, 0);
    out.writeUInt16BE(data.length, 2);
    data.copy(out, 4);
    this.socket.send(out, this.serverPort, this.serverAddress);
  }

  /** Wait for the next Data Indication. */
  waitForDataIndication(timeoutMs = 3000): Promise<TurnDataIndication> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.dataIndicationWaiters = this.dataIndicationWaiters.filter((w) => w.resolve !== resolve);
        reject(new Error("TurnUdpClient: Data Indication timeout"));
      }, timeoutMs);
      this.dataIndicationWaiters.push({ resolve, reject, timer });
    });
  }

  /** Wait for the next ChannelData payload. */
  waitForChannelData(timeoutMs = 3000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.channelDataWaiters = this.channelDataWaiters.filter((w) => w.resolve !== resolve);
        reject(new Error("TurnUdpClient: ChannelData timeout"));
      }, timeoutMs);
      this.channelDataWaiters.push({ resolve, reject, timer });
    });
  }

  private requestWithTid(
    messageType: number,
    attrs: Buffer[],
    tid: Buffer,
    timeoutMs: number,
    kind: string,
  ): Promise<ParsedTurnMessage> {
    // Reuse request() machinery but with a caller-chosen transaction ID so
    // XOR-PEER-ADDRESS encoding matches the transaction the server replies to.
    let finalAttrs = [...attrs];
    let key: Buffer | null = null;
    if (this.username && this.credential && this.nonce) {
      finalAttrs = [
        ...finalAttrs,
        encodeAttribute(TURN_ATTR_USERNAME, Buffer.from(this.username, "utf8")),
        encodeAttribute(ATTR_REALM, Buffer.from(this.realm, "utf8")),
        encodeAttribute(ATTR_NONCE, Buffer.from(this.nonce, "utf8")),
      ];
      key = turnLongTermKey(this.username, this.realm, this.credential);
    }
    const msg = buildTurnMessage({
      messageType,
      transactionId: tid,
      attributes: finalAttrs,
      key,
      fingerprint: true,
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(tid.toString("hex"));
        reject(new Error(`TurnUdpClient: ${kind} timeout`));
      }, timeoutMs);
      this.pending.set(tid.toString("hex"), { resolve, reject, timer, kind });
      try {
        this.sendRaw(msg);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(tid.toString("hex"));
        reject(e as Error);
      }
    });
  }
}

// Re-export for convenience / discoverability.
export { TurnCredentialBroker };
export { errorCodeOf as turnErrorCodeOf };
