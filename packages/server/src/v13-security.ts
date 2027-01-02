/**
 * YoYoRemote v13 — security hardening primitives (zero dependencies).
 *
 * This module closes the "no security audit / no hardening toolbox" gap with
 * small, composable, fail-closed helpers that the wiring wave can drop into
 * `index.ts` / `hub.ts` / `auth.ts` without new packages:
 *
 *  - LoginLockout        per-user + per-IP brute-force lockout with
 *                        exponential backoff (the existing RateLimiter is
 *                        per-IP only and counts successful logins too).
 *  - generateAssistCode  CSPRNG 9-digit quick-assist codes (node:crypto
 *                        randomInt, never Math.random).
 *  - CodeAttemptLimiter  guess-rate limiter for code-entry endpoints with a
 *                        per-IP budget AND a global attempt budget, so a
 *                        distributed flood cannot enumerate the 9-digit
 *                        code space (or a 6-digit pairing code) at line rate.
 *  - buildSecurityHeaders / contentSecurityPolicy
 *                        strict CSP for the controller app (scripts 'self',
 *                        no inline script, ws/wss connect, blob: media),
 *                        HSTS, nosniff, Referrer-Policy, Permissions-Policy.
 *  - corsHeaders         origin allowlist helper (exact + single-label
 *                        wildcard subdomain); never reflects arbitrary origins.
 *  - WsRateGuard         per-socket WS frame-size + message-rate guard and
 *                        per-IP connection cap (hub currently accepts
 *                        unbounded frames from unauthenticated sockets).
 *  - TokenRegistry       hashed-at-rest bearer tokens with rotation and
 *                        revocation (replaces plaintext in-memory token maps;
 *                        Auth tokens are currently irrevocable).
 *  - safeJoinPath        path-jail helper (lexical containment + symlink
 *                        escape check) for file managers/transfers.
 *  - escapeHtml / sanitizeText / safeDataImageUrl
 *                        output-encoding helpers for remote-supplied strings
 *                        (device names, notes, chat, clipboard text).
 *  - safeEqual           constant-time string compare (hash-then-compare).
 *
 * Everything is defensive-by-default: unknown/invalid input denies.
 * Clocks are injectable (`now`) so the primitives are unit-testable.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

/** SHA-256 hex digest of a string (used for token-at-rest keys). */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Constant-time string equality. Both sides are hashed first so
 * timingSafeEqual is length-safe and never throws on unequal lengths.
 */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(String(a), "utf8").digest();
  const hb = createHash("sha256").update(String(b), "utf8").digest();
  return timingSafeEqual(ha, hb);
}

function assertPositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
}

/** Bounded key map with oldest-first eviction (memory-exhaustion guard). */
class BoundedMap<V> {
  private readonly map = new Map<string, V>();
  private readonly maxKeys: number;
  constructor(maxKeys: number) {
    this.maxKeys = maxKeys;
  }
  get(key: string): V | undefined {
    return this.map.get(key);
  }
  set(key: string, value: V): void {
    if (!this.map.has(key) && this.map.size >= this.maxKeys) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }
  delete(key: string): boolean {
    return this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
  get size(): number {
    return this.map.size;
  }
  entries(): IterableIterator<[string, V]> {
    return this.map.entries();
  }
}

// ---------------------------------------------------------------------------
// 1. Login brute-force lockout (per user + per IP, exponential backoff)
// ---------------------------------------------------------------------------

export interface LoginLockoutOptions {
  /** Consecutive failures per user before a lock. Default 5. */
  maxUserAttempts?: number;
  /** Failures per IP (across all usernames) before a lock. Default 20. */
  maxIpAttempts?: number;
  /** First lock duration; doubles per lock level. Default 1s. */
  baseLockMs?: number;
  /** Lock duration ceiling. Default 15min. */
  maxLockMs?: number;
  /** Failures older than this stop counting. Default 15min. */
  windowMs?: number;
  /** Bounded memory: max tracked user/IP keys. Default 10_000. */
  maxKeys?: number;
  /** Injectable clock (ms epoch). Default Date.now. */
  now?: () => number;
}

export interface LockoutCheck {
  allowed: boolean;
  /** Milliseconds until retry is allowed (0 when allowed). */
  retryAfterMs: number;
  /** Which dimension locked, when locked. */
  lockedBy?: "user" | "ip";
}

export interface LockoutResult {
  locked: boolean;
  retryAfterMs: number;
  /** Failures currently counted against the user dimension. */
  userFailures: number;
  /** Failures currently counted against the IP dimension. */
  ipFailures: number;
}

interface FailureState {
  failures: number;
  firstFailureAt: number;
  lockedUntil: number;
  /** Escalation level: lock #n lasts base * 2^(n-1), capped. */
  lockLevel: number;
}

/**
 * Per-user + per-IP login lockout with exponential backoff.
 *
 * Wire-up (index.ts /api/login, hub agent `hello`, WS controller login):
 *   const lockout = new LoginLockout();
 *   const pre = lockout.check(username, ip);
 *   if (!pre.allowed) return 429(pre.retryAfterMs);
 *   const ok = verify(...);
 *   if (ok) lockout.recordSuccess(username, ip); else lockout.recordFailure(username, ip);
 *
 * A successful login resets the user dimension fully and decays the IP
 * dimension by one failure (a shared NAT should not stay punished for one
 * user's success, nor fully forgiven for a stuffing run).
 */
export class LoginLockout {
  private readonly maxUserAttempts: number;
  private readonly maxIpAttempts: number;
  private readonly baseLockMs: number;
  private readonly maxLockMs: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  private readonly users: BoundedMap<FailureState>;
  private readonly ips: BoundedMap<FailureState>;

