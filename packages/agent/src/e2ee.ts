/**
 * E2EE module (agent side): ECDH P-256 (SPKI base64) + AES-256-GCM frame wrap,
 * HKDF-SHA256 epoch key rotation with 1-epoch grace window, and SAS fingerprint.
 *
 * Interoperates byte-for-byte with browser Web Crypto API (`apps/controller/decoder.js`):
 *   - Public keys exchanged as base64-encoded SPKI DER (`exportKey("spki")` in Web Crypto)
 *   - Initial epoch-0 AES-256 key = SHA-256(ECDH_secret || "yoyoremote-e2ee-v1")
 *   - Epoch-N AES-256 key = HKDF-SHA256(ikm=ECDH_secret, salt, info=`${label}:epoch=${epoch}`, 32)
 *   - Confirmation tag = HKDF-SHA256(ikm=ECDH_secret, salt, info=`${label}:epoch=${epoch}:confirm`, 16)
 *   - SAS fingerprint = SHA-256(ECDH_secret || sorted(pubKeyA_der, pubKeyB_der) || "yoyoremote-sas-v1")
 *   - Wire payload uses `@yoyoremote/protocol` `encodeE2eeWrappedPayload` / `decodeE2eeWrappedPayload`
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import {
  encodeE2eeWrappedPayload,
  decodeE2eeWrappedPayload,
  encodeMediaFrame,
  decodeHeader,
  decodeMediaFrame,
  FrameFlags,
  FrameType,
  HEADER_SIZE,
  PROTOCOL_VERSION,
  roomIdHash,
  type DecodedMediaFrame,
} from "@yoyoremote/protocol";

const YRM1_MAGIC = Buffer.from("YRM1", "ascii");

const KDF_INFO = Buffer.from("yoyoremote-e2ee-v1", "utf8");
const KEK_INFO = Buffer.from("yoyoremote-e2ee-kek-v1", "utf8");
const SAS_INFO = Buffer.from("yoyoremote-sas-v1", "utf8");
const DEFAULT_REKEY_INFO = "yoyoremote-e2ee-rekey";

export interface E2eeRekeyResult {
  epoch: number;
  confirmTagHex: string;
}

export interface E2eeSasFingerprint {
  code: string;
  hex: string;
}

export interface WrappedRoomKeyPayload {
  iv: string;
  tag: string;
  ciphertext: string;
  epoch: number;
}

export interface E2eeFrameMeta {
  seq: number;
  timestampMs: number;
  width: number;
  height: number;
  keyframe?: boolean;
  lowLatency?: boolean;
  droppable?: boolean;
}

export interface E2eeFrameCipher {
  wrapYrmFrame(innerFrame: Buffer, meta: E2eeFrameMeta): Buffer;
  unwrapPayload(payload: Uint8Array): Buffer | null;
}

export interface RoomKeyUpdateDelivery {
  memberId: string;
  sessionId: string;
  roomKeyEpoch: number;
  wrappedRoomKey: WrappedRoomKeyPayload;
}

export interface RoomHelloResult {
  memberId: string;
  sessionId: string;
  pubKey: string;
  roomKeyEpoch: number;
  wrappedRoomKey: WrappedRoomKeyPayload;
  sas: E2eeSasFingerprint;
  memberSession: E2eeSession;
}

function roomKeyAad(roomId: string, epoch: number): Buffer {
  return Buffer.from(`yoyoremote-room-key:v1:${roomId}:${epoch}`, "utf8");
}

export class E2eeSession implements E2eeFrameCipher {
  readonly roomId: string;
  readonly sessionId: string;
  readonly publicKeyBase64: string;
  readonly peerPublicKeyBase64: string;
  private readonly sharedSecret: Buffer;
  private readonly kek: Buffer;
  private readonly localPubDer: Buffer;
  private readonly peerPubDer: Buffer;
  private key: Buffer;
  private prevKey: Buffer | null = null;
  private _epoch = 0;

  private constructor(
    roomId: string,
    sessionId: string,
    localPubDer: Buffer,
    peerPubDer: Buffer,
    sharedSecret: Buffer,
    key: Buffer,
    kek: Buffer,
  ) {
    this.roomId = roomId;
    this.sessionId = sessionId;
    this.localPubDer = localPubDer;
    this.peerPubDer = peerPubDer;
    this.publicKeyBase64 = localPubDer.toString("base64");
    this.peerPublicKeyBase64 = peerPubDer.toString("base64");
    this.sharedSecret = sharedSecret;
    this.kek = kek;
    this.key = key;
  }

  get epoch(): number {
    return this._epoch;
  }

  /** Respond to controller's `e2ee.hello`: generate ephemeral P-256 keypair and derive AES-256 key + KEK. */
  static fromHello(roomId: string, sessionId: string, peerPubKeyBase64: string): E2eeSession {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const peerPubDer = Buffer.from(peerPubKeyBase64, "base64");
    const peerPub = parsePeerPublicKeyDer(peerPubDer);
    const sharedSecret = diffieHellman({ privateKey, publicKey: peerPub });
    const aesKey = createHash("sha256").update(Buffer.concat([sharedSecret, KDF_INFO])).digest();
    const kek = createHash("sha256").update(Buffer.concat([sharedSecret, KEK_INFO])).digest();
    return new E2eeSession(roomId, sessionId, spkiDer, peerPubDer, sharedSecret, aesKey, kek);
  }

  /** Wrap a 32-byte shared room media key under this peer's pairwise KEK (AES-256-GCM). */
  wrapRoomKey(roomKey: Buffer, roomEpoch: number): WrappedRoomKeyPayload {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.kek, iv);
    cipher.setAAD(roomKeyAad(this.roomId, roomEpoch));
    const ciphertext = Buffer.concat([cipher.update(roomKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      epoch: roomEpoch,
    };
  }

  /** Unwrap a wrapped room media key using this peer's pairwise KEK (AES-256-GCM). */
  unwrapRoomKey(wrapped: WrappedRoomKeyPayload): Buffer | null {
    if (!wrapped || typeof wrapped.iv !== "string" || typeof wrapped.tag !== "string" || typeof wrapped.ciphertext !== "string") {
      return null;
    }
    try {
      const iv = Buffer.from(wrapped.iv, "base64");
      const tag = Buffer.from(wrapped.tag, "base64");
      const ciphertext = Buffer.from(wrapped.ciphertext, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.kek, iv);
      decipher.setAAD(roomKeyAad(this.roomId, wrapped.epoch));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return plain.length === 32 ? plain : null;
    } catch {
      return null;
    }
  }

  /**
   * Deterministically ratchet the active AES-256-GCM traffic key to `epoch` via HKDF-SHA256.
   * Retains the previous key for 1-epoch grace decryption of in-flight frames.
   */
  rekey(epoch: number, saltHex: string, hkdfInfo?: string): E2eeRekeyResult {
    if (!Number.isInteger(epoch) || epoch <= this._epoch) {
      throw new Error(`stale epoch ${epoch} (current ${this._epoch})`);
    }
    const salt = decodeSalt(saltHex);
    const label = typeof hkdfInfo === "string" && hkdfInfo.length > 0 ? hkdfInfo : DEFAULT_REKEY_INFO;
    const info = Buffer.from(`${label}:epoch=${epoch}`, "utf8");
    const confirmInfo = Buffer.from(`${label}:epoch=${epoch}:confirm`, "utf8");
    const nextKey = Buffer.from(hkdfSync("sha256", this.sharedSecret, salt, info, 32));
    const confirmTag = Buffer.from(hkdfSync("sha256", this.sharedSecret, salt, confirmInfo, 16));
    this.prevKey = this.key;
    this.key = nextKey;
    this._epoch = epoch;
    return { epoch: this._epoch, confirmTagHex: confirmTag.toString("hex") };
  }

  /**
   * Compute Short Authentication String (SAS) safety code and 4-group hex fingerprint:
   *   SHA-256(sharedSecret || sorted(pubKeyA, pubKeyB) || "yoyoremote-sas-v1")
   * Matches `apps/controller/decoder.js` byte-for-byte.
   */
  computeSasFingerprint(): E2eeSasFingerprint {
    const [firstPub, secondPub] =
      Buffer.compare(this.localPubDer, this.peerPubDer) <= 0
        ? [this.localPubDer, this.peerPubDer]
        : [this.peerPubDer, this.localPubDer];
    const digest = createHash("sha256")
      .update(Buffer.concat([this.sharedSecret, firstPub, secondPub, SAS_INFO]))
      .digest();
    const num = digest.readUInt32BE(0) % 1_000_000;
    const code = String(num).padStart(6, "0");
    const h = digest.subarray(0, 8).toString("hex");
    const hex = `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}`;
    return { code, hex };
  }

  /** Encrypt an inner YRM1 frame into an E2EE_WRAPPED YRM1 frame (cleartext routing header). */
  wrapYrmFrame(
    innerFrame: Buffer,
    meta: {
      seq: number;
      timestampMs: number;
      width: number;
      height: number;
      keyframe?: boolean;
      lowLatency?: boolean;
      droppable?: boolean;
    },
  ): Buffer {
    return wrapYrmFrameWithKey(this.key, this.roomId, innerFrame, meta);
  }

  /** Decrypt an E2EE_WRAPPED payload back into the inner YRM1 frame (with 1-epoch prevKey grace fallback). */
  unwrapPayload(payload: Uint8Array): Buffer | null {
    const parsed = decodeE2eeWrappedPayload(payload);
    if (!parsed) return null;
    const plain = decryptWithKey(this.key, parsed.iv, parsed.tag, parsed.ciphertext);
    if (plain !== null) return plain;
    if (this.prevKey !== null) {
      return decryptWithKey(this.prevKey, parsed.iv, parsed.tag, parsed.ciphertext);
    }
    return null;
  }
}

