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
  type DecodedMediaFrame,
} from "@yoyoremote/protocol";

const KDF_INFO = Buffer.from("yoyoremote-e2ee-v1", "utf8");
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

export class E2eeSession {
  readonly roomId: string;
  readonly sessionId: string;
  readonly publicKeyBase64: string;
  readonly peerPublicKeyBase64: string;
  private readonly sharedSecret: Buffer;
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
  ) {
    this.roomId = roomId;
    this.sessionId = sessionId;
    this.localPubDer = localPubDer;
    this.peerPubDer = peerPubDer;
    this.publicKeyBase64 = localPubDer.toString("base64");
    this.peerPublicKeyBase64 = peerPubDer.toString("base64");
    this.sharedSecret = sharedSecret;
    this.key = key;
  }

  get epoch(): number {
    return this._epoch;
  }

  /** Respond to controller's `e2ee.hello`: generate ephemeral P-256 keypair and derive AES-256 key. */
  static fromHello(roomId: string, sessionId: string, peerPubKeyBase64: string): E2eeSession {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const peerPubDer = Buffer.from(peerPubKeyBase64, "base64");
    const peerPub = parsePeerPublicKeyDer(peerPubDer);
    const sharedSecret = diffieHellman({ privateKey, publicKey: peerPub });
    const aesKey = createHash("sha256").update(Buffer.concat([sharedSecret, KDF_INFO])).digest();
    return new E2eeSession(roomId, sessionId, spkiDer, peerPubDer, sharedSecret, aesKey);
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
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(innerFrame), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload = encodeE2eeWrappedPayload({ iv, tag, ciphertext });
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
    return encodeMediaFrame({
      type: FrameType.E2EE_WRAPPED,
      payload,
      seq: meta.seq,
      timestampMs: meta.timestampMs,
      roomId: this.roomId,
      width: meta.width,
      height: meta.height,
      keyframe: isKeyframe,
      lowLatency: meta.lowLatency,
      encrypted: true,
      droppable,
    });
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
 * when an active E2eeSession exists, preserving the cleartext 32-byte routing header.
 */
export function wrapOutboundYrmFrame(buf: Buffer, e2ee: E2eeSession | null): Buffer {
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
 * active E2eeSession, decodes the inner YRM1 frame, and rejects nested E2EE_WRAPPED.
 * Non-E2EE frames pass through decoded for backward compatibility.
 */
export function unwrapInboundYrmFrame(buf: Buffer, e2ee: E2eeSession | null): DecodedMediaFrame | null {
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