  constructor(options: LoginLockoutOptions = {}) {
    this.maxUserAttempts = options.maxUserAttempts ?? 5;
    this.maxIpAttempts = options.maxIpAttempts ?? 20;
    this.baseLockMs = options.baseLockMs ?? 1_000;
    this.maxLockMs = options.maxLockMs ?? 15 * 60_000;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    if (options.maxKeys !== undefined) assertPositiveInt("maxKeys", options.maxKeys);
    assertPositiveInt("maxUserAttempts", this.maxUserAttempts);
    assertPositiveInt("maxIpAttempts", this.maxIpAttempts);
    if (!(this.baseLockMs > 0) || !(this.maxLockMs >= this.baseLockMs)) {
      throw new Error("LoginLockout: require 0 < baseLockMs <= maxLockMs");
    }
    this.nowFn = options.now ?? (() => Date.now());
    const cap = options.maxKeys ?? 10_000;
    this.users = new BoundedMap<FailureState>(cap);
    this.ips = new BoundedMap<FailureState>(cap);
  }

  private userKey(username: string): string {
    return String(username ?? "").trim().toLowerCase();
  }

  private stateFor(map: BoundedMap<FailureState>, key: string, now: number): FailureState {
    let st = map.get(key);
    if (st && now - st.firstFailureAt > this.windowMs && st.lockedUntil <= now) {
      // Stale window: restart counting (keeps memory + counters honest).
      st = { failures: 0, firstFailureAt: now, lockedUntil: 0, lockLevel: 0 };
      map.set(key, st);
    }
    if (!st) {
      st = { failures: 0, firstFailureAt: now, lockedUntil: 0, lockLevel: 0 };
      map.set(key, st);
    }
    return st;
  }

  private lockDurationMs(level: number): number {
    const exp = Math.min(level - 1, 20);
    return Math.min(this.maxLockMs, this.baseLockMs * 2 ** exp);
  }

  private applyFailure(map: BoundedMap<FailureState>, key: string, threshold: number, now: number): { locked: boolean; retryAfterMs: number; failures: number } {
    const st = this.stateFor(map, key, now);
    if (st.lockedUntil > now) {
      return { locked: true, retryAfterMs: st.lockedUntil - now, failures: st.failures };
    }
    st.failures += 1;
    if (st.failures >= threshold) {
      st.lockLevel += 1;
      st.lockedUntil = now + this.lockDurationMs(st.lockLevel);
      st.failures = 0;
      st.firstFailureAt = now;
      return { locked: true, retryAfterMs: st.lockedUntil - now, failures: 0 };
    }
    return { locked: false, retryAfterMs: 0, failures: st.failures };
  }

  /** Pre-auth check: is this (user, ip) currently allowed to try? */
  check(username: string, ip: string): LockoutCheck {
    const now = this.nowFn();
    const u = this.users.get(this.userKey(username));
    if (u && u.lockedUntil > now) return { allowed: false, retryAfterMs: u.lockedUntil - now, lockedBy: "user" };
    const i = this.ips.get(String(ip ?? ""));
    if (i && i.lockedUntil > now) return { allowed: false, retryAfterMs: i.lockedUntil - now, lockedBy: "ip" };
    return { allowed: true, retryAfterMs: 0 };
  }

  /** Record a failed authentication attempt for (user, ip). */
  recordFailure(username: string, ip: string): LockoutResult {
    const now = this.nowFn();
    const u = this.applyFailure(this.users, this.userKey(username), this.maxUserAttempts, now);
    const i = this.applyFailure(this.ips, String(ip ?? ""), this.maxIpAttempts, now);
    return {
      locked: u.locked || i.locked,
      retryAfterMs: Math.max(u.retryAfterMs, i.retryAfterMs),
      userFailures: u.failures,
      ipFailures: i.failures,
    };
  }

  /** Record a successful authentication: clear the user, decay the IP by 1. */
  recordSuccess(username: string, ip: string): void {
    this.users.delete(this.userKey(username));
    const key = String(ip ?? "");
    const st = this.ips.get(key);
    if (st) {
      st.failures = Math.max(0, st.failures - 1);
      if (st.failures === 0 && st.lockedUntil <= this.nowFn()) this.ips.delete(key);
    }
  }

  /** Forget all state for a user (e.g. after an admin unlock). */
  resetUser(username: string): void {
    this.users.delete(this.userKey(username));
  }

  /** Forget all state for an IP. */
  resetIp(ip: string): void {
    this.ips.delete(String(ip ?? ""));
  }