function wrapYrmFrameWithKey(
  key: Buffer,
  roomId: string,
  innerFrame: Buffer,
  meta: E2eeFrameMeta,
): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ctChunk = cipher.update(innerFrame);
  const finalChunk = cipher.final();
  const tag = cipher.getAuthTag();
  const isKeyframe = Boolean(meta.keyframe);
  let droppable: boolean;
  if (typeof meta.droppable === "boolean") {
    droppable = meta.droppable && !isKeyframe;
  } else {
    const innerHdr = decodeHeader(innerFrame);
    droppable = Boolean(
      innerHdr &&
      !isKeyframe &&
      (innerHdr.flags & FrameFlags.KEYFRAME) === 0 &&
      isDroppableVideoFrameType(innerHdr.type),
    );
  }
  const ctLen = ctChunk.length + finalChunk.length;
  const payloadLen = 1 + 2 + iv.length + 2 + tag.length + ctLen;
  let flags = FrameFlags.ENCRYPTED;
  if (isKeyframe) flags |= FrameFlags.KEYFRAME;
  if (meta.lowLatency) flags |= FrameFlags.LOW_LATENCY;
  if (droppable) flags |= FrameFlags.DROPPABLE;
  const buf = Buffer.allocUnsafe(HEADER_SIZE + payloadLen);
  YRM1_MAGIC.copy(buf, 0);
  buf.writeUInt8(PROTOCOL_VERSION, 4);
  buf.writeUInt8(FrameType.E2EE_WRAPPED, 5);
  buf.writeUInt16BE(flags, 6);
  buf.writeUInt32BE(meta.seq >>> 0, 8);
  buf.writeUInt32BE(meta.timestampMs >>> 0, 12);
  buf.writeUInt32BE(roomIdHash(roomId), 16);
  buf.writeUInt32BE(meta.width >>> 0, 20);
  buf.writeUInt32BE(meta.height >>> 0, 24);
  buf.writeUInt32BE(payloadLen >>> 0, 28);
  let off = HEADER_SIZE;
  buf.writeUInt8(1, off);
  off += 1;
  buf.writeUInt16BE(iv.length, off);
  off += 2;
  iv.copy(buf, off);
  off += iv.length;
  buf.writeUInt16BE(tag.length, off);
  off += 2;
  tag.copy(buf, off);
  off += tag.length;
  ctChunk.copy(buf, off);
  if (finalChunk.length > 0) finalChunk.copy(buf, off + ctChunk.length);
  return buf;
}

