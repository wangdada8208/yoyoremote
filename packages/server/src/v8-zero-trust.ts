/**
 * YoYoRemote v8 — Enterprise Zero-Trust Security Engine.
 *
 * Zero-dependency (node:crypto only) hardening layer built on top of the v7
 * auth / ratelimit / e2ee stack. Closes the gaps called out in the v8
 * security blueprint (.re/evidence/v8/12-security-zero-trust.md):
 *
 *  - TotpEngine            RFC 6238 TOTP (SHA1/SHA256/SHA512) with replay
 *                          prevention + single-use recovery codes.
 *  - RevocableSessionStore SHA-256-hashed bearer tokens, per-session and
 *                          per-user revocation, idle + absolute TTLs, and
 *                          device-fingerprint binding (replaces the v7
 *                          plaintext 7-day token map in auth.ts).
 *  - CidrAllowlistEngine   IPv4/IPv6 CIDR allow/deny policy plus a
 *                          trusted-proxy client-IP extractor that fixes the
 *                          v7 XFF-spoofing flaw in ratelimit.ts `clientIp()`.
 *  - HashChainedAuditLog   Append-only SHA-256 hash-chained audit ledger
 *                          (seq / prevHash / entryHash) with tamper
 *                          detection and JSON/CSV export.
 *  - E2eeRekeyCoordinator  HKDF-SHA256 epoch key schedule + the
 *                          `e2ee.rekey` / `e2ee.rekey.ack` state machine
 *                          from @yoyoremote/protocol v8 types.
 *  - WatermarkPolicyEngine Dynamic anti-leak watermark config builder with
 *                          per-session token interpolation.
 *  - ZeroTrustEngine       Facade wiring all of the above for server/index.ts
 *                          and hub.ts.
 */
import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  isE2eeRekeyAckMsg,
  isE2eeRekeyMsg,
  isSecurityWatermarkConfigMsg,
  type E2eeRekeyAckMsg,
  type E2eeRekeyMsg,
  type SecurityWatermarkConfigMsg,
} from "../../protocol/src/index.ts";

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(input as Buffer).digest("hex");
}

function sha256Buf(input: string | Buffer): Buffer {
  return createHash("sha256").update(input).digest();
}

/** Constant-time string compare (hash both sides first, like auth.ts safeEqual). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

/** Canonical JSON: sorted object keys, no insignificant whitespace. */
export function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map((v) => canonicalStringify(v)).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** HKDF-SHA256 (RFC 5869) via node:crypto. Returns a Buffer of `length` bytes. */
export function hkdfSha256(
  ikm: Buffer | string,
  salt: Buffer | string | null,
  info: Buffer | string,
  length = 32,
): Buffer {
  const okm = hkdfSync("sha256", ikm as Buffer, salt ?? "", info as Buffer, length);
  return Buffer.from(okm);
}

// ---------------------------------------------------------------------------
// 1. TotpEngine — RFC 6238 TOTP + recovery codes
// ---------------------------------------------------------------------------

export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

export interface TotpOptions {
  algorithm?: TotpAlgorithm;
  digits?: number;
  period?: number;
  /** Steps of clock drift tolerated on each side (default ±1). */
  window?: number;
  issuer?: string;
  /** Random secret length in bytes when generating (algo-dependent default). */
  secretBytes?: number;
}

export interface TotpVerifyOptions {
  algorithm?: TotpAlgorithm;
  digits?: number;
  period?: number;
  window?: number;
}

export interface EnrollResult {
  userId: string;
  secret: string;
  otpauthUri: string;
  recoveryCodes: string[];
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
}

export interface PersistedTotpRecoveryEntry {
  hash: string;
  used: boolean;
  createdAt: number;
}

export interface PersistedTotpRecord {
  userId: string;
  secret: string;
  account: string;
  issuer: string;
  digits: number;
  period: number;
  algorithm: TotpAlgorithm;
  window?: number;
  recoveryHashes: PersistedTotpRecoveryEntry[];
  lastUsedStep: number;
  createdAt: number;
}