  /** Drop expired locks/windows (call on a timer when wired in). */
  sweep(): number {
    const now = this.nowFn();
    let pruned = 0;
    for (const map of [this.users, this.ips]) {
      for (const [key, st] of map.entries()) {
        if (st.lockedUntil <= now && now - st.firstFailureAt > this.windowMs) {
          map.delete(key);
          pruned += 1;
        }
      }
    }
    return pruned;
  }

  /** True when either dimension for (user, ip) is locked. */
  isLocked(username: string, ip: string): boolean {
    return !this.check(username, ip).allowed;
  }

  stats(): { trackedUsers: number; trackedIps: number } {
    return { trackedUsers: this.users.size, trackedIps: this.ips.size };
  }
}

// ---------------------------------------------------------------------------
// 2. CSPRNG assist codes + guess-rate limiter (global budget)
// ---------------------------------------------------------------------------

/**
 * Generate a 9-digit quick-assist code from the CSPRNG.
 * Range 100_000_000..999_999_999 (never a leading zero), matching the
 * existing GuestAssistEngine allocation so codes stay interchangeable.
 * NEVER use Math.random for codes: it is predictable from observed outputs.
 */
export function generateAssistCode(): string {
  return String(randomInt(100_000_000, 1_000_000_000));
}

/** Normalize user-entered code input to bare 9 digits, or null. */
export function normalizeAssistCode(input: unknown): string | null {
  if (typeof input !== "string" && typeof input !== "number") return null;
  const digits = String(input).replace(/[^0-9]/g, "");
  return digits.length === 9 ? digits : null;
}

/** Format a 9-digit code as XXX-XXX-XXX, or null when invalid. */
export function formatAssistCode(code: unknown): string | null {
  const d = normalizeAssistCode(code);
  return d ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6, 9)}` : null;
}

export interface CodeAttemptLimiterOptions {
  /** Max attempts per IP per window. Default 10. */
  maxAttemptsPerIp?: number;
  /**
   * Global attempt budget per window across all IPs. This is the control
   * that makes distributed enumeration of a 9-digit (900M) space futile:
   * every guess anywhere draws from one budget. Default 300/window.
   */
  maxGlobalAttempts?: number;
  /** Sliding window (ms). Default 60_000. */
  windowMs?: number;
  /** Bounded memory: max tracked IPs. Default 10_000. */
  maxKeys?: number;
  now?: () => number;
}

export interface CodeAttemptCheck {
  allowed: boolean;
  retryAfterMs: number;
  lockedBy?: "ip" | "global";
}

/**
 * Guess-rate limiter for code-entry endpoints (quick-assist connect,
 * assist.join, pairing-code room.join, guest invite codes).
 *
 * Usage: call `check(ip)` before verifying a presented code; call
 * `recordAttempt(ip)` for every presented code (success or failure — the
 * budget bounds guessing, and a hit stops being guessable once the host
 * rotates/consents); call `recordSuccess(ip)` to clear the IP after a
 * legitimate join.
 */
export class CodeAttemptLimiter {
  private readonly maxAttemptsPerIp: number;
  private readonly maxGlobalAttempts: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  private readonly ips = new BoundedMap<number[]>(10_000);
  private globalAttempts: number[] = [];

  constructor(options: CodeAttemptLimiterOptions = {}) {
    this.maxAttemptsPerIp = options.maxAttemptsPerIp ?? 10;
    this.maxGlobalAttempts = options.maxGlobalAttempts ?? 300;
    this.windowMs = options.windowMs ?? 60_000;
    assertPositiveInt("maxAttemptsPerIp", this.maxAttemptsPerIp);
    assertPositiveInt("maxGlobalAttempts", this.maxGlobalAttempts);
    if (!(this.windowMs > 0)) throw new Error("CodeAttemptLimiter: windowMs must be positive");
    this.nowFn = options.now ?? (() => Date.now());
    if (options.maxKeys !== undefined) assertPositiveInt("maxKeys", options.maxKeys);
  }

  private slide(timestamps: number[], now: number): number[] {
    const cutoff = now - this.windowMs;
    let idx = 0;
    while (idx < timestamps.length && timestamps[idx] <= cutoff) idx += 1;
    return idx === 0 ? timestamps : timestamps.slice(idx);
  }

  check(ip: string): CodeAttemptCheck {
    const now = this.nowFn();
    this.globalAttempts = this.slide(this.globalAttempts, now);
    if (this.globalAttempts.length >= this.maxGlobalAttempts) {
      const retryAfterMs = Math.max(1, this.globalAttempts[0] + this.windowMs - now);
      return { allowed: false, retryAfterMs, lockedBy: "global" };
    }
    const key = String(ip ?? "");
    const list = this.slide(this.ips.get(key) ?? [], now);
    if (list.length > 0) this.ips.set(key, list);
    if (list.length >= this.maxAttemptsPerIp) {
      const retryAfterMs = Math.max(1, list[0] + this.windowMs - now);
      return { allowed: false, retryAfterMs, lockedBy: "ip" };
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  /** Record one presented code attempt (call after check() allows). */
  recordAttempt(ip: string): void {
    const now = this.nowFn();
    this.globalAttempts = this.slide(this.globalAttempts, now);
    this.globalAttempts.push(now);
    const key = String(ip ?? "");
    const list = this.slide(this.ips.get(key) ?? [], now);
    list.push(now);
    this.ips.set(key, list);
  }

  /** Clear an IP's budget after a legitimate successful join. */
  recordSuccess(ip: string): void {
    this.ips.delete(String(ip ?? ""));
  }

  stats(): { trackedIps: number; globalAttemptsInWindow: number } {
    const now = this.nowFn();
    this.globalAttempts = this.slide(this.globalAttempts, now);
    return { trackedIps: this.ips.size, globalAttemptsInWindow: this.globalAttempts.length };
  }
}

// ---------------------------------------------------------------------------
// 3. Security headers (strict CSP for the controller app)
// ---------------------------------------------------------------------------

export interface SecurityHeaderOptions {
  /** CSP nonce for inline scripts (serveJoin page). Never reuse nonces. */
  nonce?: string;
  /** Extra connect-src tokens, e.g. a separate relay `wss://relay.example:8787`. */
  extraConnectSrc?: string[];
  /** Extra img-src tokens (default includes data:/blob: for thumbnails/clipboard). */
  extraImgSrc?: string[];
  /** Emit Content-Security-Policy-Report-Only instead of enforcing. */
  reportOnly?: boolean;
  /** Include Strict-Transport-Security. Default true (ignored over plain http). */
  hsts?: boolean;
  /** HSTS max-age seconds. Default 31536000 (1y). */
  hstsMaxAgeSec?: number;
  /** Add upgrade-insecure-requests (onlycorrect behind TLS termination). */
  upgradeInsecureRequests?: boolean;
  /** Add Cross-Origin-Opener-Policy: same-origin. Default false (popouts). */
  coop?: boolean;
  /** Add Cross-Origin-Resource-Policy: same-origin. Default false. */
  corp?: boolean;
  /** Referrer-Policy value. Default "no-referrer" (QR tickets ride URLs). */
  referrerPolicy?: string;
}

