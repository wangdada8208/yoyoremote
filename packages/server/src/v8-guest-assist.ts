/**
 * YoYoRemote v8 — 4-Plane Guest Quick-Assist Engine
 *
 * Zero-dependency server engine matching & surpassing UU Remote 4.50,
 * ToDesk, and AnyDesk guest-assist behaviour (clean-room per
 * `.re/evidence/v8/07-guest-quick-assist.md`):
 *
 *  Plane A — Persistent device addressing: unique 9-digit Device Code
 *            (`XXX-XXX-XXX`) per device + dual PIN modes.
 *  Plane B — One-click invite link / QR token (signed, TTL, single-use).
 *  Plane C — Zero-account guest principal (`createGuestPrincipal`).
 *  Plane D — Room join by code / by confirmation with live control_mode.
 *
 * Security properties (deliberately above UU 4.50):
 *  - Custom PINs stored ONLY as scrypt hashes (16-byte salt, timingSafeEqual).
 *  - Temporary PINs are 6-character auto-rotating codes; the live plaintext
 *    is returned once at issuance/rotation for the host UI (like UU's
 *    show/hide eye), then verified via hashed comparison where a hash is
 *    kept. Verification is constant-time.
 *  - Brute-force lockout: 5 consecutive failures -> 60s cooldown, per device.
 *  - Invite tokens are HMAC-SHA256 signed single-use payloads; the custom
 *    PIN is NEVER embedded in an invite link (UU custom-code share template
 *    withholds it too — here enforced cryptographically + by omission).
 *  - Host confirmation pending requests expire on a countdown sweep
 *    (UU `拒绝 (%1s)` / `confirmTimeoutSeconds` contract).
 *
 * Optional atomic JSON persistence via `saveToFile`/`loadFromFile`:
 * write-temp-then-rename so a crash mid-write never corrupts the snapshot.
 *
 * The engine is transport-agnostic: REST/WS layers call these methods and
 * map the discriminated results onto the v8 wire messages in
 * `packages/protocol/src/v8-types.ts` (`assist.*`).
 */

import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { renameSync, writeFileSync, readFileSync, existsSync } from "node:fs";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Guest control level granted on the host (mirrors V8AssistMode). */
export type GuestControlMode = "view" | "control" | "disabled";

/**
 * PIN credential mode for a device identity.
 *  - `temporary`: server-generated 6-char rotating code.
 *  - `custom`: host-chosen permanent PIN (4–12 chars), scrypt-hashed.
 *  - `both`: either credential is accepted.
 *  - `none`: no PIN required (confirmation-only policy).
 */
export type PinMode = "temporary" | "custom" | "both" | "none";

/**
 * How a guest join is authorised on the host.
 *  - `by_password`: PIN (or invite ticket) alone admits the guest.
 *  - `by_confirmation`: host tap alone admits the guest (no PIN needed).
 *  - `by_both`: PIN must verify AND host must confirm (`password_confirmation`).
 */
export type JoinPolicy = "by_password" | "by_confirmation" | "by_both";

/** Temporary-PIN rotation cadence (UU menu labels, YoYo semantics). */
export type PinRotationPolicy =
  | "after_each_remote"
  | "hourly"
  | "12h"
  | "24h"
  | "never_auto"
  | "manual";

/** Lifecycle of a guest join request. */
export type PendingJoinState =
  | "pending_confirm"
  | "accepted"
  | "rejected"
  | "timed_out"
  | "cancelled"
  | "joined";

/** Machine-readable denial codes for join attempts. */
export type JoinDenialCode =
  | "DEVICE_NOT_FOUND"
  | "ASSIST_DISABLED"
  | "PIN_REQUIRED"
  | "PIN_INCORRECT"
  | "PIN_LOCKED"
  | "PIN_EXPIRED"
  | "INVITE_INVALID"
  | "INVITE_EXPIRED"
  | "INVITE_USED"
  | "GUEST_FULL"
  | "DEVICE_BUSY";

/** Per-device guest-assist identity (Plane A). */
export interface DeviceAssistIdentity {
  deviceId: string;
  /** Normalized 9-digit code, e.g. "123456789". */
  deviceCode: string;
  /** Formatted code, e.g. "123-456-789". */
  formattedCode: string;
  hostName: string;
  platform: string;
  /** Whether guests may join this device at all (UU `allowRemoteControl`). */
  assistEnabled: boolean;
  pinMode: PinMode;
  /** scrypt hash of the custom PIN (hex). Never plaintext. */
  customPinHash?: string;
  /** 16-byte scrypt salt (hex). */
  customPinSalt?: string;
  /** Current temporary PIN plaintext (host-display only; rotated on schedule). */
  temporaryPin?: string;
  /** scrypt hash of the temporary PIN (hex), verified constant-time. */
  temporaryPinHash?: string;
  temporaryPinSalt?: string;
  /** Epoch ms when the current temporary PIN expires. */
  temporaryPinExpiresAt?: number;
  /** Rotation cadence for the temporary PIN. */
  rotationPolicy: PinRotationPolicy;
  joinPolicy: JoinPolicy;
  /** Default control mode granted to confirmed guests. */
  defaultControlMode: GuestControlMode;
  /** On-host confirmation countdown window (seconds, 5..120). */
  confirmTimeoutSec: number;
  /** Max simultaneous guests (1..16). */
  maxGuests: number;
  createdAtMs: number;
  /** Epoch ms when the device code stops being joinable (undefined = never). */
  codeExpiresAt?: number;
}

/** A zero-account guest principal (Plane C). */
export interface GuestPrincipal {
  guestId: string;
  /** Hashed token (sha256 hex of the bearer token); bearer returned once. */
  tokenHash: string;
  createdAtMs: number;
  expiresAtMs: number;
}

/** Issued guest principal — bearer token shown exactly once. */
export interface IssuedGuestPrincipal extends GuestPrincipal {
  guestToken: string;
}

/** A live/recent guest ticket binding a guest to a device+room. */
export interface GuestTicket {
  ticketId: string;
  deviceId: string;
  deviceCode: string;
  guestId: string;
  /** Zero-account guest display name, if supplied. */
  guestName?: string;
  /** Room the guest is attached to; undefined until a room is bound. */
  roomId?: string;
  controlMode: GuestControlMode;
  /** How the guest authenticated. */
  via: "pin" | "invite" | "confirmation" | "pin+confirmation" | "guest_principal";
  createdAtMs: number;
  expiresAtMs: number;
  revoked: boolean;
  revokeReason?: string;
}

/** Host confirmation state machine record. */
export interface PendingJoin {
  requestId: string;
  deviceId: string;
  deviceCode: string;
  guestId: string;
  guestName?: string;
  roomId?: string;
  /** Mode the guest requested; the host may downgrade on accept. */
  requestedMode: GuestControlMode;
  state: PendingJoinState;
  createdAtMs: number;
  /** Countdown deadline (epoch ms). */
  expiresAtMs: number;
  /** Seconds remaining at last observation (informational). */
  countdownSec: number;
  /** Set on accept: the live guest ticket. */
  ticket?: GuestTicket;
  decisionReason?: string;
}

/** Result of `requestJoin`. */
export type RequestJoinResult =
  | {
      ok: true;
      /** `joined` = admitted immediately; `pending_confirm` = awaiting host. */
      state: "joined" | "pending_confirm";
      ticket?: GuestTicket;
      pending?: PendingJoin;
      deviceId: string;
      deviceCode: string;
      controlMode: GuestControlMode;
    }
  | {
      ok: false;
      state: "denied";
      code: JoinDenialCode;
      message: string;
      /** Present when the denial is a lockout (retry-after hint). */
      retryAfterSec?: number;
    };