interface TotpUserRecord {
  secret: string;
  account: string;
  issuer: string;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
  window: number;
  /** Highest accepted counter so far — replay guard (monotonic). */
  lastCounter: number;
  /** sha256(normalized recovery code) hex -> usage state. */
  recovery: Map<string, { used: boolean; createdAt: number }>;
  createdAt: number;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 encoding without padding (authenticator convention). */
export function base32Encode(data: Buffer | Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** RFC 4648 base32 decoding. Accepts padding, spaces and hyphens. */
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s-]/g, "").toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`base32Decode: invalid character ${JSON.stringify(ch)}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function defaultSecretBytes(algorithm: TotpAlgorithm): number {
  return algorithm === "sha256" ? 32 : algorithm === "sha512" ? 64 : 20;
}

function normalizeRecoveryCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

export class TotpEngine {
  private readonly algorithm: TotpAlgorithm;
  private readonly digits: number;
  private readonly period: number;
  private readonly window: number;
  private readonly issuer: string;
  private readonly secretBytes?: number;
  private readonly users = new Map<string, TotpUserRecord>();
  private readonly pending = new Map<string, TotpUserRecord>();

  constructor(options: TotpOptions = {}) {
    this.algorithm = options.algorithm ?? "sha1";
    this.digits = options.digits ?? 6;
    this.period = options.period ?? 30;
    this.window = options.window ?? 1;
    this.issuer = options.issuer ?? "YoYoRemote";
    this.secretBytes = options.secretBytes;
    if (!Number.isInteger(this.digits) || this.digits < 4 || this.digits > 10) {
      throw new Error("TotpEngine: digits must be an integer in 4..10");
    }
    if (!(this.period > 0)) throw new Error("TotpEngine: period must be positive");
    if (!Number.isInteger(this.window) || this.window < 0) {
      throw new Error("TotpEngine: window must be a non-negative integer");
    }
  }

  /** Fresh random base32 secret (default 20/32/64 bytes for SHA1/256/512). */
  generateSecret(algorithm: TotpAlgorithm = this.algorithm, bytes?: number): string {
    return base32Encode(randomBytes(bytes ?? this.secretBytes ?? defaultSecretBytes(algorithm)));
  }

  /** RFC 4226 HOTP for an explicit counter. */
  hotp(secretBase32: string, counter: number, options: { algorithm?: TotpAlgorithm; digits?: number } = {}): string {
    const algo = options.algorithm ?? this.algorithm;
    const digits = options.digits ?? this.digits;
    const key = base32Decode(secretBase32);
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(counter));
    const hash = createHmac(algo, key).update(msg).digest();
    const offset = hash[hash.length - 1] & 0x0f;
    const binary =
      ((hash[offset] & 0x7f) << 24) |
      ((hash[offset + 1] & 0xff) << 16) |
      ((hash[offset + 2] & 0xff) << 8) |
      (hash[offset + 3] & 0xff);
    return String(binary % 10 ** digits).padStart(digits, "0");
  }

  /** RFC 6238 TOTP code for `timeMs` (default: now). Stateless. */
  totp(secretBase32: string, timeMs: number = Date.now(), options: { algorithm?: TotpAlgorithm; digits?: number; period?: number } = {}): string {
    const period = options.period ?? this.period;
    const counter = Math.floor(timeMs / 1000 / period);
    return this.hotp(secretBase32, counter, options);
  }

  /** Alias for totp(). */
  generateCode(secretBase32: string, timeMs: number = Date.now(), options?: { algorithm?: TotpAlgorithm; digits?: number; period?: number }): string {
    return this.totp(secretBase32, timeMs, options);
  }

  /** Stateless window check. Returns the matched counter, or null. */
  matchCounter(secretBase32: string, code: string, timeMs: number = Date.now(), options: TotpVerifyOptions = {}): number | null {
    const digits = options.digits ?? this.digits;
    const period = options.period ?? this.period;
    const window = options.window ?? this.window;
    const normalized = code.replace(/\s/g, "");
    if (!/^\d+$/.test(normalized) || normalized.length !== digits) return null;
    const current = Math.floor(timeMs / 1000 / period);
    for (let c = current - window; c <= current + window; c++) {
      if (c < 0) continue;
      const expected = this.hotp(secretBase32, c, { algorithm: options.algorithm ?? this.algorithm, digits });
      if (safeEqual(expected, normalized)) return c;
    }
    return null;
  }

  /** Stateless verification (no replay tracking). */
  verifyCode(secretBase32: string, code: string, timeMs: number = Date.now(), options: TotpVerifyOptions = {}): boolean {
    return this.matchCounter(secretBase32, code, timeMs, options) !== null;
  }

  /** otpauth:// provisioning URI (Key URI Format). */
  otpauthUri(params: {
    secret: string;
    account: string;
    issuer?: string;
    algorithm?: TotpAlgorithm;
    digits?: number;
    period?: number;
  }): string {
    const issuer = params.issuer ?? this.issuer;
    const algorithm = (params.algorithm ?? this.algorithm).toUpperCase();
    const digits = params.digits ?? this.digits;
    const period = params.period ?? this.period;
    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(params.account)}`;
    const query = new URLSearchParams({
      secret: params.secret,
      issuer,
      algorithm,
      digits: String(digits),
      period: String(period),
    });
    return `otpauth://totp/${label}?${query.toString()}`;
  }

  private populateRecoveryCodes(record: TotpUserRecord, count = 8): string[] {
    record.recovery = new Map();
    const codes: string[] = [];
    for (let i = 0; i < count; i++) {
      const raw = randomBytes(8).toString("hex").toUpperCase(); // 16 chars
      const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
      record.recovery.set(sha256Hex(normalizeRecoveryCode(formatted)), { used: false, createdAt: Date.now() });
      codes.push(formatted);
    }
    return codes;
  }

  /** Register (or re-register) a user's secret. Returns enrollment material.
   *  When `options.pending` is true, stores the record as unverified so
   *  `isEnrolled()` excludes it until `verifyPending()` succeeds. */
  enroll(
    userId: string,
    options: TotpOptions & { account?: string; secret?: string; recoveryCount?: number; pending?: boolean } = {},
  ): EnrollResult {
    const algorithm = options.algorithm ?? this.algorithm;
    const secret = options.secret ?? this.generateSecret(algorithm, options.secretBytes);
    const account = options.account ?? userId;
    const issuer = options.issuer ?? this.issuer;
    const record: TotpUserRecord = {
      secret,
      account,
      issuer,
      algorithm,
      digits: options.digits ?? this.digits,
      period: options.period ?? this.period,
      window: options.window ?? this.window,
      lastCounter: -1,
      recovery: new Map(),
      createdAt: Date.now(),
    };
    const recoveryCodes = this.populateRecoveryCodes(record, options.recoveryCount ?? 8);
    if (options.pending) {
      this.pending.set(userId, record);
    } else {
      this.pending.delete(userId);
      this.users.set(userId, record);
    }
    return {
      userId,
      secret,
      otpauthUri: this.otpauthUri({
        secret,
        account,
        issuer,
        algorithm,
        digits: record.digits,
        period: record.period,
      }),
      recoveryCodes,
      algorithm,
      digits: record.digits,
      period: record.period,
    };
  }

  /** Import a known secret for a user (migration / deterministic tests). */
  setSecret(userId: string, secretBase32: string, options: TotpOptions & { account?: string } = {}): void {
    this.pending.delete(userId);
    this.users.set(userId, {
      secret: secretBase32,
      account: options.account ?? userId,
      issuer: options.issuer ?? this.issuer,
      algorithm: options.algorithm ?? this.algorithm,
      digits: options.digits ?? this.digits,
      period: options.period ?? this.period,
      window: options.window ?? this.window,
      lastCounter: -1,
      recovery: new Map(),
      createdAt: Date.now(),
    });
  }

  isEnrolled(userId: string): boolean {
    return this.users.has(userId);
  }

  hasPending(userId: string): boolean {
    return this.pending.has(userId);
  }

  getSecret(userId: string): string | null {
    return this.users.get(userId)?.secret ?? null;
  }

  /** Remove a user's active and pending TOTP + recovery state. Returns whether one existed. */
  disable(userId: string): boolean {
    const hadActive = this.users.delete(userId);
    const hadPending = this.pending.delete(userId);
    return hadActive || hadPending;
  }

  /** Alias for disable(). */
  removeUser(userId: string): boolean {
    return this.disable(userId);
  }

  /**
   * Verify a pending (unverified) enrollment code. On success, promotes the
   * pending record to active enrollment (enabling `isEnrolled(userId)`).
   */
  verifyPending(userId: string, code: string, timeMs: number = Date.now()): boolean {
    const record = this.pending.get(userId);
    if (!record) return false;
    const matched = this.matchCounter(record.secret, code, timeMs, {
      algorithm: record.algorithm,
      digits: record.digits,
      period: record.period,
      window: record.window,
    });
    if (matched === null || matched <= record.lastCounter) return false;
    record.lastCounter = matched;
    this.pending.delete(userId);
    this.users.set(userId, record);
    return true;
  }

  /**
   * Replay-protected verification for an enrolled user: the matched step
   * counter must be strictly greater than every previously accepted one, so
   * a captured code (or an older in-window code) can never be reused.
   */
  verify(userId: string, code: string, timeMs: number = Date.now()): boolean {
    const record = this.users.get(userId);
    if (!record) return false;
    const matched = this.matchCounter(record.secret, code, timeMs, {
      algorithm: record.algorithm,
      digits: record.digits,
      period: record.period,
      window: record.window,
    });
    if (matched === null || matched <= record.lastCounter) return false;
    record.lastCounter = matched;
    return true;
  }

  /**
   * Generate fresh recovery codes for a user (default 8, shown once).
   * Only SHA-256 hashes are retained; regenerating invalidates all
   * previous unused codes.
   */
  generateRecoveryCodes(userId: string, count = 8): string[] {
    const record = this.users.get(userId);
    if (!record) throw new Error(`TotpEngine: user ${JSON.stringify(userId)} is not enrolled`);
    return this.populateRecoveryCodes(record, count);
  }

  /** Consume a recovery code. Single-use: a spent code never verifies again. */
  verifyRecoveryCode(userId: string, code: string): boolean {
    const record = this.users.get(userId);
    if (!record) return false;
    const entry = record.recovery.get(sha256Hex(normalizeRecoveryCode(code)));
    if (!entry || entry.used) return false;
    entry.used = true;
    return true;
  }

  /** Alias for verifyRecoveryCode(). */
  consumeRecoveryCode(userId: string, code: string): boolean {
    return this.verifyRecoveryCode(userId, code);
  }

  /** Number of still-unused recovery codes for a user. */
  remainingRecoveryCodes(userId: string): number {
    const record = this.users.get(userId);
    if (!record) return 0;
    let n = 0;
    for (const e of record.recovery.values()) if (!e.used) n++;
    return n;
  }

  /** Export all enrolled user TOTP records for durable persistence. */
  exportRecords(): PersistedTotpRecord[] {
    const out: PersistedTotpRecord[] = [];
    for (const [userId, rec] of this.users.entries()) {
      const recoveryHashes: PersistedTotpRecoveryEntry[] = [];
      for (const [hash, entry] of rec.recovery.entries()) {
        recoveryHashes.push({
          hash,
          used: entry.used,
          createdAt: entry.createdAt,
        });
      }
      out.push({
        userId,
        secret: rec.secret,
        account: rec.account,
        issuer: rec.issuer,
        digits: rec.digits,
        period: rec.period,
        algorithm: rec.algorithm,
        window: rec.window,
        recoveryHashes,
        lastUsedStep: rec.lastCounter,
        createdAt: rec.createdAt,
      });
    }
    return out;
  }

  /** Replace all enrolled user TOTP records from persisted state. */
  importRecords(records: PersistedTotpRecord[]): void {
    this.users.clear();
    this.pending.clear();
    if (!Array.isArray(records)) return;
    for (const rec of records) {
      if (!rec || typeof rec !== "object") continue;
      if (typeof rec.userId !== "string" || !rec.userId || typeof rec.secret !== "string" || !rec.secret) continue;
      const algorithm: TotpAlgorithm =
        rec.algorithm === "sha1" || rec.algorithm === "sha256" || rec.algorithm === "sha512"
          ? rec.algorithm
          : this.algorithm;
      const digits =
        typeof rec.digits === "number" && Number.isInteger(rec.digits) && rec.digits >= 4 && rec.digits <= 10
          ? rec.digits
          : this.digits;
      const period =
        typeof rec.period === "number" && Number.isFinite(rec.period) && rec.period > 0
          ? rec.period
          : this.period;
      const window =
        typeof rec.window === "number" && Number.isInteger(rec.window) && rec.window >= 0
          ? rec.window
          : this.window;
      const lastCounter =
        typeof rec.lastUsedStep === "number" && Number.isFinite(rec.lastUsedStep)
          ? Math.floor(rec.lastUsedStep)
          : -1;
      const createdAt =
        typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
          ? rec.createdAt
          : Date.now();
      const recovery = new Map<string, { used: boolean; createdAt: number }>();
      if (Array.isArray(rec.recoveryHashes)) {
        for (const item of rec.recoveryHashes as Array<PersistedTotpRecoveryEntry | string>) {
          if (typeof item === "string" && item) {
            recovery.set(item, { used: false, createdAt });
          } else if (item && typeof item === "object" && typeof item.hash === "string" && item.hash) {
            recovery.set(item.hash, {
              used: item.used === true,
              createdAt: typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : createdAt,
            });
          }
        }
      }
      this.users.set(rec.userId, {
        secret: rec.secret,
        account: typeof rec.account === "string" && rec.account ? rec.account : rec.userId,
        issuer: typeof rec.issuer === "string" && rec.issuer ? rec.issuer : this.issuer,
        algorithm,
        digits,
        period,
        window,
        lastCounter,
        recovery,
        createdAt,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// 2. RevocableSessionStore — hashed, revocable, fingerprint-bound sessions
// ---------------------------------------------------------------------------

export interface SessionStoreOptions {
  /** Hard lifetime from creation (ms). Default 24h. */
  absoluteTtlMs?: number;
  /** Idle lifetime since lastSeenAt (ms); 0 disables. Default 30 min. */
  idleTtlMs?: number;
}

export interface CreateSessionInput {
  userId?: string;
  username?: string;
  deviceId?: string;
  deviceFingerprint?: string;
  ip?: string;
  userAgent?: string;
  now?: number;
  absoluteTtlMs?: number;
  idleTtlMs?: number;
}

export interface SessionInfo {
  sessionId: string;
  tokenHash: string;
  userId: string;
  username: string;
  deviceId?: string;
  deviceFingerprint?: string;
  ip?: string;
  userAgent?: string;
  createdAt: number;
  lastSeenAt: number;
  /** Absolute expiry (epoch ms). */
  expiresAt: number;
  absoluteExpiresAt: number;
  idleExpiresAt: number;
  revoked: boolean;
}

export interface CreatedSession extends SessionInfo {
  token: string;
}

interface SessionRecord extends SessionInfo {
  idleTtlMs: number;
}

export class RevocableSessionStore {
  private readonly absoluteTtlMs: number;
  private readonly idleTtlMs: number;
  /** sha256(token) hex -> record. Raw tokens are never stored. */
  private readonly byHash = new Map<string, SessionRecord>();
  private readonly byId = new Map<string, SessionRecord>();

  constructor(options: SessionStoreOptions = {}) {
    this.absoluteTtlMs = options.absoluteTtlMs ?? 24 * 3600 * 1000;
    this.idleTtlMs = options.idleTtlMs ?? 30 * 60 * 1000;
    if (!(this.absoluteTtlMs > 0)) throw new Error("RevocableSessionStore: absoluteTtlMs must be positive");
    if (this.idleTtlMs < 0) throw new Error("RevocableSessionStore: idleTtlMs must be non-negative");
  }

  /** Deterministic device fingerprint: sha256 of canonical material. */
  static fingerprintDevice(...parts: Array<string | Record<string, unknown>>): string {
    const material = parts.map((p) => (typeof p === "string" ? p : canonicalStringify(p))).join("|");
    return sha256Hex(material);
  }

  /** Instance passthrough for fingerprintDevice. */
  fingerprintDevice(...parts: Array<string | Record<string, unknown>>): string {
    return RevocableSessionStore.fingerprintDevice(...parts);
  }

  createSession(input: CreateSessionInput): CreatedSession {
    const userId = input.userId ?? input.username;
    if (!userId) throw new Error("RevocableSessionStore.createSession: userId or username is required");
    const now = input.now ?? Date.now();
    const absoluteTtlMs = input.absoluteTtlMs ?? this.absoluteTtlMs;
    const idleTtlMs = input.idleTtlMs ?? this.idleTtlMs;
    const token = randomBytes(32).toString("base64url");
    const record: SessionRecord = {
      sessionId: randomUUID(),
      tokenHash: sha256Hex(token),
      userId,
      username: input.username ?? userId,
      deviceId: input.deviceId,
      deviceFingerprint: input.deviceFingerprint,
      ip: input.ip,
      userAgent: input.userAgent,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + absoluteTtlMs,
      absoluteExpiresAt: now + absoluteTtlMs,
      idleExpiresAt: idleTtlMs > 0 ? now + idleTtlMs : now + absoluteTtlMs,
      revoked: false,
      idleTtlMs,
    };
    this.byHash.set(record.tokenHash, record);
    this.byId.set(record.sessionId, record);
    return { ...record, token };
  }

  /** Alias for createSession(). */
  create(input: CreateSessionInput): CreatedSession {
    return this.createSession(input);
  }

  private isExpired(record: SessionRecord, now: number): boolean {
    if (now > record.absoluteExpiresAt) return true;
    if (record.idleTtlMs > 0 && now - record.lastSeenAt > record.idleTtlMs) return true;
    return false;
  }

  private drop(record: SessionRecord): void {
    this.byHash.delete(record.tokenHash);
    this.byId.delete(record.sessionId);
  }

  /**
   * Resolve a bearer token to its session. Returns null for unknown,
   * revoked, absolutely-expired, idle-expired, or fingerprint-mismatched
   * tokens. Touches lastSeenAt unless opts.touch === false.
   */
  resolve(
    token: string | null | undefined,
    options: { touch?: boolean; deviceFingerprint?: string; now?: number } = {},
  ): SessionInfo | null {
    if (!token) return null;
    const now = options.now ?? Date.now();
    const record = this.byHash.get(sha256Hex(token));
    if (!record || record.revoked) return null;
    if (this.isExpired(record, now)) {
      this.drop(record);
      return null;
    }
    if (
      options.deviceFingerprint !== undefined &&
      record.deviceFingerprint !== undefined &&
      record.deviceFingerprint !== options.deviceFingerprint
    ) {
      return null;
    }
    if (options.touch !== false) record.lastSeenAt = now;
    record.idleExpiresAt =
      record.idleTtlMs > 0 ? Math.min(record.lastSeenAt + record.idleTtlMs, record.absoluteExpiresAt) : record.absoluteExpiresAt;
    return { ...record };
  }

  /** Alias for resolve(). */
  resolveToken(token: string | null | undefined, options?: Parameters<RevocableSessionStore["resolve"]>[1]): SessionInfo | null {
    return this.resolve(token, options);
  }

  /** Refresh lastSeenAt for a session id. Returns whether it exists/active. */
  touch(sessionId: string, now: number = Date.now()): boolean {
    const record = this.byId.get(sessionId);
    if (!record || record.revoked || this.isExpired(record, now)) return false;
    record.lastSeenAt = now;
    record.idleExpiresAt =
      record.idleTtlMs > 0 ? Math.min(now + record.idleTtlMs, record.absoluteExpiresAt) : record.absoluteExpiresAt;
    return true;
  }

  /** Revoke one session by raw token. */
  revoke(token: string): boolean {
    const record = this.byHash.get(sha256Hex(token));
    if (!record) return false;
    this.drop(record);
    return true;
  }

  /** Look up a session by session id (without exposing raw tokens). */
  getSession(sessionId: string, now: number = Date.now()): SessionInfo | null {
    const record = this.byId.get(sessionId);
    if (!record || record.revoked) return null;
    if (this.isExpired(record, now)) {
      this.drop(record);
      return null;
    }
    return { ...record };
  }

  /** Revoke one session by session id. */
  revokeSession(sessionId: string): boolean {
    const record = this.byId.get(sessionId);
    if (!record) return false;
    this.drop(record);
    return true;
  }

  /** Alias for revokeSession(). */
  revokeById(sessionId: string): boolean {
    return this.revokeSession(sessionId);
  }

  /** Revoke every session belonging to a user. Returns the count removed. */
  revokeAllForUser(userId: string): number {
    let removed = 0;
    for (const record of [...this.byId.values()]) {
      if (record.userId === userId || record.username === userId) {
        this.drop(record);
        removed++;
      }
    }
    return removed;
  }

  /** Alias for revokeAllForUser(). */
  revokeAll(userId: string): number {
    return this.revokeAllForUser(userId);
  }

  /** Active (non-expired) sessions for a user, without raw tokens. */
  sessionsForUser(userId: string, now: number = Date.now()): SessionInfo[] {
    const out: SessionInfo[] = [];
    for (const record of this.byId.values()) {
      if ((record.userId === userId || record.username === userId) && !record.revoked && !this.isExpired(record, now)) {
        out.push({ ...record });
      }
    }
    return out;
  }

  /** Alias for sessionsForUser(). */
  listSessionsForUser(userId: string, now?: number): SessionInfo[] {
    return this.sessionsForUser(userId, now);
  }

  activeCount(now: number = Date.now()): number {
    let n = 0;
    for (const record of this.byId.values()) if (!record.revoked && !this.isExpired(record, now)) n++;
    return n;
  }

  /** Prune expired sessions. Returns the count removed. */
  sweep(now: number = Date.now()): number {
    let removed = 0;
    for (const record of [...this.byId.values()]) {
      if (record.revoked || this.isExpired(record, now)) {
        this.drop(record);
        removed++;
      }
    }
    return removed;
  }
}

// ---------------------------------------------------------------------------
// 3. CidrAllowlistEngine — IPv4/IPv6 CIDR + trusted-proxy IP extraction
// ---------------------------------------------------------------------------

export interface ParsedIp {
  value: bigint;
  bits: 32 | 128;
  version: 4 | 6;
  /** True when an IPv6 ::ffff:a.b.c.d address was folded to 32-bit space. */
  mappedFromV6: boolean;
}

export interface ParsedCidr {
  raw: string;
  value: bigint;
  bits: 32 | 128;
  version: 4 | 6;
  prefix: number;
}

function parseIpv4ToBigInt(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function ipv4ToString(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((s) => String(Number((value >> s) & 0xffn))).join(".");
}

/** Parse an IPv4 or IPv6 literal to a bigint. Returns null when invalid. */
export function parseIp(text: string): ParsedIp | null {
  const trimmed = text.trim().replace(/^\[(.*)\]$/, "$1");
  if (!trimmed) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(trimmed)) {
    const value = parseIpv4ToBigInt(trimmed);
    return value === null ? null : { value, bits: 32, version: 4, mappedFromV6: false };
  }
  if (!trimmed.includes(":")) return null;

  let expanded = trimmed;
  const zoneIdx = expanded.indexOf("%");
  if (zoneIdx >= 0) expanded = expanded.slice(0, zoneIdx);

  // Embedded IPv4 tail, e.g. ::ffff:192.0.2.1 -> two 16-bit groups.
  if (expanded.includes(".")) {
    const lastColon = expanded.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = parseIpv4ToBigInt(expanded.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >> 16n) & 0xffffn).toString(16);
    const lo = (v4 & 0xffffn).toString(16);
    expanded = `${expanded.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = expanded.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = parseGroups(halves[0]);
  if (left === null) return null;
  let groups: number[];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    const right = parseGroups(halves[1]);
    if (right === null) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);

  // v4-mapped ::ffff:a.b.c.d lives in the IPv4 space for policy matching.
  if ((value >> 32n) === 0xffffn) {
    return { value: value & 0xffffffffn, bits: 32, version: 4, mappedFromV6: true };
  }
  return { value, bits: 128, version: 6, mappedFromV6: false };
}

/** Parse "addr/prefix" (or a bare address = host route). Throws on invalid. */
export function parseCidr(text: string): ParsedCidr {
  const trimmed = text.trim();
  const slash = trimmed.lastIndexOf("/");
  const addrText = slash >= 0 ? trimmed.slice(0, slash) : trimmed;
  const ip = parseIp(addrText);
  if (!ip) throw new Error(`parseCidr: invalid IP in ${JSON.stringify(text)}`);
  let prefix: number;
  if (slash >= 0) {
    const prefixText = trimmed.slice(slash + 1);
    if (!/^\d+$/.test(prefixText)) throw new Error(`parseCidr: invalid prefix in ${JSON.stringify(text)}`);
    prefix = Number(prefixText);
  } else {
    prefix = ip.bits;
  }
  // A v6-mapped network (::ffff:10.0.0.0/120) folds into v4 space (prefix-96).
  const hadColon = addrText.includes(":");
  if (ip.mappedFromV6 && hadColon && slash >= 0) {
    if (prefix < 96 || prefix > 32 + 96) throw new Error(`parseCidr: invalid prefix in ${JSON.stringify(text)}`);
    return { raw: trimmed, value: ip.value, bits: 32, version: 4, prefix: prefix - 96 };
  }
  if (prefix < 0 || prefix > ip.bits) throw new Error(`parseCidr: prefix out of range in ${JSON.stringify(text)}`);
  return { raw: trimmed, value: ip.value, bits: ip.bits, version: ip.version, prefix };
}

function cidrMatchesIp(ip: ParsedIp, cidr: ParsedCidr): boolean {
  if (ip.bits !== cidr.bits) return false;
  if (cidr.prefix >= cidr.bits) return ip.value === cidr.value;
  const shift = BigInt(cidr.bits - cidr.prefix);
  return ip.value >> shift === cidr.value >> shift;
}

/** True when `ip` falls inside `cidr`. Invalid inputs simply return false. */
export function ipInCidr(ipText: string, cidrText: string): boolean {
  try {
    const ip = parseIp(ipText);
    if (!ip) return false;
    return cidrMatchesIp(ip, parseCidr(cidrText));
  } catch {
    return false;
  }
}

/** Normalize a literal for display/logging: v4-mapped v6 folds to dotted v4. */
export function normalizeIp(text: string): string {
  const parsed = parseIp(text);
  if (!parsed) return text.trim();
  if (parsed.mappedFromV6) return ipv4ToString(parsed.value);
  return text.trim().toLowerCase();
}

export interface AccessEvaluation {
  allowed: boolean;
  reason: "denylist" | "allowlist" | "not-in-allowlist" | "default-allow" | "default-deny" | "invalid-ip";
  matchedCidr?: string;
  ip: string;
}

export interface CidrEngineOptions {
  allowlist?: string[];
  denylist?: string[];
  /** CIDRs (or bare IPs) of proxies whose XFF may be trusted. Default: none. */
  trustedProxies?: string[];
  /** Empty allowlist behaviour. Default true (back-compat allow). */
  defaultAllow?: boolean;
}

export interface ClientIpRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  remoteAddress?: string;
}

/**
 * Resolve the real client IP behind trusted proxies.
 *
 * X-Forwarded-For is honored ONLY when the immediate socket peer matches
 * `trustedProxies`. The chain is then walked right-to-left, skipping hops
 * that are themselves trusted proxies; the first untrusted address is the
 * client. An untrusted direct peer can never spoof its address this way.
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxies: string[],
): string {
  const remote = remoteAddress ? normalizeIp(remoteAddress) : "unknown";
  if (remote === "unknown" || trustedProxies.length === 0) return remote;
  const proxies = trustedProxies.map((p) => parseCidr(p));
  const isTrusted = (ipText: string): boolean => {
    const parsed = parseIp(ipText);
    return parsed !== null && proxies.some((c) => cidrMatchesIp(parsed, c));
  };
  if (!isTrusted(remote)) return remote;

  const raw = Array.isArray(forwardedFor) ? forwardedFor.join(",") : (forwardedFor ?? "");
  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && parseIp(s) !== null);
  if (entries.length === 0) return remote;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (!isTrusted(entries[i])) return normalizeIp(entries[i]);
  }
  return normalizeIp(entries[0]);
}

export interface PersistedCidrPolicy {
  allowlist: string[];
  denylist: string[];
  trustedProxies: string[];
  defaultAllow: boolean;
}

export class CidrAllowlistEngine {
  private allowlist: ParsedCidr[];
  private denylist: ParsedCidr[];
  private trustedProxies: string[];
  private defaultAllow: boolean;

  constructor(options: CidrEngineOptions = {}) {
    this.allowlist = (options.allowlist ?? []).map(parseCidr);
    this.denylist = (options.denylist ?? []).map(parseCidr);
    this.trustedProxies = [...(options.trustedProxies ?? [])];
    // Validate eagerly so misconfiguration fails at boot, not per-request.
    for (const p of this.trustedProxies) parseCidr(p);
    this.defaultAllow = options.defaultAllow ?? true;
  }

  setAllowlist(cidrs: string[]): void {
    this.allowlist = cidrs.map(parseCidr);
  }

  setDenylist(cidrs: string[]): void {
    this.denylist = cidrs.map(parseCidr);
  }

  setTrustedProxies(cidrs: string[]): void {
    for (const p of cidrs) parseCidr(p);
    this.trustedProxies = [...cidrs];
  }

  getAllowlist(): string[] {
    return this.allowlist.map((c) => c.raw);
  }

  getDenylist(): string[] {
    return this.denylist.map((c) => c.raw);
  }

  getTrustedProxies(): string[] {
    return [...this.trustedProxies];
  }

  /** Export the current CIDR policy for durable persistence. */
  exportPolicy(): PersistedCidrPolicy {
    return {
      allowlist: this.getAllowlist(),
      denylist: this.getDenylist(),
      trustedProxies: this.getTrustedProxies(),
      defaultAllow: this.defaultAllow,
    };
  }

  /** Replace the current CIDR policy from persisted state (validates before mutating). */
  importPolicy(policy: Partial<PersistedCidrPolicy>): void {
    if (!policy || typeof policy !== "object") return;
    const nextAllow = Array.isArray(policy.allowlist)
      ? policy.allowlist.filter((c): c is string => typeof c === "string").map(parseCidr)
      : this.allowlist;
    const nextDeny = Array.isArray(policy.denylist)
      ? policy.denylist.filter((c): c is string => typeof c === "string").map(parseCidr)
      : this.denylist;
    const nextProxies = Array.isArray(policy.trustedProxies)
      ? policy.trustedProxies.filter((c): c is string => typeof c === "string")
      : this.trustedProxies;
    for (const p of nextProxies) parseCidr(p);
    this.allowlist = nextAllow;
    this.denylist = nextDeny;
    this.trustedProxies = [...nextProxies];
    if (typeof policy.defaultAllow === "boolean") {
      this.defaultAllow = policy.defaultAllow;
    }
  }

  private matchIn(ipText: string, list: ParsedCidr[]): string | null {
    const ip = parseIp(ipText);
    if (!ip) return null;
    for (const cidr of list) if (cidrMatchesIp(ip, cidr)) return cidr.raw;
    return null;
  }

  matchesAllowlist(ip: string): boolean {
    return this.matchIn(ip, this.allowlist) !== null;
  }

  matchesDenylist(ip: string): boolean {
    return this.matchIn(ip, this.denylist) !== null;
  }

  isTrustedProxy(ip: string): boolean {
    const parsed = parseIp(ip);
    if (!parsed) return false;
    return this.trustedProxies.some((p) => cidrMatchesIp(parsed, parseCidr(p)));
  }

  /**
   * Denylist always wins. With a non-empty allowlist the default flips to
   * deny-unlisted; with an empty allowlist `defaultAllow` decides.
   */
  evaluate(ipText: string): AccessEvaluation {
    const ip = normalizeIp(ipText);
    if (!parseIp(ipText)) return { allowed: false, reason: "invalid-ip", ip };
    const denied = this.matchIn(ipText, this.denylist);
    if (denied) return { allowed: false, reason: "denylist", matchedCidr: denied, ip };
    if (this.allowlist.length > 0) {
      const allowedBy = this.matchIn(ipText, this.allowlist);
      if (allowedBy) return { allowed: true, reason: "allowlist", matchedCidr: allowedBy, ip };
      return { allowed: false, reason: "not-in-allowlist", ip };
    }
    return this.defaultAllow
      ? { allowed: true, reason: "default-allow", ip }
      : { allowed: false, reason: "default-deny", ip };
  }

  isAllowed(ip: string): boolean {
    return this.evaluate(ip).allowed;
  }

  /**
   * Trusted-proxy client IP extraction for an HTTP request-like object.
   * Replaces the unconditional-XFF logic of v7 ratelimit.ts `clientIp()`.
   */
  extractClientIp(req: ClientIpRequestLike): string {
    const remote = req.socket?.remoteAddress ?? req.remoteAddress;
    return resolveClientIp(remote, req.headers?.["x-forwarded-for"], this.trustedProxies);
  }

  /** Alias for extractClientIp(). */
  clientIp(req: ClientIpRequestLike): string {
    return this.extractClientIp(req);
  }
}

/** Standalone trusted-proxy extraction (no engine instance needed). */
export function extractClientIp(req: ClientIpRequestLike, trustedProxies: string[] = []): string {
  const remote = req.socket?.remoteAddress ?? req.remoteAddress;
  return resolveClientIp(remote, req.headers?.["x-forwarded-for"], trustedProxies);
}

// ---------------------------------------------------------------------------
// 4. HashChainedAuditLog — tamper-evident append-only ledger
// ---------------------------------------------------------------------------

export interface AuditEntryInput {
  kind: string;
  actor: string;
  deviceId?: string;
  sessionId?: string;
  ip?: string;
  geo?: string;
  authMethod?: string;
  result?: string;
  detail?: unknown;
  /** Epoch ms override (deterministic tests / backfill). */
  at?: number;
  /** Id override (deterministic tests). Default randomUUID. */
  id?: string;
}

export interface AuditEntry {
  seq: number;
  id: string;
  at: number;
  kind: string;
  actor: string;
  deviceId?: string;
  sessionId?: string;
  ip?: string;
  geo?: string;
  authMethod?: string;
  result?: string;
  detail?: unknown;
  prevHash: string;
  entryHash: string;
}

export interface AuditQueryFilter {
  kind?: string;
  actor?: string;
  deviceId?: string;
  sessionId?: string;
  result?: string;
  fromSeq?: number;
  toSeq?: number;
  /** Epoch ms range, inclusive. */
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
}

export interface ChainVerifyResult {
  ok: boolean;
  checked: number;
  firstErrorSeq?: number;
  error?: "seq-gap" | "prev-hash-mismatch" | "hash-mismatch";
  headHash?: string;
}

export interface AuditLogOptions {
  serverId?: string;
  now?: () => number;
}

const AUDIT_GENESIS_SALT = "yoyoremote-audit-genesis-v8";

function auditPayloadOf(source: {
  seq: number;
  id: string;
  at: number;
  kind: string;
  actor: string;
  deviceId?: string;
  sessionId?: string;
  ip?: string;
  geo?: string;
  authMethod?: string;
  result?: string;
  detail?: unknown;
  prevHash: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    seq: source.seq,
    id: source.id,
    at: source.at,
    kind: source.kind,
    actor: source.actor,
    prevHash: source.prevHash,
  };
  for (const key of ["deviceId", "sessionId", "ip", "geo", "authMethod", "result", "detail"] as const) {
    if (source[key] !== undefined) payload[key] = source[key];
  }
  return payload;
}

function computeEntryHash(prevHash: string, payload: Record<string, unknown>): string {
  return sha256Hex(`${prevHash}\n${canonicalStringify(payload)}`);
}

export class HashChainedAuditLog {
  readonly serverId: string;
  /** SHA-256("yoyoremote-audit-genesis-v8" || serverId). */
  readonly genesisHash: string;
  private readonly nowFn: () => number;
  private readonly ledger: AuditEntry[] = [];

  constructor(options: AuditLogOptions = {}) {
    this.serverId = options.serverId ?? "yoyoremote";
    this.genesisHash = sha256Hex(`${AUDIT_GENESIS_SALT}${this.serverId}`);
    this.nowFn = options.now ?? Date.now;
  }

  get length(): number {
    return this.ledger.length;
  }

  /** Hash of the newest entry (genesis when empty). */
  headHash(): string {
    return this.ledger.length > 0 ? this.ledger[this.ledger.length - 1].entryHash : this.genesisHash;
  }

  /** Alias for headHash(). */
  lastHash(): string {
    return this.headHash();
  }

  /** Deep copies of all entries (safe to mutate for tamper drills). */
  entries(): AuditEntry[] {
    return structuredClone(this.ledger);
  }

  /** Append one event. Returns a copy of the sealed entry. */
  append(input: AuditEntryInput): AuditEntry {
    const prevHash = this.headHash();
    const base = {
      seq: this.ledger.length + 1,
      id: input.id ?? randomUUID(),
      at: input.at ?? this.nowFn(),
      kind: input.kind,
      actor: input.actor,
      deviceId: input.deviceId,
      sessionId: input.sessionId,
      ip: input.ip,
      geo: input.geo,
      authMethod: input.authMethod,
      result: input.result,
      detail: input.detail,
      prevHash,
    };
    const entryHash = computeEntryHash(prevHash, auditPayloadOf(base));
    const entry: AuditEntry = { ...base, entryHash };
    // Drop undefined optionals so stored shape stays canonical.
    for (const key of Object.keys(entry) as Array<keyof AuditEntry>) {
      if (entry[key] === undefined) delete entry[key];
    }
    this.ledger.push(entry);
    return structuredClone(entry);
  }

  /** Alias for append(). */
  log(input: AuditEntryInput): AuditEntry {
    return this.append(input);
  }

  /**
   * Recompute the whole chain. Detects any single-field modification,
   * deletion, insertion or reordering. Pass an explicit entry list to
   * verify an export or a suspect copy; otherwise the live ledger is
   * verified. A list starting after seq 1 is anchored at its first
   * prevHash (segment verification).
   */
  verifyChain(entries: AuditEntry[] = this.ledger): ChainVerifyResult {
    let prevHash = entries.length > 0 && entries[0].seq !== 1 ? entries[0].prevHash : this.genesisHash;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const expectedSeq = entries[0].seq + i;
      if (entry.seq !== expectedSeq) {
        return { ok: false, checked: i, firstErrorSeq: entry.seq, error: "seq-gap" };
      }
      if (entry.prevHash !== prevHash) {
        return { ok: false, checked: i, firstErrorSeq: entry.seq, error: "prev-hash-mismatch" };
      }
      const recomputed = computeEntryHash(entry.prevHash, auditPayloadOf(entry));
      if (recomputed !== entry.entryHash) {
        return { ok: false, checked: i, firstErrorSeq: entry.seq, error: "hash-mismatch" };
      }
      prevHash = entry.entryHash;
    }
    return { ok: true, checked: entries.length, headHash: prevHash };
  }

  /** Alias for verifyChain(). */
  verify(entries?: AuditEntry[]): ChainVerifyResult {
    return this.verifyChain(entries);
  }

  /** Filtered query over copies of matching entries. */
  query(filter: AuditQueryFilter = {}): AuditEntry[] {
    const offset = filter.offset ?? 0;
    const matched = this.ledger.filter((e) => {
      if (filter.kind !== undefined && e.kind !== filter.kind) return false;
      if (filter.actor !== undefined && e.actor !== filter.actor) return false;
      if (filter.deviceId !== undefined && e.deviceId !== filter.deviceId) return false;
      if (filter.sessionId !== undefined && e.sessionId !== filter.sessionId) return false;
      if (filter.result !== undefined && e.result !== filter.result) return false;
      if (filter.fromSeq !== undefined && e.seq < filter.fromSeq) return false;
      if (filter.toSeq !== undefined && e.seq > filter.toSeq) return false;
      if (filter.from !== undefined && e.at < filter.from) return false;
      if (filter.to !== undefined && e.at > filter.to) return false;
      return true;
    });
    const sliced = filter.limit !== undefined ? matched.slice(offset, offset + filter.limit) : matched.slice(offset);
    return structuredClone(sliced);
  }

  /** JSON export: {serverId, genesisHash, headHash, count, exportedAt, entries}. */
  exportJson(filter: AuditQueryFilter = {}): string {
    const entries = this.query(filter);
    return JSON.stringify(
      {
        format: "yoyoremote-audit-export-v8",
        serverId: this.serverId,
        genesisHash: this.genesisHash,
        headHash: entries.length > 0 ? entries[entries.length - 1].entryHash : this.genesisHash,
        count: entries.length,
        exportedAt: this.nowFn(),
        entries,
      },
      null,
      2,
    );
  }

  /** RFC 4180 CSV export including prev_hash/entry_hash columns. */
  exportCsv(filter: AuditQueryFilter = {}): string {
    const header = "seq,id,at,kind,actor,deviceId,sessionId,ip,geo,authMethod,result,detail,prevHash,entryHash";
    const escape = (v: unknown): string => {
      if (v === undefined || v === null) return "";
      const s = typeof v === "string" ? v : JSON.stringify(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = this.query(filter).map((e) =>
      [
        e.seq,
        e.id,
        e.at,
        e.kind,
        e.actor,
        e.deviceId,
        e.sessionId,
        e.ip,
        e.geo,
        e.authMethod,
        e.result,
        e.detail,
        e.prevHash,
        e.entryHash,
      ]
        .map(escape)
        .join(","),
    );
    return [header, ...rows].join("\n") + "\n";
  }
}

/** Static helper: verify an arbitrary entry list against a genesis hash. */
export function verifyAuditEntries(entries: AuditEntry[], genesisHash: string): ChainVerifyResult {
  const log = new HashChainedAuditLog({ serverId: "" });
  // Anchor verification at the supplied genesis by patching the readonly.
  (log as { genesisHash: string }).genesisHash = genesisHash;
  return log.verifyChain(entries);
}

// ---------------------------------------------------------------------------
// 5. E2eeRekeyCoordinator — HKDF epoch schedule + rekey state machine
// ---------------------------------------------------------------------------

export interface RekeyRoomState {
  roomId: string;
  epoch: number;
  status: "established" | "rekey-pending";
  pendingEpoch?: number;
}

interface RekeyRoomRecord {
  roomId: string;
  epoch: number;
  key: Buffer;
  pending: { epoch: number; key: Buffer; saltHex: string; hkdfInfo: string } | null;
}

function zeroize(buf: Buffer): void {
  buf.fill(0);
}

export class E2eeRekeyCoordinator {
  private readonly rooms = new Map<string, RekeyRoomRecord>();

  /**
   * Derive the next epoch key from the previous chain key plus the public
   * rekey salt/info carried by `e2ee.rekey`. Both peers run this, so both
   * derive byte-identical keys.
   */
  static deriveEpochKey(prevKey: Buffer, saltHex: string, hkdfInfo: string, length = 32): Buffer {
    return hkdfSha256(prevKey, Buffer.from(saltHex, "hex"), hkdfInfo, length);
  }

  /** Derive per-direction keys from an epoch key. */
  static deriveDirectionKeys(
    epochKey: Buffer,
    infoBase: string,
  ): { controllerToAgent: Buffer; agentToController: Buffer } {
    return {
      controllerToAgent: hkdfSha256(epochKey, Buffer.alloc(0), `${infoBase}:c2a`, 32),
      agentToController: hkdfSha256(epochKey, Buffer.alloc(0), `${infoBase}:a2c`, 32),
    };
  }

  /**
   * Establish epoch 0 for a room from initial key material (e.g. the ECDH
   * secret). The salt binds room + epoch so identical IKM in different
   * rooms still yields different keys.
   */
  establish(roomId: string, ikm: Buffer | string): { roomId: string; epoch: number; key: Buffer } {
    const existing = this.rooms.get(roomId);
    if (existing) zeroize(existing.key);
    const salt = sha256Buf(`yoyoremote-e2ee-v8:${roomId}:0`);
    const key = hkdfSha256(ikm, salt, `yoyoremote-e2ee-v8:${roomId}:epoch:0`, 32);
    this.rooms.set(roomId, { roomId, epoch: 0, key, pending: null });
    return { roomId, epoch: 0, key: Buffer.from(key) };
  }

  /** Alias for establish(). */
  initRoom(roomId: string, ikm: Buffer | string): { roomId: string; epoch: number; key: Buffer } {
    return this.establish(roomId, ikm);
  }

  hasRoom(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  /** Current epoch key (copy — safe for callers to retain). */
  getKey(roomId: string): Buffer | null {
    const room = this.rooms.get(roomId);
    return room ? Buffer.from(room.key) : null;
  }

  getEpoch(roomId: string): number | null {
    return this.rooms.get(roomId)?.epoch ?? null;
  }

  getState(roomId: string): RekeyRoomState | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    return {
      roomId,
      epoch: room.epoch,
      status: room.pending ? "rekey-pending" : "established",
      pendingEpoch: room.pending?.epoch,
    };
  }

  private promote(room: RekeyRoomRecord, newKey: Buffer, epoch: number): void {
    zeroize(room.key);
    room.key = newKey;
    room.epoch = epoch;
    room.pending = null;
  }

  /**
   * Initiator side: build an `e2ee.rekey` message for the next epoch and
   * stash the derived key as pending. The current key stays live until
   * handleRekeyAck() promotes the pending one.
   */
  initiateRekey(
    roomId: string,
    options: { saltHex?: string; hkdfInfo?: string } = {},
  ): E2eeRekeyMsg {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`E2eeRekeyCoordinator: unknown room ${JSON.stringify(roomId)}`);
    if (room.pending) {
      throw new Error(`E2eeRekeyCoordinator: rekey already pending for epoch ${room.pending.epoch}`);
    }
    const epoch = room.epoch + 1;
    const saltHex = options.saltHex ?? randomBytes(16).toString("hex");
    const hkdfInfo = options.hkdfInfo ?? `yoyoremote-e2ee-rekey:${roomId}:${epoch}`;
    const msg: E2eeRekeyMsg = { v: 1, type: "e2ee.rekey", roomId, epoch, saltHex, hkdfInfo };
    if (!isE2eeRekeyMsg(msg)) throw new Error("E2eeRekeyCoordinator: generated rekey message failed validation");
    room.pending = {
      epoch,
      key: E2eeRekeyCoordinator.deriveEpochKey(room.key, saltHex, hkdfInfo),
      saltHex,
      hkdfInfo,
    };
    return msg;
  }

  /**
   * Receiver side: validate an `e2ee.rekey`, derive the next epoch key and
   * switch to it. Epochs must be exactly current+1 (fail-closed); anything
   * else yields a negative ack. If this same coordinator initiated the
   * rekey, a matching message promotes the pending key instead.
   */
  handleRekey(roomId: string, msg: unknown): E2eeRekeyAckMsg {
    const fail = (message: string, epoch: number): E2eeRekeyAckMsg => ({
      v: 1,
      type: "e2ee.rekey.ack",
      roomId,
      epoch,
      ok: false,
      message,
    });
    if (!isE2eeRekeyMsg(msg)) return fail("invalid-rekey-message", 0);
    if (msg.roomId !== roomId) return fail("room-mismatch", msg.epoch);
    const room = this.rooms.get(roomId);
    if (!room) return fail("unknown-room", msg.epoch);

    // Same-coordinator echo of our own initiation: confirm the pending key.
    if (room.pending && room.pending.epoch === msg.epoch) {
      const derived = E2eeRekeyCoordinator.deriveEpochKey(room.key, msg.saltHex, msg.hkdfInfo);
      const matches = derived.length === room.pending.key.length && timingSafeEqual(derived, room.pending.key);
      zeroize(derived);
      if (!matches) return fail("pending-key-mismatch", msg.epoch);
      const pendingKey = room.pending.key;
      this.promote(room, pendingKey, msg.epoch);
      return { v: 1, type: "e2ee.rekey.ack", roomId, epoch: msg.epoch, ok: true };
    }

    if (msg.epoch !== room.epoch + 1) {
      return fail(`unexpected-epoch: expected ${room.epoch + 1}, got ${msg.epoch}`, msg.epoch);
    }
    const nextKey = E2eeRekeyCoordinator.deriveEpochKey(room.key, msg.saltHex, msg.hkdfInfo);
    this.promote(room, nextKey, msg.epoch);
    return { v: 1, type: "e2ee.rekey.ack", roomId, epoch: msg.epoch, ok: true };
  }

  /**
   * Initiator side: apply an `e2ee.rekey.ack`. On success the pending key
   * is promoted and the old epoch key zeroized; on failure the pending
   * state is discarded and the old key remains (fail-closed: callers
   * should tear the session down on repeated failure).
   */
  handleRekeyAck(roomId: string, ack: unknown): { ok: boolean; epoch: number | null; message?: string } {
    if (!isE2eeRekeyAckMsg(ack)) return { ok: false, epoch: null, message: "invalid-ack-message" };
    if (ack.roomId !== roomId) return { ok: false, epoch: ack.epoch, message: "room-mismatch" };
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, epoch: ack.epoch, message: "unknown-room" };
    if (!room.pending) return { ok: false, epoch: ack.epoch, message: "no-rekey-pending" };
    if (ack.epoch !== room.pending.epoch) {
      return { ok: false, epoch: ack.epoch, message: `ack-epoch-mismatch: pending ${room.pending.epoch}` };
    }
    if (!ack.ok) {
      zeroize(room.pending.key);
      room.pending = null;
      return { ok: false, epoch: room.epoch, message: ack.message ?? "peer-rejected-rekey" };
    }
    const pendingKey = room.pending.key;
    const epoch = room.pending.epoch;
    this.promote(room, pendingKey, epoch);
    return { ok: true, epoch };
  }

  /** Tear down a room, zeroizing all key material. */
  closeRoom(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    zeroize(room.key);
    if (room.pending) zeroize(room.pending.key);
    this.rooms.delete(roomId);
    return true;
  }
}

/** Standalone epoch-key derivation (see E2eeRekeyCoordinator.deriveEpochKey). */
export function deriveEpochKey(prevKey: Buffer, saltHex: string, hkdfInfo: string, length = 32): Buffer {
  return E2eeRekeyCoordinator.deriveEpochKey(prevKey, saltHex, hkdfInfo, length);
}

// ---------------------------------------------------------------------------
// 6. WatermarkPolicyEngine — dynamic anti-leak watermark config
// ---------------------------------------------------------------------------

export interface WatermarkContext {
  user?: string;
  username?: string;
  ip?: string;
  deviceId?: string;
  deviceName?: string;
  roomId?: string;
  sessionId?: string;
  /** Epoch ms, Date, or pre-formatted string. */
  timestamp?: number | Date | string;
}

export interface WatermarkPolicy {
  enabled?: boolean;
  opacity?: number;
  density?: number;
  rotateDeg?: number;
  rotationDeg?: number;
  template?: string;
  text?: string;
}

export interface WatermarkEngineOptions extends WatermarkPolicy {
  /** Default template when neither engine nor call-site policy sets one. */
  template?: string;
}

const DEFAULT_WATERMARK_TEMPLATE = "{user} · {deviceId} · {roomId} · {ip} · {timestamp}";

function formatWatermarkTimestamp(value: WatermarkContext["timestamp"]): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  return new Date(value).toISOString();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class WatermarkPolicyEngine {
  private policy: Required<Pick<WatermarkPolicy, "enabled" | "opacity" | "density" | "rotateDeg">> & { template: string };

  constructor(options: WatermarkEngineOptions = {}) {
    this.policy = {
      enabled: options.enabled ?? true,
      opacity: clamp(options.opacity ?? 0.12, 0, 1),
      density: clamp(options.density ?? 0.5, 0, 1),
      rotateDeg: clamp(options.rotateDeg ?? options.rotationDeg ?? -30, -180, 180),
      template: options.template ?? options.text ?? DEFAULT_WATERMARK_TEMPLATE,
    };
  }

  /** Update engine-default policy fields. */
  setPolicy(policy: WatermarkPolicy): void {
    if (policy.enabled !== undefined) this.policy.enabled = policy.enabled;
    if (policy.opacity !== undefined) this.policy.opacity = clamp(policy.opacity, 0, 1);
    if (policy.density !== undefined) this.policy.density = clamp(policy.density, 0, 1);
    const rotate = policy.rotateDeg ?? policy.rotationDeg;
    if (rotate !== undefined) this.policy.rotateDeg = clamp(rotate, -180, 180);
    const template = policy.template ?? policy.text;
    if (template !== undefined) this.policy.template = template;
  }

  getPolicy(): { enabled: boolean; opacity: number; density: number; rotateDeg: number; template: string } {
    return { ...this.policy };
  }

  /**
   * Interpolate {user} {username} {ip} {deviceId} {deviceName} {roomId}
   * {sessionId} {timestamp} into a template. Missing values render empty;
   * unknown placeholders are left untouched.
   */
  interpolate(template: string, ctx: WatermarkContext): string {
    const user = ctx.user ?? ctx.username ?? "";
    const values: Record<string, string> = {
      user,
      username: user,
      ip: ctx.ip ?? "",
      deviceId: ctx.deviceId ?? "",
      deviceName: ctx.deviceName ?? "",
      roomId: ctx.roomId ?? "",
      sessionId: ctx.sessionId ?? "",
      timestamp: formatWatermarkTimestamp(ctx.timestamp),
    };
    return template.replace(/\{(\w+)\}/g, (whole, key: string) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : whole,
    );
  }

  /** Render watermark text for a context under a template. */
  renderText(ctx: WatermarkContext, template: string = this.policy.template): string {
    return this.interpolate(template, ctx).slice(0, 128);
  }

  /**
   * Build a protocol `security.watermark.config` message. Text is rendered
   * from the effective template and truncated to the 128-char protocol cap.
   */
  buildConfig(roomId: string, ctx: WatermarkContext = {}, policy: WatermarkPolicy = {}): SecurityWatermarkConfigMsg {
    const template = policy.template ?? policy.text ?? this.policy.template;
    const rotation = policy.rotateDeg ?? policy.rotationDeg ?? this.policy.rotateDeg;
    const msg: SecurityWatermarkConfigMsg = {
      v: 1,
      type: "security.watermark.config",
      roomId,
      enabled: policy.enabled ?? this.policy.enabled,
      text: this.interpolate(template, { ...ctx, roomId: ctx.roomId ?? roomId }).slice(0, 128),
      opacity: clamp(policy.opacity ?? this.policy.opacity, 0, 1),
      density: clamp(policy.density ?? this.policy.density, 0, 1),
      rotateDeg: clamp(rotation, -180, 180),
    };
    if (!isSecurityWatermarkConfigMsg(msg)) {
      throw new Error("WatermarkPolicyEngine: generated config failed protocol validation");
    }
    return msg;
  }

  /** Alias for buildConfig(). */
  buildWatermarkConfig(roomId: string, ctx: WatermarkContext = {}, policy: WatermarkPolicy = {}): SecurityWatermarkConfigMsg {
    return this.buildConfig(roomId, ctx, policy);
  }

  /** Alias for buildConfig(). */
  configFor(roomId: string, ctx: WatermarkContext = {}, policy: WatermarkPolicy = {}): SecurityWatermarkConfigMsg {
    return this.buildConfig(roomId, ctx, policy);
  }
}

// ---------------------------------------------------------------------------
// 7. ZeroTrustEngine — facade for server/index.ts & hub.ts wiring
// ---------------------------------------------------------------------------

export interface PersistedZeroTrustState {
  totp: PersistedTotpRecord[];
  cidr: PersistedCidrPolicy;
}

export interface ZeroTrustOptions {
  serverId?: string;
  totp?: TotpOptions;
  sessions?: SessionStoreOptions;
  /** Convenience CIDR options merged over `cidr`. */
  allowlist?: string[];
  denylist?: string[];
  trustedProxies?: string[];
  defaultAllow?: boolean;
  cidr?: CidrEngineOptions;
  audit?: AuditLogOptions;
  watermark?: WatermarkEngineOptions;
}

export class ZeroTrustEngine {
  readonly totp: TotpEngine;
  readonly sessions: RevocableSessionStore;
  readonly cidr: CidrAllowlistEngine;
  readonly audit: HashChainedAuditLog;
  readonly rekey: E2eeRekeyCoordinator;
  readonly watermark: WatermarkPolicyEngine;

  constructor(options: ZeroTrustOptions = {}) {
    this.totp = new TotpEngine(options.totp ?? {});
    this.sessions = new RevocableSessionStore(options.sessions ?? {});
    this.cidr = new CidrAllowlistEngine({
      allowlist: options.cidr?.allowlist ?? options.allowlist ?? [],
      denylist: options.cidr?.denylist ?? options.denylist ?? [],
      trustedProxies: options.cidr?.trustedProxies ?? options.trustedProxies ?? [],
      defaultAllow: options.cidr?.defaultAllow ?? options.defaultAllow ?? true,
    });
    this.audit = new HashChainedAuditLog({ serverId: options.serverId, ...(options.audit ?? {}) });
    this.rekey = new E2eeRekeyCoordinator();
    this.watermark = new WatermarkPolicyEngine(options.watermark ?? {});
  }

  // Friendly aliases so wiring code can use either naming style.
  get totpEngine(): TotpEngine {
    return this.totp;
  }
  get sessionStore(): RevocableSessionStore {
    return this.sessions;
  }
  get cidrEngine(): CidrAllowlistEngine {
    return this.cidr;
  }
  get auditLog(): HashChainedAuditLog {
    return this.audit;
  }
  get rekeyCoordinator(): E2eeRekeyCoordinator {
    return this.rekey;
  }
  get watermarkEngine(): WatermarkPolicyEngine {
    return this.watermark;
  }

  /** Trusted-proxy aware client IP (use for rate-limit buckets + audit). */
  clientIp(req: ClientIpRequestLike): string {
    return this.cidr.extractClientIp(req);
  }

  /** Evaluate the CIDR policy for an IP. */
  evaluateAccess(ip: string): AccessEvaluation {
    return this.cidr.evaluate(ip);
  }

  /** Append a security audit event (login, 2FA, denial, rekey, ...). */
  auditEvent(kind: string, actor: string, extra: Omit<AuditEntryInput, "kind" | "actor"> = {}): AuditEntry {
    return this.audit.append({ kind, actor, ...extra });
  }

  /** Create a revocable session token for an authenticated user. */
  createSession(input: CreateSessionInput): CreatedSession {
    return this.sessions.createSession(input);
  }

  /** Resolve a bearer token to its session (null when invalid/revoked). */
  resolveSession(token: string | null | undefined, options?: Parameters<RevocableSessionStore["resolve"]>[1]): SessionInfo | null {
    return this.sessions.resolve(token, options);
  }

  /** Build the watermark config to send at room start. */
  watermarkConfig(roomId: string, ctx: WatermarkContext = {}, policy: WatermarkPolicy = {}): SecurityWatermarkConfigMsg {
    return this.watermark.buildConfig(roomId, ctx, policy);
  }

  /** Export durable Zero-Trust state (TOTP enrollments + CIDR policy). */
  exportState(): PersistedZeroTrustState {
    return {
      totp: this.totp.exportRecords(),
      cidr: this.cidr.exportPolicy(),
    };
  }

  /** Hydrate durable Zero-Trust state (TOTP enrollments + CIDR policy). */
  importState(state: Partial<PersistedZeroTrustState> | null | undefined): void {
    if (!state || typeof state !== "object") return;
    if (Array.isArray(state.totp)) {
      this.totp.importRecords(state.totp);
    }
    if (state.cidr && typeof state.cidr === "object") {
      this.cidr.importPolicy(state.cidr);
    }
  }
}
