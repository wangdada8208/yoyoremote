/**
 * YoYoRemote server entry: HTTP (static web UI + UU-aligned REST v1/v2 + metrics)
 * + WebSocket hub.
 *
 *   YOYO_DATA_DIR=./.data PORT=8787 node packages/server/src/index.ts
 */
import http from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.ts";
import { Auth } from "./auth.ts";
import { RoomManager } from "./rooms.ts";
import { Hub } from "./hub.ts";
import { isValidMac, sendMagicPacket } from "./wol.ts";
import { RateLimiter, clientIp } from "./ratelimit.ts";
import { RelayPool } from "./relay-selector.ts";
import { loadDefaultCodecPolicy, evaluateCodecPolicy, type HardwareProfile } from "@yoyoremote/protocol";
import { RegistryError, FleetError, type WallLayout } from "./v8-remoteapp-fleet.ts";
import type { GuestControlMode } from "./v8-guest-assist.ts";
import { ZeroTrustEngine } from "./v8-zero-trust.ts";
import { EmbeddedStunServer } from "./v9-ice-turn.ts";
import { EmbeddedTurnServer } from "./v10-turn-server.ts";
import { isRtcIceConfigMsg, isRtcTurnCredentialsMsg, type V9NatType } from "@yoyoremote/protocol";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(__dirname, "..", "..", "..", "apps", "controller");

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "0.0.0.0";
const STARTED_AT = Date.now();

const store = new Store();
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