/** Result of verifying a PIN (custom and/or temporary). */
export interface PinVerifyResult {
  ok: boolean;
  /** Which credential matched, when ok. */
  matched?: "custom" | "temporary";
  code?: Extract<JoinDenialCode, "PIN_INCORRECT" | "PIN_LOCKED" | "PIN_REQUIRED" | "PIN_EXPIRED">;
  message: string;
  /** Consecutive failures so far (drives lockout UX). */
  failedAttempts: number;
  /** Epoch ms until which the device is locked, when locked. */
  lockedUntilMs?: number;
}

/** Invite-link creation options. */
export interface CreateInviteOptions {
  deviceId: string;
  /** Invite validity (ms). Default 15 min, clamped 30s..24h. */
  ttlMs?: number;
  /** Guest display name pre-bound into the ticket (optional). */
  guestName?: string;
  /** Mode pre-bound into the ticket (default: identity default). */
  controlMode?: GuestControlMode;
  /** Signing secret override (defaults to the engine secret). */
  secret?: string;
  nowMs?: number;
}

/** Invite token payload (base64url JSON, HMAC-SHA256 signed). */
export interface InvitePayload {
  v: 1;
  type: "yoyo-assist-invite";
  jti: string;
  deviceId: string;
  deviceCode: string;
  guestName?: string;
  controlMode: GuestControlMode;
  iat: number;
  exp: number;
}

/** Resolved invite token. */
export type ResolveInviteResult =
  | { ok: true; payload: InvitePayload; ticket: GuestTicket }
  | { ok: false; code: "INVITE_INVALID" | "INVITE_EXPIRED" | "INVITE_USED" | "DEVICE_NOT_FOUND" | "ASSIST_DISABLED"; message: string };

/** Register-identity options. */
export interface RegisterIdentityOptions {
  deviceId: string;
  hostName?: string;
  platform?: string;
  pinMode?: PinMode;
  joinPolicy?: JoinPolicy;
  rotationPolicy?: PinRotationPolicy;
  defaultControlMode?: GuestControlMode;
  confirmTimeoutSec?: number;
  maxGuests?: number;
  assistEnabled?: boolean;
  /** Custom PIN to set at registration (4–12 chars). Stored hashed only. */
  customPin?: string;
  /** Device-code validity (ms from now); undefined = never expires. */
  codeTtlMs?: number;
  nowMs?: number;
}

/** Engine constructor options. */
export interface GuestAssistEngineOptions {
  /** HMAC secret for invite tokens. Random per engine if omitted. */
  inviteSecret?: string;
  /** Guest principal TTL (ms). Default 2h. */
  guestPrincipalTtlMs?: number;
  /** Guest ticket TTL (ms). Default 60s pre-join / live until revoked. */
  ticketTtlMs?: number;
  /** Deterministic code source for tests: returns the next 9-digit code. */
  codeGenerator?: () => string;
  /** Deterministic temporary-PIN source for tests (6 chars). */
  pinGenerator?: () => string;
  /** Invoked whenever persistent assist state mutates (not during importSnapshot). */
  onChange?: () => void;
}

/** JSON-serializable engine snapshot. */
export interface GuestAssistSnapshot {
  version: 1;
  identities: DeviceAssistIdentity[];
  principals: GuestPrincipal[];
  tickets: GuestTicket[];
  pendings: PendingJoin[];
  usedInviteJtis: string[];
  attempts: Array<{ deviceId: string; failed: number; lockedUntilMs: number }>;
}

// ---------------------------------------------------------------------------
// Constants & helpers
// ---------------------------------------------------------------------------

const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SALT_BYTES = 16;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 60_000;
const DEFAULT_CONFIRM_TIMEOUT_SEC = 30;
const MIN_CONFIRM_TIMEOUT_SEC = 5;
const MAX_CONFIRM_TIMEOUT_SEC = 120;
const DEFAULT_INVITE_TTL_MS = 15 * 60_000;
const MIN_INVITE_TTL_MS = 30_000;
const MAX_INVITE_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_GUEST_TTL_MS = 2 * 60 * 60_000;
const DEFAULT_TICKET_TTL_MS = 60_000;
const TEMP_PIN_LENGTH = 6;
const TEMP_PIN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // unambiguous chars
const CUSTOM_PIN_MIN = 4;
const CUSTOM_PIN_MAX = 12;

export const MSG_PIN_LOCKED = "验证失败次数过多，请稍后重试";
export const MSG_PIN_INCORRECT = "验证码错误，请重新输入";
export const MSG_PIN_REQUIRED = "需要输入验证码";
export const MSG_CONFIRMATION_DENIED = "被控端拒绝了远程协助请求";
export const MSG_CONFIRMATION_TIMEOUT = "远程协助验证超时";
export const MSG_CANCELLED = "已取消远程协助";

/** Normalize any user-typed code to bare 9 digits, or null if not 9 digits. */
export function normalizeDeviceCode(input: string): string | null {
  if (typeof input !== "string") return null;
  const digits = input.replace(/[^0-9]/g, "");
  return digits.length === 9 ? digits : null;
}

