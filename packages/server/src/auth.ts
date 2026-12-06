/**
 * Token auth for controllers (web UI) — login issues a bearer token the
 * WebSocket /ws/controller handshake must present.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.ts";

const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;

interface TokenEntry {
  username: string;
  expiresAt: number;
}

export class Auth {
  private tokens = new Map<string, TokenEntry>();

  private store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  /** Mint a fresh login token for an already-authenticated username
   *  (used by the QR login confirm flow). */
  issueToken(username: string): string {
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, { username, expiresAt: Date.now() + TOKEN_TTL_MS });
    return token;
  }

  /** Returns a token on success, or an error string. */
  login(username: string, password: string): { ok: true; token: string } | { ok: false; error: string } {
    const acc = this.store.verifyAccount(username, password);
    if (!acc) return { ok: false, error: "用户名或密码错误" };
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, { username: acc.username, expiresAt: Date.now() + TOKEN_TTL_MS });
    return { ok: true, token };
  }

  register(username: string, password: string): { ok: true; token: string } | { ok: false; error: string } {
    const res = this.store.createAccount(username, password);
    if (!res.ok) return { ok: false, error: res.error };
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, { username, expiresAt: Date.now() + TOKEN_TTL_MS });
    return { ok: true, token };
  }

  resolve(token: string | null | undefined): string | null {
    if (!token) return null;
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      this.tokens.delete(token);
      return null;
    }
    return entry.username;
  }

  /** Sweep expired tokens periodically. */
  startSweep(intervalMs = 3600_000) {
    const t = setInterval(() => {
      const now = Date.now();
      for (const [k, v] of this.tokens) if (v.expiresAt < now) this.tokens.delete(k);
    }, intervalMs);
    t.unref?.();
  }
}

/** Constant-time string compare helper (used by agent handshake). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}