/**
 * Shared AES-256-GCM room media key manager for multi-viewer E2EE rooms.
 *
 * Each room member performs an independent P-256 ECDH handshake with the agent
 * to derive a pairwise KEK (`SHA-256(ECDH_secret || "yoyoremote-e2ee-kek-v1")`).
 * The agent generates one 32-byte AES-256-GCM room media key per epoch, wraps it
 * under each member's KEK, and encrypts outbound media once so the hub can fan
 * out a single ciphertext stream to all members without ever seeing plaintext keys
 * or frames. On member departure, the room media key rotates to a fresh CSPRNG key
 * while retaining `prevRoomKey` for 1-epoch grace decryption of in-flight frames.
 */
export class RoomE2eeManager implements E2eeFrameCipher {
  readonly roomId: string;
  private roomKey: Buffer;
  private prevRoomKey: Buffer | null = null;
  private _epoch = 0;
  private readonly members = new Map<string, E2eeSession>();

  constructor(roomId: string, initialKey?: Buffer) {
    this.roomId = roomId;
    this.roomKey = initialKey && initialKey.length === 32 ? Buffer.from(initialKey) : randomBytes(32);
  }

  get epoch(): number {
    return this._epoch;
  }

  get memberCount(): number {
    return this.members.size;
  }

  hasMember(memberId: string): boolean {
    return this.members.has(memberId);
  }