function enforceRateLimit(req: http.IncomingMessage, res: http.ServerResponse, bucket: string): boolean {
  const r = authLimiter.check(`${bucket}:${clientIp(req, TRUSTED_PROXIES)}`);
  if (r.allowed) return true;
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))));
  json(res, 429, { ok: false, error: "请求过于频繁，请稍后重试", retryAfterMs: r.retryAfterMs });
  return false;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const pathname = url.pathname;

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname.startsWith("/api/")) {
    handleApi(req, res, pathname, url.searchParams).catch((err) => {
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

  if (req.method === "GET" || req.method === "HEAD") {
    serveStatic(req, res, pathname);
    return;
  }

  res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Method Not Allowed");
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

function embeddedTurnUrl(): string | null {
  if (!turnServer || !turnServer.isListening) return null;
  const host = process.env.YOYO_TURN_HOST?.trim() || "127.0.0.1";
  return `turn:${host}:${turnServer.port}`;
}

/** Inject the live embedded TURN URL into an iceServers list (idempotent). */
function injectEmbeddedTurnUrl<T extends { urls: string[] }>(iceServers: T[]): void {
  const live = embeddedTurnUrl();
  if (!live) return;
  // Append to the first TURN entry when one exists (preserving any
  // externally configured YOYO_TURN_URLS); otherwise add a TURN entry.
  const turnEntry = iceServers.find((s) => s.urls.some((u) => u.startsWith("turn:")));
  if (turnEntry) {
    if (!turnEntry.urls.includes(live)) turnEntry.urls.push(live);
  } else {
    iceServers.push({ urls: [live] } as T);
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

// Start the embedded TURN server when YOYO_TURN_PORT is set (0 = ephemeral).
// Failure to bind must not take down the HTTP/WS server (log + health reports
// turnPort=null). The broker option is `broker` per EmbeddedTurnServerOptions.
if (process.env.YOYO_TURN_PORT !== undefined && process.env.YOYO_TURN_PORT !== "") {
  const turnPortNum = Number(process.env.YOYO_TURN_PORT);
  if (Number.isInteger(turnPortNum) && turnPortNum >= 0 && turnPortNum <= 65535) {
    turnServer = new EmbeddedTurnServer({
      port: turnPortNum,
      address: process.env.YOYO_TURN_BIND?.trim() || "0.0.0.0",
      realm: process.env.YOYO_TURN_REALM || "yoyoremote",
      broker: hub.turnBroker,
    });
    turnServer.listen().then(
      (port) => {
        console.log(`[yoyoremote] embedded TURN listening on udp://${process.env.YOYO_TURN_BIND || "0.0.0.0"}:${port}`);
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
      v11: true,
      v12: true,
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
    const body = (await readJson(req)) ?? {};
    const code = normalizeV12AssistCode(body.code ?? body.deviceCode ?? body.assistCode);
    if (!code) {
      return json(res, 400, { ok: false, error: "请输入 9 位协助验证码" });
    }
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
      // v12 code-only flow: the 9-digit code is the address and the host
      // consent gate (pending_consent) is the authorization, so park a
      // local pending session when the identity still demands a PIN.
      sessionId = randomUUID();
      roomId = randomUUID();
    } else {
      return json(res, result.code === "DEVICE_NOT_FOUND" ? 404 : 403, {
        ok: false,
        error: result.message,
        code: result.code,
        ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
      });
    }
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
        const rejected = hub.guestAssist.rejectPending(s.requestId, typeof body.reason === "string" ? body.reason : "emergency_revoke");
        if (rejected.ok) cancelledPendings += 1;
      }
      if (s.ticketId && hub.guestAssist.revokeTicket(s.ticketId, "emergency_revoke")) revokedTickets += 1;
      v12QuickAssistSessions.delete(s.sessionId);
      revokedSessions += 1;
    }
    if (ticketIdIn && hub.guestAssist.revokeTicket(ticketIdIn, "emergency_revoke")) revokedTickets += 1;
    if (requestIdIn) {
      const rejected = hub.guestAssist.rejectPending(requestIdIn, typeof body.reason === "string" ? body.reason : "emergency_revoke");
      if (rejected.ok) cancelledPendings += 1;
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
    const roomsList = roomId
      ? (() => {
          const r = hub.getIceRoom(roomId);
          return r ? [r] : [];
        })()
      : hub.listIceRoomStates();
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
      iceRoomCount: topo.rooms,
      switchCounters: topo.switchCounters,
      natPolicy,
      relayNodes: relayPool.listNodes(),
    });
  }

  if (pathname === "/api/metrics" && req.method === "GET") {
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
    const body = await readJson(req);
    const { username, password } = body ?? {};
    if (typeof username !== "string" || typeof password !== "string") {
      return json(res, 400, { ok: false, error: "缺少用户名或密码" });
    }
    const r = store.createAccount(username.trim(), password);
    if (!r.ok) return json(res, 400, { ok: false, error: r.error });
    store.audit("account.register", r.account.username);
    return json(res, 200, { ok: true, username: r.account.username });
  }

  if (pathname === "/api/login" && req.method === "POST") {
    if (!enforceRateLimit(req, res, "login")) return;
    const body = await readJson(req);
    const { username, password } = body ?? {};
    if (typeof username !== "string" || typeof password !== "string") {
      return json(res, 400, { ok: false, error: "缺少用户名或密码" });
    }
    const r = auth.login(username.trim(), password);
    if (!r.ok) return json(res, 401, { ok: false, error: r.error });
    store.audit("account.login", username.trim());
    return json(res, 200, { ok: true, token: r.token, username: username.trim() });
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
    const port = typeof body.port === "number" ? body.port : 9;
    const host = typeof body.broadcast === "string" ? body.broadcast : "255.255.255.255";
    await sendMagicPacket(mac, port, host);
    store.recordWol(device.id);
    store.audit("device.wol", username, { deviceId: device.id, detail: mac });
    return json(res, 200, { ok: true, mac, port, host });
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
    const port =
      typeof body.port === "number" && Number.isInteger(body.port) && body.port >= 1 && body.port <= 65535 ? body.port : 9;
    const broadcast = typeof body.broadcast === "string" && body.broadcast ? body.broadcast : "255.255.255.255";
    try {
      await sendMagicPacket(mac, port, broadcast);
    } catch {
      // Queued: local UDP errors must not fail the request.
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
        defaultQuality: body.defaultQuality,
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
    const started = process.hrtime.bigint();
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    const MAX = 2 * 1024 * 1024;
    for await (const c of req) {
      const b = c as Buffer;
      receivedBytes += b.length;
      if (receivedBytes <= MAX) chunks.push(b);
    }
    const elapsedNs = Number(process.hrtime.bigint() - started);
    const elapsedMs = elapsedNs / 1e6;
    const countedBytes = Math.min(receivedBytes, MAX);
    const mbps = elapsedMs > 0 ? (countedBytes * 8) / (elapsedMs / 1000) / 1e6 : 0;
    json(res, 200, {
      ok: true,
      receivedBytes: countedBytes,
      elapsedMs: Math.round(elapsedMs * 1000) / 1000,
      mbps: Math.round(mbps * 100) / 100,
    });
    return;
  }

  // Declarative codec policy (v4: mirrors UU streamer-config.json 3-tuple rules)
  if (pathname === "/api/v1/codec-policy" && req.method === "GET") {
    return json(res, 200, { ok: true, policy: loadDefaultCodecPolicy() });
  }

  if (pathname === "/api/v1/codec-policy/evaluate" && req.method === "POST") {
    const body = (await readJson(req)) ?? {};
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
    const pushed = hub.sendAgentUpdate(dev.id, {
      type: "agent.update.apply",
      targetVersion: String(body.targetVersion ?? ""),
      downloadUrl: String(body.downloadUrl ?? ""),
      sha256: String(body.sha256 ?? ""),
      sizeBytes: Number(body.sizeBytes ?? 0),
      rollbackOnFailure: body.rollbackOnFailure !== false,
    });
    if (!pushed) return json(res, 409, { ok: false, error: "设备不在线" });
    store.audit("agent.update.apply", username, { deviceId: dev.id, detail: String(body.targetVersion ?? "") });
    return json(res, 202, { ok: true, message: "远程更新指令已下发" });
  }

  if (pathname === "/api/relay/nodes" && req.method === "GET") {
    relayPool.setLoad("self-hosted-primary", rooms.countRooms());
    return json(res, 200, { ok: true, nodes: hub.listRelayNodes() });
  }

  // ------------------------- v8 Zero-Trust REST -------------------------
  if (pathname === "/api/v1/security/totp/setup" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const account = typeof body.account === "string" && body.account ? body.account : username;
    const enrolled = hub.zeroTrust.totp.enroll(username, { account });
    hub.zeroTrust.auditEvent("security.totp.setup", username, { ip: clientIp(req, TRUSTED_PROXIES), result: "enrolled" });
    store.audit("security.totp.setup", username);
    hub.mirrorAudit("security.totp.setup", username);
    return json(res, 200, {
      ok: true,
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
    const code = typeof body.code === "string" ? body.code : typeof body.totp === "string" ? body.totp : "";
    const ok = hub.zeroTrust.totp.verify(username, code);
    hub.zeroTrust.auditEvent("security.totp.verify", username, { ip: clientIp(req, TRUSTED_PROXIES), result: ok ? "ok" : "fail" });
    if (!ok) return json(res, 401, { ok: false, error: "验证码错误" });
    return json(res, 200, { ok: true, verified: true });
  }

  if (pathname === "/api/v1/security/audit/export" && req.method === "GET") {
    const username = requireAuth(req, res);
    if (!username) return;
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
    return json(res, 200, { ok: true, valid: verdict.ok, ...verdict });
  }

  if (pathname === "/api/v1/security/cidr") {
    const username = requireAuth(req, res);
    if (!username) return;
    if (req.method === "GET") {
      return json(res, 200, {
        ok: true,
        allowlist: hub.zeroTrust.cidr.getAllowlist(),
        denylist: hub.zeroTrust.cidr.getDenylist(),
        trustedProxies: hub.zeroTrust.cidr.getTrustedProxies(),
      });
    }
    if (req.method === "POST") {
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
      revoked = hub.zeroTrust.sessions.revokeAllForUser(username);
    } else if (sessionId) {
      revoked = hub.zeroTrust.sessions.revokeSession(sessionId) ? 1 : 0;
    } else if (token) {
      revoked = hub.zeroTrust.sessions.revoke(token) ? 1 : 0;
    }
    hub.zeroTrust.auditEvent("sessions.revoke", username, { result: revoked > 0 ? "ok" : "noop", detail: `count=${revoked}` });
    store.audit("sessions.revoke", username, { detail: `count=${revoked}` });
    return json(res, 200, { ok: true, revoked });
  }

  // ------------------------- v8 Guest Assist REST -------------------------
  const assistInfoMatch = /^\/api\/v1\/assist\/info\/([^/]+)$/.exec(pathname);
  if (assistInfoMatch && req.method === "GET") {
    const deviceId = decodeURIComponent(assistInfoMatch[1]);
    const username = bearer(req) ? requireAuth(req, res) : null;
    if (req.headers.authorization && !username) return;
    const dev = store.getDeviceById(deviceId);
    if (!dev) return json(res, 404, { ok: false, error: "设备不存在" });
    if (username && dev.ownerId !== username && !hub.shares.getEffectiveAccess(deviceId, username, dev.ownerId).allowed) {
      return json(res, 403, { ok: false, error: "无权访问该设备" });
    }
    let identity = hub.guestAssist.getIdentity(deviceId);
    if (!identity) {
      identity = hub.guestAssist.registerIdentity({ deviceId, hostName: dev.name, platform: dev.os });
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
      temporaryPin: identity.temporaryPin,
      customPinSet: Boolean(identity.customPinHash),
      online: hub.isAgentOnline(deviceId),
    });
  }

  if (pathname === "/api/v1/assist/refresh" && req.method === "POST") {
    const username = requireAuth(req, res);
    if (!username) return;
    const body = (await readJson(req)) ?? {};
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
    const dev = store.getDeviceById(deviceId);
    if (!dev || dev.ownerId !== username) return json(res, 404, { ok: false, error: "设备不存在" });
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
    const dev = store.getDeviceById(deviceId);
    if (!dev || dev.ownerId !== username) return json(res, 404, { ok: false, error: "设备不存在" });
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
    const dev = store.getDeviceById(deviceId);
    if (!dev || dev.ownerId !== username) return json(res, 404, { ok: false, error: "设备不存在" });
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
    const body = (await readJson(req)) ?? {};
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
    const targetDeviceId = typeof body.deviceId === "string" ? body.deviceId : "";
    if (!resolvedId && guestId && targetDeviceId) {
      const found = hub.guestAssist.listPendingByDevice(targetDeviceId).find((p) => p.guestId === guestId);
      if (found) resolvedId = found.requestId;
    }
    if (!resolvedId) return json(res, 404, { ok: false, error: "请求不存在" });
    const pending = hub.guestAssist.getPending(resolvedId);
    if (!pending) return json(res, 404, { ok: false, error: "请求不存在" });
    const dev = store.getDeviceById(pending.deviceId);
    if (!dev || (dev.ownerId !== username && !hub.shares.getEffectiveAccess(pending.deviceId, username, dev.ownerId).allowed)) {
      return json(res, 403, { ok: false, error: "无权确认该协助请求" });
    }
    if (!approved) {
      const rejected = hub.guestAssist.rejectPending(resolvedId, typeof body.reason === "string" ? body.reason : undefined);
      hub.zeroTrust.auditEvent("assist.confirm", username, { deviceId: pending.deviceId, result: "rejected" });
      store.audit("assist.confirm", username, { deviceId: pending.deviceId, detail: `request=${resolvedId} approved=false` });
      return json(res, 200, { ok: true, approved: false, message: rejected.message, pending: hub.guestAssist.getPending(resolvedId) });
    }
    const accepted = hub.guestAssist.acceptPending(resolvedId, mode ? { mode } : {});
    if (!accepted.ok) return json(res, 409, { ok: false, error: accepted.message });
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
    const dev = store.getDeviceById(ticket.deviceId);
    if (!dev || (dev.ownerId !== username && !hub.shares.getEffectiveAccess(ticket.deviceId, username, dev.ownerId).allowed)) {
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
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : undefined;
    const roomId = typeof body.roomId === "string" ? body.roomId : undefined;
    if (deviceId) {
      const dev = store.getDeviceById(deviceId);
      if (!dev || (dev.ownerId !== username && !hub.shares.getEffectiveAccess(deviceId, username, dev.ownerId).allowed)) {
        return json(res, 403, { ok: false, error: "无权取消该设备协助" });
      }
    }
    const cancelled = hub.guestAssist.cancelRemoteAssist({ roomId, deviceId, reason: typeof body.reason === "string" ? body.reason : undefined });
    hub.zeroTrust.auditEvent("assist.cancel", username, { deviceId, detail: `revoked=${cancelled.revokedTickets}` });
    store.audit("assist.cancel", username, { deviceId, detail: `room=${roomId ?? "-"} revoked=${cancelled.revokedTickets}` });
    return json(res, 200, { ok: true, ...cancelled });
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
      const tiles = deviceIds.length > 0 ? hub.fleetWall.getWallTilesForDevices(deviceIds, wall?.focusDeviceId ?? null) : hub.fleetWall.getWallTiles(username);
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
        const got = hub.fleetWall.getJob(jobId);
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
  const username = auth.resolve(bearer(req));
  if (!username) {
    json(res, 401, { ok: false, error: "未登录或 token 已过期" });
    return null;
  }
  return username;
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  let rel = pathname === "/" ? "/index.html" : pathname;
  rel = normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const filePath = join(WEB_ROOT, rel);
  if (!filePath.startsWith(WEB_ROOT) || !existsSync(filePath)) {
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
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>YoYoRemote 远程协助</title><style>body{font-family:system-ui,sans-serif;margin:2rem;line-height:1.6;color:#111}code{background:#f3f4f6;padding:.15em .4em;border-radius:4px}button{padding:.5em 1.2em;border-radius:6px;border:1px solid #111;background:#111;color:#fff;cursor:pointer}input{padding:.5em;border-radius:6px;border:1px solid #ccc}</style></head>
<body><h1>YoYoRemote 远程协助</h1>
<p>无账号快速协助：输入被控端显示的 9 位设备验证码${invite ? "（邀请链接已自动填入）" : ""}即可连接，协助期间由被控端确认授权。</p>
<form id="join" method="get" action="/"><label>设备验证码 <input name="d" value="${escapeHtml(code)}" placeholder="123-456-789" autocomplete="off"></label> <label>PIN <input name="pin" type="password" placeholder="（如需）" autocomplete="off"></label> <button type="submit">开始协助</button></form>
<script>document.getElementById('join').addEventListener('submit',function(e){e.preventDefault();var d=new FormData(e.target).get('d');location.href='/?assist=' + encodeURIComponent(d||'');});</script>
</body></html>`;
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

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

server.listen(Number(PORT), HOST, () => {
  console.log(`[yoyoremote] server listening on http://${HOST}:${PORT}`);
  console.log(`[yoyoremote] web UI:  http://localhost:${PORT}/`);
  console.log(`[yoyoremote] agent:   ws://${HOST}:${PORT}/ws/agent`);
  console.log(`[yoyoremote] controller: ws://${HOST}:${PORT}/ws/controller`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\n[yoyoremote] shutting down…");
  store.saveNow();
  void Promise.allSettled([closeStun(), closeTurn()]).finally(() => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