const PERMISSIONS_POLICY =
  "camera=(), microphone=(self), display-capture=(self), gamepad=(self), " +
  "keyboard-map=(self), payment=(), usb=(), serial=(), bluetooth=(), " +
  "xr-spatial-tracking=(), accelerometer=(self), gyroscope=(self), magnetometer=()";

/**
 * Build the Content-Security-Policy for the controller web app.
 *
 * Policy notes (verified against apps/controller):
 *  - All app JS is external files (`script-src 'self'`); the only inline
 *    script in the server is serveJoin's submit handler — give it opts.nonce
 *    or move it to a static file (recommended) and keep script-src clean.
 *  - style-src needs 'unsafe-inline' today because the app sets inline
 *    `style` attributes; attribute styles are not governed by style-src
 *    'unsafe-inline' in CSP3 for style *attributes* in most browsers, but
 *    <style> elements/attrs in index.html are. Tighten once audited.
 *  - connect-src 'self' + ws:/wss: covers same-origin HTTP API + WS;
 *    add extraConnectSrc for cross-origin relay endpoints.
 *  - img-src data:/blob: covers device thumbnails + clipboard images
 *    (agent-supplied data URLs; see safeDataImageUrl for validation).
 *  - media-src blob: covers WebRTC/MediaSource playback.
 *  - worker-src 'self' covers sw.js (service worker) — never skip /api or /ws
 *    interception there (already the SW's policy).
 */
export function contentSecurityPolicy(options: SecurityHeaderOptions = {}): string {
  const noncePart = options.nonce ? ` 'nonce-${options.nonce}'` : "";
  const connectSrc = ["'self'", "ws:", "wss:", ...(options.extraConnectSrc ?? [])].join(" ");
  const imgSrc = ["'self'", "data:", "blob:", ...(options.extraImgSrc ?? [])].join(" ");
  const directives: Array<[string, string]> = [
    ["default-src", "'self'"],
    ["script-src", `'self'${noncePart}`],
    ["style-src", "'self' 'unsafe-inline'"],
    ["img-src", imgSrc],
    ["media-src", "'self' blob: data:"],
    ["connect-src", connectSrc],
    ["font-src", "'self' data:"],
    ["worker-src", "'self'"],
    ["manifest-src", "'self'"],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
  ];
  if (options.upgradeInsecureRequests) directives.push(["upgrade-insecure-requests", ""]);
  return directives.map(([k, v]) => (v ? `${k} ${v}` : k)).join("; ");
}

/** Build the full security-header map for HTTP responses. */
export function buildSecurityHeaders(options: SecurityHeaderOptions = {}): Record<string, string> {
  const cspName = options.reportOnly
    ? "Content-Security-Policy-Report-Only"
    : "Content-Security-Policy";
  const headers: Record<string, string> = {
    [cspName]: contentSecurityPolicy(options),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": options.referrerPolicy ?? "no-referrer",
    "Permissions-Policy": PERMISSIONS_POLICY,
    "X-Frame-Options": "DENY",
  };
  if (options.hsts !== false) {
    const maxAge = options.hstsMaxAgeSec ?? 31_536_000;
    headers["Strict-Transport-Security"] = `max-age=${maxAge}; includeSubDomains`;
  }
  if (options.coop) headers["Cross-Origin-Opener-Policy"] = "same-origin";
  if (options.corp) headers["Cross-Origin-Resource-Policy"] = "same-origin";
  return headers;
}