  getMemberSession(memberId: string): E2eeSession | undefined {
    return this.members.get(memberId);
  }

  /** Complete a member's `e2ee.hello`, store its pairwise KEK session, and wrap the active room media key. */
  handleHello(memberId: string, sessionId: string, peerPubKeyBase64: string): RoomHelloResult {
    const memberSession = E2eeSession.fromHello(this.roomId, sessionId, peerPubKeyBase64);
    this.members.set(memberId, memberSession);
    const wrappedRoomKey = memberSession.wrapRoomKey(this.roomKey, this._epoch);
    const sas = memberSession.computeSasFingerprint();
    return {
      memberId,
      sessionId,
      pubKey: memberSession.publicKeyBase64,
      roomKeyEpoch: this._epoch,
      wrappedRoomKey,
      sas,
      memberSession,
    };
  }

  /** Remove a departed member's pairwise KEK session. */
  removeMember(memberId: string): boolean {
    return this.members.delete(memberId);
  }

  /**
   * Forward-secret room media key rotation (e.g. on member departure).
   * Generates a fresh CSPRNG 32-byte room key, increments epoch, retains the
   * prior key for 1-epoch grace decryption, and returns unicast wrapped updates
   * for every remaining member.
   */
  rotateRoomKey(): RoomKeyUpdateDelivery[] {
    const nextKey = randomBytes(32);
    this.prevRoomKey = this.roomKey;
    this.roomKey = nextKey;
    this._epoch += 1;
    return this.wrapActiveKeyForAllMembers();
  }

  /**
   * Deterministic HKDF-SHA256 ratchet for controller-initiated `e2ee.rekey`.
   * Retains `prevRoomKey` for 1-epoch grace decryption and returns wrapped key
   * updates so all room members advance to the new epoch.
   */
  rekey(epoch: number, saltHex: string, hkdfInfo?: string): E2eeRekeyResult & { updates: RoomKeyUpdateDelivery[] } {
    if (!Number.isInteger(epoch) || epoch <= this._epoch) {
      throw new Error(`stale epoch ${epoch} (current ${this._epoch})`);
    }
    const salt = decodeSalt(saltHex);
    const label = typeof hkdfInfo === "string" && hkdfInfo.length > 0 ? hkdfInfo : DEFAULT_REKEY_INFO;
    const info = Buffer.from(`${label}:epoch=${epoch}`, "utf8");
    const confirmInfo = Buffer.from(`${label}:epoch=${epoch}:confirm`, "utf8");
    const nextKey = Buffer.from(hkdfSync("sha256", this.roomKey, salt, info, 32));
    const confirmTag = Buffer.from(hkdfSync("sha256", this.roomKey, salt, confirmInfo, 16));
    this.prevRoomKey = this.roomKey;
    this.roomKey = nextKey;
    this._epoch = epoch;
    return {
      epoch: this._epoch,
      confirmTagHex: confirmTag.toString("hex"),
      updates: this.wrapActiveKeyForAllMembers(),
    };
  }

