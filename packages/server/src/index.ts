/**
 * YoYoRemote server entry: HTTP (static web UI + REST) + WebSocket hub.
 *
 *   YOYO_DATA_DIR=./.data PORT=8787 node packages/server/src/index.ts
 */
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.ts";
import { Auth } from "./auth.ts";
import { SessionManager } from "./sessions.ts";
import { Hub } from "./hub.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(__dirname, "..", "..", "..", "apps", "controller");

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "0.0.0.0";

const store = new Store();
const auth = new Auth(store);
const sessions = new SessionManager();

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const pathname = url.pathname;

  // ---- CORS for the local web UI (same-origin by default, but be nice) ----
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // ------------------------------- REST API -------------------------------
  if (pathname.startsWith("/api/")) {
    handleApi(req, res, pathname).catch((err) => {
      console.error("[api] error:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "服务器内部错误" }));
      }
    });
    return;
  }

  // ------------------------------ static UI ------------------------------
  if (req.method === "GET" || req.method === "HEAD") {
    serveStatic(req, res, pathname);
    return;
  }

  res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Method Not Allowed");
});

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  if (pathname === "/api/health") {
    return json(res, 200, { ok: true, service: "yoyoremote", version: "0.1.0" });
  }

  if (pathname === "/api/register" && req.method === "POST") {
    const body = await readJson(req);
    const { username, password } = body ?? {};
    if (typeof username !== "string" || typeof password !== "string") {
      return json(res, 400, { ok: false, error: "缺少用户名或密码" });
    }
    const r = store.createAccount(username.trim(), password);
    if (!r.ok) return json(res, 400, { ok: false, error: r.error });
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
    return json(res, 200, { ok: true, token: r.token, username: username.trim() });
  }

  if (pathname === "/api/devices" && req.method === "GET") {
    const token = bearer(req);
    const username = auth.resolve(token);
    if (!username) return json(res, 401, { ok: false, error: "未登录或 token 已过期" });
    const devices = store.listDevices(username).map((d) => ({
      id: d.id,
      name: d.name,
      os: d.os,
      online: d.online,
      lastSeen: d.lastSeen,
      pairingCode: d.pairingCode,
    }));
    return json(res, 200, { ok: true, devices });
  }

  return json(res, 404, { ok: false, error: "Not Found" });
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  let rel = pathname === "/" ? "/index.html" : pathname;
  rel = normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const filePath = join(WEB_ROOT, rel);
  if (!filePath.startsWith(WEB_ROOT) || !existsSync(filePath)) {
    // SPA fallback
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

// ---- wire everything ------------------------------------------------------

const hub = new Hub(server, store, auth, sessions);
void hub; // hub attaches its own upgrade handler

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