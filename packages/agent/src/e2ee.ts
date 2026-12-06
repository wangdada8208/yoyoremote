/**
 * E2EE module (agent side): ECDH P-256 (SPKI base64) + AES-256-GCM frame wrap.
 *
 * Interoperates byte-for-byte with browser Web Crypto API:
 *   - Public keys exchanged as base64-encoded SPKI DER (`exportKey("spki")` in Web Crypto)
 *   - Shared AES-256 key = SHA-256(ECDH_secret || "yoyoremote-e2ee-v1")
 *   - Wire payload uses `@yoyoremote/protocol` `encodeE2eeWrappedPayload` / `decodeE2eeWrappedPayload`
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import {
  encodeE2eeWrappedPayload,
  decodeE2eeWrappedPayload,
  encodeMediaFrame,
  FrameType,
} from "@yoyoremote/protocol";

const KDF_INFO = Buffer.from("yoyoremote-e2ee-v1", "utf8");

export class E2eeSession {
  readonly roomId: string;
  readonly sessionId: string;
  readonly publicKeyBase64: string;
  private readonly key: Buffer;

  private constructor(roomId: string, sessionId: string, publicKeyBase64: string, key: Buffer) {
    this.roomId = roomId;
    this.sessionId = sessionId;
    this.publicKeyBase64 = publicKeyBase64;
    this.key = key;
  }

  /** Respond to controller's `e2ee.hello`: generate ephemeral P-256 keypair and derive AES-256 key. */
  static fromHello(roomId: string, sessionId: string, peerPubKeyBase64: string): E2eeSession {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const peerPub = parsePeerPublicKey(peerPubKeyBase64);
    const sharedSecret = diffieHellman({ privateKey, publicKey: peerPub });
    const aesKey = createHash("sha256").update(Buffer.concat([sharedSecret, KDF_INFO])).digest();
    return new E2eeSession(roomId, sessionId, spkiDer.toString("base64"), aesKey);
  }

  /** Encrypt an inner YRM1 frame into an E2EE_WRAPPED YRM1 frame (cleartext routing header). */
  wrapYrmFrame(innerFrame: Buffer, meta: { seq: number; timestampMs: number; width: number; height: number; keyframe?: boolean; lowLatency?: boolean }): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(innerFrame), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload = encodeE2eeWrappedPayload({ iv, tag, ciphertext });
    return encodeMediaFrame({
      type: FrameType.E2EE_WRAPPED,
      payload,
      seq: meta.seq,
      timestampMs: meta.timestampMs,
      roomId: this.roomId,
      width: meta.width,
      height: meta.height,
      keyframe: meta.keyframe,
      lowLatency: meta.lowLatency,
      encrypted: true,
    });
  }

  /** Decrypt an E2EE_WRAPPED payload back into the inner YRM1 frame. */
  unwrapPayload(payload: Uint8Array): Buffer | null {
    const parsed = decodeE2eeWrappedPayload(payload);
    if (!parsed) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, parsed.iv);
      decipher.setAuthTag(parsed.tag);
      return Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
    } catch {
      return null;
    }
  }
}

function parsePeerPublicKey(pubKeyBase64: string): KeyObject {
  const der = Buffer.from(pubKeyBase64, "base64");
  return createPublicKey({ key: der, format: "der", type: "spki" });
}
