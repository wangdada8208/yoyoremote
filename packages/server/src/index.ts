/**
 * YoYoRemote server entry: HTTP (static web UI + UU-aligned REST v1/v2 + metrics)
 * + WebSocket hub.
 *
 *   YOYO_DATA_DIR=./.data PORT=8787 node packages/server/src/index.ts
 */
import http from "node:http";
import type { Socket as NetSocket } from "node:net";
import { createPublicKey, randomBytes, randomUUID, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.ts";
import * as storeModule from "./store.ts";
import { createOps, parseOpsEnv, type Ops } from "./v13-ops.ts";
import {
  CodeAttemptLimiter,
  LoginLockout,
  applySecurityHeaders,
  corsHeaders,
  safeEqual,
  safeJoinPath,
} from "./v13-security.ts";
import { Auth } from "./auth.ts";
import { RoomManager } from "./rooms.ts";
import { Hub } from "./hub.ts";
import { broadcastAddresses, isValidMac, sendMagicPacket } from "./wol.ts";
import { RateLimiter, clientIp } from "./ratelimit.ts";
import {
  AUTH_JSON_MAX_BYTES,
  MAX_CONCURRENT_SPEED_PROBES,
  PayloadTooLargeError,
  SPEED_PROBE_MAX_BYTES,
  parseContentLength,
  readJson,
  sendPayloadTooLarge,
} from "./http-body.ts";
import { RelayPool } from "./relay-selector.ts";
import { loadDefaultCodecPolicy, evaluateCodecPolicy, type HardwareProfile } from "@yoyoremote/protocol";
import { RegistryError, FleetError, type WallLayout } from "./v8-remoteapp-fleet.ts";
import type { GuestControlMode } from "./v8-guest-assist.ts";
import {
  authorizeAssistHost,
  buildAssistAuthDeniedAudit,
  buildAssistConfirmMismatchAudit,
  type AssistHostAuthDecision,
  type AssistHostOperation,
} from "./assist-host-auth.ts";
import { ZeroTrustEngine } from "./v8-zero-trust.ts";
import { EmbeddedStunServer } from "./v9-ice-turn.ts";
import { EmbeddedTurnServer } from "./v10-turn-server.ts";
import { isRtcIceConfigMsg, isRtcTurnCredentialsMsg, type V9NatType } from "@yoyoremote/protocol";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(__dirname, "..", "..", "..", "apps", "controller");

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "0.0.0.0";
const STARTED_AT = Date.now();

/**
 * Store construction shim (v13 wiring): prefer `createStoreFromEnv` from
 * store.ts (v13-wire-store: sqlite when YOYO_STORE_URL / YOYO_STORE=sqlite,
 * same Store API). Until that export lands, fall back to the legacy JSON
 * Store so this file always compiles and boots.
 */
function createStoreFromEnvShim(env: Record<string, string | undefined>): Store {
  const factory = (storeModule as unknown as Record<string, unknown>).createStoreFromEnv;
  if (typeof factory === "function") {
    try {
      const created = (factory as (e: Record<string, string | undefined>) => unknown)(env);
      if (created && typeof created === "object") return created as Store;
    } catch (err) {
      console.error(`[yoyoremote] createStoreFromEnv failed, falling back to legacy Store: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return new Store();
}

const store = createStoreFromEnvShim(process.env);
const auth = new Auth(store);
const rooms = new RoomManager();
const relayPool = new RelayPool({
  nodes: [
    { id: "self-hosted-primary", region: process.env.YOYO_REGION ?? "local", host: `${HOST}:${PORT}`, protocol: "ws", capacity: 1000 },
  ],
});
const authLimiter = new RateLimiter({
  windowMs: Number(process.env.YOYO_RATE_LIMIT_WINDOW_MS ?? 60_000),
  maxRequests: Number(process.env.YOYO_RATE_LIMIT_MAX ?? 60),
  blockDurationMs: Number(process.env.YOYO_RATE_LIMIT_BLOCK_MS ?? 15_000),
});

const TRUSTED_PROXIES: string[] = (process.env.YOYO_TRUSTED_PROXIES ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

let activeSpeedProbes = 0;

// ---------------------------------------------------------------------------
// v13 wiring: ops (healthz/readyz/metrics, request-id, REST limiter,
// graceful shutdown), login lockout, code-attempt limiters, admin/revoke
// helpers (auth.ts extras land with v13-wire-store; every use below is
// optional-chained / fall-backed so bring-up order does not matter).
// ---------------------------------------------------------------------------

const opsEnv = parseOpsEnv(process.env);
const ops: Ops = createOps({
  env: process.env,
  service: "yoyoremote",
  store: store as unknown as NonNullable<Parameters<typeof createOps>[0]>["store"],
  trustedProxies: TRUSTED_PROXIES,
  rateLimit: {
    // REST-wide ops bucket is a high flood guard on top of the tight
    // per-endpoint limiters (authLimiter buckets, LoginLockout,
    // CodeAttemptLimiter). The floor keeps legacy high-volume API
    // clients/tests from tripping the 60/min legacy default here.
    perIp: { capacity: Math.max(opsEnv.rateIpMax, 1000), refillPerSec: Math.max(opsEnv.rateIpPerSec, 20) },
    perUser: { capacity: Math.max(opsEnv.rateUserMax, 1000), refillPerSec: Math.max(opsEnv.rateUserPerSec, 20) },
  },
});

const localLoginLockout = new LoginLockout();
const codeAttemptLimiter = new CodeAttemptLimiter();
/** assist/info is polled by the host UI; friendlier budget than code entry. */
const assistInfoLimiter = new CodeAttemptLimiter({ maxAttemptsPerIp: 30, maxGlobalAttempts: 600 });
/** QR status is legitimately polled while pending; still globally budgeted. */
const qrAttemptLimiter = new CodeAttemptLimiter({ maxAttemptsPerIp: 120, maxGlobalAttempts: 1200 });
/** Fallback revocation set if auth.ts has no revoke() yet (peer adds it). */
const revokedTokensFallback = new Set<string>();

function loginLockout(): LoginLockout {
  const hubLock = (hub as unknown as { loginLockout?: LoginLockout }).loginLockout;
  return hubLock ?? localLoginLockout;
}

function clientIpOf(req: http.IncomingMessage): string {
  const proxies = hub?.zeroTrust?.cidr?.getTrustedProxies() ?? TRUSTED_PROXIES;
  return clientIp(req, proxies);
}

/**
 * Enforce configured Zero-Trust IP CIDR allowlist/denylist on HTTP `/api/*`
 * routes. Returns true when allowed, or writes 403 + audits `security.cidr.denied`
 * and returns false. Exempts authenticated admin recovery on `/api/v1/security/cidr`
 * from loopback/private addresses so an admin cannot permanently self-lockout.
 */
function enforceCidrHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
): boolean {
  const ip = clientIpOf(req);
  const hasRules =
    hub.zeroTrust.cidr.getAllowlist().length > 0 ||
    hub.zeroTrust.cidr.getDenylist().length > 0;
  if (!hasRules && ip === "unknown") return true;
  const evalResult = hub.zeroTrust.cidr.evaluate(ip);
  if (evalResult.allowed) return true;

  // Loopback/private authenticated-admin recovery path for CIDR policy endpoint.
  if (pathname === "/api/v1/security/cidr" && isPrivateOrLoopbackIp(ip)) {
    const tok = bearer(req);
    if (tok && !revokedTokensFallback.has(tok)) {
      const user = auth.resolve(tok);
      if (user && isAdminUser(user)) return true;
    }
  }

  hub.zeroTrust.auditEvent("security.cidr.denied", "-", {
    ip: evalResult.ip,
    result: evalResult.reason,
    detail: `${req.method ?? "GET"} ${pathname}${evalResult.matchedCidr ? ` matched=${evalResult.matchedCidr}` : ""}`,
  });
  json(res, 403, { ok: false, error: "IP_DENIED", reason: evalResult.reason });
  return false;
}

const ADMIN_USERS_ENV: string[] = (process.env.YOYO_ADMIN_USERS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function detectFirstRegisteredUser(): string {
  try {
    const anyStore = store as unknown as Record<string, unknown>;
    if (typeof anyStore["firstAccountUsername"] === "function") {
      const first = (anyStore["firstAccountUsername"] as () => unknown).call(store);
      if (typeof first === "string" && first) return first;
    }
    for (const method of ["listAccounts", "getAccounts", "listUsers"]) {
      const fn = anyStore[method];
      if (typeof fn === "function") {
        const rows = (fn as () => unknown).call(store);
        if (Array.isArray(rows) && rows.length > 0) {
          const first = rows[0] as { username?: unknown };
          if (typeof first?.username === "string" && first.username) return first.username;
        }
      }
    }
  } catch { /* fall through to the JSON store snapshot */ }
  try {
    const dir = process.env.YOYO_DATA_DIR;
    if (dir && dir !== "memory") {
      const parsed = JSON.parse(readFileSync(join(dir, "store.json"), "utf8")) as { accounts?: Array<{ username?: unknown }> };
      const first = parsed.accounts?.[0]?.username;
      if (typeof first === "string" && first) return first;
    }
  } catch { /* in-memory / sqlite store: first register this process wins */ }
  return "";
}

let firstRegisteredUser = detectFirstRegisteredUser();

function isAdminUser(username: string): boolean {
  if (!username) return false;
  try {
    const authAny = auth as unknown as { isAdmin?: (u: string) => boolean };
    if (typeof authAny.isAdmin === "function" && authAny.isAdmin(username)) return true;
  } catch { /* fall through to env/first-user rules */ }
  if (ADMIN_USERS_ENV.includes(username)) return true;
  return firstRegisteredUser !== "" && firstRegisteredUser === username;
}

function authRevokeToken(token: string): boolean {
  if (!token) return false;
  let revoked = false;
  try {
    const authAny = auth as unknown as Record<string, unknown>;
    for (const method of ["revoke", "revokeToken", "logout"]) {
      const fn = authAny[method];
      if (typeof fn === "function") {
        revoked = Boolean((fn as (t: string) => unknown).call(auth, token)) || revoked;
        break;
      }
    }
  } catch { /* fallback set below still applies to REST */ }
  revokedTokensFallback.add(token);
  return revoked;
}

function authRevokeAllForUser(username: string): number {
  try {
    const authAny = auth as unknown as Record<string, unknown>;
    for (const method of ["revokeAllForUser", "revokeAll", "logoutAll"]) {
      const fn = authAny[method];
      if (typeof fn === "function") {
        const n = (fn as (u: string) => unknown).call(auth, username);
        return typeof n === "number" ? n : 0;
      }
    }
  } catch { /* peer Auth lands the real implementation */ }
  return 0;
}

function parseIpv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host.trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

function normalizeIp(ip: string): string {
  let s = (ip ?? "").trim().toLowerCase();
  if (s.startsWith("::ffff:")) s = s.slice("::ffff:".length);
  return s;
}

/** Loopback / RFC1918 / link-local / unique-local check (fail closed). */
function isPrivateOrLoopbackIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip || ip === "unknown") return false;
  if (ip === "::1" || ip === "localhost") return true;
  const v4 = parseIpv4(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (ip.includes(":")) {
    const first = ip.split(":")[0];
    const hextet = Number.parseInt(first, 16);
    if (Number.isFinite(hextet)) {
      if ((hextet & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
      if ((hextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    }
  }
  return false;
}

function bearerTokenMatches(req: http.IncomingMessage, expected: string): boolean {
  const h = req.headers.authorization;
  let candidate: string | undefined;
  if (typeof h === "string" && h.toLowerCase().startsWith("bearer ")) candidate = h.slice(7).trim();
  if (!candidate) {
    const headerToken = req.headers["x-metrics-token"];
    candidate = Array.isArray(headerToken) ? headerToken[0] : headerToken;
  }
  return candidate ? safeEqual(candidate, expected) : false;
}

/**
 * Metrics gate (V13-01): when YOYO_METRICS_TOKEN is set a matching bearer
 * is required (401 otherwise, even from loopback — scraper contract);
 * when unset, only loopback/private peers may read metrics (403 public).
 */
function requireMetricsAccess(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const token = ops.env.metricsToken;
  if (token) {
    if (bearerTokenMatches(req, token)) return true;
    json(res, 401, { ok: false, error: "unauthorized" });
    return false;
  }
  const peer = req.socket?.remoteAddress ?? clientIpOf(req);
  if (isPrivateOrLoopbackIp(peer)) return true;
  json(res, 403, { ok: false, error: "forbidden" });
  return false;
}

function syncOpsMetrics(): void {
  try {
    const m = hub.getMetrics();
    ops.metrics.yoyo.setDevicesOnline(m.onlineAgents);
    ops.metrics.yoyo.roomsActive.set(m.activeRooms);
    ops.metrics.yoyo.connectedControllers.set(m.connectedControllers);
    ops.metrics.yoyo.tunnelsActive.set(m.activeTunnels);
    ops.metrics.setGaugeValue("yoyoremote_relay_bytes_total", {}, m.relay.totalBytes);
    ops.metrics.setGaugeValue("yoyoremote_relay_frames_total", {}, m.relay.totalFrames);
    ops.metrics.setGaugeValue("yoyoremote_relay_dropped_frames_total", {}, m.relay.droppedFrames);
    ops.metrics.setGaugeValue("yoyoremote_tunnel_bytes_total", {}, m.tunnelBytes);
    ops.metrics.setGaugeValue("yoyoremote_tunnel_frames_total", {}, m.tunnelFrames);
  } catch { /* hub metrics are best-effort gauges */ }
}

function codeLimitCheck(req: http.IncomingMessage, res: http.ServerResponse, limiter: CodeAttemptLimiter): boolean {
  const ip = clientIpOf(req);
  const decision = limiter.check(ip);
  if (decision.allowed) return true;
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
  json(res, 429, { ok: false, error: "尝试次数过多，请稍后重试", retryAfterMs: decision.retryAfterMs });
  return false;
}

function lockoutCheck(
  res: http.ServerResponse,
  username: string,
  ip: string,
): boolean {
  const decision = loginLockout().check(username, ip);
  if (decision.allowed) return true;
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
  json(res, 429, { ok: false, error: "登录尝试过多，账户已临时锁定", retryAfterMs: decision.retryAfterMs });
  return false;
}

type WolPlan =
  | { port: number; targets: string[] }
  | { error: string; status: number };

function isAllowedWolHost(host: string): boolean {
  const h = host.trim();
  if (h === "255.255.255.255") return true;
  const v4 = parseIpv4(h);
  if (!v4) return false;
  return isPrivateOrLoopbackIp(h);
}

/**
 * V13-16 WoL planning: non-admins may only use ports {7,9} and
 * private/limited-broadcast targets; admins may use any valid port but a
 * public/hostname broadcast is still ignored in favor of this host's own
 * interface broadcasts (never spray third-party UDP services).
 */
function planWolTarget(body: Record<string, unknown>, admin: boolean): WolPlan {
  let port = 9;
  if (body.port !== undefined) {
    const requested = body.port;
    if (typeof requested !== "number" || !Number.isInteger(requested)) {
      return { error: "WoL 端口无效", status: 400 };
    }
    if (requested === 7 || requested === 9) {
      port = requested;
    } else if (admin && requested >= 1 && requested <= 65535) {
      port = requested;
    } else if (admin) {
      return { error: "WoL 端口无效", status: 400 };
    } else {
      return { error: "WoL 端口不被允许（仅 7/9）", status: 403 };
    }
  }
  const requestedHost = typeof body.broadcast === "string" && body.broadcast.trim() ? body.broadcast.trim() : "255.255.255.255";
  if (isAllowedWolHost(requestedHost)) {
    return { port, targets: [requestedHost] };
  }
  if (!admin) {
    return { error: "WoL 广播目标不被允许（仅私有/受限广播地址）", status: 403 };
  }
  const derived = broadcastAddresses();
  return { port, targets: derived.length > 0 ? derived : ["255.255.255.255"] };
}

// --- V13-04: signed remote-update verification (Ed25519, YOYO_UPDATE_PUBKEY) ---

function stableStringifyValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableStringifyValue(v)).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringifyValue((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

function rawEd25519PublicKey(raw32: Buffer): KeyObject {
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw32]);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

function loadUpdatePublicKey(): KeyObject | null {
  const raw = process.env.YOYO_UPDATE_PUBKEY?.trim();
  if (!raw) return null;
  try {
    if (raw.includes("BEGIN")) return createPublicKey(raw);
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return rawEd25519PublicKey(Buffer.from(raw, "hex"));
    let decoded: Buffer = Buffer.alloc(0);
    try { decoded = Buffer.from(raw, "base64"); } catch { /* try url form below */ }
    if (decoded.length === 32) return rawEd25519PublicKey(decoded);
    if (decoded.length > 32) {
      try { return createPublicKey({ key: decoded, format: "der", type: "spki" }); } catch { /* raw fallback */ }
    }
    const decodedUrl = Buffer.from(raw, "base64url");
    if (decodedUrl.length === 32) return rawEd25519PublicKey(decodedUrl);
    return createPublicKey(raw);
  } catch {
    return null;
  }
}

function decodeEd25519Signature(sig: string): Buffer | null {
  const s = sig.trim();
  if (!s) return null;
  let buf: Buffer;
  if (/^[0-9a-fA-F]{128}$/.test(s)) buf = Buffer.from(s, "hex");
  else {
    try { buf = Buffer.from(s, "base64"); } catch { return null; }
    if (buf.length !== 64) {
      try { buf = Buffer.from(s, "base64url"); } catch { return null; }
    }
  }
  return buf.length === 64 ? buf : null;
}

function updateSignatureCandidates(input: {
  manifest: Record<string, unknown> | null;
  targetVersion: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
}): Buffer[] {
  const out: Buffer[] = [];
  const push = (text: string) => out.push(Buffer.from(text, "utf8"));
  const stripSig = (m: Record<string, unknown>): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...m };
    delete copy["signature"];
    delete copy["signatureBase64"];
    return copy;
  };
  if (input.manifest) {
    const clean = stripSig(input.manifest);
    const artifacts = Array.isArray(clean["artifacts"]) ? [...(clean["artifacts"] as Array<Record<string, unknown>>)] : null;
    if (artifacts) {
      const sorted = [...artifacts].sort((a, b) => String(a?.["path"] ?? "").localeCompare(String(b?.["path"] ?? "")));
      // (a) canonical v12 bytes: manifest JSON with artifacts sorted by path.
      push(JSON.stringify({ ...clean, artifacts: sorted }));
      push(JSON.stringify({ ...clean, artifacts }));
    }
    // (b) v8-daemon form: stable (recursively key-sorted) JSON, no signature.
    push(stableStringifyValue(clean));
    // (c) raw manifest JSON as received.
    push(JSON.stringify(clean));
  }
  const artifactPath =
    input.manifest && Array.isArray(input.manifest["artifacts"]) && input.manifest["artifacts"].length > 0
      ? String((input.manifest["artifacts"] as Array<Record<string, unknown>>)[0]?.["path"] ?? "agent")
      : "agent";
  // (d) manifests constructed from the flat pusher fields.
  const v12Manifest: Record<string, unknown> = {
    version: input.targetVersion,
    artifacts: [{ path: artifactPath, sha256: input.sha256, sizeBytes: input.sizeBytes }],
  };
  push(JSON.stringify(v12Manifest));
  push(stableStringifyValue(v12Manifest));
  const deltaManifest: Record<string, unknown> = {
    version: input.targetVersion,
    files: [{ path: artifactPath, sha256: input.sha256, size: input.sizeBytes }],
  };
  push(stableStringifyValue(deltaManifest));
  push(JSON.stringify(deltaManifest));
  // (e) flat deterministic bindings over version+url+hash(+size).
  push(`${input.targetVersion}\n${input.downloadUrl}\n${input.sha256}\n${input.sizeBytes}`);
  push(`${input.targetVersion}\n${input.downloadUrl}\n${input.sha256}`);
  push(JSON.stringify({ targetVersion: input.targetVersion, downloadUrl: input.downloadUrl, sha256: input.sha256, sizeBytes: input.sizeBytes }));
  push(JSON.stringify({ downloadUrl: input.downloadUrl, sha256: input.sha256, sizeBytes: input.sizeBytes, targetVersion: input.targetVersion }));
  return out;
}

function verifySignedUpdate(input: {
  signature: string;
  manifest: Record<string, unknown> | null;
  targetVersion: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
}): boolean {
  const publicKey = loadUpdatePublicKey();
  if (!publicKey) return false;
  const sig = decodeEd25519Signature(input.signature);
  if (!sig) return false;
  for (const payload of updateSignatureCandidates(input)) {
    try {
      if (cryptoVerify(null, payload, publicKey, sig)) return true;
    } catch { /* try next candidate */ }
  }
  return false;
}

// ---------------------------------------------------------------------------
// v9 embedded STUN (RFC 5389) + TURN credential broker setup.
// Enabled when YOYO_STUN_PORT is set (0 = ephemeral) or YOYO_STUN_ENABLE=1.
// ---------------------------------------------------------------------------
function parseStunPort(): { enabled: boolean; port: number } {
  const raw = process.env.YOYO_STUN_PORT;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return { enabled: true, port: n };
  }
  if (process.env.YOYO_STUN_ENABLE === "1") {
    return { enabled: true, port: 3478 };
  }
  return { enabled: false, port: 0 };
}

function envUrlList(name: string): string[] | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function isV9Nat(v: unknown): v is V9NatType {
  return v === "unknown" || v === "open" || v === "full_cone" || v === "restricted_cone" || v === "port_restricted" || v === "symmetric";
}

const stunCfg = parseStunPort();
let stunServer: EmbeddedStunServer | null = null;
let stunStartError: string | null = null;

const turnSecretForBroker =
  process.env.YOYO_TURN_SECRET?.trim() ||
  // Deterministic dev fallback is avoided: when unset the hub mints an
  // ephemeral per-process secret. Here we only construct a broker for the
  // REST layer if the hub has not already been given one (it has, below);
  // the REST handlers delegate to hub.turnBroker so secrets stay singular.
  "";

const V8_CAPABILITIES = [
  "assist.join",
  "assist.confirm",
  "file.manager",
  "terminal.mux",
  "fleet.wall",
  "remoteapp",
  "keymap.studio.v2",
  "task.manager",
  "mic.mix",
  "h265",
  "av1",
  "cursor.shape",
  "media.feedback",
  "e2ee.rekey",
  "watermark",
  "zero.trust",
  "totp",
];

// ---------------------------------------------------------------------------
// v12 Quick-Assist sessions (9-digit code -> pending host consent).
// The code/session state machine itself lives in hub.guestAssist; this map
// only binds v12 REST sessions (sessionId/roomId) to engine tickets/pendings
// so connect/revoke can address them uniformly.
// ---------------------------------------------------------------------------
interface V12QuickAssistSession {
  sessionId: string;
  roomId: string;
  deviceId: string;
  code: string;
  guestId: string;
  guestName: string;
  hostUsername: string;
  requestId?: string;
  ticketId?: string;
  status: string;
  createdAt: number;
}

const v12QuickAssistSessions = new Map<string, V12QuickAssistSession>();
const V12_QUICK_ASSIST_TTL_MS = 15 * 60 * 1000;

function normalizeV12AssistCode(input: unknown): string | null {
  if (typeof input !== "string" && typeof input !== "number") return null;
  const digits = String(input).replace(/[^0-9]/g, "");
  return digits.length === 9 ? digits : null;
}

function formatV12AssistCode(code: string): string | null {
  const d = normalizeV12AssistCode(code);
  return d ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6, 9)}` : null;
}

function v12SyntheticDeviceId(username: string): string {
  return `v12-quick-assist:${username}`;
}

function v12HostUsernameForDevice(deviceId: string): string {
  const dev = store.getDeviceById(deviceId);
  if (dev) return dev.ownerId;
  if (deviceId.startsWith("v12-quick-assist:")) return deviceId.slice("v12-quick-assist:".length);
  return "";
}

function v12IsHostDevice(deviceId: string, username: string): boolean {
  return v12HostUsernameForDevice(deviceId) === username;
}

function authorizeRestAssistHost(
  req: http.IncomingMessage,
  username: string,
  operation: AssistHostOperation,
  deviceId: string,
): AssistHostAuthDecision {
  const dev = deviceId ? store.getDeviceById(deviceId) : undefined;
  const decision = authorizeAssistHost({
    operation,
    deviceId,
    deviceOwnerId: dev?.ownerId,
    actor: { kind: "account", username },
    shares: hub.shares,
  });
  if (!decision.allowed) {
    const audit = buildAssistAuthDeniedAudit({
      transport: "rest",
      operation,
      actor: username,
      deviceId: deviceId || undefined,
      ip: clientIpOf(req),
      decision,
    });
    hub.zeroTrust.auditEvent(audit.kind, audit.actor, {
      deviceId: audit.deviceId,
      ip: audit.ip,
      result: audit.result,
      detail: audit.detail,
    });
    store.audit(audit.kind, audit.actor, {
      deviceId: audit.deviceId,
      detail: audit.detailText,
    });
  }
  return decision;
}

function enforceRateLimit(req: http.IncomingMessage, res: http.ServerResponse, bucket: string): boolean {
  const r = authLimiter.check(`${bucket}:${clientIp(req, TRUSTED_PROXIES)}`);
  if (r.allowed) return true;
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))));
  json(res, 429, { ok: false, error: "请求过于频繁，请稍后重试", retryAfterMs: r.retryAfterMs });
  return false;
}

const CORS_ALLOWED_ORIGINS: string[] = (process.env.YOYO_CORS_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const pathname = url.pathname;

  // v13 ops + hardening on every response: request-id, strict security
  // headers (CSP/HSTS/nosniff/...), CORS allowlist (default: same-origin
  // only, i.e. no cross-origin reflection without YOYO_CORS_ORIGINS).
  try {
    ops.requestId(req, res);
  } catch { /* request-id must never break routing */ }
  applySecurityHeaders(res);
  try {
    const cors = corsHeaders(req.headers.origin, { allowedOrigins: CORS_ALLOWED_ORIGINS });
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
  } catch { /* fail closed: no CORS headers */ }
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/healthz") {
    void ops.handlers.healthz(req, res);
    return;
  }
  if (pathname === "/readyz") {
    void ops.handlers.readyz(req, res);
    return;
  }
  if (pathname === "/metrics") {
    syncOpsMetrics();
    if (!requireMetricsAccess(req, res)) return;
    void ops.handlers.metrics(req, res);
    return;
  }

  if (pathname.startsWith("/api/")) {
    handleApi(req, res, pathname, url.searchParams).catch((err) => {
      if (err instanceof PayloadTooLargeError) {
        sendPayloadTooLarge(req, res, json);
        return;
      }
      console.error("[api] error:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "服务器内部错误" }));
      }
    });
    return;
  }

  if (pathname === "/join" && (req.method === "GET" || req.method === "HEAD")) {
    serveJoin(req, res, url.searchParams);
    return;
  }

  if ((pathname === "/privacy" || pathname === "/privacy/") && (req.method === "GET" || req.method === "HEAD")) {
    const contactEmail = (process.env.YOYO_CONTACT_EMAIL || "").replace(/[<>&"']/g, "");
    const contactNote = contactEmail
      ? `You may self-host YoYoRemote on your own server or request account deletion by contacting <code>${contactEmail}</code>.`
      : "You may self-host YoYoRemote on your own server and manage or delete account data directly through your server administrator.";
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YoYoRemote Privacy Policy / 隐私政策</title><style>body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.7;color:#e5e7eb;background:#0b0f19}h1,h2{color:#fff}a{color:#60a5fa}code{background:#1f2937;padding:2px 6px;border-radius:4px}</style></head><body><h1>YoYoRemote Privacy Policy / 隐私政策</h1><p>Effective Date / 生效日期: 2026-12-14</p><h2>1. Data We Process / 数据处理范围</h2><p>YoYoRemote is a user-consented remote desktop controller and host agent. Users connect only to their own devices or devices explicitly authorized via pairing/quick-assist confirmation codes.</p><ul><li><strong>Account &amp; Device Metadata</strong>: Username, salted password hash (scrypt), device display name, OS type, and session audit logs stored on the server you choose.</li><li><strong>Screen, Audio, Input &amp; Clipboard</strong>: Transmitted strictly during an active, user-initiated remote session (supporting P2P WebRTC DTLS-SRTP/SCTP and optional end-to-end encryption). Media frames and clipboard contents are never sold or used for advertising or tracking.</li><li><strong>Microphone</strong>: Requested only when you explicitly turn on microphone forwarding during a remote session.</li></ul><h2>2. Third-Party Sharing / 第三方共享</h2><p>YoYoRemote does not include advertising SDKs, behavioral analytics trackers, or data brokers.</p><h2>3. Data Deletion &amp; Contact / 数据删除与联系</h2><p>${contactNote}</p></body></html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600" });
    res.end(req.method === "HEAD" ? undefined : html);
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    serveStatic(req, res, pathname);
    return;
  }

  res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Method Not Allowed");
});

// Track raw TCP sockets (incl. upgraded WS) so shutdown can force-close
// stragglers that would otherwise stall server.close() until the hard
// timeout. Graceful WS 1012 drain runs before this in ops.shutdown.
const httpSockets = new Set<NetSocket>();
server.on("connection", (socket) => {
  httpSockets.add(socket);
  socket.on("close", () => httpSockets.delete(socket));
});

const hub = new Hub(server, store, auth, rooms, relayPool, {
  zeroTrust: new ZeroTrustEngine({ trustedProxies: TRUSTED_PROXIES }),
  v9: {
    // Share the same broker/router the REST layer uses via hub.iceTurn.
    turnSecret: turnSecretForBroker || undefined,
    turnPreviousSecret: process.env.YOYO_TURN_PREVIOUS_SECRET?.trim() || undefined,
    turnUrls: envUrlList("YOYO_TURN_URLS"),
    stunUrls: envUrlList("YOYO_STUN_URLS"),
    turnTtlSec: process.env.YOYO_TURN_TTL_SEC ? Number(process.env.YOYO_TURN_TTL_SEC) : undefined,
    turnRegion: process.env.YOYO_TURN_REGION || process.env.YOYO_REGION || undefined,
  },
});

// v17: Hydrate persisted Zero-Trust state (TOTP enrollments + CIDR policy) on startup.
const persistedZeroTrust = store.getZeroTrustState?.();
if (persistedZeroTrust) {
  try {
    hub.zeroTrust.importState(persistedZeroTrust);
    if (hub.zeroTrust.cidr.getTrustedProxies().length === 0 && TRUSTED_PROXIES.length > 0) {
      hub.zeroTrust.cidr.setTrustedProxies(TRUSTED_PROXIES);
    }
  } catch (err) {
    console.error(
      `[yoyoremote] failed to hydrate persisted Zero-Trust state: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function persistZeroTrustState(): void {
  try {
    store.saveZeroTrustState?.(hub.zeroTrust.exportState());
    store.flush?.();
  } catch (err) {
    console.error(
      `[yoyoremote] failed to persist Zero-Trust state: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// v13 wiring: hand ops to the hub (WS metrics/socket tracking/lockout live
// there; optional-chain because the hub author lands attachOps in parallel)
// and route process signals through the graceful-shutdown coordinator.
try {
  (hub as unknown as { attachOps?: (ops: Ops) => void }).attachOps?.(ops);
} catch { /* hub ops attachment is best-effort */ }
ops.shutdown.registerServer(server);
ops.shutdown.onShutdown(() => hub.flushSecuritySnapshots(), "flush_security_snapshots");
ops.shutdown.onShutdown(() => closeStun(), "close_stun");
ops.shutdown.onShutdown(() => closeTurn(), "close_turn");
ops.shutdown.onShutdown(() => {
  try {
    (server as unknown as { closeIdleConnections?: () => void }).closeIdleConnections?.();
  } catch { /* older Node / already closed */ }
}, "close_idle_http");
ops.shutdown.onShutdown(() => {
  for (const socket of httpSockets) {
    try { socket.destroy(); } catch { /* already gone */ }
  }
  httpSockets.clear();
}, "destroy_remaining_sockets");
ops.shutdown.install();

// Start the embedded STUN server when configured. Failure to bind must not
// take down the HTTP/WS server (log + health reports stunPort=null).
if (stunCfg.enabled) {
  stunServer = new EmbeddedStunServer({
    port: stunCfg.port,
    address: process.env.YOYO_STUN_BIND || "0.0.0.0",
    software: process.env.YOYO_STUN_SOFTWARE || undefined,
  });
  stunServer.listen().then(
    (port) => {
      console.log(`[yoyoremote] embedded STUN listening on udp://${process.env.YOYO_STUN_BIND || "0.0.0.0"}:${port}`);
      // Advertise the live embedded STUN URL in future ICE configs by
      // folding it into the hub broker's STUN list is not possible after
      // construction (immutable), so REST handlers prepend it dynamically.
    },
    (err) => {
      stunStartError = err instanceof Error ? err.message : String(err);
      console.error(`[yoyoremote] embedded STUN failed to start: ${stunStartError}`);
      stunServer = null;
    },
  );
}

function embeddedStunUrl(): string | null {
  if (!stunServer || !stunServer.isListening) return null;
  const host = process.env.YOYO_STUN_HOST?.trim() || HOST;
  return `stun:${host}:${stunServer.port}`;
}

// ---------------------------------------------------------------------------
// v10 embedded TURN relay server (RFC 5766 UDP4).
// Enabled when YOYO_TURN_PORT is set ("" = unset; "0" = ephemeral). The
// broker is hub.turnBroker so credentials minted via REST/WS verify here.
// ---------------------------------------------------------------------------
let turnServer: EmbeddedTurnServer | null = null;
let turnStartError: string | null = null;

function embeddedTurnUrls(): string[] {
  if (!turnServer || !turnServer.isListening) return [];
  const host =
    process.env.YOYO_TURN_HOST?.trim() ||
    process.env.YOYO_TURN_RELAY_IP?.trim() ||
    "127.0.0.1";
  const urls: string[] = [`turn:${host}:${turnServer.port}`];
  if (turnServer.isTcpListening && turnServer.tcpPort !== null && turnServer.tcpPort > 0) {
    urls.push(`turn:${host}:${turnServer.tcpPort}?transport=tcp`);
  }
  if (turnServer.isTlsListening && turnServer.tlsPort !== null && turnServer.tlsPort > 0) {
    urls.push(`turns:${host}:${turnServer.tlsPort}`);
  }
  return urls;
}

function embeddedTurnUrl(): string | null {
  return embeddedTurnUrls()[0] ?? null;
}

/** Inject the live embedded TURN URLs (UDP, TCP, TLS/turns:) into an iceServers list (idempotent). */
function injectEmbeddedTurnUrl<T extends { urls: string[] }>(iceServers: T[]): void {
  const liveUrls = embeddedTurnUrls();
  if (liveUrls.length === 0) return;
  // Append to the first TURN entry when one exists (preserving any
  // externally configured YOYO_TURN_URLS); otherwise add a TURN entry.
  const turnEntry = iceServers.find((s) =>
    s.urls.some((u) => u.startsWith("turn:") || u.startsWith("turns:")),
  );
  if (turnEntry) {
    for (const live of liveUrls) {
      if (!turnEntry.urls.includes(live)) turnEntry.urls.push(live);
    }
  } else {
    iceServers.push({ urls: [...liveUrls] } as T);
  }
}

/** Build a protocol-valid rtc.ice.config including the live embedded STUN URL. */
function buildRestIceConfig(opts: {
  userId: string;
  roomId?: string;
  natType?: V9NatType;
  iceTransportPolicy?: "all" | "relay";
  ttlSec?: number;
}) {
  const natType = isV9Nat(opts.natType) ? opts.natType : "unknown";
  let policy: "all" | "relay" = opts.iceTransportPolicy === "relay" ? "relay" : "all";
  if (opts.roomId) {
    policy = hub.iceRouter.policyFor(opts.roomId).iceTransportPolicy;
  }
  const msg = hub.buildIceConfigMsg({
    userId: opts.userId,
    roomId: opts.roomId,
    natType,
    iceTransportPolicy: policy,
    ttlSec: opts.ttlSec,
  });
  const live = embeddedStunUrl();
  if (live && msg.iceServers.length > 0) {
    if (!msg.iceServers[0].urls.includes(live)) msg.iceServers[0].urls.unshift(live);
  } else if (live) {
    msg.iceServers.unshift({ urls: [live] });
  }
  injectEmbeddedTurnUrl(msg.iceServers);
  if (!isRtcIceConfigMsg(msg)) throw new Error("invalid rtc.ice.config generated");
  return msg;
}

async function closeStun(): Promise<void> {
  if (stunServer) {
    try {
      await stunServer.close();
    } catch {}
    stunServer = null;
  }
}

async function closeTurn(): Promise<void> {
  const pending = turnServer;
  if (pending) {
    turnServer = null;
    try {
      await pending.close();
    } catch {}
  }
}

function readTurnPem(val: string | undefined): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("-----BEGIN")) return trimmed;
  if (existsSync(trimmed)) return readFileSync(trimmed, "utf8");
  return undefined;
}

function parseOptionalPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : undefined;
}

// Start the embedded TURN server when YOYO_TURN_PORT is set (0 = ephemeral).
// Failure to bind must not take down the HTTP/WS server (log + health reports
// turnPort=null). The broker option is `broker` per EmbeddedTurnServerOptions.
if (process.env.YOYO_TURN_PORT !== undefined && process.env.YOYO_TURN_PORT !== "") {
  const turnPortNum = Number(process.env.YOYO_TURN_PORT);
  if (Number.isInteger(turnPortNum) && turnPortNum >= 0 && turnPortNum <= 65535) {
    const relayAddress =
      process.env.YOYO_TURN_RELAY_IP?.trim() ||
      process.env.YOYO_TURN_HOST?.trim() ||
      undefined;
    const tcpPort = parseOptionalPort(process.env.YOYO_TURN_TCP_PORT);
    const tlsPort = parseOptionalPort(process.env.YOYO_TURN_TLS_PORT);
    const tlsCert = readTurnPem(process.env.YOYO_TURN_TLS_CERT);
    const tlsKey = readTurnPem(process.env.YOYO_TURN_TLS_KEY);
    const maxAllocRaw = Number(process.env.YOYO_TURN_MAX_ALLOCS_PER_USER);
    const maxAllocationsPerUser =
      Number.isInteger(maxAllocRaw) && maxAllocRaw > 0 ? maxAllocRaw : undefined;

    turnServer = new EmbeddedTurnServer({
      port: turnPortNum,
      address: process.env.YOYO_TURN_BIND?.trim() || "0.0.0.0",
      relayAddress,
      realm: process.env.YOYO_TURN_REALM || "yoyoremote",
      broker: hub.turnBroker,
      tcpPort,
      tlsPort: tlsPort !== undefined && tlsCert && tlsKey ? tlsPort : undefined,
      tlsOptions: tlsCert && tlsKey ? { cert: tlsCert, key: tlsKey } : undefined,
      maxAllocationsPerUser,
    });
    turnServer.listen().then(
      (port) => {
        const bind = process.env.YOYO_TURN_BIND || "0.0.0.0";
        const extras: string[] = [];
        if (turnServer?.isTcpListening) extras.push(`tcp://${bind}:${turnServer.tcpPort}`);
        if (turnServer?.isTlsListening) extras.push(`tls://${bind}:${turnServer.tlsPort}`);
        const extraStr = extras.length > 0 ? ` (${extras.join(", ")})` : "";
        console.log(
          `[yoyoremote] embedded TURN listening on udp://${bind}:${port}${extraStr} relayIp=${turnServer?.relayAddress ?? "127.0.0.1"}`,
        );
      },
      (err) => {
        turnStartError = err instanceof Error ? err.message : String(err);
        console.error(`[yoyoremote] embedded TURN failed to start: ${turnStartError}`);
        turnServer = null;
      },
    );
  } else {
    turnStartError = `invalid YOYO_TURN_PORT: ${process.env.YOYO_TURN_PORT}`;
    console.error(`[yoyoremote] embedded TURN disabled: ${turnStartError}`);
  }
}

async function handleApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  searchParams: URLSearchParams,
) {
  // Zero-Trust CIDR allowlist/denylist enforcement on all /api/* routes
  // (/healthz and /readyz are routed before handleApi and remain exempt).
  if (!enforceCidrHttp(req, res, pathname)) return;

  // v13 ops REST limiter (flood guard; tighter per-endpoint buckets and
  // lockouts below still apply). Health/metrics are probe paths: exempt.
  if (pathname !== "/api/health" && pathname !== "/api/metrics") {
    if (!ops.limiter.checkRequest(req, res)) return;
  }

  if (pathname === "/api/health") {
    return json(res, 200, {
      ok: true,
      service: "yoyoremote",
      version: "0.6.0",
      v8: true,
      v9: true,
      capabilities: V8_CAPABILITIES,
      persistent: store.persistent,
      uptimeMs: Date.now() - STARTED_AT,
      stunPort: stunServer?.isListening ? stunServer.port : null,
      v10: true,
      turnPort: turnServer?.isListening ? turnServer.port : null,
      turnTcpPort: turnServer?.isTcpListening ? turnServer.tcpPort : null,
      turnTlsPort: turnServer?.isTlsListening ? turnServer.tlsPort : null,
      v11: true,
      v12: true,
      v13: true,
    });
  }

  // ------------------------- v11 capabilities -------------------------
  if (pathname === "/api/v1/v11/capabilities" && req.method === "GET") {
    return json(res, 200, {
      v11: true,
      features: {
        chroma444: true,
        hdr10: true,
        gpuQuirks: true,
        gccRateControl: true,
        fiveStageQos: true,
        privacyCurtain: true,
        healthdPrivacyRecovery: true,
        virtualDisplay: true,
        wakeOnLan: true,
        fpsMouseLock: true,
        antiStuckKeys: true,
        stylusPen: true,
        macros: true,
        richClipboard: true,
        parallelTransfer: true,
        audioDsp: true,
        perAppMixer: true,
        flagshipCapsule: true,
        perfHudPro: true,
        multiMonPopout: true,
        pip: true,
        webmRecording: true,
        touchGamepadStudio: true,
      },
    });
  }

  // ------------------------- v12 capabilities / thumbnail / quick-assist -------------------------
  if (pathname === "/api/v1/v12/capabilities" && req.method === "GET") {
    return json(res, 200, {
      v12: true,
      nativePlatforms: ["linux-x11-xshm-xfixes", "win32-dxgi-sendinput-wasapi", "macos-cgdisplay-cgevent-coreaudio"],
      features: {
        x11WindowCapture: true,
        x11CursorShape: true,
        win32NativeAddon: true,
        macosNativeAddon: true,
        electronDesktopShell: true,
        liveThumbnailWall: true,
        quickAssistModal: true,
        liveAudioCapture: true,
        signedEd25519Updater: true,
        doctorBundle: true,
        mobilePwaApk: true,
      },
    });
  }

  // GET /api/v1/devices/:id/thumbnail — v12 live thumbnail wall (owner only).
  const thumbnailMatch = pathname.match(/^\/api\/v1\/devices\/([^/]+)\/thumbnail$/);
  if (thumbnailMatch && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const deviceId = decodeURIComponent(thumbnailMatch[1]);
    const device = store.getDeviceById(deviceId);
    if (!device || device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    const thumbnail = hub.getDeviceThumbnail(deviceId);
    if (!thumbnail) return json(res, 200, { ok: true, dataUrl: null, thumbnail: null });
    return json(res, 200, {
      ok: true,
      deviceId,
      dataUrl: thumbnail.dataUrl,
      width: thumbnail.width,
      height: thumbnail.height,
      sha256: thumbnail.sha256,
      updatedAt: thumbnail.updatedAt,
      thumbnail: {
        dataUrl: thumbnail.dataUrl,
        width: thumbnail.width,
        height: thumbnail.height,
        sha256: thumbnail.sha256,
        updatedAt: thumbnail.updatedAt,
      },
    });
  }

  // POST /api/v1/quick-assist/create — authenticated host mints/rotates a
  // 9-digit assist code via the v8 guest-assist engine (deviceCode/refresh).
  if (pathname === "/api/v1/quick-assist/create" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const explicitDeviceId = typeof body.deviceId === "string" && body.deviceId ? body.deviceId : "";
    let deviceId = explicitDeviceId;
    let dev = deviceId ? store.getDeviceById(deviceId) : null;
    if (explicitDeviceId) {
      if (!v12IsHostDevice(deviceId, username)) {
        return json(res, 404, { ok: false, error: "设备不存在" });
      }
    } else {
      const owned = store.listDevices(username);
      const chosen = owned.find((d) => hub.isAgentOnline(d.id)) ?? owned[0];
      if (chosen) {
        deviceId = chosen.id;
        dev = chosen;
      } else {
        deviceId = v12SyntheticDeviceId(username);
      }
    }
    try {
      const existing = hub.guestAssist.getIdentity(deviceId);
      const base = existing ?? hub.guestAssist.registerIdentity({ deviceId, hostName: dev?.name ?? "YoYoRemote Host", platform: dev?.os ?? "unknown" });
      const identity = existing ? hub.guestAssist.refreshDeviceCode(deviceId) : base;
      const now = Date.now();
      const expiresAt = now + V12_QUICK_ASSIST_TTL_MS;
      const sessionId = randomUUID();
      const roomId = randomUUID();
      v12QuickAssistSessions.set(sessionId, {
        sessionId,
        roomId,
        deviceId,
        code: identity.deviceCode,
        guestId: "",
        guestName: "",
        hostUsername: username,
        status: "pending_consent",
        createdAt: now,
      });
      store.audit("quick-assist.create", username, { deviceId, detail: `code=${identity.deviceCode} session=${sessionId}` });
      try {
        hub.zeroTrust.auditEvent("quick-assist.create", username, { deviceId });
      } catch {}
      const formatted = identity.formattedCode ?? formatV12AssistCode(identity.deviceCode);
      return json(res, 200, {
        ok: true,
        code: identity.deviceCode,
        deviceCode: identity.deviceCode,
        assistCode: identity.deviceCode,
        formatted,
        formattedCode: formatted,
        deviceId,
        sessionId,
        roomId,
        issuedAt: now,
        expiresAt,
        expiresAtMs: expiresAt,
        ttlMs: V12_QUICK_ASSIST_TTL_MS,
      });
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // POST /api/v1/quick-assist/connect — zero-account guest presents the
  // 9-digit code; on a valid code a session is parked as pending_consent
  // until the host accepts in the modal (engine pending_confirm when the
  // identity policy admits code-only form, else a local pending).
  if (pathname === "/api/v1/quick-assist/connect" && req.method === "POST") {
    if (!enforceRateLimit(req, res, "quick-assist-connect")) return;
    // V13-07: global + per-IP guess budget in front of body parsing & code oracle.
    if (!codeLimitCheck(req, res, codeAttemptLimiter)) return;
    const body = (await readJson(req, AUTH_JSON_MAX_BYTES)) ?? {};
    const code = normalizeV12AssistCode(body.code ?? body.deviceCode ?? body.assistCode);
    if (!code) {
      return json(res, 400, { ok: false, error: "请输入 9 位协助验证码" });
    }
    const connectIp = clientIpOf(req);
    codeAttemptLimiter.recordAttempt(connectIp);
    const identity = hub.guestAssist.lookupByCode(code);
    if (!identity) {
      return json(res, 404, { ok: false, error: "验证码无效或已过期" });
    }
    if (!identity.assistEnabled) {
      return json(res, 403, { ok: false, error: "该设备未开启远程协助" });
    }
    if (identity.codeExpiresAt !== undefined && identity.codeExpiresAt <= Date.now()) {
      return json(res, 404, { ok: false, error: "验证码无效或已过期" });
    }
    const deviceId = identity.deviceId;
    const hostUsername = v12HostUsernameForDevice(deviceId);
    const guestNameRaw = typeof body.guestName === "string" && body.guestName.trim() ? body.guestName : typeof body.name === "string" && body.name.trim() ? body.name : "Guest";
    const guestName = guestNameRaw.slice(0, 100);
    const suppliedGuestId = typeof body.guestId === "string" && body.guestId ? body.guestId : "";
    const principal = suppliedGuestId ? null : hub.guestAssist.createGuestPrincipal();
    const guestId = suppliedGuestId || principal!.guestId;
    const result = hub.guestAssist.requestJoin({
      deviceCode: code,
      pin: typeof body.pin === "string" ? body.pin : undefined,
      guestId,
      guestName,
    });
    let sessionId = "";
    let roomId = "";
    let requestId: string | undefined;
    let ticketId: string | undefined;
    if (result.ok) {
      if (result.state === "pending_confirm" && result.pending) {
        requestId = result.pending.requestId;
        sessionId = requestId;
        roomId = result.pending.roomId ?? randomUUID();
      } else if (result.ticket) {
        ticketId = result.ticket.ticketId;
        sessionId = ticketId;
        roomId = result.ticket.roomId ?? randomUUID();
        hub.guestAssist.bindTicketToRoom(ticketId, roomId);
      } else {
        sessionId = randomUUID();
        roomId = randomUUID();
      }
    } else if (result.code === "PIN_REQUIRED") {
      // V13-14: PIN_REQUIRED must never downgrade to a PINless
      // pending_consent session. Confirmation-only devices
      // (joinPolicy by_confirmation) are the supported no-PIN mode.
      return json(res, 403, {
        ok: false,
        error: result.message,
        code: "PIN_REQUIRED",
        ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
      });
    } else {
      return json(res, result.code === "DEVICE_NOT_FOUND" ? 404 : 403, {
        ok: false,
        error: result.message,
        code: result.code,
        ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
      });
    }
    codeAttemptLimiter.recordSuccess(connectIp);
    v12QuickAssistSessions.set(sessionId, {
      sessionId,
      roomId,
      deviceId,
      code,
      guestId,
      guestName,
      hostUsername,
      ...(requestId ? { requestId } : {}),
      ...(ticketId ? { ticketId } : {}),
      status: "pending_consent",
      createdAt: Date.now(),
    });
    store.audit("quick-assist.connect", hostUsername || guestId, { deviceId, detail: `session=${sessionId} guest=${guestName}` });
    try {
      hub.zeroTrust.auditEvent("quick-assist.connect", guestId, { deviceId, detail: `session=${sessionId}` });
    } catch {}
    return json(res, 200, {
      ok: true,
      sessionId,
      roomId,
      status: "pending_consent",
      deviceId,
      guestId,
      guestName,
      requestId: requestId ?? sessionId,
      ...(ticketId ? { ticketId } : {}),
      ...(principal ? { guestToken: principal.guestToken, guestExpiresAt: principal.expiresAtMs } : {}),
      code,
      deviceCode: code,
    });
  }

  // POST /api/v1/quick-assist/revoke — authenticated host emergency-revokes
  // an active code/session (rotates the 9-digit code + cancels assist).
  if (pathname === "/api/v1/quick-assist/revoke" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const sessionIdIn = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : "";
    const requestIdIn = typeof body.requestId === "string" && body.requestId ? body.requestId : "";
    const ticketIdIn = typeof body.ticketId === "string" && body.ticketId ? body.ticketId : "";
    const roomIdIn = typeof body.roomId === "string" && body.roomId ? body.roomId : "";
    const codeIn = body.code !== undefined || body.deviceCode !== undefined ? normalizeV12AssistCode(body.code ?? body.deviceCode) : null;
    if ((body.code !== undefined || body.deviceCode !== undefined) && !codeIn) {
      return json(res, 400, { ok: false, error: "请输入 9 位协助验证码" });
    }
    const deviceIdIn = typeof body.deviceId === "string" && body.deviceId ? body.deviceId : "";
    const hasCriteria = Boolean(sessionIdIn || requestIdIn || ticketIdIn || roomIdIn || codeIn || deviceIdIn);

    const deviceIds = new Set<string>();
    if (deviceIdIn) deviceIds.add(deviceIdIn);
    if (codeIn) {
      const byCode = hub.guestAssist.lookupByCode(codeIn);
      if (!byCode) return json(res, 404, { ok: false, error: "验证码无效或已过期" });
      deviceIds.add(byCode.deviceId);
    }
    if (ticketIdIn) {
      const ticket = hub.guestAssist.getTicket(ticketIdIn);
      if (ticket) deviceIds.add(ticket.deviceId);
    }
    if (requestIdIn) {
      const pending = hub.guestAssist.getPending(requestIdIn);
      if (pending) deviceIds.add(pending.deviceId);
    }

    const matched = [...v12QuickAssistSessions.values()].filter((s) => {
      if (!hasCriteria) return s.hostUsername === username || v12IsHostDevice(s.deviceId, username);
      return (
        (sessionIdIn !== "" && s.sessionId === sessionIdIn) ||
        (requestIdIn !== "" && (s.requestId === requestIdIn || s.sessionId === requestIdIn)) ||
        (ticketIdIn !== "" && (s.ticketId === ticketIdIn || s.sessionId === ticketIdIn)) ||
        (roomIdIn !== "" && s.roomId === roomIdIn) ||
        (codeIn !== null && s.code === codeIn) ||
        (deviceIdIn !== "" && s.deviceId === deviceIdIn)
      );
    });
    for (const s of matched) deviceIds.add(s.deviceId);

    for (const deviceId of deviceIds) {
      if (!v12IsHostDevice(deviceId, username)) {
        return json(res, 403, { ok: false, error: "无权撤销该协助会话" });
      }
    }
    if (!hasCriteria) {
      for (const d of store.listDevices(username)) deviceIds.add(d.id);
      if (hub.guestAssist.getIdentity(v12SyntheticDeviceId(username))) deviceIds.add(v12SyntheticDeviceId(username));
      for (const s of matched) deviceIds.add(s.deviceId);
    }
    if (hasCriteria && matched.length === 0 && deviceIds.size === 0) {
      return json(res, 404, { ok: false, error: "协助会话不存在" });
    }

    let revokedTickets = 0;
    let cancelledPendings = 0;
    let revokedSessions = 0;
    let codeRotated = false;
    for (const s of matched) {
      if (s.requestId) {
        const rejected = hub.guestAssist.rejectPending(s.requestId, {
          expectedDeviceId: s.deviceId,
          reason: typeof body.reason === "string" ? body.reason : "emergency_revoke",
        });
        if (rejected.ok) cancelledPendings += 1;
      }
      if (s.ticketId && hub.guestAssist.revokeTicket(s.ticketId, "emergency_revoke")) revokedTickets += 1;
      v12QuickAssistSessions.delete(s.sessionId);
      revokedSessions += 1;
    }
    if (ticketIdIn && hub.guestAssist.revokeTicket(ticketIdIn, "emergency_revoke")) revokedTickets += 1;
    if (requestIdIn) {
      const pendingForRevoke = hub.guestAssist.getPending(requestIdIn);
      if (pendingForRevoke) {
        const rejected = hub.guestAssist.rejectPending(requestIdIn, {
          expectedDeviceId: pendingForRevoke.deviceId,
          reason: typeof body.reason === "string" ? body.reason : "emergency_revoke",
        });
        if (rejected.ok) cancelledPendings += 1;
      }
    }
    for (const deviceId of deviceIds) {
      const cancelled = hub.guestAssist.cancelRemoteAssist({
        deviceId,
        ...(roomIdIn ? { roomId: roomIdIn } : {}),
        reason: typeof body.reason === "string" ? body.reason : "emergency_revoke",
      });
      revokedTickets += cancelled.revokedTickets;
      cancelledPendings += cancelled.cancelledPendings;
      try {
        hub.guestAssist.refreshDeviceCode(deviceId);
        codeRotated = true;
      } catch {}
    }
    store.audit("quick-assist.revoke", username, {
      deviceId: [...deviceIds][0] ?? "",
      detail: `sessions=${revokedSessions} tickets=${revokedTickets} pendings=${cancelledPendings}`,
    });
    try {
      hub.zeroTrust.auditEvent("quick-assist.revoke", username, { detail: `sessions=${revokedSessions}` });
    } catch {}
    return json(res, 200, {
      ok: true,
      revoked: true,
      sessionId: matched[0]?.sessionId ?? (sessionIdIn || undefined),
      deviceId: [...deviceIds][0] ?? undefined,
      revokedSessions,
      revokedTickets,
      cancelledPendings,
      codeRotated,
    });
  }

  // ------------------------- v9 WebRTC ICE / TURN REST -------------------------
  if (pathname === "/api/v1/rtc/ice-config" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const roomId = searchParams.get("roomId") ?? undefined;
    const natRaw = searchParams.get("natType") ?? undefined;
    const natType: V9NatType | undefined = isV9Nat(natRaw) ? natRaw : undefined;
    const policyRaw = searchParams.get("iceTransportPolicy");
    const ttlParam = searchParams.get("ttlSec");
    const ttlSec = ttlParam ? Number(ttlParam) : undefined;
    try {
      const config = buildRestIceConfig({
        userId: username,
        roomId,
        natType,
        iceTransportPolicy: policyRaw === "relay" ? "relay" : policyRaw === "all" ? "all" : undefined,
        ttlSec: Number.isFinite(ttlSec) ? ttlSec : undefined,
      });
      store.audit("rtc.ice.config.issue", username, { detail: roomId ? `room=${roomId}` : "" });
      return json(res, 200, { ok: true, config });
    } catch (err) {
      return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (pathname === "/api/v1/rtc/turn-credentials" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const userId = typeof body.userId === "string" && body.userId ? body.userId : username;
    // A caller may only mint credentials for themselves (no impersonation).
    if (userId !== username) return json(res, 403, { ok: false, error: "无权为其他用户签发 TURN 凭据" });
    const roomId = typeof body.roomId === "string" && body.roomId ? body.roomId : undefined;
    const ttlSec = typeof body.ttlSec === "number" ? body.ttlSec : undefined;
    try {
      const credentials = hub.buildTurnCredentialsMsg({ userId, roomId, ttlSec });
      if (!isRtcTurnCredentialsMsg(credentials)) {
        return json(res, 500, { ok: false, error: "invalid rtc.turn.credentials generated" });
      }
      // Advertise the live embedded TURN server (preserving YOYO_TURN_URLS).
      {
        const liveTurn = embeddedTurnUrl();
        if (liveTurn && !credentials.urls.includes(liveTurn)) credentials.urls.push(liveTurn);
        if (!isRtcTurnCredentialsMsg(credentials)) {
          return json(res, 500, { ok: false, error: "invalid rtc.turn.credentials generated" });
        }
      }
      store.audit("rtc.turn.credentials.issue", username, { detail: roomId ? `room=${roomId}` : "" });
      return json(res, 200, { ok: true, credentials });
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (pathname === "/api/v1/rtc/topology" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const roomId = searchParams.get("roomId") ?? undefined;
    const stun = stunServer
      ? {
          listening: stunServer.isListening,
          port: stunServer.isListening ? stunServer.port : null,
          url: embeddedStunUrl(),
          error: stunStartError,
          metrics: stunServer.getMetrics(),
        }
      : { listening: false, port: null, url: null, error: stunStartError, metrics: null };
    const turn = turnServer
      ? {
          listening: turnServer.isListening,
          port: turnServer.isListening ? turnServer.port : null,
          url: embeddedTurnUrl(),
          error: turnStartError,
          metrics: turnServer.getMetrics(),
        }
      : { listening: false, port: null, url: null, error: turnStartError, metrics: null };
    const topo = hub.getIceTopology();
    const authorizedRooms = hub.listIceRoomStatesForUser(username);
    if (roomId && !hub.canAccessIceRoom(roomId, username)) {
      return json(res, 404, { ok: false, error: "房间不存在" });
    }
    const roomsList = roomId
      ? (() => {
          const r = hub.getIceRoomForUser(roomId, username);
          return r ? [r] : [];
        })()
      : authorizedRooms;
    let natPolicy: { iceTransportPolicy: string; reason: string; mustRelay: boolean } | null = null;
    if (roomId) {
      const p = hub.iceRouter.policyFor(roomId);
      natPolicy = { iceTransportPolicy: p.iceTransportPolicy, reason: p.reason, mustRelay: p.mustRelay };
    }
    return json(res, 200, {
      ok: true,
      stun,
      turn,
      turnUrls: topo.turnUrls,
      stunUrls: topo.stunUrls,
      embeddedStunUrl: embeddedStunUrl(),
      iceRooms: roomsList,
      iceRoomCount: authorizedRooms.length,
      switchCounters: topo.switchCounters,
      natPolicy,
      relayNodes: relayPool.listNodes(),
    });
  }

  if (pathname === "/api/metrics" && req.method === "GET") {
    // V13-01: legacy metrics get the same bearer/private-peer rule as /metrics.
    if (!requireMetricsAccess(req, res)) return;
    syncOpsMetrics();
    const m = hub.getMetrics();
    const rl = authLimiter.stats();
    if (searchParams.get("format") === "prometheus") {
      const lines = [
        "# TYPE yoyoremote_online_agents gauge",
        `yoyoremote_online_agents ${m.onlineAgents}`,
        "# TYPE yoyoremote_connected_controllers gauge",
        `yoyoremote_connected_controllers ${m.connectedControllers}`,
        "# TYPE yoyoremote_active_rooms gauge",
        `yoyoremote_active_rooms ${m.activeRooms}`,
        "# TYPE yoyoremote_relay_bytes_total counter",
        `yoyoremote_relay_bytes_total ${m.relay.totalBytes}`,
        "# TYPE yoyoremote_relay_frames_total counter",
        `yoyoremote_relay_frames_total ${m.relay.totalFrames}`,
        "# TYPE yoyoremote_relay_dropped_frames_total counter",
        `yoyoremote_relay_dropped_frames_total ${m.relay.droppedFrames}`,
        "# TYPE yoyoremote_active_tunnels gauge",
        `yoyoremote_active_tunnels ${m.activeTunnels}`,
        "# TYPE yoyoremote_tunnel_bytes_total counter",
        `yoyoremote_tunnel_bytes_total ${m.tunnelBytes}`,
        "# TYPE yoyoremote_tunnel_frames_total counter",
        `yoyoremote_tunnel_frames_total ${m.tunnelFrames}`,
        "# TYPE yoyoremote_ratelimit_rejected_total counter",
        `yoyoremote_ratelimit_rejected_total ${rl.totalRejected}`,
        "# TYPE yoyoremote_ratelimit_tracked_keys gauge",
        `yoyoremote_ratelimit_tracked_keys ${rl.trackedKeys}`,
      ];
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(lines.join("\n") + "\n");
      return;
    }
    return json(res, 200, { ok: true, ...m, rateLimit: rl });
  }

  if (pathname === "/api/register" && req.method === "POST") {
    if (!enforceRateLimit(req, res, "register")) return;
    const body = await readJson(req, AUTH_JSON_MAX_BYTES);
    const { username, password } = body ?? {};
    if (typeof username !== "string" || typeof password !== "string") {
      return json(res, 400, { ok: false, error: "缺少用户名或密码" });
    }
    // V13-06: per-user + per-IP lockout on top of the shared rate limiter.
    const regIp = clientIpOf(req);
    const regName = username.trim();
    if (!lockoutCheck(res, regName, regIp)) return;
    const r = store.createAccount(regName, password);
    if (!r.ok) {
      loginLockout().recordFailure(regName, regIp);
      return json(res, 400, { ok: false, error: r.error });
    }
    loginLockout().recordSuccess(regName, regIp);
    if (!firstRegisteredUser) firstRegisteredUser = r.account.username;
    store.audit("account.register", r.account.username);
    return json(res, 200, { ok: true, username: r.account.username });
  }

  if (pathname === "/api/login" && req.method === "POST") {
    if (!enforceRateLimit(req, res, "login")) return;
    const body = await readJson(req, AUTH_JSON_MAX_BYTES);
    const { username, password } = body ?? {};
    if (typeof username !== "string" || typeof password !== "string") {
      return json(res, 400, { ok: false, error: "缺少用户名或密码" });
    }
    // V13-06: per-user + per-IP lockout (hub.loginLockout when present).
    // Pre-auth check: a locked (user, ip) is refused even with the
    // correct password until the backoff expires.
    const loginIp = clientIpOf(req);
    const loginName = username.trim();
    if (!lockoutCheck(res, loginName, loginIp)) return;
    const r = auth.login(loginName, password);
    if (!r.ok) {
      loginLockout().recordFailure(loginName, loginIp);
      try { ops.metrics.yoyo.authFailure("login"); } catch { /* metrics best-effort */ }
      return json(res, 401, { ok: false, error: r.error });
    }
    if (hub.zeroTrust.totp.isEnrolled(loginName)) {
      const rawTotp =
        typeof body?.totp === "string"
          ? body.totp
          : typeof body?.code === "string"
            ? body.code
            : typeof body?.recoveryCode === "string"
              ? body.recoveryCode
              : "";
      const totpCode = rawTotp.trim();
      if (!totpCode) {
        authRevokeToken(r.token);
        hub.zeroTrust.auditEvent("account.login.totp_required", loginName, {
          ip: loginIp,
          result: "totp_required",
        });
        store.audit("account.login.totp_required", loginName);
        return json(res, 401, { ok: false, totpRequired: true, error: "需要动态验证码 (TOTP)" });
      }
      const totpVerified =
        hub.zeroTrust.totp.verify(loginName, totpCode) ||
        hub.zeroTrust.totp.verifyRecoveryCode(loginName, totpCode);
      if (!totpVerified) {
        authRevokeToken(r.token);
        loginLockout().recordFailure(loginName, loginIp);
        try { ops.metrics.yoyo.authFailure("login"); } catch { /* metrics best-effort */ }
        hub.zeroTrust.auditEvent("account.login.totp_failed", loginName, {
          ip: loginIp,
          result: "fail",
        });
        store.audit("account.login.totp_failed", loginName);
        return json(res, 401, { ok: false, totpRequired: true, error: "动态验证码无效" });
      }
      persistZeroTrustState();
      const totpSession = hub.zeroTrust.sessions.createSession({ username: loginName, ip: loginIp });
      loginLockout().recordSuccess(loginName, loginIp);
      store.audit("account.login", loginName, { detail: "totp=verified" });
      hub.zeroTrust.auditEvent("account.login", loginName, {
        ip: loginIp,
        authMethod: "password+totp",
        result: "ok",
        detail: "totp=verified",
      });
      return json(res, 200, { ok: true, token: r.token, username: loginName, sessionId: totpSession.sessionId });
    }
    const plainSession = hub.zeroTrust.sessions.createSession({ username: loginName, ip: loginIp });
    loginLockout().recordSuccess(loginName, loginIp);
    store.audit("account.login", loginName);
    return json(res, 200, { ok: true, token: r.token, username: loginName, sessionId: plainSession.sessionId });
  }

  // POST /api/logout — revoke the caller's bearer token (V13-12 wiring).
  if (pathname === "/api/logout" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const tok = bearer(req);
    if (tok) authRevokeToken(tok);
    // I4a: immediately evict bound controller WebSockets for the revoked token.
    if (tok) {
      try {
        hub.evictToken(tok);
      } catch {}
    }
    store.audit("account.logout", username);
    return json(res, 200, { ok: true });
  }

  // POST /api/logout-all — revoke every token for the caller.
  if (pathname === "/api/logout-all" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const revoked = authRevokeAllForUser(username);
    const tok = bearer(req);
    // I4a: immediately evict every bound controller WebSocket for this user.
    try {
      hub.evictUser(username);
    } catch {}
    if (tok) revokedTokensFallback.add(tok);
    store.audit("account.logout_all", username, { detail: `revoked=${revoked}` });
    return json(res, 200, { ok: true, revoked });
  }

  if ((pathname === "/api/devices" || pathname === "/api/v1/device/list") && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const devices = store.listDevices(username).map((d) => ({
      id: d.id,
      name: d.name,
      os: d.os,
      online: d.online,
      lastSeen: d.lastSeen,
      pairingCode: d.pairingCode,
      notes: d.notes,
      tags: d.tags,
      mac: d.mac,
      lastWol: d.lastWol,
    }));
    return json(res, 200, { ok: true, devices });
  }

  // /api/v1/device/:id/detail (GET / PATCH)
  const detailMatch = pathname.match(/^\/api\/v1\/device\/([^/]+)\/detail$/);
  if (detailMatch) {
    const username = requireAuth(req, res);
    if (!username) return;
    const device = store.getDeviceById(detailMatch[1]);
    if (!device || device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    if (req.method === "PATCH") {
      const body = (await readJson(req)) ?? {};
      const updated = store.updateDevice(device.id, {
        notes: typeof body.notes === "string" ? body.notes : undefined,
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
        mac: typeof body.mac === "string" ? body.mac : undefined,
      });
      return json(res, 200, { ok: true, device: updated });
    }
    return json(res, 200, {
      ok: true,
      device: {
        id: device.id,
        name: device.name,
        os: device.os,
        online: device.online,
        lastSeen: device.lastSeen,
        pairingCode: device.pairingCode,
        notes: device.notes,
        tags: device.tags,
        mac: device.mac,
        lastWol: device.lastWol,
      },
    });
  }

  // /api/v1/device/:id/wol (POST)
  const wolMatch = pathname.match(/^\/api\/v1\/device\/([^/]+)\/wol$/);
  if (wolMatch && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const device = store.getDeviceById(wolMatch[1]);
    if (!device || device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    const body = (await readJson(req)) ?? {};
    const mac = typeof body.mac === "string" && body.mac ? body.mac : device.mac;
    if (!mac || !isValidMac(mac)) {
      return json(res, 400, { ok: false, error: "缺少有效 MAC 地址" });
    }
    // V13-16: port allowlist {7,9} + private/limited-broadcast targets only.
    if (!enforceRateLimit(req, res, `wol:${username}`)) return;
    const wolPlan = planWolTarget(body, isAdminUser(username));
    if ("error" in wolPlan) {
      return json(res, wolPlan.status, { ok: false, error: wolPlan.error });
    }
    for (const target of wolPlan.targets) {
      try { await sendMagicPacket(mac, wolPlan.port, target); } catch { /* best-effort per target */ }
    }
    store.recordWol(device.id);
    store.audit("device.wol", username, { deviceId: device.id, detail: mac });
    return json(res, 200, { ok: true, mac, port: wolPlan.port, host: wolPlan.targets[0] ?? "255.255.255.255" });
  }

  // /api/v1/devices/:id/wol (POST) — v11 Wake-on-LAN (authenticated).
  // Validates the MAC, then triggers a real magic packet (queued semantics:
  // a local UDP failure never fails the request). Falls back to the device's
  // stored MAC when the body carries none.
  const wolV11Match = pathname.match(/^\/api\/v1\/devices\/([^/]+)\/wol$/);
  if (wolV11Match && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const device = store.getDeviceById(wolV11Match[1]);
    if (device && device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    const body = (await readJson(req)) ?? {};
    const mac = typeof body.mac === "string" && body.mac ? body.mac : device?.mac ?? "";
    if (!mac || !isValidMac(mac)) {
      return json(res, 400, { ok: false, error: "缺少有效 MAC 地址" });
    }
    // V13-16: port allowlist {7,9} + private/limited-broadcast targets only.
    if (!enforceRateLimit(req, res, `wol:${username}`)) return;
    const wolPlan = planWolTarget(body, isAdminUser(username));
    if ("error" in wolPlan) {
      return json(res, wolPlan.status, { ok: false, error: wolPlan.error });
    }
    for (const target of wolPlan.targets) {
      try {
        await sendMagicPacket(mac, wolPlan.port, target);
      } catch {
        // Queued: local UDP errors must not fail the request.
      }
    }
    if (device) {
      store.recordWol(device.id);
      store.audit("device.wol", username, { deviceId: device.id, detail: mac });
    }
    return json(res, 200, { ok: true, queued: true, mac });
  }

  // /api/devices/:id/policy (GET / PATCH) — v6 UU SessionPolicyEngine
  const policyMatch = pathname.match(/^\/api\/devices\/([^/]+)\/policy$/);
  if (policyMatch) {
    const username = requireAuth(req, res);
    if (!username) return;
    const device = store.getDeviceById(policyMatch[1]);
    if (!device || device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    if (req.method === "GET") {
      const p = hub.policy.getPolicy(device.id);
      return json(res, 200, {
        ok: true,
        policy: {
          allowRemoteControl: p.allowRemoteControl,
          requireUnlockPin: p.requireUnlockPin,
          allowTakeover: p.allowTakeover,
        },
        scheduledPower: hub.policy.getScheduledPower(device.id),
      });
    }
    if (req.method === "PATCH") {
      const body = (await readJson(req)) ?? {};
      const patch: Record<string, boolean> = {};
      if (typeof body.allowRemoteControl === "boolean") patch.allowRemoteControl = body.allowRemoteControl;
      if (typeof body.requireUnlockPin === "boolean") patch.requireUnlockPin = body.requireUnlockPin;
      if (typeof body.allowTakeover === "boolean") patch.allowTakeover = body.allowTakeover;
      const updated = hub.policy.updatePolicy(device.id, patch);
      store.audit("device.policy.update", username, { deviceId: device.id, detail: JSON.stringify(patch) });
      return json(res, 200, {
        ok: true,
        policy: {
          allowRemoteControl: updated.allowRemoteControl,
          requireUnlockPin: updated.requireUnlockPin,
          allowTakeover: updated.allowTakeover,
        },
      });
    }
  }

  // /api/devices/:id/unlock-pin (POST) — set scrypt-hashed unlock credential (never plaintext)
  const unlockPinMatch = pathname.match(/^\/api\/devices\/([^/]+)\/unlock-pin$/);
  if (unlockPinMatch && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const device = store.getDeviceById(unlockPinMatch[1]);
    if (!device || device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    const body = (await readJson(req)) ?? {};
    const pin = typeof body.pin === "string" ? body.pin : typeof body.credential === "string" ? body.credential : "";
    if (!pin.trim()) {
      return json(res, 400, { ok: false, error: "解锁凭据不能为空" });
    }
    hub.policy.setUnlockCredential(device.id, pin);
    store.audit("device.unlock_pin.set", username, { deviceId: device.id });
    return json(res, 200, { ok: true, requireUnlockPin: true });
  }

  // /api/devices/:id/power/schedule (POST / DELETE) — schedule or cancel power job
  const powerSchedMatch = pathname.match(/^\/api\/devices\/([^/]+)\/power\/schedule$/);
  if (powerSchedMatch) {
    const username = requireAuth(req, res);
    if (!username) return;
    const device = store.getDeviceById(powerSchedMatch[1]);
    if (!device || device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    if (req.method === "POST") {
      const body = (await readJson(req)) ?? {};
      const action = body.action === "restart" || body.action === "sleep" ? body.action : "shutdown";
      const afterMinutes = Number(body.afterMinutes ?? 5);
      if (!Number.isFinite(afterMinutes) || afterMinutes <= 0) {
        return json(res, 400, { ok: false, error: "定时分钟数必须为正数" });
      }
      const job = hub.policy.schedulePower(device.id, action, afterMinutes, username);
      store.audit("device.power.schedule", username, { deviceId: device.id, detail: `${action} in ${afterMinutes}m` });
      return json(res, 200, { ok: true, job });
    }
    if (req.method === "DELETE") {
      const resCancel = hub.policy.cancelPower(device.id);
      store.audit("device.power.cancel", username, { deviceId: device.id, detail: resCancel.message });
      return json(res, 200, { ok: true, ...resCancel });
    }
  }

  // /api/v1/guest/create (POST)
  if (pathname === "/api/v1/guest/create" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
    const device = store.getDeviceById(deviceId);
    if (!device || device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    const inv = store.createGuestInvite(device.id, username, {
      requiresConfirmation: Boolean(body.confirmRequired),
      ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
    });
    store.audit("guest.create", username, { deviceId: device.id, detail: `code=${inv.code}` });
    return json(res, 200, {
      ok: true,
      code: inv.code,
      token: inv.token,
      expiresAt: inv.expiresAt,
      confirmRequired: inv.requiresConfirmation,
    });
  }

  // /api/v1/guest/:code (GET)
  const guestMatch = pathname.match(/^\/api\/v1\/guest\/([^/]+)$/);
  if (guestMatch && req.method === "GET") {
    // V13-20/V13-07: guest codes are a guessing oracle; budget them.
    // (No recordSuccess here: a valid-code probe must not refund budget.)
    if (!codeLimitCheck(req, res, codeAttemptLimiter)) return;
    codeAttemptLimiter.recordAttempt(clientIpOf(req));
    const inv = store.getGuestInvite(guestMatch[1]);
    if (!inv) return json(res, 404, { ok: false, error: "邀请码无效或已过期" });
    const dev = store.getDeviceById(inv.deviceId);
    return json(res, 200, {
      ok: true,
      code: inv.code,
      deviceName: dev?.name ?? "remote",
      online: Boolean(dev?.online),
      confirmRequired: inv.requiresConfirmation,
      expiresAt: inv.expiresAt,
    });
  }

  // /api/v1/audit/logs (GET)
  if (pathname === "/api/v1/audit/logs" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const limit = searchParams.get("limit") ? Number(searchParams.get("limit")) : 100;
    const kind = searchParams.get("kind") ?? undefined;
    const deviceId = searchParams.get("deviceId") ?? undefined;
    const items = store.queryAudit({ limit, kind, deviceId }).filter((e) => e.actor === username || e.actor === "-");
    return json(res, 200, { ok: true, items });
  }

  // ------------------------- UU-aligned REST v3 -------------------------
  // Device groups (auth required)
  if ((pathname === "/api/v1/device/groups/of/my" || pathname === "/api/v1/device/groups") && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const groups = store.listGroups(username).map((g) => ({
      id: g.id,
      name: g.name,
      deviceIds: g.deviceIds,
      createdAt: g.createdAt,
    }));
    return json(res, 200, { ok: true, groups });
  }

  if (pathname === "/api/v1/device/groups" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const name = typeof body.name === "string" ? body.name : "";
    if (!name.trim()) return json(res, 400, { ok: false, error: "\u5206\u7ec4\u540d\u79f0\u4e0d\u80fd\u4e3a\u7a7a" });
    const deviceIds = Array.isArray(body.deviceIds) ? (body.deviceIds as string[]).filter((x) => typeof x === "string") : [];
    const group = store.createGroup(username, name, deviceIds);
    return json(res, 200, { ok: true, group: { id: group.id, name: group.name, deviceIds: group.deviceIds, createdAt: group.createdAt } });
  }

  const groupMatch = pathname.match(/^\/api\/v1\/device\/groups\/([^/]+)$/);
  if (groupMatch) {
    const username = requireAuth(req, res);
    if (!username) return;
    if (req.method === "PATCH") {
      const body = (await readJson(req)) ?? {};
      const patch: { name?: string; deviceIds?: string[] } = {};
      if (typeof body.name === "string") patch.name = body.name;
      if (Array.isArray(body.deviceIds)) patch.deviceIds = (body.deviceIds as string[]).filter((x) => typeof x === "string");
      const group = store.updateGroup(username, groupMatch[1], patch);
      if (!group) return json(res, 404, { ok: false, error: "\u5206\u7ec4\u4e0d\u5b58\u5728" });
      return json(res, 200, { ok: true, group: { id: group.id, name: group.name, deviceIds: group.deviceIds, createdAt: group.createdAt } });
    }
    if (req.method === "DELETE") {
      const ok = store.deleteGroup(username, groupMatch[1]);
      if (!ok) return json(res, 404, { ok: false, error: "\u5206\u7ec4\u4e0d\u5b58\u5728" });
      return json(res, 200, { ok: true });
    }
  }

  // Device preferences (auth + owner check)
  const prefsMatch = pathname.match(/^\/api\/v1\/device\/([^/]+)\/preferences$/);
  if (prefsMatch) {
    const username = requireAuth(req, res);
    if (!username) return;
    const device = store.getDeviceById(prefsMatch[1]);
    if (!device || device.ownerId !== username) {
      return json(res, 404, { ok: false, error: "\u8bbe\u5907\u4e0d\u5b58\u5728" });
    }
    if (req.method === "PATCH") {
      const body = (await readJson(req)) ?? {};
      const updated = store.updateDevicePreferences(device.id, {
        disconnectLock: typeof body.disconnectLock === "boolean" ? body.disconnectLock : undefined,
        autoUnlock: typeof body.autoUnlock === "boolean" ? body.autoUnlock : undefined,
        privacyEnhanced: typeof body.privacyEnhanced === "boolean" ? body.privacyEnhanced : undefined,
        defaultQuality:
          body.defaultQuality === "auto" ||
          body.defaultQuality === "saver" ||
          body.defaultQuality === "hd" ||
          body.defaultQuality === "uhd" ||
          body.defaultQuality === "master"
            ? body.defaultQuality
            : undefined,
        defaultCodec: typeof body.defaultCodec === "string" ? body.defaultCodec : undefined,
        customFps: typeof body.customFps === "number" ? body.customFps : undefined,
        customBitrateKbps: typeof body.customBitrateKbps === "number" ? body.customBitrateKbps : undefined,
      });
      return json(res, 200, { ok: true, preferences: updated });
    }
    return json(res, 200, { ok: true, preferences: store.getDevicePreferences(device.id) });
  }

  // Cloud keymaps (auth required)
  if (pathname === "/api/v1/keymapping/list" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    return json(res, 200, { ok: true, keymaps: store.listKeymaps(username) });
  }

  if (pathname === "/api/v1/keymapping/add" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return json(res, 400, { ok: false, error: "\u6620\u5c04\u540d\u79f0\u4e0d\u80fd\u4e3a\u7a7a" });
    const profile = store.saveKeymap(username, {
      id: typeof body.id === "string" ? body.id : undefined,
      name,
      bindings: body.bindings ?? {},
    });
    return json(res, 200, { ok: true, keymap: profile });
  }

  const keymapMatch = pathname.match(/^\/api\/v1\/keymapping\/([^/]+)$/);
  if (keymapMatch && req.method === "DELETE") {
    const username = requireAuth(req, res);
    if (!username) return;
    const ok = store.deleteKeymap(username, keymapMatch[1]);
    if (!ok) return json(res, 404, { ok: false, error: "\u6620\u5c04\u4e0d\u5b58\u5728" });
    return json(res, 200, { ok: true });
  }

  // Network echo / RTT probe + multi-node relay selector (mirrors UU /api/v1/echo_server)
  if (pathname === "/api/v1/echo_server" && req.method === "GET") {
    const preferredId = searchParams.get("preferredId") ?? undefined;
    const preferredRegion = searchParams.get("region") ?? undefined;
    relayPool.setLoad("self-hosted-primary", rooms.countRooms());
    return json(res, 200, {
      ok: true,
      serverTimeMs: Date.now(),
      selected: relayPool.select({ preferredId, preferredRegion }),
      nodes: relayPool.listNodes(),
    });
  }

  // Network speed probe: accept up to 2 MiB binary/text body, measure receive time.
  if (pathname === "/api/v1/network/speed" && req.method === "POST") {
    if (!enforceRateLimit(req, res, "network-speed")) return;
    if (activeSpeedProbes >= MAX_CONCURRENT_SPEED_PROBES) {
      res.setHeader("Retry-After", "1");
      json(res, 429, { ok: false, error: "测速请求过多，请稍后重试" });
      return;
    }
    activeSpeedProbes++;
    try {
      const MAX = SPEED_PROBE_MAX_BYTES;
      const declared = parseContentLength(req.headers["content-length"]);
      if (declared !== null && declared > MAX) {
        sendPayloadTooLarge(req, res, json);
        return;
      }
      const started = process.hrtime.bigint();
      let receivedBytes = 0;
      for await (const c of req) {
        const b =
          typeof c === "string"
            ? Buffer.from(c, "utf8")
            : Buffer.isBuffer(c)
              ? c
              : Buffer.from(c as Uint8Array);
        receivedBytes += b.length;
        if (receivedBytes > MAX) {
          req.pause();
          sendPayloadTooLarge(req, res, json);
          return;
        }
      }
      const elapsedNs = Number(process.hrtime.bigint() - started);
      const elapsedMs = elapsedNs / 1e6;
      const mbps = elapsedMs > 0 ? (receivedBytes * 8) / (elapsedMs / 1000) / 1e6 : 0;
      json(res, 200, {
        ok: true,
        receivedBytes,
        elapsedMs: Math.round(elapsedMs * 1000) / 1000,
        mbps: Math.round(mbps * 100) / 100,
      });
      return;
    } finally {
      activeSpeedProbes = Math.max(0, activeSpeedProbes - 1);
    }
  }

  // Declarative codec policy (v4: mirrors UU streamer-config.json 3-tuple rules)
  if (pathname === "/api/v1/codec-policy" && req.method === "GET") {
    return json(res, 200, { ok: true, policy: loadDefaultCodecPolicy() });
  }

  if (pathname === "/api/v1/codec-policy/evaluate" && req.method === "POST") {
    if (!enforceRateLimit(req, res, "codec-policy")) return;
    const body = (await readJson(req, AUTH_JSON_MAX_BYTES)) ?? {};
    const profile: HardwareProfile = {
      role: body.role === "controlled" ? "controlled" : "controller",
      platform:
        body.platform === "windows" || body.platform === "linux" || body.platform === "macos" || body.platform === "android"
          ? body.platform
          : "linux",
      gpuName: typeof body.gpuName === "string" ? body.gpuName : undefined,
      brand: typeof body.brand === "string" ? body.brand : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
      driverYear: typeof body.driverYear === "number" ? body.driverYear : undefined,
      cpuCores: typeof body.cpuCores === "number" ? body.cpuCores : undefined,
      headless: typeof body.headless === "boolean" ? body.headless : undefined,
      hasHwH264: typeof body.hasHwH264 === "boolean" ? body.hasHwH264 : undefined,
    };
    return json(res, 200, { ok: true, decision: evaluateCodecPolicy(profile) });
  }

  // QR-code login (mirrors UU /api/v1/qrcode/* flow)
  if (pathname === "/api/v1/qrcode/gen/login" && req.method === "POST") {
    if (!enforceRateLimit(req, res, "qr")) return;
    const ticket = store.createQrTicket();
    return json(res, 200, {
      ok: true,
      ticket: ticket.ticket,
      qrPayload: `yoyoremote://qr-login?ticket=${ticket.ticket}`,
      expiresAt: ticket.expiresAt,
    });
  }

  if (pathname === "/api/v1/qrcode/login/status" && req.method === "GET") {
    // QR ticket guessing budget (polling-friendly limiter instance).
    if (!codeLimitCheck(req, res, qrAttemptLimiter)) return;
    qrAttemptLimiter.recordAttempt(clientIpOf(req));
    const ticket = searchParams.get("ticket") ?? "";
    const t = store.getQrTicket(ticket);
    if (!t) return json(res, 404, { ok: false, error: "\u4e8c\u7ef4\u7801\u65e0\u6548\u6216\u5df2\u8fc7\u671f" });
    if (t.status === "confirmed") {
      return json(res, 200, { ok: true, status: "confirmed", token: t.token, username: t.username });
    }
    return json(res, 200, { ok: true, status: t.status });
  }

  if (pathname === "/api/v1/qrcode/login/action" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const ticketId = typeof body.ticket === "string" ? body.ticket : "";
    const action = typeof body.action === "string" ? body.action : "";
    if (action !== "confirm") return json(res, 400, { ok: false, error: "\u65e0\u6548\u7684\u64cd\u4f5c" });
    const existing = store.getQrTicket(ticketId);
    if (!existing) return json(res, 404, { ok: false, error: "\u4e8c\u7ef4\u7801\u65e0\u6548\u6216\u5df2\u8fc7\u671f" });
    if (existing.status !== "pending") {
      return json(res, 409, { ok: false, error: "\u4e8c\u7ef4\u7801\u5df2\u88ab\u5904\u7406\u6216\u5df2\u8fc7\u671f" });
    }
    const token = auth.issueToken(username);
    const confirmed = store.confirmQrTicket(ticketId, username, token);
    if (!confirmed) return json(res, 409, { ok: false, error: "\u4e8c\u7ef4\u7801\u5df2\u88ab\u5904\u7406\u6216\u5df2\u8fc7\u671f" });
    return json(res, 200, { ok: true, status: "confirmed", token, username });
  }

  // v7 Multi-user device sharing & granular permissions REST endpoints
  const shareListMatch = /^\/api\/devices\/([^/]+)\/shares$/.exec(pathname);
  if (shareListMatch && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const dev = store.getDeviceById(decodeURIComponent(shareListMatch[1]));
    if (!dev || dev.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在或无权查看共享列表" });
    }
    return json(res, 200, { ok: true, shares: hub.shares.listSharesByDevice(dev.id) });
  }

  if (shareListMatch && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const dev = store.getDeviceById(decodeURIComponent(shareListMatch[1]));
    if (!dev || dev.ownerId !== username) {
      return json(res, 404, { ok: false, error: "设备不存在或无权共享" });
    }
    const body = (await readJson(req)) ?? {};
    const targetUser = typeof body.targetUser === "string" ? body.targetUser.trim() : "";
    const role = body.role === "viewer" ? "viewer" : "controller";
    if (!targetUser) return json(res, 400, { ok: false, error: "缺少 targetUser" });
    try {
      const grant = hub.shares.grantShare({
        deviceId: dev.id,
        ownerId: username,
        targetUser,
        role,
        permissions: typeof body.permissions === "object" && body.permissions !== null ? (body.permissions as Record<string, boolean>) : undefined,
        ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : null,
        note: typeof body.note === "string" ? body.note : undefined,
      });
      store.audit("device.share.grant", username, { deviceId: dev.id, detail: `target=${targetUser} role=${role}` });
      return json(res, 200, { ok: true, share: grant });
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const shareDelMatch = /^\/api\/devices\/([^/]+)\/shares\/([^/]+)$/.exec(pathname);
  if (shareDelMatch && req.method === "DELETE") {
    const username = requireAuth(req, res);
    if (!username) return;
    const shareId = decodeURIComponent(shareDelMatch[2]);
    const result = hub.shares.revokeShare(shareId, username);
    if (!result.ok) {
      return json(res, result.message.includes("不存在") ? 404 : 403, { ok: false, error: result.message });
    }
    store.audit("device.share.revoke", username, { deviceId: decodeURIComponent(shareDelMatch[1]), detail: `shareId=${shareId}` });
    return json(res, 200, { ok: true, message: result.message });
  }

  if (pathname === "/api/shares/incoming" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const grants = hub.shares.listSharedDevicesForUser(username).map((g) => {
      const dev = store.getDeviceById(g.deviceId);
      return {
        ...g,
        deviceName: dev?.name ?? g.deviceId,
        deviceOs: dev?.os ?? "unknown",
        online: dev?.online ?? false,
      };
    });
    return json(res, 200, { ok: true, shares: grants });
  }

  // v7 Agent health telemetry & SHA-256 remote update endpoints
  const healthMatch = /^\/api\/devices\/([^/]+)\/health$/.exec(pathname);
  if (healthMatch && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const dev = store.getDeviceById(decodeURIComponent(healthMatch[1]));
    if (!dev || !hub.shares.getEffectiveAccess(dev.id, username, dev.ownerId).allowed) {
      return json(res, 404, { ok: false, error: "设备不存在或无权访问" });
    }
    return json(res, 200, {
      ok: true,
      deviceId: dev.id,
      online: dev.online,
      health: hub.getAgentHealth(dev.id),
      updateStatus: hub.getAgentUpdateStatus(dev.id),
    });
  }

  const updateMatch = /^\/api\/devices\/([^/]+)\/update$/.exec(pathname);
  if (updateMatch && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const dev = store.getDeviceById(decodeURIComponent(updateMatch[1]));
    if (!dev || dev.ownerId !== username) {
      return json(res, 404, { ok: false, error: "仅设备所有者可下发远程更新" });
    }
    const body = (await readJson(req)) ?? {};
    // V13-04: a pusher-supplied URL+SHA-256 alone proves nothing. Require an
    // Ed25519 `signature` verified against YOYO_UPDATE_PUBKEY and relay
    // only signed manifests (`signature` + `manifest` fields, coordinated
    // with v13-wire-agent).
    const manifest =
      body.manifest !== null && typeof body.manifest === "object" && !Array.isArray(body.manifest)
        ? (body.manifest as Record<string, unknown>)
        : null;
    const manifestArtifact =
      manifest && Array.isArray(manifest["artifacts"]) && manifest["artifacts"].length > 0
        ? (manifest["artifacts"][0] as Record<string, unknown>)
        : null;
    const targetVersion = String(body.targetVersion ?? manifest?.["version"] ?? "");
    const downloadUrl = String(body.downloadUrl ?? manifestArtifact?.["url"] ?? "");
    const sha256 = String(body.sha256 ?? manifestArtifact?.["sha256"] ?? "");
    const sizeBytes = Number(body.sizeBytes ?? manifestArtifact?.["sizeBytes"] ?? manifestArtifact?.["size"] ?? 0);
    const signature = String(
      body.signature ?? body.signatureBase64 ?? manifest?.["signature"] ?? "",
    ).trim();
    if (!signature) {
      store.audit("agent.update.apply.denied", username, { deviceId: dev.id, detail: "signature_missing" });
      return json(res, 403, { ok: false, error: "缺少更新签名", code: "SIGNATURE_REQUIRED" });
    }
    if (!loadUpdatePublicKey()) {
      store.audit("agent.update.apply.denied", username, { deviceId: dev.id, detail: "update_pubkey_not_configured" });
      return json(res, 503, { ok: false, error: "服务器未配置更新公钥", code: "UPDATE_PUBKEY_NOT_CONFIGURED" });
    }
    if (!verifySignedUpdate({ signature, manifest, targetVersion, downloadUrl, sha256, sizeBytes })) {
      store.audit("agent.update.apply.denied", username, { deviceId: dev.id, detail: "signature_invalid" });
      return json(res, 403, { ok: false, error: "更新签名无效", code: "SIGNATURE_INVALID" });
    }
    const pushed = hub.sendAgentUpdate(dev.id, {
      type: "agent.update.apply",
      targetVersion,
      downloadUrl,
      sha256,
      sizeBytes,
      signature,
      ...(manifest ? { manifest } : {}),
      rollbackOnFailure: body.rollbackOnFailure !== false,
    });
    if (!pushed) return json(res, 409, { ok: false, error: "设备不在线" });
    store.audit("agent.update.apply", username, { deviceId: dev.id, detail: targetVersion });
    return json(res, 202, { ok: true, message: "远程更新指令已下发" });
  }

  if (pathname === "/api/relay/nodes" && req.method === "GET") {
    relayPool.setLoad("self-hosted-primary", rooms.countRooms());
    return json(res, 200, { ok: true, nodes: hub.listRelayNodes() });
  }

  // ------------------------- v8 Zero-Trust REST -------------------------
  if (pathname === "/api/v1/security/totp/status" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const enabled = hub.zeroTrust.totp.isEnrolled(username);
    const pending = hub.zeroTrust.totp.hasPending(username);
    return json(res, 200, {
      ok: true,
      enabled,
      enrolled: enabled,
      pending,
      remainingRecoveryCodes: hub.zeroTrust.totp.remainingRecoveryCodes(username),
    });
  }

  if (pathname === "/api/v1/security/totp/setup" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const account = typeof body.account === "string" && body.account ? body.account : username;
    const enrolled = hub.zeroTrust.totp.enroll(username, { account, pending: true });
    hub.zeroTrust.auditEvent("security.totp.setup", username, { ip: clientIp(req, TRUSTED_PROXIES), result: "pending" });
    store.audit("security.totp.setup", username);
    hub.mirrorAudit("security.totp.setup", username);
    return json(res, 200, {
      ok: true,
      pending: true,
      enabled: hub.zeroTrust.totp.isEnrolled(username),
      secret: enrolled.secret,
      otpauthUri: enrolled.otpauthUri,
      recoveryCodes: enrolled.recoveryCodes,
      algorithm: enrolled.algorithm,
      digits: enrolled.digits,
      period: enrolled.period,
    });
  }

  if (pathname === "/api/v1/security/totp/verify" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const code =
      typeof body.code === "string"
        ? body.code
        : typeof body.totp === "string"
          ? body.totp
          : typeof body.recoveryCode === "string"
            ? body.recoveryCode
            : "";
    const activatedPending = hub.zeroTrust.totp.verifyPending(username, code);
    const ok =
      activatedPending ||
      hub.zeroTrust.totp.verify(username, code) ||
      hub.zeroTrust.totp.verifyRecoveryCode(username, code);
    if (ok) persistZeroTrustState();
    hub.zeroTrust.auditEvent("security.totp.verify", username, { ip: clientIp(req, TRUSTED_PROXIES), result: ok ? "ok" : "fail" });
    if (!ok) return json(res, 401, { ok: false, error: "验证码错误" });
    return json(res, 200, {
      ok: true,
      verified: true,
      enabled: hub.zeroTrust.totp.isEnrolled(username),
      pending: hub.zeroTrust.totp.hasPending(username),
      remainingRecoveryCodes: hub.zeroTrust.totp.remainingRecoveryCodes(username),
    });
  }

  if (pathname === "/api/v1/security/totp/disable" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const password = typeof body.password === "string" ? body.password : "";
    const code =
      typeof body.code === "string"
        ? body.code
        : typeof body.totp === "string"
          ? body.totp
          : typeof body.recoveryCode === "string"
            ? body.recoveryCode
            : "";
    if (!password && !code) {
      return json(res, 400, { ok: false, error: "禁用 2FA 需要提供当前密码或动态验证码" });
    }
    const passwordOk = Boolean(password && store.verifyAccount(username, password));
    const codeOk = Boolean(
      code &&
        (hub.zeroTrust.totp.verify(username, code) || hub.zeroTrust.totp.verifyRecoveryCode(username, code)),
    );
    if (!passwordOk && !codeOk) {
      hub.zeroTrust.auditEvent("security.totp.disable", username, { ip: clientIp(req, TRUSTED_PROXIES), result: "fail" });
      return json(res, 401, { ok: false, error: "密码或动态验证码无效" });
    }
    const disabled = hub.zeroTrust.totp.disable(username);
    persistZeroTrustState();
    hub.zeroTrust.auditEvent("security.totp.disable", username, {
      ip: clientIp(req, TRUSTED_PROXIES),
      result: disabled ? "disabled" : "noop",
    });
    store.audit("security.totp.disable", username);
    hub.mirrorAudit("security.totp.disable", username);
    return json(res, 200, {
      ok: true,
      disabled,
      enabled: false,
      pending: false,
    });
  }

  if (pathname === "/api/v1/security/audit/export" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    // V13-01/V13-03: the global audit export is admin-only (per-user audit
    // history lives at /api/v1/audit/logs). Never leak other actors' data.
    if (!isAdminUser(username)) {
      return json(res, 403, { ok: false, error: "仅管理员可导出全局审计日志" });
    }
    const format = searchParams.get("format") === "csv" ? "csv" : "json";
    const filter: Record<string, unknown> = {};
    const kind = searchParams.get("kind");
    if (kind) filter.kind = kind;
    const deviceId = searchParams.get("deviceId");
    if (deviceId) filter.deviceId = deviceId;
    const limit = searchParams.get("limit");
    if (limit) filter.limit = Number(limit);
    if (format === "csv") {
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=\"yoyoremote-audit.csv\"" });
      res.end(hub.zeroTrust.audit.exportCsv(filter as never));
      return;
    }
    return json(res, 200, { ok: true, audit: JSON.parse(hub.zeroTrust.audit.exportJson(filter as never)) });
  }

  if (pathname === "/api/v1/security/audit/verify" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const verdict = hub.zeroTrust.audit.verifyChain();
    return json(res, 200, { ...verdict, ok: true, valid: verdict.ok });
  }

  if (pathname === "/api/v1/security/cidr") {
    const username = requireAuth(req, res);
    if (!username) return;
    // V13-03: global network policy (incl. trusted proxies) is admin-only.
    if (!isAdminUser(username)) {
      return json(res, 403, { ok: false, error: "仅管理员可修改全局网络策略" });
    }
    if (req.method === "GET") {
      return json(res, 200, {
        ok: true,
        allowlist: hub.zeroTrust.cidr.getAllowlist(),
        denylist: hub.zeroTrust.cidr.getDenylist(),
        trustedProxies: hub.zeroTrust.cidr.getTrustedProxies(),
      });
    }
    if (req.method === "POST" || req.method === "PUT") {
      const body = (await readJson(req)) ?? {};
      const toList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
      try {
        const allow = toList(body.allowlist);
        if (allow) hub.zeroTrust.cidr.setAllowlist(allow);
        const deny = toList(body.denylist);
        if (deny) hub.zeroTrust.cidr.setDenylist(deny);
        const proxies = toList(body.trustedProxies);
        if (proxies) hub.zeroTrust.cidr.setTrustedProxies(proxies);
      } catch (err) {
        return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      persistZeroTrustState();
      hub.zeroTrust.auditEvent("security.cidr.update", username, { ip: clientIp(req, TRUSTED_PROXIES) });
      store.audit("security.cidr.update", username);
      return json(res, 200, {
        ok: true,
        allowlist: hub.zeroTrust.cidr.getAllowlist(),
        denylist: hub.zeroTrust.cidr.getDenylist(),
        trustedProxies: hub.zeroTrust.cidr.getTrustedProxies(),
      });
    }
    return json(res, 405, { ok: false, error: "Method Not Allowed" });
  }

  if (pathname === "/api/v1/security/watermark" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    // V13-03: this endpoint sets the global watermark policy; admin-only.
    if (!isAdminUser(username)) {
      return json(res, 403, { ok: false, error: "仅管理员可修改全局水印策略" });
    }
    const body = (await readJson(req)) ?? {};
    const roomId = typeof body.roomId === "string" ? body.roomId : "";
    const room = roomId ? hub.getRoom(roomId) : null;
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : room?.deviceId ?? "";
    const targetRoomId = roomId || (deviceId ? hub.getRoomByDevice(deviceId)?.id : undefined) || "";
    if (!targetRoomId) return json(res, 400, { ok: false, error: "缺少 roomId 或 deviceId" });
    const policy: Record<string, unknown> = {};
    for (const k of ["enabled", "opacity", "density", "rotateDeg", "template", "text"] as const) {
      if (body[k] !== undefined) policy[k] = body[k];
    }
    hub.zeroTrust.watermark.setPolicy(policy as never);
    const cfg = hub.zeroTrust.watermarkConfig(targetRoomId, {
      user: username,
      username,
      ip: clientIp(req, TRUSTED_PROXIES),
      deviceId: deviceId || undefined,
      roomId: targetRoomId,
    });
    const pushed = hub.pushWatermark(targetRoomId, cfg as unknown as Record<string, unknown>);
    hub.zeroTrust.auditEvent("security.watermark.config", username, { deviceId: deviceId || undefined, detail: `room=${targetRoomId} pushed=${pushed}` });
    store.audit("security.watermark.config", username, { deviceId: deviceId || undefined, detail: `room=${targetRoomId}` });
    return json(res, 200, { ok: true, config: cfg, pushed });
  }

  if (pathname === "/api/v1/sessions/revoke" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const token = typeof body.token === "string" ? body.token : typeof body.sessionToken === "string" ? body.sessionToken : bearer(req) ?? "";
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    const all = body.all === true;
    let revoked = 0;
    if (all) {
      const ztRevoked = hub.zeroTrust.sessions.revokeAllForUser(username);
      const authRevoked = authRevokeAllForUser(username);
      const callerTok = bearer(req);
      if (callerTok) revokedTokensFallback.add(callerTok);
      try {
        hub.evictUser(username);
      } catch {}
      revoked = ztRevoked + authRevoked;
    } else if (sessionId) {
      const session = hub.zeroTrust.sessions.getSession(sessionId);
      if (session && session.userId !== username && session.username !== username) {
        hub.zeroTrust.auditEvent("sessions.revoke", username, {
          ip: clientIp(req, TRUSTED_PROXIES),
          result: "denied",
          detail: `sessionId=${sessionId}`,
        });
        return json(res, 403, { ok: false, error: "无权吊销其他用户的会话" });
      }
      revoked = session && hub.zeroTrust.sessions.revokeSession(sessionId) ? 1 : 0;
    } else if (token) {
      const ztOwner = hub.zeroTrust.sessions.resolve(token, { touch: false });
      const authOwner = auth.resolve(token);
      if (
        (ztOwner && ztOwner.userId !== username && ztOwner.username !== username) ||
        (authOwner && authOwner !== username)
      ) {
        hub.zeroTrust.auditEvent("sessions.revoke", username, {
          ip: clientIp(req, TRUSTED_PROXIES),
          result: "denied",
          detail: "token_owner_mismatch",
        });
        return json(res, 403, { ok: false, error: "无权吊销其他用户的会话" });
      }
      revoked = hub.zeroTrust.sessions.revoke(token) ? 1 : 0;
      // Also revoke the login bearer token when that is what was passed.
      if (authRevokeToken(token)) {
        try {
          hub.evictToken(token);
        } catch {}
        if (revoked === 0) revoked = 1;
      }
    }
    hub.zeroTrust.auditEvent("sessions.revoke", username, { result: revoked > 0 ? "ok" : "noop", detail: `count=${revoked}` });
    store.audit("sessions.revoke", username, { detail: `count=${revoked}` });
    return json(res, 200, { ok: true, revoked });
  }

  // ------------------------- v8 Guest Assist REST -------------------------
  const assistInfoMatch = /^\/api\/v1\/assist\/info\/([^/]+)$/.exec(pathname);
  if (assistInfoMatch && req.method === "GET") {
    // V13-02: authenticated + owner only, never auto-register on a
    // read, and never return the temporary PIN here (the host display
    // path is the authenticated WS assist.info). Uniform 404 otherwise.
    if (!codeLimitCheck(req, res, assistInfoLimiter)) return;
    assistInfoLimiter.recordAttempt(clientIpOf(req));
    const username = requireAuth(req, res);
    if (!username) return;
    const deviceId = decodeURIComponent(assistInfoMatch[1]);
    const decision = authorizeRestAssistHost(req, username, "assist.info", deviceId);
    if (!decision.allowed) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    const dev = store.getDeviceById(deviceId)!;
    const identity = hub.guestAssist.getIdentity(deviceId);
    if (!identity) {
      return json(res, 404, { ok: false, error: "设备不存在" });
    }
    const pinModeRaw = identity.pinMode;
    const pinMode = pinModeRaw === "none" ? "none" : pinModeRaw === "custom" ? "custom" : "temporary";
    return json(res, 200, {
      ok: true,
      info: {
        v: 1,
        type: "assist.info",
        deviceId,
        deviceCode: identity.deviceCode,
        hostName: identity.hostName || dev.name,
        platform: identity.platform || dev.os,
        pinMode,
        controlMode: identity.defaultControlMode,
        confirmTimeoutSec: identity.confirmTimeoutSec,
        ...(identity.codeExpiresAt !== undefined ? { expiresAt: identity.codeExpiresAt } : {}),
        maxGuests: identity.maxGuests,
      },
      deviceCode: identity.deviceCode,
      formattedCode: identity.formattedCode,
      pinMode,
      joinPolicy: identity.joinPolicy,
      assistEnabled: identity.assistEnabled,
      customPinSet: Boolean(identity.customPinHash),
      online: hub.isAgentOnline(deviceId),
    });
  }

  if (pathname === "/api/v1/assist/refresh" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
    const decision = authorizeRestAssistHost(req, username, "assist.refresh", deviceId);
    if (!decision.allowed) {
      return decision.reason === "DEVICE_NOT_FOUND"
        ? json(res, 404, { ok: false, error: "设备不存在" })
        : json(res, 403, { ok: false, error: "无权管理该设备的协助凭据" });
    }
    const dev = store.getDeviceById(deviceId)!;
    if (!hub.guestAssist.getIdentity(deviceId)) {
      hub.guestAssist.registerIdentity({ deviceId, hostName: dev.name, platform: dev.os });
    }
    const identity = hub.guestAssist.refreshDeviceCode(deviceId);
    store.audit("assist.refresh", username, { deviceId, detail: `code=${identity.deviceCode}` });
    hub.zeroTrust.auditEvent("assist.refresh", username, { deviceId });
    const pinModeRaw = identity.pinMode;
    const pinMode = pinModeRaw === "none" ? "none" : pinModeRaw === "custom" ? "custom" : "temporary";
    return json(res, 200, {
      ok: true,
      refresh: { v: 1, type: "assist.refresh", deviceId, deviceCode: identity.deviceCode, pinMode, controlMode: identity.defaultControlMode, confirmTimeoutSec: identity.confirmTimeoutSec },
      deviceCode: identity.deviceCode,
      pinMode,
    });
  }

  if (pathname === "/api/v1/assist/pin" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
    const decision = authorizeRestAssistHost(req, username, "assist.pin", deviceId);
    if (!decision.allowed) {
      return decision.reason === "DEVICE_NOT_FOUND"
        ? json(res, 404, { ok: false, error: "设备不存在" })
        : json(res, 403, { ok: false, error: "无权管理该设备的协助凭据" });
    }
    const dev = store.getDeviceById(deviceId)!;
    if (!hub.guestAssist.getIdentity(deviceId)) {
      hub.guestAssist.registerIdentity({ deviceId, hostName: dev.name, platform: dev.os });
    }
    const modeRaw = typeof body.mode === "string" ? body.mode : typeof body.pinMode === "string" ? body.pinMode : undefined;
    if (typeof body.pin === "string" && body.pin) {
      try {
        hub.guestAssist.setCustomPin(deviceId, body.pin);
      } catch (err) {
        return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    } else if (modeRaw === "temporary") {
      hub.guestAssist.rotateTemporaryPin(deviceId);
    } else if (modeRaw === "custom" || modeRaw === "none") {
      // Mode-only requests update registration metadata.
      hub.guestAssist.registerIdentity({ deviceId, pinMode: modeRaw as never });
    }
    const identity = hub.guestAssist.getIdentity(deviceId)!;
    store.audit("assist.pin", username, { deviceId });
    hub.zeroTrust.auditEvent("assist.pin", username, { deviceId });
    const pinModeRaw = identity.pinMode;
    const pinMode = pinModeRaw === "none" ? "none" : pinModeRaw === "custom" ? "custom" : "temporary";
    return json(res, 200, { ok: true, pinMode, temporaryPin: identity.temporaryPin, customPinSet: Boolean(identity.customPinHash), deviceCode: identity.deviceCode });
  }

  if (pathname === "/api/v1/assist/invite" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
    const decision = authorizeRestAssistHost(req, username, "assist.invite", deviceId);
    if (!decision.allowed) {
      return decision.reason === "DEVICE_NOT_FOUND"
        ? json(res, 404, { ok: false, error: "设备不存在" })
        : json(res, 403, { ok: false, error: "无权管理该设备的协助凭据" });
    }
    const dev = store.getDeviceById(deviceId)!;
    if (!hub.guestAssist.getIdentity(deviceId)) {
      hub.guestAssist.registerIdentity({ deviceId, hostName: dev.name, platform: dev.os });
    }
    const invite = hub.guestAssist.createInviteLink({
      deviceId,
      ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
      guestName: typeof body.guestName === "string" ? body.guestName : undefined,
      controlMode: (body.controlMode === "view" || body.controlMode === "control" || body.controlMode === "disabled" ? body.controlMode : undefined) as GuestControlMode | undefined,
    });
    store.audit("assist.invite", username, { deviceId });
    hub.zeroTrust.auditEvent("assist.invite", username, { deviceId });
    return json(res, 200, { ok: true, token: invite.token, joinUrl: invite.joinUrl, expiresAt: invite.expiresAtMs, payload: invite.payload });
  }

  if (pathname === "/api/v1/assist/join" && req.method === "POST") {
    if (!enforceRateLimit(req, res, "assist-join")) return;
    // V13-07: code-guess budget in front of assist join (REST twin of WS).
    const joinIp = clientIpOf(req);
    if (!codeLimitCheck(req, res, codeAttemptLimiter)) return;
    codeAttemptLimiter.recordAttempt(joinIp);
    const body = (await readJson(req, AUTH_JSON_MAX_BYTES)) ?? {};
    // Zero-account: optional guest principal validation when supplied.
    if (typeof body.guestId === "string" && typeof body.guestToken === "string" && body.guestId && body.guestToken) {
      if (!hub.guestAssist.validateGuestPrincipal(body.guestId, body.guestToken)) {
        return json(res, 401, { ok: false, error: "guest token 无效或已过期" });
      }
    }
    let guestId = typeof body.guestId === "string" && body.guestId ? body.guestId : "";
    if (!guestId) {
      const principal = hub.guestAssist.createGuestPrincipal();
      guestId = principal.guestId;
      // Issued principal is returned below on success paths via `principal`.
      (body as Record<string, unknown>).__principal = principal;
    }
    const guestName = typeof body.guestName === "string" && body.guestName ? body.guestName : "guest";
    const requestedMode = (body.requestedMode === "view" || body.requestedMode === "control" || body.requestedMode === "disabled" ? body.requestedMode : undefined) as GuestControlMode | undefined;
    const roomId = typeof body.roomId === "string" ? body.roomId : undefined;
    const inviteToken = typeof body.invite === "string" ? body.invite : typeof body.token === "string" ? body.token : typeof body.inviteToken === "string" ? body.inviteToken : undefined;
    const result = inviteToken
      ? hub.guestAssist.requestJoinByInvite(inviteToken, { guestId, guestName, roomId, requestedMode })
      : hub.guestAssist.requestJoin({
          deviceCode: typeof body.deviceCode === "string" ? body.deviceCode : typeof body.code === "string" ? body.code : "",
          pin: typeof body.pin === "string" ? body.pin : undefined,
          guestId,
          guestName,
          roomId,
          requestedMode,
        });
    const principal = (body as Record<string, unknown>).__principal as { guestId: string; guestToken: string; expiresAtMs: number } | undefined;
    if (!result.ok) {
      hub.zeroTrust.auditEvent("assist.join.denied", guestId, { result: result.code, detail: result.message });
      return json(res, result.code === "DEVICE_NOT_FOUND" ? 404 : 403, {
        ok: false,
        error: result.message,
        code: result.code,
        ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
        ...(principal ? { guestId: principal.guestId, guestToken: principal.guestToken, expiresAt: principal.expiresAtMs } : {}),
      });
    }
    codeAttemptLimiter.recordSuccess(joinIp);
    hub.zeroTrust.auditEvent("assist.join", guestId, { deviceId: result.deviceId, result: result.state });
    return json(res, 200, {
      ok: true,
      state: result.state,
      ticket: result.ticket,
      pending: result.pending,
      deviceId: result.deviceId,
      deviceCode: result.deviceCode,
      controlMode: result.controlMode,
      guestId,
      ...(principal ? { guestToken: principal.guestToken, guestExpiresAt: principal.expiresAtMs } : {}),
    });
  }

  if (pathname === "/api/v1/assist/confirm" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const requestId = typeof body.requestId === "string" ? body.requestId : "";
    const guestId = typeof body.guestId === "string" ? body.guestId : "";
    const approved = body.approved === true;
    const mode = (body.mode === "view" || body.mode === "control" || body.mode === "disabled" ? body.mode : undefined) as GuestControlMode | undefined;
    let resolvedId = requestId;
    const targetDeviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    if (!resolvedId && guestId && targetDeviceId) {
      const found = hub.guestAssist.listPendingByDevice(targetDeviceId).find((p) => p.guestId === guestId);
      if (found) resolvedId = found.requestId;
    }
    if (!resolvedId) return json(res, 404, { ok: false, error: "请求不存在" });
    const pending = hub.guestAssist.getPending(resolvedId);
    if (!pending) return json(res, 404, { ok: false, error: "请求不存在" });
    if (targetDeviceId && pending.deviceId !== targetDeviceId) {
      const audit = buildAssistConfirmMismatchAudit({
        transport: "rest",
        actor: username,
        requestId: resolvedId,
        expectedDeviceId: targetDeviceId,
        pendingDeviceId: pending.deviceId,
        ip: clientIpOf(req),
      });
      hub.zeroTrust.auditEvent(audit.kind, audit.actor, {
        deviceId: audit.deviceId,
        ip: audit.ip,
        result: audit.result,
        detail: audit.detail,
      });
      store.audit(audit.kind, audit.actor, { deviceId: audit.deviceId, detail: audit.detailText });
      return json(res, 403, { ok: false, error: "协助请求与目标设备不匹配" });
    }
    const decision = authorizeRestAssistHost(req, username, "assist.confirm", pending.deviceId);
    if (!decision.allowed) {
      return json(res, 403, { ok: false, error: "无权确认该协助请求" });
    }
    if (!approved) {
      const rejected = hub.guestAssist.rejectPending(resolvedId, {
        expectedDeviceId: pending.deviceId,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      if (!rejected.ok && rejected.code === "DEVICE_MISMATCH") {
        return json(res, 403, { ok: false, error: rejected.message });
      }
      hub.zeroTrust.auditEvent("assist.confirm", username, { deviceId: pending.deviceId, result: "rejected" });
      store.audit("assist.confirm", username, { deviceId: pending.deviceId, detail: `request=${resolvedId} approved=false` });
      return json(res, 200, { ok: true, approved: false, message: rejected.message, pending: hub.guestAssist.getPending(resolvedId) });
    }
    const accepted = hub.guestAssist.acceptPending(resolvedId, {
      expectedDeviceId: pending.deviceId,
      ...(mode ? { mode } : {}),
    });
    if (!accepted.ok) return json(res, accepted.code === "DEVICE_MISMATCH" ? 403 : 409, { ok: false, error: accepted.message });
    hub.zeroTrust.auditEvent("assist.confirm", username, { deviceId: pending.deviceId, result: "approved" });
    store.audit("assist.confirm", username, { deviceId: pending.deviceId, detail: `request=${resolvedId} approved=true mode=${accepted.ticket.controlMode}` });
    return json(res, 200, { ok: true, approved: true, ticket: accepted.ticket, pending: accepted.pending });
  }

  if (pathname === "/api/v1/assist/control_mode" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const ticketId = typeof body.ticketId === "string" ? body.ticketId : "";
    const mode = body.mode as GuestControlMode | undefined;
    if (mode !== "view" && mode !== "control" && mode !== "disabled") return json(res, 400, { ok: false, error: "mode 无效" });
    const ticket = ticketId ? hub.guestAssist.getTicket(ticketId) : undefined;
    if (!ticket) return json(res, 404, { ok: false, error: "票据不存在" });
    const decision = authorizeRestAssistHost(req, username, "assist.control_mode", ticket.deviceId);
    if (!decision.allowed) {
      return json(res, 403, { ok: false, error: "无权修改控制模式" });
    }
    const resMode = hub.guestAssist.setControlMode(ticketId, mode);
    if (!resMode.ok) return json(res, 400, { ok: false, error: resMode.message });
    hub.zeroTrust.auditEvent("assist.control_mode", username, { deviceId: ticket.deviceId, detail: `ticket=${ticketId} mode=${mode}` });
    store.audit("assist.control_mode", username, { deviceId: ticket.deviceId, detail: `ticket=${ticketId} mode=${mode}` });
    return json(res, 200, { ok: true, ticket: resMode.ticket, previousMode: resMode.previousMode });
  }

  if (pathname === "/api/v1/assist/cancel" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const rawDeviceId = typeof body.deviceId === "string" && body.deviceId.trim() ? body.deviceId.trim() : undefined;
    const roomId = typeof body.roomId === "string" && body.roomId.trim() ? body.roomId.trim() : undefined;
    if (!rawDeviceId && !roomId) {
      return json(res, 400, { ok: false, error: "必须指定 deviceId 或 roomId" });
    }
    const roomDeviceId = roomId ? (hub.getRoom(roomId)?.deviceId ?? hub.guestAssist.resolveDeviceIdByRoom(roomId)) : undefined;
    if (rawDeviceId && roomDeviceId && rawDeviceId !== roomDeviceId) {
      return json(res, 403, { ok: false, error: "房间与设备不匹配" });
    }
    const deviceId = rawDeviceId ?? roomDeviceId;
    if (!deviceId) {
      return json(res, 404, { ok: false, error: "未找到对应的协助会话" });
    }
    const decision = authorizeRestAssistHost(req, username, "assist.cancel", deviceId);
    if (!decision.allowed) {
      return json(res, 403, { ok: false, error: "无权取消该设备协助" });
    }
    const cancelled = hub.guestAssist.cancelRemoteAssist({ roomId, deviceId, reason: typeof body.reason === "string" ? body.reason : undefined });
    hub.zeroTrust.auditEvent("assist.cancel", username, { deviceId, detail: `revoked=${cancelled.revokedTickets}` });
    store.audit("assist.cancel", username, { deviceId, detail: `room=${roomId ?? "-"} revoked=${cancelled.revokedTickets}` });
    return json(res, 200, { ...cancelled, ok: true });
  }

  // ------------------------- v8 RemoteApp & Fleet REST -------------------------
  const appListMatch = /^\/api\/v1\/app\/list\/([^/]+)$/.exec(pathname);
  if (appListMatch && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
    const deviceId = decodeURIComponent(appListMatch[1]);
    const dev = store.getDeviceById(deviceId);
    if (!dev || (dev.ownerId !== username && !hub.shares.getEffectiveAccess(deviceId, username, dev.ownerId).allowed)) {
      return json(res, 404, { ok: false, error: "设备不存在或无权访问" });
    }
    const query = searchParams.get("query") ?? undefined;
    const apps = hub.remoteApps.getCatalog(deviceId, { query, viewerId: username });
    const pins = hub.remoteApps.listPins(username, deviceId);
    const pinnedIds = new Set(pins.map((p) => p.appId));
    return json(res, 200, {
      ok: true,
      deviceId,
      apps: apps.map((a) => ({ ...a, pinned: pinnedIds.has(a.appId) })),
      pins,
      online: hub.isAgentOnline(deviceId),
    });
  }

  if (pathname === "/api/v1/app/pin" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const msg = { v: 1 as const, type: "app.pin" as const, deviceId: String(body.deviceId ?? ""), appId: String(body.appId ?? ""), pinned: body.pinned === true };
    const dev = store.getDeviceById(msg.deviceId);
    if (!dev || (dev.ownerId !== username && !hub.shares.getEffectiveAccess(msg.deviceId, username, dev.ownerId).allowed)) {
      return json(res, 404, { ok: false, error: "设备不存在或无权访问" });
    }
    try {
      const pins = hub.remoteApps.handlePin(msg, username);
      store.audit("app.pin", username, { deviceId: msg.deviceId, detail: `app=${msg.appId} pinned=${msg.pinned}` });
      hub.zeroTrust.auditEvent("app.pin", username, { deviceId: msg.deviceId });
      return json(res, 200, { ok: true, pins });
    } catch (err) {
      const status = err instanceof RegistryError ? err.status : 400;
      return json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (pathname === "/api/v1/app/launch" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
    const roomId = typeof body.roomId === "string" ? body.roomId : hub.getRoomByDevice(deviceId)?.id ?? "";
    if (!roomId) return json(res, 400, { ok: false, error: "缺少 roomId（设备无活动房间）" });
    const msg = {
      v: 1 as const,
      type: "app.launch" as const,
      roomId,
      deviceId,
      appId: String(body.appId ?? ""),
      ...(Array.isArray(body.args) ? { args: body.args.filter((x: unknown): x is string => typeof x === "string") } : {}),
      ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
    };
    try {
      const record = hub.remoteApps.dispatchLaunch(msg, username);
      hub.sendToAgent(deviceId, { type: "app.launch", roomId: msg.roomId, deviceId: msg.deviceId, appId: msg.appId, ...(msg.args ? { args: msg.args } : {}), ...(msg.cwd ? { cwd: msg.cwd } : {}) });
      store.audit("app.launch", username, { deviceId, detail: `app=${msg.appId} id=${record.id}` });
      hub.zeroTrust.auditEvent("app.launch", username, { deviceId });
      return json(res, 200, { ok: true, record });
    } catch (err) {
      const status = err instanceof RegistryError ? err.status : 400;
      return json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (pathname === "/api/v1/fleet/wall") {
    const username = requireAuth(req, res);
    if (!username) return;
    if (req.method === "GET") {
      const wall = hub.fleetWall.getWallLayout(username);
      const deviceIds = searchParams.get("deviceIds") ? String(searchParams.get("deviceIds")).split(",").filter(Boolean) : wall?.deviceIds ?? [];
      const tiles = deviceIds.length > 0 ? hub.fleetWall.getWallTilesForDevices(username, deviceIds, wall?.focusDeviceId ?? null) : hub.fleetWall.getWallTiles(username);
      return json(res, 200, { ok: true, wall, tiles });
    }
    if (req.method === "POST") {
      const body = (await readJson(req)) ?? {};
      const layout = (typeof body.layout === "string" ? body.layout : "9") as WallLayout;
      const deviceIds = Array.isArray(body.deviceIds) ? body.deviceIds.filter((x: unknown): x is string => typeof x === "string") : [];
      try {
        const wall = hub.fleetWall.setWallLayout(username, layout, deviceIds);
        const focusDeviceId = typeof body.focusDeviceId === "string" ? body.focusDeviceId : undefined;
        const finalWall = focusDeviceId ? hub.fleetWall.promoteFocus(username, focusDeviceId) : wall;
        store.audit("fleet.wall.layout", username, { detail: `layout=${layout} devices=${deviceIds.length}` });
        hub.zeroTrust.auditEvent("fleet.wall.layout", username, { detail: `layout=${layout}` });
        return json(res, 200, { ok: true, wall: finalWall, tiles: hub.fleetWall.getWallTiles(username) });
      } catch (err) {
        const status = err instanceof FleetError ? err.status : 400;
        return json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return json(res, 405, { ok: false, error: "Method Not Allowed" });
  }

  if (pathname === "/api/v1/fleet/jobs") {
    const username = requireAuth(req, res);
    if (!username) return;
    if (req.method === "GET") {
      const jobId = searchParams.get("jobId");
      if (jobId) {
        const got = hub.fleetWall.getJobForUser(jobId, username);
        if (!got) return json(res, 404, { ok: false, error: "任务不存在" });
        return json(res, 200, { ok: true, job: got });
      }
      const fleetId = searchParams.get("fleetId") ?? undefined;
      const jobs = hub.fleetWall.listJobs({ fleetId, requestedBy: username });
      return json(res, 200, { ok: true, jobs });
    }
    if (req.method === "POST") {
      const body = (await readJson(req)) ?? {};
      const fleetId = typeof body.fleetId === "string" && body.fleetId ? body.fleetId : "default";
      const jobType = typeof body.jobType === "string" && body.jobType ? body.jobType : "shell";
      const deviceIds = Array.isArray(body.deviceIds) ? body.deviceIds.filter((x: unknown): x is string => typeof x === "string") : typeof body.deviceId === "string" ? [body.deviceId] : [];
      if (deviceIds.length === 0) return json(res, 400, { ok: false, error: "缺少 deviceIds" });
      try {
        const result = hub.fleetWall.dispatchJob({
          fleetId,
          jobId: typeof body.jobId === "string" ? body.jobId : undefined,
          jobType,
          deviceIds,
          payload: typeof body.payload === "object" && body.payload !== null ? (body.payload as Record<string, unknown>) : undefined,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          requestedBy: username,
        });
        const summary = hub.fleetWall.getJob(result.jobId)?.summary ?? null;
        for (const leg of result.legs.filter((l) => l.status === "queued")) { hub.sendToAgent(leg.deviceId, { type: "fleet.job.dispatch", fleetId: leg.fleetId, jobId: leg.jobId, deviceId: leg.deviceId, jobType: leg.jobType, ...(leg.payload ? { payload: leg.payload } : {}), ...(leg.timeoutMs !== undefined ? { timeoutMs: leg.timeoutMs } : {}) }); }
        store.audit("fleet.job.dispatch", username, { detail: `fleet=${fleetId} job=${result.jobId} type=${jobType} legs=${result.legs.length}` });
        hub.zeroTrust.auditEvent("fleet.job.dispatch", username, { detail: `job=${result.jobId}` });
        return json(res, 200, { ok: true, jobId: result.jobId, legs: result.legs, summary });
      } catch (err) {
        const status = err instanceof FleetError ? err.status : 400;
        return json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return json(res, 405, { ok: false, error: "Method Not Allowed" });
  }

  return json(res, 404, { ok: false, error: "Not Found" });
}

function requireAuth(req: http.IncomingMessage, res: http.ServerResponse): string | null {
  const presented = bearer(req);
  if (presented && revokedTokensFallback.has(presented)) {
    json(res, 401, { ok: false, error: "未登录或 token 已过期" });
    return null;
  }
  const username = auth.resolve(presented);
  if (!username) {
    json(res, 401, { ok: false, error: "未登录或 token 已过期" });
    return null;
  }
  return username;
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  // V13-26: jail through safeJoinPath (lexical containment with path.sep
  // boundary + symlink-escape check). Escapes get a plain 404; missing
  // in-root paths fall back to the SPA index as before.
  let rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  try {
    rel = decodeURIComponent(rel);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found");
    return;
  }
  let filePath: string;
  try {
    filePath = safeJoinPath(WEB_ROOT, rel);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found");
    return;
  }
  let isFile = false;
  try {
    isFile = statSync(filePath).isFile();
  } catch { /* missing: SPA fallback below */ }
  if (!isFile) {
    const index = join(WEB_ROOT, "index.html");
    if (!existsSync(index)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404 Not Found — apps/controller 尚未构建");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(readFileSync(index));
    return;
  }
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
  };
  const type = types[extname(filePath)] ?? "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
  if (req.method === "HEAD") return res.end();
  res.end(readFileSync(filePath));
}

function serveJoin(req: http.IncomingMessage, res: http.ServerResponse, searchParams: URLSearchParams) {
  const invite = searchParams.get("invite") ?? "";
  const code = searchParams.get("d") ?? searchParams.get("deviceCode") ?? "";
  const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  // Strict CSP (applied to every response) would block the inline
  // script below; issue a fresh nonce for just this page.
  const nonce = randomBytes(16).toString("base64");
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>YoYoRemote 远程协助</title><style>body{font-family:system-ui,sans-serif;margin:2rem;line-height:1.6;color:#111}code{background:#f3f4f6;padding:.15em .4em;border-radius:4px}button{padding:.5em 1.2em;border-radius:6px;border:1px solid #111;background:#111;color:#fff;cursor:pointer}input{padding:.5em;border-radius:6px;border:1px solid #ccc}</style></head>
<body><h1>YoYoRemote 远程协助</h1>
<p>无账号快速协助：输入被控端显示的 9 位设备验证码${invite ? "（邀请链接已自动填入）" : ""}即可连接，协助期间由被控端确认授权。</p>
<form id="join" method="get" action="/"><label>设备验证码 <input name="d" value="${escapeHtml(code)}" placeholder="123-456-789" autocomplete="off"></label> <label>PIN <input name="pin" type="password" placeholder="（如需）" autocomplete="off"></label> <button type="submit">开始协助</button></form>
<script nonce="${nonce}">document.getElementById('join').addEventListener('submit',function(e){e.preventDefault();var d=new FormData(e.target).get('d');location.href='/?assist=' + encodeURIComponent(d||'');});</script>
</body></html>`;
  applySecurityHeaders(res, { nonce });
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
  if (req.method === "HEAD") return res.end();
  res.end(html);
}

function json(res: http.ServerResponse, status: number, obj: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function bearer(req: http.IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (h && h.startsWith("Bearer ")) return h.slice(7);
  return null;
}

server.listen(Number(PORT), HOST, () => {
  console.log(`[yoyoremote] server listening on http://${HOST}:${PORT}`);
  console.log(`[yoyoremote] web UI:  http://localhost:${PORT}/`);
  console.log(`[yoyoremote] agent:   ws://${HOST}:${PORT}/ws/agent`);
  console.log(`[yoyoremote] controller: ws://${HOST}:${PORT}/ws/controller`);
});

// Graceful shutdown is owned by ops.shutdown (installed above after the
// hub is constructed): SIGINT/SIGTERM drain WS (1012), run the STUN/TURN
// close hooks, flush the store, then close the HTTP server.