  private wrapActiveKeyForAllMembers(): RoomKeyUpdateDelivery[] {
    const updates: RoomKeyUpdateDelivery[] = [];
    for (const [memberId, memberSession] of this.members) {
      updates.push({
        memberId,
        sessionId: memberSession.sessionId,
        roomKeyEpoch: this._epoch,
        wrappedRoomKey: memberSession.wrapRoomKey(this.roomKey, this._epoch),
      });
    }
    return updates;
  }

  /** Encrypt an inner YRM1 frame once under the active shared room media key. */
  wrapYrmFrame(innerFrame: Buffer, meta: E2eeFrameMeta): Buffer {
    return wrapYrmFrameWithKey(this.roomKey, this.roomId, innerFrame, meta);
  }

  /** Decrypt an E2EE_WRAPPED payload using the active room media key (with 1-epoch prevRoomKey grace fallback). */
  unwrapPayload(payload: Uint8Array): Buffer | null {
    const parsed = decodeE2eeWrappedPayload(payload);
    if (!parsed) return null;
    const plain = decryptWithKey(this.roomKey, parsed.iv, parsed.tag, parsed.ciphertext);
    if (plain !== null) return plain;
    if (this.prevRoomKey !== null) {
      return decryptWithKey(this.prevRoomKey, parsed.iv, parsed.tag, parsed.ciphertext);
    }
    return null;
  }
}

function decryptWithKey(key: Buffer, iv: Uint8Array, tag: Uint8Array, ciphertext: Uint8Array): Buffer | null {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }
}

function decodeSalt(saltHex: string): Buffer {
  const s = typeof saltHex === "string" ? saltHex : "";
  if (/^[0-9a-fA-F]*$/.test(s) && s.length % 2 === 0) {
    return Buffer.from(s, "hex");
  }
  return Buffer.from(s, "utf8");
}

function parsePeerPublicKeyDer(der: Buffer): KeyObject {
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

function isDroppableVideoFrameType(type: number): boolean {
  return (
    type === FrameType.VIDEO_RGBA ||
    type === FrameType.VIDEO_TILE_DIFF ||
    type === FrameType.VIDEO_JPEG ||
    type === FrameType.VIDEO_H264 ||
    type === FrameType.VIDEO_H265 ||
    type === FrameType.VIDEO_AV1
  );
}

/**
 * Central outbound transport wrapper: wraps any non-E2EE_WRAPPED YRM1 frame
 * when an active E2eeFrameCipher (E2eeSession or RoomE2eeManager) exists,
 * preserving the cleartext 32-byte routing header.
 */
export function wrapOutboundYrmFrame(buf: Buffer, e2ee: E2eeFrameCipher | null): Buffer {
  if (!e2ee) return buf;
  const header = decodeHeader(buf);
  if (!header || header.type === FrameType.E2EE_WRAPPED) return buf;
  const isKeyframe = (header.flags & FrameFlags.KEYFRAME) !== 0;
  return e2ee.wrapYrmFrame(buf, {
    seq: header.seq,
    timestampMs: header.timestampMs,
    width: header.width,
    height: header.height,
    keyframe: isKeyframe,
    lowLatency: (header.flags & FrameFlags.LOW_LATENCY) !== 0,
    droppable: !isKeyframe && isDroppableVideoFrameType(header.type),
  });
}

/**
 * Central inbound transport unwrapper: decrypts E2EE_WRAPPED frames using the
 * active E2eeFrameCipher, decodes the inner YRM1 frame, and rejects nested E2EE_WRAPPED.
 * Non-E2EE frames pass through decoded for backward compatibility.
 */
export function unwrapInboundYrmFrame(buf: Buffer, e2ee: E2eeFrameCipher | null): DecodedMediaFrame | null {
  const frame = decodeMediaFrame(buf);
  if (!frame) return null;
  if (frame.type !== FrameType.E2EE_WRAPPED) return frame;
  if (!e2ee) return null;
  const plain = e2ee.unwrapPayload(frame.payload);
  if (!plain) return null;
  const inner = decodeMediaFrame(plain);
  if (!inner || inner.type === FrameType.E2EE_WRAPPED) return null;
  return inner;
}

