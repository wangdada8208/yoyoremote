/**
 * Token auth for controllers (web UI) — login issues a bearer token the
 * WebSocket /ws/controller handshake must present.
 *
 * v13 hardening (V13-12): tokens are backed by `TokenRegistry`
 * (`v13-security.ts`) — only SHA-256(token) is kept at rest, tokens
 * expire after 7 days, and they can be revoked (`revoke`,
 * `revokeAllForUser`) or rotated (`rotate`). Plaintext tokens are
 * returned to the caller exactly once and are NEVER logged.
 *
 * Admin role (V13-03): a user is an admin when listed in the
 * `YOYO_ADMIN_USERS` comma-separated env var, or — when that list is
 * unset/empty and `YOYO_DISABLE_FIRST_USER_ADMIN` is not truthy — when
 * they are the FIRST registered account in the store
 * (`store.firstAccountUsername()`). Gate global policy endpoints
 * (CIDR/watermark/audit-export) on `isAdmin`.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { TokenRegistry } from "./v13-security.ts";
import type { StoreLike } from "./store.ts";

const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export class Auth {
  /** Hashed token registry (SHA-256 at rest, 7d TTL). Never exposed raw tokens. */
  readonly registry: TokenRegistry;
  private store: StoreLike;

  constructor(store: StoreLike) {
    this.store = store;
    this.registry = new TokenRegistry({ defaultTtlMs: TOKEN_TTL_MS });
  }

  /** Mint a fresh login token for an already-authenticated username
   *  (used by the QR login confirm flow). */
  issueToken(username: string): string {
    return this.registry.issue(username).token;
  }

  /** Returns a token on success, or an error string. */
  login(username: string, password: string): { ok: true; token: string } | { ok: false; error: string } {
    const acc = this.store.verifyAccount(username, password);
    if (!acc) return { ok: false, error: "用户名或密码错误" };
    return { ok: true, token: this.issueToken(acc.username) };
  }

  register(username: string, password: string): { ok: true; token: string } | { ok: false; error: string } {
    const res = this.store.createAccount(username, password);
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true, token: this.issueToken(username) };
  }

  resolve(token: string | null | undefined): string | null {
    if (!token) return null;
    return this.registry.resolve(token)?.userId ?? null;
  }

  /** Revoke one token (logout). True when a live token was revoked. */
  revoke(token: string): boolean {
    if (!token) return false;
    return this.registry.revoke(token);
  }

  /** Revoke every live token for a user (logout-everywhere). Returns the count. */
  revokeAllForUser(username: string): number {
    if (!username) return 0;
    return this.registry.revokeAllForUser(username);
  }

  /**
   * Rotate a token: atomically revoke the old one and mint a
   * replacement for the same user. Returns the new token, or null
   * when the presented token is not currently valid.
   */
  rotate(token: string): string | null {
    if (!token) return null;
    return this.registry.rotate(token)?.token ?? null;
  }

  /**
   * True when `username` is an admin: listed in `YOYO_ADMIN_USERS`
   * (comma-separated, trimmed), or — when that env list is unset/empty
   * and `YOYO_DISABLE_FIRST_USER_ADMIN` is not truthy — the first
   * registered account in the store.
   */
  isAdmin(username: string | null | undefined): boolean {
    if (!username) return false;
    const configured = (process.env.YOYO_ADMIN_USERS ?? "")
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    if (configured.length > 0) return configured.includes(username);
    if (isTruthyEnv(process.env.YOYO_DISABLE_FIRST_USER_ADMIN)) return false;
    return this.store.firstAccountUsername() === username;
  }

  /** Sweep expired/revoked token records. Returns pruned count. */
  sweep(): number {
    return this.registry.sweep();
  }

  /** Sweep expired tokens periodically. Returns the timer handle. */
  startSweep(intervalMs = 3600_000) {
    const t = setInterval(() => {
      this.registry.sweep();
    }, intervalMs);
    t.unref?.();
    return t;
  }
}

/** Constant-time string compare helper (kept exported for existing callers/tests). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}
