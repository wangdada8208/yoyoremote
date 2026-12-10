/**
 * YoYoRemote server — zero-dependency sliding-window rate limiter.
 *
 * Pure TypeScript, runs on Node 22+ native type-stripping. No external deps.
 *
 * Design:
 *  - Sliding-window timestamp queue per key (e.g. `login:<ip>`) for accurate
 *    per-window accounting, unlike fixed windows that permit 2x burst at edges.
 *  - Optional temporary lockout (`blockDurationMs`): once the limit is
 *    exceeded, the key is blocked for the block duration (anti brute-force).
 *  - Bounded `maxKeys` (default 10,000): evicts the least-recently-used key
 *    when the cap is hit, preventing memory exhaustion under IP-spoof floods.
 */
import { resolveClientIp } from "./v8-zero-trust.ts";

export interface RateLimitOptions {
  /** Length of the sliding window in milliseconds. */
  windowMs: number;
  /** Maximum number of requests allowed per key per window. */
  maxRequests: number;
  /** When exceeded, block the key for this many milliseconds (anti brute-force). */
  blockDurationMs?: number;
  /** Maximum number of keys tracked; LRU eviction when exceeded. Default 10,000. */
  maxKeys?: number;
}

export interface RateLimitResult {
  /** Whether the request is allowed. */
  allowed: boolean;
  /** Requests remaining in the current window (0 when limit reached). */
  remaining: number;
  /** Milliseconds until the caller may retry (0 when allowed). */
  retryAfterMs: number;
  /** Whether the key is currently in a temporary lockout. */
  blocked: boolean;
}

interface KeyEntry {
  /** Sliding-window request timestamps (ascending). */
  timestamps: number[];
  /** Lockout expiry timestamp (0 = not blocked). */
  blockedUntil: number;
  /** Last-access timestamp for LRU eviction. */
  lastSeen: number;
}

const DEFAULT_MAX_KEYS = 10_000;

export class RateLimiter {
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly blockDurationMs: number;
  private readonly maxKeys: number;

  private readonly keys = new Map<string, KeyEntry>();
  private totalAllowed = 0;
  private totalRejected = 0;