/** Duck-typed apply helper for http.ServerResponse-like objects. */
export function applySecurityHeaders(
  res: { setHeader(name: string, value: string): void },
  options: SecurityHeaderOptions = {},
): void {
  for (const [name, value] of Object.entries(buildSecurityHeaders(options))) {
    res.setHeader(name, value);
  }
}

// ---------------------------------------------------------------------------
// 4. CORS allowlist helper
// ---------------------------------------------------------------------------

export interface CorsOptions {
  /**
   * Allowed origins: exact origins ("https://app.example.com") and/or
   * single-label wildcard subdomains ("https://*.example.com" matches
   * "https://console.example.com" but not "https://example.com" and not
   * nested subdomains). "*" is honored only when credentials are off.
   */
  allowedOrigins: string[];
  /** Allow credentials (cookies/Authorization reflection). Default false. */
  allowCredentials?: boolean;
  allowedMethods?: string[];
  allowedHeaders?: string[];
  maxAgeSec?: number;
}

function normalizeOrigin(origin: string): string | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    // Origin serialization is scheme://host[:port] with no path.
    return `${u.protocol}//${u.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

function originMatches(pattern: string, origin: string): boolean {
  const p = pattern.trim();
  if (p === "*") return true;
  const wildcard = /^([a-z][a-z0-9+.-]*):\/\/\*\.(.+)$/i.exec(p);
  if (wildcard) {
    const scheme = wildcard[1].toLowerCase();
    const suffix = wildcard[2].toLowerCase();
    let u: URL;
    try {
      u = new URL(origin);
    } catch {
      return false;
    }
    if (u.protocol.slice(0, -1) !== scheme) return false;
    const host = u.hostname.toLowerCase();
    if (!host.endsWith(`.${suffix}`)) return false;
    const label = host.slice(0, -(suffix.length + 1));
    return label.length > 0 && !label.includes(".") && !label.includes("*");
  }
  const np = normalizeOrigin(p);
  const no = normalizeOrigin(origin);
  return np !== null && no !== null && np === no;
}

/** True when `origin` is allowlisted under `options`. */
export function isOriginAllowed(origin: string | null | undefined, options: CorsOptions): boolean {
  if (!origin) return false;
  return (options.allowedOrigins ?? []).some((p) => originMatches(p, origin));
}

/**
 * Build CORS response headers for a request Origin.
 * Returns {} when there is no Origin or it is not allowlisted (fail closed).
 * The request origin is reflected only when explicitly allowlisted.
 */
export function corsHeaders(
  origin: string | null | undefined,
  options: CorsOptions,
): Record<string, string> {
  if (!origin) return {};
  const allowCredentials = options.allowCredentials === true;
  const matched = (options.allowedOrigins ?? []).some((p) => originMatches(p, origin));
  if (!matched) return { Vary: "Origin" };
  const hasWildcard = (options.allowedOrigins ?? []).some((p) => p.trim() === "*");
  const headers: Record<string, string> = {
    // With credentials we must never emit "*"; reflect the exact origin.
    "Access-Control-Allow-Origin": hasWildcard && !allowCredentials ? "*" : origin,
    "Access-Control-Allow-Methods": (options.allowedMethods ?? ["GET", "POST", "PATCH", "DELETE", "OPTIONS"]).join(", "),
    "Access-Control-Allow-Headers": (options.allowedHeaders ?? ["Content-Type", "Authorization"]).join(", "),
    "Access-Control-Max-Age": String(options.maxAgeSec ?? 600),
    Vary: "Origin",
  };
  if (allowCredentials) headers["Access-Control-Allow-Credentials"] = "true";
  return headers;
}

// ---------------------------------------------------------------------------
// 5. WebSocket frame-size / rate guard
// ---------------------------------------------------------------------------

export interface WsGuardOptions {
  /** Max text (JSON control) frame bytes. Default 2 MiB (covers base64 chunk messages). */
  maxTextBytes?: number;
  /** Max binary frame bytes (media/file chunks). Default 8 MiB. */
  maxBinaryBytes?: number;
  /** Max messages per socket per window. Default 600. */
  maxMessagesPerWindow?: number;
  /** Rate window (ms). Default 10_000. */
  windowMs?: number;
  /** Max simultaneous connections per IP (undefined = no cap). */
  maxConnectionsPerIp?: number;
  maxKeys?: number;
  now?: () => number;
}

export interface WsAcceptResult {
  allowed: boolean;
  reason?: "too-large" | "rate-limited" | "connection-limit";
  retryAfterMs?: number;
}

/**
 * Per-socket WS guard: frame-size ceiling + sliding-window message rate,
 * plus an optional per-IP concurrent-connection cap. Apply BEFORE
 * JSON.parse / binary decode in the hub message handler, so an
 * unauthenticated socket cannot force unbounded parsing work.
 */
interface TimestampRing {
  buf: Float64Array;
  head: number;
  count: number;
}

export class WsRateGuard {
  private readonly maxTextBytes: number;
  private readonly maxBinaryBytes: number;
  private readonly maxMessagesPerWindow: number;
  private readonly windowMs: number;
  private readonly maxConnectionsPerIp?: number;
  private readonly nowFn: () => number;
  private readonly sockets = new BoundedMap<TimestampRing>(10_000);
  private readonly connectionsByIp = new Map<string, number>();

  constructor(options: WsGuardOptions = {}) {
    this.maxTextBytes = options.maxTextBytes ?? 2 * 1024 * 1024;
    this.maxBinaryBytes = options.maxBinaryBytes ?? 8 * 1024 * 1024;
    this.maxMessagesPerWindow = options.maxMessagesPerWindow ?? 600;
    this.windowMs = options.windowMs ?? 10_000;
    this.maxConnectionsPerIp = options.maxConnectionsPerIp;
    assertPositiveInt("maxTextBytes", this.maxTextBytes);
    assertPositiveInt("maxBinaryBytes", this.maxBinaryBytes);
    assertPositiveInt("maxMessagesPerWindow", this.maxMessagesPerWindow);
    if (!(this.windowMs > 0)) throw new Error("WsRateGuard: windowMs must be positive");
    this.nowFn = options.now ?? (() => Date.now());
    if (options.maxKeys !== undefined) assertPositiveInt("maxKeys", options.maxKeys);
  }

  /** Frame-size pre-check only (no rate accounting). */
  checkFrameSize(byteLength: number, isBinary: boolean): boolean {
    if (!Number.isFinite(byteLength) || byteLength < 0) return false;
    return byteLength <= (isBinary ? this.maxBinaryBytes : this.maxTextBytes);
  }

  /**
   * Full accept check + accounting for one inbound frame on `socketKey`.
   * Call before parsing; close the socket when allowed=false.
   */
  accept(socketKey: string, byteLength: number, isBinary: boolean): WsAcceptResult {
    if (!this.checkFrameSize(byteLength, isBinary)) {
      return { allowed: false, reason: "too-large" };
    }
    const now = this.nowFn();
    const cutoff = now - this.windowMs;
    let ring = this.sockets.get(socketKey);
    if (!ring) {
      const initCap = Math.min(64, this.maxMessagesPerWindow);
      ring = { buf: new Float64Array(initCap), head: 0, count: 0 };
      this.sockets.set(socketKey, ring);
    }
    let { buf, head, count } = ring;
    const cap = buf.length;
    while (count > 0 && buf[head] <= cutoff) {
      head = (head + 1) % cap;
      count -= 1;
    }
    if (count >= this.maxMessagesPerWindow) {
      ring.head = head;
      ring.count = count;
      return { allowed: false, reason: "rate-limited", retryAfterMs: Math.max(1, buf[head] + this.windowMs - now) };
    }
    if (count === cap) {
      const nextCap = Math.min(cap * 2, this.maxMessagesPerWindow);
      const nextBuf = new Float64Array(nextCap);
      const firstLen = cap - head;
      nextBuf.set(buf.subarray(head, cap), 0);
      if (head > 0) nextBuf.set(buf.subarray(0, head), firstLen);
      buf = nextBuf;
      head = 0;
      ring.buf = buf;
    }
    const tail = (head + count) % buf.length;
    buf[tail] = now;
    ring.head = head;
    ring.count = count + 1;
    return { allowed: true };
  }

  /** Register a new connection for an IP; false when over the cap. */
  trackConnection(ip: string): boolean {
    if (this.maxConnectionsPerIp === undefined) return true;
    const key = String(ip ?? "");
    const current = this.connectionsByIp.get(key) ?? 0;
    if (current >= this.maxConnectionsPerIp) return false;
    this.connectionsByIp.set(key, current + 1);
    return true;
  }

  releaseConnection(ip: string): void {
    const key = String(ip ?? "");
    const current = this.connectionsByIp.get(key) ?? 0;
    if (current <= 1) this.connectionsByIp.delete(key);
    else this.connectionsByIp.set(key, current - 1);
  }

  forgetSocket(socketKey: string): void {
    this.sockets.delete(socketKey);
  }

  stats(): { trackedSockets: number; trackedIps: number } {
    return { trackedSockets: this.sockets.size, trackedIps: this.connectionsByIp.size };
  }
}

// ---------------------------------------------------------------------------
// 6. Token registry: hashed at rest, rotation + revocation
// ---------------------------------------------------------------------------

export interface TokenIssueOptions {
  ttlMs?: number;
  /** Optional fingerprint binding (e.g. sha256 of UA+IP); resolve() enforces it when set. */
  fingerprint?: string;
  metadata?: Record<string, string>;
}

export interface TokenRecord {
  userId: string;
  sessionId: string;
  issuedAt: number;
  expiresAt: number;
  metadata?: Record<string, string>;
}

interface StoredToken {
  userId: string;
  sessionId: string;
  issuedAt: number;
  expiresAt: number;
  revoked: boolean;
  fingerprintHash?: string;
  metadata?: Record<string, string>;
}

export interface TokenRegistryOptions {
  /** Default token TTL (ms). Default 7 days (matches current Auth TTL). */
  defaultTtlMs?: number;
  now?: () => number;
}

/**
 * Bearer-token registry with hashes at rest (only SHA-256(token) is kept),
 * per-token and per-user revocation, and atomic rotation.
 *
 * Migration path for auth.ts: keep the same TTL and resolve() semantics,
 * but store hashToken(token) keys and delegate revoke/rotate to this class
 * so logout / compromise actually invalidates credentials.
 */
export class TokenRegistry {
  private readonly byHash = new Map<string, StoredToken>();
  private readonly byUser = new Map<string, Set<string>>();
  private readonly defaultTtlMs: number;
  private readonly nowFn: () => number;

  constructor(options: TokenRegistryOptions = {}) {
    this.defaultTtlMs = options.defaultTtlMs ?? 7 * 24 * 3600 * 1000;
    if (!(this.defaultTtlMs > 0)) throw new Error("TokenRegistry: defaultTtlMs must be positive");
    this.nowFn = options.now ?? (() => Date.now());
  }

  /** Mint a fresh token for `userId`. Returns the plaintext once. */
  issue(userId: string, options: TokenIssueOptions = {}): { token: string; sessionId: string; expiresAt: number } {
    const now = this.nowFn();
    const ttlMs = options.ttlMs ?? this.defaultTtlMs;
    if (!(ttlMs > 0)) throw new Error("TokenRegistry.issue: ttlMs must be positive");
    const token = randomBytes(32).toString("base64url");
    const sessionId = randomBytes(16).toString("hex");
    const record: StoredToken = {
      userId: String(userId),
      sessionId,
      issuedAt: now,
      expiresAt: now + ttlMs,
      revoked: false,
      ...(options.fingerprint ? { fingerprintHash: hashToken(options.fingerprint) } : {}),
      ...(options.metadata ? { metadata: { ...options.metadata } } : {}),
    };
    this.byHash.set(hashToken(token), record);
    let set = this.byUser.get(record.userId);
    if (!set) {
      set = new Set();
      this.byUser.set(record.userId, set);
    }
    set.add(hashToken(token));
    return { token, sessionId, expiresAt: record.expiresAt };
  }

  /**
   * Resolve a plaintext token. Returns the record copy, or null when the
   * token is unknown, revoked, expired, or fingerprint-mismatched.
   */
  resolve(token: string | null | undefined, fingerprint?: string): (TokenRecord & { revoked: false }) | null {
    if (!token || typeof token !== "string") return null;
    const key = hashToken(token);
    const record = this.byHash.get(key);
    if (!record || record.revoked) return null;
    if (record.expiresAt <= this.nowFn()) {
      this.byHash.delete(key);
      this.unlinkFromUser(record.userId, key);
      return null;
    }
    if (record.fingerprintHash) {
      if (!fingerprint || !safeEqual(hashToken(fingerprint), record.fingerprintHash)) return null;
    }
    return {
      userId: record.userId,
      sessionId: record.sessionId,
      issuedAt: record.issuedAt,
      expiresAt: record.expiresAt,
      revoked: false,
      ...(record.metadata ? { metadata: { ...record.metadata } } : {}),
    };
  }

  /** Revoke by plaintext token or by sessionId. True when something changed. */
  revoke(tokenOrSessionId: string): boolean {
    if (!tokenOrSessionId) return false;
    const byToken = this.byHash.get(hashToken(tokenOrSessionId));
    if (byToken) {
      byToken.revoked = true;
      return true;
    }
    for (const record of this.byHash.values()) {
      if (record.sessionId === tokenOrSessionId && !record.revoked) {
        record.revoked = true;
        return true;
      }
    }
    return false;
  }

  /** Revoke every live token for a user (logout-everywhere / compromise). */
  revokeAllForUser(userId: string): number {
    const set = this.byUser.get(String(userId));
    if (!set) return 0;
    let count = 0;
    for (const key of set) {
      const record = this.byHash.get(key);
      if (record && !record.revoked) {
        record.revoked = true;
        count += 1;
      }
    }
    return count;
  }

  /**
   * Rotate a token: atomically revoke the old one and mint a replacement
   * for the same user/session metadata. Returns null when the presented
   * token is not currently valid.
   */
  rotate(token: string): { token: string; sessionId: string; expiresAt: number } | null {
    const current = this.resolve(token);
    if (!current) return null;
    const old = this.byHash.get(hashToken(token));
    if (old) old.revoked = true;
    return this.issue(current.userId, {
      ttlMs: current.expiresAt - this.nowFn(),
      ...(current.metadata ? { metadata: current.metadata } : {}),
    });
  }

  /** Delete expired/revoked records. Returns pruned count. */
  sweep(): number {
    const now = this.nowFn();
    let pruned = 0;
    for (const [key, record] of this.byHash) {
      if (record.revoked || record.expiresAt <= now) {
        this.byHash.delete(key);
        this.unlinkFromUser(record.userId, key);
        pruned += 1;
      }
    }
    return pruned;
  }

  /** Number of live (unrevoked, unexpired) tokens for a user. */
  countForUser(userId: string): number {
    const set = this.byUser.get(String(userId));
    if (!set) return 0;
    const now = this.nowFn();
    let count = 0;
    for (const key of set) {
      const record = this.byHash.get(key);
      if (record && !record.revoked && record.expiresAt > now) count += 1;
    }
    return count;
  }

  private unlinkFromUser(userId: string, key: string): void {
    const set = this.byUser.get(userId);
    if (!set) return;
    set.delete(key);
    if (set.size === 0) this.byUser.delete(userId);
  }
}

// ---------------------------------------------------------------------------
// 7. Safe path jail
// ---------------------------------------------------------------------------

function permissionDenied(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: "PERMISSION_DENIED" });
}

/** True when `candidate` is `root` itself or lexically inside it. */
export function isPathInside(root: string, candidate: string): boolean {
  const absRoot = path.resolve(root);
  const absCandidate = path.resolve(candidate);
  return absCandidate === absRoot || absCandidate.startsWith(absRoot + path.sep);
}

/**
 * Resolve `relPath` inside `root` or throw PERMISSION_DENIED.
 *
 * Fail-closed rules (stricter than the agent file managers, which re-root
 * absolute inputs — callers porting those should prefer this helper):
 *  - NUL bytes, POSIX-absolute, UNC, and Windows-drive paths are rejected
 *    rather than silently re-rooted.
 *  - Backslashes are treated as separators on every platform.
 *  - The lexically resolved path must stay inside the root.
 *  - Symlink escapes are rejected: the deepest existing ancestor is
 *    realpath-resolved and must remain inside the root's realpath.
 * Note the residual TOCTOU window between this check and a later open();
 * open with O_NOFOLLOW where the platform allows it for final enforcement.
 */
export function safeJoinPath(root: string, relPath: unknown): string {
  if (typeof relPath !== "string" || relPath.includes("\0")) {
    throw permissionDenied("invalid path");
  }
  const unified = relPath.replace(/\\/g, "/");
  if (
    unified.startsWith("/") ||
    unified.startsWith("//") ||
    /^[A-Za-z]:\//.test(unified) ||
    /^[A-Za-z]:$/.test(unified)
  ) {
    throw permissionDenied(`absolute paths are not allowed: ${relPath}`);
  }
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, unified);
  if (abs !== absRoot && !abs.startsWith(absRoot + path.sep)) {
    throw permissionDenied(`path escapes sandbox: ${relPath}`);
  }
  assertNoSymlinkEscape(absRoot, abs, relPath);
  return abs;
}

function assertNoSymlinkEscape(absRoot: string, abs: string, relPath: string): void {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    return; // root does not exist yet; lexical check already passed
  }
  let probe = abs;
  for (;;) {
    let real: string;
    try {
      real = fs.realpathSync(probe);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return;
      probe = parent;
      continue;
    }
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw permissionDenied(`symlink escape blocked: ${relPath}`);
    }
    return;
  }
}

// ---------------------------------------------------------------------------
// 8. HTML escaping / text sanitizing / data-URL validation
// ---------------------------------------------------------------------------

/** Escape a string for HTML text/attribute contexts. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export interface SanitizeTextOptions {
  maxLength?: number;
}

/**
 * Sanitize remote-supplied display text (device names, notes, chat lines,
 * clipboard text shown in UI): strip C0 controls (except tab/newline),
 * strip bidi/zero-width formatting controls used for visual spoofing in
 * names/logs, and truncate by code points.
 */
export function sanitizeText(value: unknown, options: SanitizeTextOptions = {}): string {
  let out = String(value ?? "").replace(CONTROL_CHARS, "").replace(BIDI_CONTROLS, "");
  const max = options.maxLength ?? 1024;
  if (max >= 0 && [...out].length > max) {
    out = [...out].slice(0, max).join("");
  }
  return out;
}

export interface SafeDataImageOptions {
  /** Allowed image mimes (svg is excluded by default: scriptable when navigated). */
  mimes?: string[];
  /** Max decoded byte length. Default 512 KiB. */
  maxBytes?: number;
}

const DEFAULT_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/**
 * Validate an agent-supplied `data:` image URL (device thumbnails,
 * clipboard images) before it is cached/relayed or assigned to <img src>.
 * Returns the URL when valid, else null. Only base64 raster payloads pass;
 * `data:image/svg+xml` and percent-encoded payloads are rejected.
 */
export function safeDataImageUrl(value: unknown, options: SafeDataImageOptions = {}): string | null {
  if (typeof value !== "string") return null;
  const mimes = options.mimes ?? DEFAULT_IMAGE_MIMES;
  const maxBytes = options.maxBytes ?? 512 * 1024;
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(value.trim());
  if (!match) return null;
  const mime = match[1].toLowerCase();
  if (!mimes.some((m) => m.toLowerCase() === mime)) return null;
  const b64 = match[2];
  if (b64.length % 4 !== 0) return null;
  // Decoded length without allocating the whole buffer first.
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const decodedBytes = (b64.length / 4) * 3 - padding;
  if (decodedBytes < 0 || decodedBytes > maxBytes) return null;
  return value.trim();
}