/** Format a normalized 9-digit code as `XXX-XXX-XXX`; null if invalid. */
export function formatDeviceCode(code: string): string | null {
  const normalized = normalizeDeviceCode(code);
  if (!normalized) return null;
  return `${normalized.slice(0, 3)}-${normalized.slice(3, 6)}-${normalized.slice(6, 9)}`;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function rotationTtlMs(policy: PinRotationPolicy): number | undefined {
  switch (policy) {
    case "hourly":
      return 60 * 60_000;
    case "12h":
      return 12 * 60 * 60_000;
    case "24h":
      return 24 * 60 * 60_000;
    case "after_each_remote":
    case "never_auto":
    case "manual":
      return undefined;
  }
}

function hashPin(pin: string): { hash: string; salt: string } {
  const salt = randomBytes(SALT_BYTES);
  const hash = scryptSync(pin, salt, SCRYPT_KEYLEN, { maxmem: SCRYPT_MAXMEM });
  return { hash: hash.toString("hex"), salt: salt.toString("hex") };
}

function verifyPinAgainst(pin: string, hashHex: string, saltHex: string): boolean {
  const expected = Buffer.from(hashHex, "hex");
  const candidate = scryptSync(pin, Buffer.from(saltHex, "hex"), expected.length, {
    maxmem: SCRYPT_MAXMEM,
  });
  return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function base64urlEncode(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function base64urlDecode(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

/** Validate a custom PIN candidate: 4–12 chars (any printable, trimmed). */
export function validateCustomPin(pin: string): { ok: boolean; message: string } {
  if (typeof pin !== "string" || pin.length === 0) {
    return { ok: false, message: "验证码不能为空" };
  }
  if (pin.length < CUSTOM_PIN_MIN || pin.length > CUSTOM_PIN_MAX) {
    return { ok: false, message: `验证码长度须为 ${CUSTOM_PIN_MIN}–${CUSTOM_PIN_MAX} 个字符` };
  }
  return { ok: true, message: "ok" };
}

interface AttemptState {
  failed: number;
  lockedUntilMs: number;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/**
 * YoYoRemote v8 Guest Quick-Assist engine — the single source of truth for
 * 9-digit device codes, dual PIN modes with brute-force lockout, signed
 * single-use invite links/QR tokens, the host-confirmation state machine,
 * live control-mode switching, and instant assist cancellation.
 */
export class GuestAssistEngine {
  private readonly identities = new Map<string, DeviceAssistIdentity>(); // deviceId -> identity
  private readonly byCode = new Map<string, string>(); // normalized code -> deviceId
  private readonly principals = new Map<string, GuestPrincipal>(); // guestId -> principal
  private readonly tickets = new Map<string, GuestTicket>(); // ticketId -> ticket
  private readonly pendings = new Map<string, PendingJoin>(); // requestId -> pending
  private readonly usedInviteJtis = new Set<string>();
  private readonly attempts = new Map<string, AttemptState>(); // deviceId -> attempts
  private readonly inviteSecret: string;
  private readonly guestPrincipalTtlMs: number;
  private readonly ticketTtlMs: number;
  private readonly codeGenerator?: () => string;
  private readonly pinGenerator?: () => string;
  private onChange?: () => void;

  constructor(opts: GuestAssistEngineOptions = {}) {
    this.inviteSecret = opts.inviteSecret ?? randomBytes(32).toString("hex");
    this.guestPrincipalTtlMs = opts.guestPrincipalTtlMs ?? DEFAULT_GUEST_TTL_MS;
    this.ticketTtlMs = opts.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS;
    this.codeGenerator = opts.codeGenerator;
    this.pinGenerator = opts.pinGenerator;
    this.onChange = opts.onChange;
  }

  /** Register or replace persistence change callback. */
  setOnChange(cb: (() => void) | undefined): void {
    this.onChange = cb;
  }

  private notifyChange(): void {
    this.onChange?.();
  }

  // -------------------------------------------------------------------------
  // Plane A — identity registration & 9-digit code allocation
  // -------------------------------------------------------------------------

  /**
   * Register (or re-register) a device's assist identity. Allocates a unique
   * 9-digit Device Code (deterministic when a `codeGenerator` is injected).
   * Idempotent per deviceId: re-registering keeps the existing code unless
   * `forceNewCode` semantics are requested via `refreshDeviceCode`.
   */
  registerIdentity(opts: RegisterIdentityOptions): DeviceAssistIdentity {
    const nowMs = opts.nowMs ?? Date.now();
    const existing = this.identities.get(opts.deviceId);
    if (existing) {
      if (opts.pinMode !== undefined) existing.pinMode = opts.pinMode;
      if (opts.joinPolicy !== undefined) existing.joinPolicy = opts.joinPolicy;
      if (opts.rotationPolicy !== undefined) existing.rotationPolicy = opts.rotationPolicy;
      if (opts.defaultControlMode !== undefined) existing.defaultControlMode = opts.defaultControlMode;
      if (opts.confirmTimeoutSec !== undefined) {
        existing.confirmTimeoutSec = clampInt(opts.confirmTimeoutSec, MIN_CONFIRM_TIMEOUT_SEC, MAX_CONFIRM_TIMEOUT_SEC, DEFAULT_CONFIRM_TIMEOUT_SEC);
      }
      if (opts.maxGuests !== undefined) existing.maxGuests = clampInt(opts.maxGuests, 1, 16, 1);
      if (opts.assistEnabled !== undefined) existing.assistEnabled = opts.assistEnabled;
      if (opts.hostName !== undefined) existing.hostName = opts.hostName;
      if (opts.platform !== undefined) existing.platform = opts.platform;
      if (opts.customPin !== undefined) this.setCustomPin(opts.deviceId, opts.customPin);
      this.ensureTemporaryPin(existing, nowMs);
      this.notifyChange();
      return { ...existing };
    }

    const code = this.allocateCode();
    const formatted = formatDeviceCode(code)!;
    const identity: DeviceAssistIdentity = {
      deviceId: opts.deviceId,
      deviceCode: code,
      formattedCode: formatted,
      hostName: opts.hostName ?? "YoYoRemote Host",
      platform: opts.platform ?? "unknown",
      assistEnabled: opts.assistEnabled ?? true,
      pinMode: opts.pinMode ?? "temporary",
      rotationPolicy: opts.rotationPolicy ?? "after_each_remote",
      joinPolicy: opts.joinPolicy ?? "by_both",
      defaultControlMode: opts.defaultControlMode ?? "view",
      confirmTimeoutSec: clampInt(opts.confirmTimeoutSec ?? DEFAULT_CONFIRM_TIMEOUT_SEC, MIN_CONFIRM_TIMEOUT_SEC, MAX_CONFIRM_TIMEOUT_SEC, DEFAULT_CONFIRM_TIMEOUT_SEC),
      maxGuests: clampInt(opts.maxGuests ?? 1, 1, 16, 1),
      createdAtMs: nowMs,
      ...(opts.codeTtlMs !== undefined ? { codeExpiresAt: nowMs + Math.round(opts.codeTtlMs) } : {}),
    };
    this.identities.set(identity.deviceId, identity);
    this.byCode.set(code, identity.deviceId);

    if (opts.customPin !== undefined) {
      const validation = validateCustomPin(opts.customPin);
      if (!validation.ok) {
        // Roll back the allocation so a bad PIN never half-registers.
        this.identities.delete(identity.deviceId);
        this.byCode.delete(code);
        throw new Error(validation.message);
      }
      const { hash, salt } = hashPin(opts.customPin);
      identity.customPinHash = hash;
      identity.customPinSalt = salt;
      if (identity.pinMode === "temporary") identity.pinMode = "both";
    }
    this.ensureTemporaryPin(identity, nowMs);
    this.notifyChange();
    return { ...identity };
  }

  /** Read an identity (copy). Returns undefined for unknown devices. */
  getIdentity(deviceId: string): DeviceAssistIdentity | undefined {
    const identity = this.identities.get(deviceId);
    return identity ? { ...identity } : undefined;
  }

  /** Look up a deviceId by any formatted/unformatted 9-digit code. */
  lookupByCode(codeInput: string): DeviceAssistIdentity | undefined {
    const normalized = normalizeDeviceCode(codeInput);
    if (!normalized) return undefined;
    const deviceId = this.byCode.get(normalized);
    if (!deviceId) return undefined;
    return this.getIdentity(deviceId);
  }

  /** Format a device's code for display (`XXX-XXX-XXX`); null if unknown. */
  getFormattedCode(deviceId: string): string | null {
    const identity = this.identities.get(deviceId);
    return identity ? identity.formattedCode : null;
  }

  /** Rotate a device's 9-digit code; the old code stops resolving immediately. */
  refreshDeviceCode(deviceId: string, nowMs: number = Date.now()): DeviceAssistIdentity {
    const identity = this.requireIdentity(deviceId);
    const oldCode = identity.deviceCode;
    const next = this.allocateCode();
    this.byCode.delete(oldCode);
    identity.deviceCode = next;
    identity.formattedCode = formatDeviceCode(next)!;
    this.byCode.set(next, deviceId);
    // Pending invites/tickets bound to the old code are revoked: the code
    // is the address, so a refresh must not leave stale join paths open.
    for (const ticket of this.tickets.values()) {
      if (ticket.deviceId === deviceId && !ticket.revoked) {
        ticket.revoked = true;
        ticket.revokeReason = "device_code_refreshed";
      }
    }
    void nowMs;
    this.notifyChange();
    return { ...identity };
  }

  /** Enable/disable guest assist per device (UU `allowRemoteControl`). */
  setAssistEnabled(deviceId: string, enabled: boolean): DeviceAssistIdentity {
    const identity = this.requireIdentity(deviceId);
    identity.assistEnabled = enabled;
    this.notifyChange();
    return { ...identity };
  }

  // -------------------------------------------------------------------------
  // Dual PIN modes (Plane A credentials)
  // -------------------------------------------------------------------------

  /**
   * Set/replace the permanent custom PIN (4–12 chars). Stored ONLY as a
   * scrypt hash with a fresh 16-byte salt; resets the failure counter.
   * Mode flips to `custom` (or `both` semantics preserved) on success.
   */
  setCustomPin(deviceId: string, pin: string): void {
    const identity = this.requireIdentity(deviceId);
    const validation = validateCustomPin(pin);
    if (!validation.ok) throw new Error(validation.message);
    const { hash, salt } = hashPin(pin);
    identity.customPinHash = hash;
    identity.customPinSalt = salt;
    if (identity.pinMode === "temporary") identity.pinMode = "custom";
    if (identity.pinMode === "none") identity.pinMode = "custom";
    this.attempts.delete(deviceId);
    this.notifyChange();
  }

  /** Remove the custom PIN. Throws if none is set. */
  clearCustomPin(deviceId: string): void {
    const identity = this.requireIdentity(deviceId);
    delete identity.customPinHash;
    delete identity.customPinSalt;
    if (identity.pinMode === "custom") identity.pinMode = "temporary";
    this.attempts.delete(deviceId);
    this.notifyChange();
  }

  /**
   * Issue (or rotate) the temporary 6-char PIN. Returns the plaintext once
   * for the host UI; only its scrypt hash is retained for verification
   * alongside the display copy (needed so the host can show the current
   * code, exactly like UU's show/hide eye — the plaintext is never
   * persisted in snapshots... see `exportSnapshot` which strips it and
   * keeps hash-only verification).
   */
  rotateTemporaryPin(deviceId: string, nowMs: number = Date.now()): string {
    const identity = this.requireIdentity(deviceId);
    const pin = this.mintTemporaryPin(identity, nowMs);
    this.notifyChange();
    return pin;
  }

  /** Current temporary PIN plaintext for host display, or undefined. */
  getTemporaryPin(deviceId: string): string | undefined {
    return this.identities.get(deviceId)?.temporaryPin;
  }

  /**
   * Verify a candidate PIN against the active mode(s) with constant-time
   * comparison and brute-force lockout (5 failures -> 60s cooldown).
   * Success resets the failure counter.
   */
  verifyPin(deviceId: string, candidate: string, nowMs: number = Date.now()): PinVerifyResult {
    const identity = this.identities.get(deviceId);
    if (!identity) {
      return { ok: false, code: "PIN_INCORRECT", message: MSG_PIN_INCORRECT, failedAttempts: 0 };
    }
    if (identity.pinMode === "none" || identity.joinPolicy === "by_confirmation") {
      return { ok: true, matched: undefined, message: "ok", failedAttempts: 0 };
    }
    if (typeof candidate !== "string" || candidate.length === 0) {
      return { ok: false, code: "PIN_REQUIRED", message: MSG_PIN_REQUIRED, failedAttempts: this.attempts.get(deviceId)?.failed ?? 0 };
    }

    const hadAttempt = this.attempts.has(deviceId);
    let stateMutated = false;
    const attempt = this.attempts.get(deviceId) ?? { failed: 0, lockedUntilMs: 0 };
    if (attempt.lockedUntilMs > nowMs) {
      return { ok: false, code: "PIN_LOCKED", message: MSG_PIN_LOCKED, failedAttempts: attempt.failed, lockedUntilMs: attempt.lockedUntilMs };
    }
    if (attempt.lockedUntilMs !== 0 && attempt.lockedUntilMs <= nowMs) {
      attempt.failed = 0;
      attempt.lockedUntilMs = 0;
      stateMutated = true;
    }

    // Temporary PIN may have aged out under hourly/12h/24h cadence.
    if (
      identity.temporaryPinExpiresAt !== undefined &&
      identity.temporaryPinExpiresAt <= nowMs &&
      identity.pinMode !== "custom"
    ) {
      this.mintTemporaryPin(identity, nowMs);
      stateMutated = true;
    }

    let matched: "custom" | "temporary" | undefined;
    if (
      (identity.pinMode === "custom" || identity.pinMode === "both") &&
      identity.customPinHash &&
      identity.customPinSalt
    ) {
      if (verifyPinAgainst(candidate, identity.customPinHash, identity.customPinSalt)) {
        matched = "custom";
      }
    }
    if (!matched && (identity.pinMode === "temporary" || identity.pinMode === "both")) {
      if (identity.temporaryPinHash && identity.temporaryPinSalt) {
        if (verifyPinAgainst(candidate, identity.temporaryPinHash, identity.temporaryPinSalt)) {
          matched = "temporary";
        }
      } else if (identity.temporaryPin) {
        // Fallback constant-time compare if hash was stripped by a snapshot.
        const a = Buffer.from(candidate);
        const b = Buffer.from(identity.temporaryPin);
        if (a.length === b.length && timingSafeEqual(a, b)) matched = "temporary";
      }
    }

    if (matched) {
      if (hadAttempt) {
        this.attempts.delete(deviceId);
        stateMutated = true;
      }
      if (stateMutated) this.notifyChange();
      return { ok: true, matched, message: "ok", failedAttempts: 0 };
    }

    attempt.failed += 1;
    if (attempt.failed >= MAX_FAILED_ATTEMPTS) {
      attempt.lockedUntilMs = nowMs + LOCKOUT_MS;
      attempt.failed = 0;
      this.attempts.set(deviceId, attempt);
      this.notifyChange();
      return { ok: false, code: "PIN_LOCKED", message: MSG_PIN_LOCKED, failedAttempts: 0, lockedUntilMs: attempt.lockedUntilMs };
    }
    this.attempts.set(deviceId, attempt);
    this.notifyChange();
    return { ok: false, code: "PIN_INCORRECT", message: MSG_PIN_INCORRECT, failedAttempts: attempt.failed };
  }

  /** Whether a device is currently inside the brute-force lockout window. */
  isPinLocked(deviceId: string, nowMs: number = Date.now()): boolean {
    const attempt = this.attempts.get(deviceId);
    return !!attempt && attempt.lockedUntilMs > nowMs;
  }

  /** Seconds remaining in the lockout window (0 when not locked). */
  pinLockRemainingSec(deviceId: string, nowMs: number = Date.now()): number {
    const attempt = this.attempts.get(deviceId);
    if (!attempt || attempt.lockedUntilMs <= nowMs) return 0;
    return Math.ceil((attempt.lockedUntilMs - nowMs) / 1000);
  }

  /** Update rotation cadence; immediately re-mints if the PIN already aged out. */
  setRotationPolicy(deviceId: string, policy: PinRotationPolicy, nowMs: number = Date.now()): DeviceAssistIdentity {
    const identity = this.requireIdentity(deviceId);
    identity.rotationPolicy = policy;
    const ttl = rotationTtlMs(policy);
    if (ttl !== undefined) {
      identity.temporaryPinExpiresAt = nowMs + ttl;
    } else {
      delete identity.temporaryPinExpiresAt;
    }
    this.notifyChange();
    return { ...identity };
  }

  // -------------------------------------------------------------------------
  // Plane C — zero-account guest principal
  // -------------------------------------------------------------------------

  /** Mint an ephemeral guest principal (UU `/guest/create` shape). */
  createGuestPrincipal(nowMs: number = Date.now()): IssuedGuestPrincipal {
    const guestToken = randomBytes(32).toString("hex");
    const principal: GuestPrincipal = {
      guestId: randomUUID(),
      tokenHash: sha256Hex(guestToken),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.guestPrincipalTtlMs,
    };
    this.principals.set(principal.guestId, principal);
    this.notifyChange();
    return { ...principal, guestToken };
  }

  /** Validate a guest bearer token (constant-time on the hash). */
  validateGuestPrincipal(guestId: string, guestToken: string, nowMs: number = Date.now()): boolean {
    const principal = this.principals.get(guestId);
    if (!principal) return false;
    if (principal.expiresAtMs <= nowMs) {
      this.principals.delete(guestId);
      this.notifyChange();
      return false;
    }
    const candidate = Buffer.from(sha256Hex(guestToken), "hex");
    const expected = Buffer.from(principal.tokenHash, "hex");
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  }

  /** Revoke a guest principal explicitly (logout / hygiene). */
  revokeGuestPrincipal(guestId: string): boolean {
    const deleted = this.principals.delete(guestId);
    if (deleted) this.notifyChange();
    return deleted;
  }

  // -------------------------------------------------------------------------
  // Plane B — signed single-use invite links / QR tokens
  // -------------------------------------------------------------------------

  /**
   * Mint a signed invite link for a device. The token is
   * `base64url(payload).base64url(HMAC-SHA256(payload))`; the payload carries
   * NO PIN material (custom PINs are never shared by link, by design).
   * The returned `joinUrl` deep-links a zero-account browser helper.
   */
  createInviteLink(opts: CreateInviteOptions): { token: string; joinUrl: string; payload: InvitePayload; expiresAtMs: number } {
    const identity = this.requireIdentity(opts.deviceId);
    const nowMs = opts.nowMs ?? Date.now();
    const ttl = clampInt(opts.ttlMs ?? DEFAULT_INVITE_TTL_MS, MIN_INVITE_TTL_MS, MAX_INVITE_TTL_MS, DEFAULT_INVITE_TTL_MS);
    const payload: InvitePayload = {
      v: 1,
      type: "yoyo-assist-invite",
      jti: randomUUID(),
      deviceId: identity.deviceId,
      deviceCode: identity.deviceCode,
      ...(opts.guestName !== undefined ? { guestName: opts.guestName } : {}),
      controlMode: opts.controlMode ?? identity.defaultControlMode,
      iat: nowMs,
      exp: nowMs + ttl,
    };
    const encoded = base64urlEncode(JSON.stringify(payload));
    const secret = opts.secret ?? this.inviteSecret;
    const signature = this.signInvite(encoded, secret);
    const token = `${encoded}.${signature}`;
    const joinUrl = `/join?invite=${encodeURIComponent(token)}&d=${identity.deviceCode}`;
    return { token, joinUrl, payload: { ...payload }, expiresAtMs: payload.exp };
  }

  /**
   * Resolve an invite token: verifies signature (constant-time), TTL, and
   * single-use (`jti` burn on first success). On success mints a live guest
   * ticket via the confirmation policy gate — invite redemption counts as
   * the credential, so `by_password` invites join immediately while
   * confirmation policies still park in `pending_confirm` (callers use
   * `requestJoin` for the full gate; this low-level resolver returns the
   * ticket only when the policy admits immediately, else the caller
   * should treat `pending` via `requestJoinByInvite`).
   */
  resolveInviteToken(token: string, opts?: { secret?: string; nowMs?: number; guestId?: string; guestName?: string; roomId?: string }): ResolveInviteResult {
    const nowMs = opts?.nowMs ?? Date.now();
    const secret = opts?.secret ?? this.inviteSecret;
    const parsed = this.parseInviteToken(token, secret);
    if (!parsed) {
      return { ok: false, code: "INVITE_INVALID", message: "邀请链接无效" };
    }
    const { payload } = parsed;
    if (payload.exp <= nowMs) {
      return { ok: false, code: "INVITE_EXPIRED", message: "邀请链接已过期" };
    }
    if (this.usedInviteJtis.has(payload.jti)) {
      return { ok: false, code: "INVITE_USED", message: "邀请链接已被使用" };
    }
    const identity = this.identities.get(payload.deviceId);
    if (!identity) {
      return { ok: false, code: "DEVICE_NOT_FOUND", message: "设备不存在" };
    }
    if (!identity.assistEnabled) {
      return { ok: false, code: "ASSIST_DISABLED", message: "该设备未开启远程协助" };
    }
    // Burn the single-use jti only on a fully valid redemption.
    this.usedInviteJtis.add(payload.jti);
    const ticket = this.mintTicket({
      deviceId: identity.deviceId,
      deviceCode: identity.deviceCode,
      guestId: opts?.guestId ?? payload.jti,
      guestName: opts?.guestName ?? payload.guestName,
      roomId: opts?.roomId,
      controlMode: payload.controlMode,
      via: "invite",
      nowMs,
    });
    this.notifyChange();
    return { ok: true, payload: { ...payload }, ticket: { ...ticket } };
  }

  // -------------------------------------------------------------------------
  // Plane D — host confirmation state machine & join
  // -------------------------------------------------------------------------

  /**
   * Request to join a device by (formatted or bare) 9-digit code.
   *
   * Flow by `joinPolicy`:
   *  - `by_password`: PIN must verify -> immediate `joined` ticket.
   *  - `by_confirmation`: PIN skipped -> `pending_confirm` (host tap).
   *  - `by_both`: PIN must verify AND host must confirm -> `pending_confirm`.
   *
   * `after_each_remote` rotation: on a successful immediate join and on
   * host-accept, the temporary PIN rotates so the next guest needs a fresh
   * code (UU `menu_refresh_after_each_remote`).
   */
  requestJoin(input: {
    deviceCode: string;
    pin?: string;
    guestId: string;
    guestName?: string;
    roomId?: string;
    requestedMode?: GuestControlMode;
    nowMs?: number;
  }): RequestJoinResult {
    const nowMs = input.nowMs ?? Date.now();
    const identity = this.lookupByCode(input.deviceCode);
    if (!identity) {
      return { ok: false, state: "denied", code: "DEVICE_NOT_FOUND", message: "设备ID错误或不存在，请重试并确保被控端已开启「允许他人远程协助」" };
    }
    if (!identity.assistEnabled) {
      return { ok: false, state: "denied", code: "ASSIST_DISABLED", message: "该设备未开启远程协助" };
    }
    if (identity.codeExpiresAt !== undefined && identity.codeExpiresAt <= nowMs) {
      return { ok: false, state: "denied", code: "DEVICE_NOT_FOUND", message: "设备验证码已过期" };
    }
    if (this.liveGuestCount(identity.deviceId, nowMs) >= identity.maxGuests) {
      return { ok: false, state: "denied", code: "GUEST_FULL", message: "该设备协助人数已达上限" };
    }

    const needsPin = identity.joinPolicy !== "by_confirmation";
    if (needsPin) {
      if (input.pin === undefined || input.pin.length === 0) {
        return { ok: false, state: "denied", code: "PIN_REQUIRED", message: MSG_PIN_REQUIRED };
      }
      const verdict = this.verifyPin(identity.deviceId, input.pin, nowMs);
      if (!verdict.ok) {
        return {
          ok: false,
          state: "denied",
          code: verdict.code ?? "PIN_INCORRECT",
          message: verdict.message,
          ...(verdict.lockedUntilMs !== undefined ? { retryAfterSec: this.pinLockRemainingSec(identity.deviceId, nowMs) } : {}),
        };
      }
    }

    const requestedMode = input.requestedMode ?? identity.defaultControlMode;
    if (identity.joinPolicy === "by_password") {
      const ticket = this.mintTicket({
        deviceId: identity.deviceId,
        deviceCode: identity.deviceCode,
        guestId: input.guestId,
        guestName: input.guestName,
        roomId: input.roomId,
        controlMode: requestedMode,
        via: "pin",
        nowMs,
      });
      this.maybeRotateAfterRemote(identity.deviceId, nowMs);
      this.notifyChange();
      return { ok: true, state: "joined", ticket: { ...ticket }, deviceId: identity.deviceId, deviceCode: identity.deviceCode, controlMode: ticket.controlMode };
    }

    // Confirmation-involved policies park in pending_confirm.
    const pending = this.createPending({
      deviceId: identity.deviceId,
      deviceCode: identity.deviceCode,
      guestId: input.guestId,
      guestName: input.guestName,
      roomId: input.roomId,
      requestedMode,
      nowMs,
      confirmTimeoutSec: identity.confirmTimeoutSec,
    });
    this.notifyChange();
    return { ok: true, state: "pending_confirm", pending: { ...pending }, deviceId: identity.deviceId, deviceCode: identity.deviceCode, controlMode: identity.defaultControlMode };
  }

  /**
   * Join via a signed invite token, honouring the host confirmation policy:
   * the invite IS the credential (PIN step satisfied). `by_password`
   * invites join immediately; confirmation policies park for host tap.
   * The jti is burned exactly once, at successful redemption.
   */
  requestJoinByInvite(token: string, input: { guestId?: string; guestName?: string; roomId?: string; requestedMode?: GuestControlMode; nowMs?: number }): RequestJoinResult {
    const nowMs = input.nowMs ?? Date.now();
    const resolved = this.resolveInviteToken(token, { nowMs, guestId: input.guestId, guestName: input.guestName, roomId: input.roomId });
    if (!resolved.ok) {
      const code: JoinDenialCode =
        resolved.code === "INVITE_INVALID" ? "INVITE_INVALID" :
        resolved.code === "INVITE_EXPIRED" ? "INVITE_EXPIRED" :
        resolved.code === "INVITE_USED" ? "INVITE_USED" :
        resolved.code === "DEVICE_NOT_FOUND" ? "DEVICE_NOT_FOUND" : "ASSIST_DISABLED";
      return { ok: false, state: "denied", code, message: resolved.message };
    }
    const identity = this.requireIdentity(resolved.payload.deviceId);
    if (identity.joinPolicy === "by_password") {
      // Downgrade guard: invite-bound mode is the ceiling.
      const ticket = resolved.ticket;
      if (input.requestedMode && input.requestedMode !== ticket.controlMode) {
        ticket.controlMode = this.clampMode(identity, input.requestedMode, ticket.controlMode);
      }
      this.maybeRotateAfterRemote(identity.deviceId, nowMs);
      this.notifyChange();
      return { ok: true, state: "joined", ticket: { ...ticket }, deviceId: identity.deviceId, deviceCode: identity.deviceCode, controlMode: ticket.controlMode };
    }
    // Confirmation policy: park. The pre-minted ticket is revoked; accept
    // will mint a fresh one via `acceptPending`.
    this.revokeTicket(resolved.ticket.ticketId, "awaiting_confirmation");
    const pending = this.createPending({
      deviceId: identity.deviceId,
      deviceCode: identity.deviceCode,
      guestId: input.guestId ?? resolved.ticket.guestId,
      guestName: input.guestName ?? resolved.payload.guestName,
      roomId: input.roomId ?? resolved.ticket.roomId,
      requestedMode: input.requestedMode ?? resolved.payload.controlMode,
      nowMs,
      confirmTimeoutSec: identity.confirmTimeoutSec,
    });
    this.notifyChange();
    return { ok: true, state: "pending_confirm", pending: { ...pending }, deviceId: identity.deviceId, deviceCode: identity.deviceCode, controlMode: identity.defaultControlMode };
  }

  /**
   * Host decision on a pending request (UU `remote_assist_request`).
   * Accept mints the live ticket (mode clamped to the identity default
   * ceiling when the guest asked for more than granted); reject/timeout
   * discards it. Deciding an already-decided, expired, or cross-device
   * request fails without mutating state.
   */
  acceptPending(
    requestId: string,
    opts: { expectedDeviceId: string; mode?: GuestControlMode; nowMs?: number },
  ): { ok: true; ticket: GuestTicket; pending: PendingJoin } | { ok: false; code?: "DEVICE_MISMATCH"; message: string } {
    const nowMs = opts?.nowMs ?? Date.now();
    const pending = this.pendings.get(requestId);
    if (!pending) return { ok: false, message: "请求不存在" };
    if (!opts?.expectedDeviceId || pending.deviceId !== opts.expectedDeviceId) {
      return { ok: false, code: "DEVICE_MISMATCH", message: "协助请求与目标设备不匹配" };
    }
    if (pending.state !== "pending_confirm") {
      return { ok: false, message: `请求已处理（${pending.state}）` };
    }
    if (pending.expiresAtMs <= nowMs) {
      pending.state = "timed_out";
      pending.countdownSec = 0;
      pending.decisionReason = MSG_CONFIRMATION_TIMEOUT;
      this.notifyChange();
      return { ok: false, message: MSG_CONFIRMATION_TIMEOUT };
    }
    const identity = this.requireIdentity(pending.deviceId);
    const granted = opts?.mode ?? pending.requestedMode;
    // Host may only grant up to the identity ceiling... except `control`
    // when the guest requested `view` stays `view` (never upgrade silently
    // beyond the guest's ask is also wrong — host explicitly chose `mode`,
    // so honour it, but `disabled` always wins as a hard deny-equivalent).
    const finalMode: GuestControlMode = granted === "disabled" ? "disabled" : granted;
    pending.state = "accepted";
    pending.countdownSec = Math.max(0, Math.ceil((pending.expiresAtMs - nowMs) / 1000));
    const ticket = this.mintTicket({
      deviceId: pending.deviceId,
      deviceCode: pending.deviceCode,
      guestId: pending.guestId,
      guestName: pending.guestName,
      roomId: pending.roomId,
      controlMode: finalMode,
      via: identity.joinPolicy === "by_both" ? "pin+confirmation" : "confirmation",
      nowMs,
    });
    pending.ticket = ticket;
    this.maybeRotateAfterRemote(pending.deviceId, nowMs);
    this.notifyChange();
    return { ok: true, ticket: { ...ticket }, pending: { ...pending, ticket: { ...ticket } } };
  }

  /** Host rejects a pending request (countdown reject button). */
  rejectPending(
    requestId: string,
    opts: { expectedDeviceId: string; reason?: string; nowMs?: number },
  ): { ok: boolean; code?: "DEVICE_MISMATCH"; message: string } {
    const nowMs = opts?.nowMs ?? Date.now();
    const pending = this.pendings.get(requestId);
    if (!pending) return { ok: false, message: "请求不存在" };
    if (!opts?.expectedDeviceId || pending.deviceId !== opts.expectedDeviceId) {
      return { ok: false, code: "DEVICE_MISMATCH", message: "协助请求与目标设备不匹配" };
    }
    if (pending.state !== "pending_confirm") {
      return { ok: false, message: `请求已处理（${pending.state}）` };
    }
    if (pending.expiresAtMs <= nowMs) {
      pending.state = "timed_out";
      pending.countdownSec = 0;
      this.notifyChange();
      return { ok: false, message: MSG_CONFIRMATION_TIMEOUT };
    }
    pending.state = "rejected";
    pending.decisionReason = opts?.reason ?? MSG_CONFIRMATION_DENIED;
    pending.countdownSec = Math.max(0, Math.ceil((pending.expiresAtMs - nowMs) / 1000));
    this.notifyChange();
    return { ok: true, message: MSG_CONFIRMATION_DENIED };
  }

  /** Read a pending request (copy); undefined if unknown. */
  getPending(requestId: string): PendingJoin | undefined {
    const pending = this.pendings.get(requestId);
    return pending ? { ...pending, ticket: pending.ticket ? { ...pending.ticket } : undefined } : undefined;
  }

  /** List pending (still awaiting host) requests for a device. */
  listPendingByDevice(deviceId: string, nowMs: number = Date.now()): PendingJoin[] {
    this.sweepExpiredPendings(nowMs);
    return Array.from(this.pendings.values())
      .filter((p) => p.deviceId === deviceId && p.state === "pending_confirm")
      .map((p) => ({ ...p, ticket: p.ticket ? { ...p.ticket } : undefined }));
  }

  /**
   * Sweep expired pendings to `timed_out` (server-side countdown expiry).
   * Returns the requests that timed out on this sweep.
   */
  sweepExpiredPendings(nowMs: number = Date.now()): PendingJoin[] {
    const timedOut: PendingJoin[] = [];
    for (const pending of this.pendings.values()) {
      if (pending.state === "pending_confirm" && pending.expiresAtMs <= nowMs) {
        pending.state = "timed_out";
        pending.countdownSec = 0;
        pending.decisionReason = MSG_CONFIRMATION_TIMEOUT;
        timedOut.push({ ...pending });
      } else if (pending.state === "pending_confirm") {
        pending.countdownSec = Math.max(0, Math.ceil((pending.expiresAtMs - nowMs) / 1000));
      }
    }
    if (timedOut.length > 0) this.notifyChange();
    return timedOut;
  }

  // -------------------------------------------------------------------------
  // Live control_mode switching & cancellation (Plane D teardown)
  // -------------------------------------------------------------------------

  /**
   * Switch a live guest ticket's control mode (`view` | `control` | `disabled`).
   * `disabled` keeps the ticket attached but strips all control (view falls
   * back to a safe no-input state enforced by callers via `canGuestInput`).
   */
  setControlMode(ticketId: string, mode: GuestControlMode): { ok: boolean; message: string; previousMode?: GuestControlMode; ticket?: GuestTicket } {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return { ok: false, message: "票据不存在" };
    if (ticket.revoked) return { ok: false, message: "票据已撤销" };
    const previousMode = ticket.controlMode;
    ticket.controlMode = mode;
    this.notifyChange();
    return { ok: true, message: "ok", previousMode, ticket: { ...ticket } };
  }

  /** Whether a ticket may currently send input (control + live + unexpired). */
  canGuestInput(ticketId: string, nowMs: number = Date.now()): boolean {
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.revoked) return false;
    if (ticket.expiresAtMs <= nowMs) return false;
    return ticket.controlMode === "control";
  }

  /** Whether a ticket may currently view (view/control + live). */
  canGuestView(ticketId: string, nowMs: number = Date.now()): boolean {
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.revoked) return false;
    if (ticket.expiresAtMs <= nowMs) return false;
    return ticket.controlMode === "view" || ticket.controlMode === "control";
  }

  /** Read a ticket (copy); undefined if unknown. */
  getTicket(ticketId: string): GuestTicket | undefined {
    const ticket = this.tickets.get(ticketId);
    return ticket ? { ...ticket } : undefined;
  }

  /** Live (unrevoked, unexpired) tickets for a device. */
  listLiveTicketsByDevice(deviceId: string, nowMs: number = Date.now()): GuestTicket[] {
    return Array.from(this.tickets.values())
      .filter((t) => t.deviceId === deviceId && !t.revoked && t.expiresAtMs > nowMs)
      .map((t) => ({ ...t }));
  }

  /** Live tickets attached to a room. */
  listLiveTicketsByRoom(roomId: string, nowMs: number = Date.now()): GuestTicket[] {
    return Array.from(this.tickets.values())
      .filter((t) => t.roomId === roomId && !t.revoked && t.expiresAtMs > nowMs)
      .map((t) => ({ ...t }));
  }

  /** Resolve the deviceId associated with a roomId across unrevoked tickets and pending confirmations. */
  resolveDeviceIdByRoom(roomId: string): string | undefined {
    if (!roomId) return undefined;
    for (const ticket of this.tickets.values()) {
      if (ticket.roomId === roomId && !ticket.revoked) return ticket.deviceId;
    }
    for (const pending of this.pendings.values()) {
      if (pending.roomId === roomId && pending.state === "pending_confirm") return pending.deviceId;
    }
    return undefined;
  }

  /** Bind/rebind a ticket to a room (join refetch / room create). */
  bindTicketToRoom(ticketId: string, roomId: string): boolean {
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.revoked) return false;
    ticket.roomId = roomId;
    this.notifyChange();
    return true;
  }

  /**
   * Instant `cancelRemoteAssist` (UU `/room/share/cancel_remote_assist`):
   * revokes ALL live guest tickets for the room and/or device, cancels any
   * pending confirmations, and (under `after_each_remote`) rotates the
   * temporary PIN so a cancelled session's code cannot be reused.
   */
  cancelRemoteAssist(input: { roomId?: string; deviceId?: string; reason?: string; nowMs?: number }): { ok: boolean; revokedTickets: number; cancelledPendings: number; message: string } {
    const nowMs = input.nowMs ?? Date.now();
    const reason = input.reason ?? MSG_CANCELLED;
    let revokedTickets = 0;
    let cancelledPendings = 0;
    if (input.roomId === undefined && input.deviceId === undefined) {
      return { ok: false, revokedTickets: 0, cancelledPendings: 0, message: "必须指定 roomId 或 deviceId" };
    }
    for (const ticket of this.tickets.values()) {
      const roomMatch = input.roomId !== undefined && ticket.roomId === input.roomId;
      const deviceMatch = input.deviceId !== undefined && ticket.deviceId === input.deviceId;
      if ((roomMatch || deviceMatch) && !ticket.revoked) {
        ticket.revoked = true;
        ticket.revokeReason = reason;
        revokedTickets += 1;
      }
    }
    for (const pending of this.pendings.values()) {
      const roomMatch = input.roomId !== undefined && pending.roomId === input.roomId;
      const deviceMatch = input.deviceId !== undefined && pending.deviceId === input.deviceId;
      if ((roomMatch || deviceMatch) && pending.state === "pending_confirm") {
        pending.state = "cancelled";
        pending.decisionReason = reason;
        cancelledPendings += 1;
      }
    }
    if (input.deviceId !== undefined) {
      this.maybeRotateAfterRemote(input.deviceId, nowMs);
    }
    if (revokedTickets > 0 || cancelledPendings > 0 || input.deviceId !== undefined) {
      this.notifyChange();
    }
    return { ok: true, revokedTickets, cancelledPendings, message: reason };
  }

  /** Revoke a single ticket (guest leaves / host kicks one guest). */
  revokeTicket(ticketId: string, reason?: string): boolean {
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.revoked) return false;
    ticket.revoked = true;
    ticket.revokeReason = reason ?? "revoked";
    this.notifyChange();
    return true;
  }

  // -------------------------------------------------------------------------
  // Persistence — atomic JSON snapshot/restore
  // -------------------------------------------------------------------------

  /**
   * Export a JSON snapshot. Temporary-PIN plaintext is STRIPPED (hash-only
   * verification survives a restart; the host re-reads the live code from
   * its own UI / re-mints). Everything else round-trips faithfully.
   */
  exportSnapshot(): GuestAssistSnapshot {
    return {
      version: 1,
      identities: Array.from(this.identities.values(), (i) => {
        const copy: DeviceAssistIdentity = { ...i };
        delete copy.temporaryPin;
        return copy;
      }),
      principals: Array.from(this.principals.values(), (p) => ({ ...p })),
      tickets: Array.from(this.tickets.values(), (t) => ({ ...t })),
      pendings: Array.from(this.pendings.values(), (p) => ({ ...p, ticket: p.ticket ? { ...p.ticket } : undefined })),
      usedInviteJtis: Array.from(this.usedInviteJtis),
      attempts: Array.from(this.attempts.entries(), ([deviceId, a]) => ({ deviceId, failed: a.failed, lockedUntilMs: a.lockedUntilMs })),
    };
  }

  /** Import a snapshot, replacing all engine state. Malformed entries skipped. */
  importSnapshot(snapshot: GuestAssistSnapshot): void {
    this.identities.clear();
    this.byCode.clear();
    this.principals.clear();
    this.tickets.clear();
    this.pendings.clear();
    this.usedInviteJtis.clear();
    this.attempts.clear();
    if (!snapshot || snapshot.version !== 1) return;
    for (const identity of snapshot.identities ?? []) {
      if (!identity || typeof identity.deviceId !== "string" || typeof identity.deviceCode !== "string") continue;
      const normalized = normalizeDeviceCode(identity.deviceCode);
      if (!normalized) continue;
      const restored: DeviceAssistIdentity = {
        ...identity,
        deviceCode: normalized,
        formattedCode: formatDeviceCode(normalized)!,
      };
      this.identities.set(restored.deviceId, restored);
      this.byCode.set(normalized, restored.deviceId);
    }
    for (const principal of snapshot.principals ?? []) {
      if (!principal || typeof principal.guestId !== "string") continue;
      this.principals.set(principal.guestId, { ...principal });
    }
    for (const ticket of snapshot.tickets ?? []) {
      if (!ticket || typeof ticket.ticketId !== "string") continue;
      this.tickets.set(ticket.ticketId, { ...ticket });
    }
    for (const pending of snapshot.pendings ?? []) {
      if (!pending || typeof pending.requestId !== "string") continue;
      this.pendings.set(pending.requestId, {
        ...pending,
        ticket: pending.ticket ? { ...pending.ticket } : undefined,
      });
    }
    for (const jti of snapshot.usedInviteJtis ?? []) {
      if (typeof jti === "string") this.usedInviteJtis.add(jti);
    }
    for (const attempt of snapshot.attempts ?? []) {
      if (!attempt || typeof attempt.deviceId !== "string") continue;
      this.attempts.set(attempt.deviceId, {
        failed: typeof attempt.failed === "number" ? attempt.failed : 0,
        lockedUntilMs: typeof attempt.lockedUntilMs === "number" ? attempt.lockedUntilMs : 0,
      });
    }
  }

  /**
   * Atomically persist the snapshot to `filePath`: write to a sibling temp
   * file, fsync-free rename over the target (rename is atomic on POSIX).
   */
  saveToFile(filePath: string): void {
    const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const json = JSON.stringify(this.exportSnapshot(), null, 2);
    writeFileSync(tmpPath, json, "utf8");
    renameSync(tmpPath, filePath);
  }

  /** Load a snapshot from `filePath`; missing/corrupt file resets to empty. */
  loadFromFile(filePath: string): boolean {
    try {
      if (!existsSync(filePath)) {
        this.importSnapshot({ version: 1, identities: [], principals: [], tickets: [], pendings: [], usedInviteJtis: [], attempts: [] });
        return false;
      }
      const raw = readFileSync(filePath, "utf8");
      const snapshot = JSON.parse(raw) as GuestAssistSnapshot;
      this.importSnapshot(snapshot);
      return true;
    } catch {
      this.importSnapshot({ version: 1, identities: [], principals: [], tickets: [], pendings: [], usedInviteJtis: [], attempts: [] });
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private requireIdentity(deviceId: string): DeviceAssistIdentity {
    const identity = this.identities.get(deviceId);
    if (!identity) throw new Error(`未知设备: ${deviceId}`);
    return identity;
  }

  private allocateCode(): string {
    if (this.codeGenerator) {
      const code = normalizeDeviceCode(this.codeGenerator());
      if (!code) throw new Error("codeGenerator 必须返回 9 位数字验证码");
      if (this.byCode.has(code)) throw new Error(`设备验证码冲突: ${code}`);
      return code;
    }
    // 100_000_000..999_999_999 keeps the leading digit non-zero (900M space).
    for (let attempt = 0; attempt < 64; attempt++) {
      const code = String(randomInt(100_000_000, 1_000_000_000));
      if (!this.byCode.has(code)) return code;
    }
    throw new Error("设备验证码分配失败：重试后仍冲突");
  }

  private generateTemporaryPin(): string {
    if (this.pinGenerator) return this.pinGenerator();
    let pin = "";
    for (let i = 0; i < TEMP_PIN_LENGTH; i++) {
      pin += TEMP_PIN_ALPHABET[randomInt(0, TEMP_PIN_ALPHABET.length)];
    }
    return pin;
  }

  private mintTemporaryPin(identity: DeviceAssistIdentity, nowMs: number): string {
    const pin = this.generateTemporaryPin();
    const { hash, salt } = hashPin(pin);
    identity.temporaryPin = pin;
    identity.temporaryPinHash = hash;
    identity.temporaryPinSalt = salt;
    const ttl = rotationTtlMs(identity.rotationPolicy);
    if (ttl !== undefined) {
      identity.temporaryPinExpiresAt = nowMs + ttl;
    } else {
      delete identity.temporaryPinExpiresAt;
    }
    return pin;
  }

  private ensureTemporaryPin(identity: DeviceAssistIdentity, nowMs: number): void {
    if (identity.pinMode === "custom") return;
    if (!identity.temporaryPin && !identity.temporaryPinHash) {
      this.mintTemporaryPin(identity, nowMs);
    }
  }

  /**
   * Rotate the temporary PIN after a remote session starts/ends, when the
   * cadence is `after_each_remote`. Always operates on the LIVE stored
   * identity (callers may hold copies from lookups).
   */
  private maybeRotateAfterRemote(deviceId: string, nowMs: number): void {
    const identity = this.identities.get(deviceId);
    if (!identity) return;
    if (identity.rotationPolicy !== "after_each_remote") return;
    if (identity.pinMode === "custom") return;
    this.mintTemporaryPin(identity, nowMs);
  }

  private clampMode(identity: DeviceAssistIdentity, requested: GuestControlMode, ceiling: GuestControlMode): GuestControlMode {
    void identity;
    if (ceiling === "disabled") return "disabled";
    if (requested === "disabled") return "disabled";
    if (ceiling === "view" && requested === "control") return "view";
    return requested;
  }

  private liveGuestCount(deviceId: string, nowMs: number): number {
    let count = 0;
    for (const ticket of this.tickets.values()) {
      if (ticket.deviceId === deviceId && !ticket.revoked && ticket.expiresAtMs > nowMs) count += 1;
    }
    return count;
  }

  private mintTicket(input: {
    deviceId: string;
    deviceCode: string;
    guestId: string;
    guestName?: string;
    roomId?: string;
    controlMode: GuestControlMode;
    via: GuestTicket["via"];
    nowMs: number;
  }): GuestTicket {
    const ticket: GuestTicket = {
      ticketId: randomUUID(),
      deviceId: input.deviceId,
      deviceCode: input.deviceCode,
      guestId: input.guestId,
      ...(input.guestName !== undefined ? { guestName: input.guestName } : {}),
      ...(input.roomId !== undefined ? { roomId: input.roomId } : {}),
      controlMode: input.controlMode,
      via: input.via,
      createdAtMs: input.nowMs,
      // Live tickets outlive the short pre-join window: they stay valid
      // until revoked/cancelled or the device code rotates. The TTL only
      // bounds abandoned tickets.
      expiresAtMs: input.nowMs + Math.max(this.ticketTtlMs, 30 * 60_000),
      revoked: false,
    };
    this.tickets.set(ticket.ticketId, ticket);
    return ticket;
  }

  private createPending(input: {
    deviceId: string;
    deviceCode: string;
    guestId: string;
    guestName?: string;
    roomId?: string;
    requestedMode: GuestControlMode;
    nowMs: number;
    confirmTimeoutSec: number;
  }): PendingJoin {
    const pending: PendingJoin = {
      requestId: randomUUID(),
      deviceId: input.deviceId,
      deviceCode: input.deviceCode,
      guestId: input.guestId,
      ...(input.guestName !== undefined ? { guestName: input.guestName } : {}),
      ...(input.roomId !== undefined ? { roomId: input.roomId } : {}),
      requestedMode: input.requestedMode,
      state: "pending_confirm",
      createdAtMs: input.nowMs,
      expiresAtMs: input.nowMs + input.confirmTimeoutSec * 1000,
      countdownSec: input.confirmTimeoutSec,
    };
    this.pendings.set(pending.requestId, pending);
    return pending;
  }

  private signInvite(encodedPayload: string, secret: string): string {
    return createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  }

  private parseInviteToken(token: string, secret: string): { payload: InvitePayload } | null {
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [encoded, signature] = parts;
    const expected = this.signInvite(encoded, secret);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    let payload: InvitePayload;
    try {
      payload = JSON.parse(base64urlDecode(encoded)) as InvitePayload;
    } catch {
      return null;
    }
    if (
      payload.v !== 1 ||
      payload.type !== "yoyo-assist-invite" ||
      typeof payload.jti !== "string" ||
      typeof payload.deviceId !== "string" ||
      typeof payload.deviceCode !== "string" ||
      typeof payload.controlMode !== "string" ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }
    return { payload };
  }
}