  constructor(options: RateLimitOptions) {
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
      throw new Error("RateLimiter: windowMs must be a positive finite number");
    }
    if (!Number.isInteger(options.maxRequests) || options.maxRequests < 1) {
      throw new Error("RateLimiter: maxRequests must be a positive integer");
    }
    if (options.blockDurationMs !== undefined && (!Number.isFinite(options.blockDurationMs) || options.blockDurationMs < 0)) {
      throw new Error("RateLimiter: blockDurationMs must be a non-negative finite number");
    }
    const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
    if (!Number.isInteger(maxKeys) || maxKeys < 1) {
      throw new Error("RateLimiter: maxKeys must be a positive integer");
    }
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.blockDurationMs = options.blockDurationMs ?? 0;
    this.maxKeys = maxKeys;
  }

  /** Check (and consume) one request for `key`. */
  check(key: string, now: number = Date.now()): RateLimitResult {
    let entry = this.keys.get(key);
    if (!entry) {
      entry = { timestamps: [], blockedUntil: 0, lastSeen: now };
      this.keys.set(key, entry);
      this.evictIfNeeded(key);
    } else {
      // Refresh LRU position.
      this.keys.delete(key);
      this.keys.set(key, entry);
    }
    entry.lastSeen = now;

    // Temporary lockout in effect?
    if (entry.blockedUntil > now) {
      this.totalRejected++;
      return { allowed: false, remaining: 0, retryAfterMs: entry.blockedUntil - now, blocked: true };
    }
    if (entry.blockedUntil !== 0 && entry.blockedUntil <= now) {
      // Lockout expired: start a fresh window.
      entry.blockedUntil = 0;
      entry.timestamps = [];
    }

    // Slide the window: drop timestamps older than the window.
    const cutoff = now - this.windowMs;
    while (entry.timestamps.length > 0 && entry.timestamps[0] <= cutoff) {
      entry.timestamps.shift();
    }

    if (entry.timestamps.length < this.maxRequests) {
      entry.timestamps.push(now);
      this.totalAllowed++;
      return {
        allowed: true,
        remaining: this.maxRequests - entry.timestamps.length,
        retryAfterMs: 0,
        blocked: false,
      };
    }

    // Limit exceeded.
    this.totalRejected++;
    if (this.blockDurationMs > 0) {
      entry.blockedUntil = now + this.blockDurationMs;
      return { allowed: false, remaining: 0, retryAfterMs: this.blockDurationMs, blocked: true };
    }
    // Retry after the oldest in-window request slides out.
    const retryAfterMs = Math.max(0, entry.timestamps[0] + this.windowMs - now);
    return { allowed: false, remaining: 0, retryAfterMs, blocked: false };
  }

  /** Clear all state (timestamps + lockout) for `key`. */
  reset(key: string): void {
    this.keys.delete(key);
  }

  /** Prune keys whose window and lockout have both expired. Returns pruned count. */
  sweep(now: number = Date.now()): number {
    let pruned = 0;
    for (const [key, entry] of this.keys) {
      const lastTimestamp = entry.timestamps.length > 0 ? entry.timestamps[entry.timestamps.length - 1] : 0;
      const windowExpired = now - lastTimestamp > this.windowMs;
      const lockoutExpired = entry.blockedUntil <= now;
      if (windowExpired && lockoutExpired) {
        this.keys.delete(key);
        pruned++;
      }
    }
    return pruned;
  }

  /** Aggregate counters for monitoring / metrics export. */
  stats(): { trackedKeys: number; totalAllowed: number; totalRejected: number } {
    return {
      trackedKeys: this.keys.size,
      totalAllowed: this.totalAllowed,
      totalRejected: this.totalRejected,
    };
  }

  /** Evict least-recently-used keys until the fresh key fits under the cap. */
  private evictIfNeeded(freshKey: string): void {
    while (this.keys.size > this.maxKeys) {
      let evicted = false;
      for (const key of this.keys.keys()) {
        if (key === freshKey) continue;
        this.keys.delete(key);
        evicted = true;
        break;
      }
      if (!evicted) break; // Only the fresh key remains.
    }
  }
}

/**
 * Extract the client IP from request headers / socket.
 *
 * v8 hardening (Wave 2C): when `trustedProxies` is supplied OR a socket
 * peer is present, `X-Forwarded-For` is honored ONLY if the immediate
 * socket peer matches a trusted proxy CIDR; the chain is then walked
 * right-to-left skipping trusted hops. This matches
 * `v8-zero-trust.ts#resolveClientIp` semantics.
 *
 * Backward compatibility: the legacy v1–v7 shape (headers-only request
 * objects with no socket and no trusted proxies — as used by older tests)
 * keeps its historical behavior of returning the first XFF entry.
 */
export function clientIp(
  req: {
    headers?: Record<string, string | string[] | undefined>;
    socket?: { remoteAddress?: string };
    remoteAddress?: string;
  },
  trustedProxies: readonly string[] = [],
): string {
  const remote = req.socket?.remoteAddress ?? req.remoteAddress;
  const hasSocket = typeof remote === "string" && remote.length > 0;
  const headers = req.headers ?? {};
  const forwarded = headers["x-forwarded-for"];
  // Legacy path: no peer to authenticate and no trusted-proxy config —
  // preserve the pre-v8 first-XFF behavior exactly (v4 test shapes).
  if (!hasSocket && trustedProxies.length === 0) {
    if (typeof forwarded === "string" && forwarded.length > 0) {
      const first = forwarded.split(",")[0]?.trim();
      if (first) return first;
    }
    if (Array.isArray(forwarded) && forwarded.length > 0) {
      const first = forwarded[0]?.split(",")[0]?.trim();
      if (first) return first;
    }
    return "unknown";
  }
  // Hardened path: delegate to the CIDR-aware resolver. With no trusted
  // proxies configured this returns the socket peer (XFF ignored).
  return resolveClientIp(remote, forwarded, [...trustedProxies]);
}

