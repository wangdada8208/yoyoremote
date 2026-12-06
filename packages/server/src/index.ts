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

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(__dirname, "..", "..", "..", "apps", "controller");

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "0.0.0.0";
const STARTED_AT = Date.now();

const store = new Store();
const auth = new Auth(store);
const rooms = new RoomManager();

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const pathname = url.pathname;

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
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

const hub = new Hub(server, store, auth, rooms);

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
      version: "0.2.0",
      persistent: store.persistent,
      uptimeMs: Date.now() - STARTED_AT,
    });
  }

  if (pathname === "/api/metrics" && req.method === "GET") {
    const m = hub.getMetrics();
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
      ];
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(lines.join("\n") + "\n");
      return;
    }
    return json(res, 200, { ok: true, ...m });
  }

  if (pathname === "/api/register" && req.method === "POST") {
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
