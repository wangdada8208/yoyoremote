/**
 * YoYoRemote server entry: HTTP (static web UI + UU-aligned REST v1/v2 + metrics)
 * + WebSocket hub.
 *
 *   YOYO_DATA_DIR=./.data PORT=8787 node packages/server/src/index.ts
 */
import http from "node:http";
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

function enforceRateLimit(req: http.IncomingMessage, res: http.ServerResponse, bucket: string): boolean {
  const r = authLimiter.check(`${bucket}:${clientIp(req)}`);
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

  if (req.method === "GET" || req.method === "HEAD") {
    serveStatic(req, res, pathname);
    return;
  }

  res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Method Not Allowed");
});

const hub = new Hub(server, store, auth, rooms, relayPool);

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
      persistent: store.persistent,
      uptimeMs: Date.now() - STARTED_AT,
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
    const grants = hub.shares.listSharesForUser(username).map((g) => {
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

process.on("SIGINT", () => {
  console.log("\n[yoyoremote] shutting down…");
  store.saveNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
});
process.on("SIGTERM", () => {
  store.saveNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
});
