/**
 * YoYoRemote v9 — Cross-platform native desktop tray client tests.
 *
 * Live loopback HTTP tests proving: token auth enforcement, DNS-rebinding
 * Host rejection, all 8 `host.tray.action` transitions, 9-digit assist code
 * copy/refresh, HTML console rendering, OsTrayAdapter bridge specs, and
 * clean shutdown.
 *
 * Run via: node --test test/v9-desktop-tray.test.ts
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TrayDaemon,
  OsTrayAdapter,
  generateTrayToken,
  generateAssistCode,
  formatDeviceCode,
  parseTrayCliArgs,
  type TrayExecutor,
} from "../packages/desktop/src/tray-daemon.ts";
import { renderTrayHtml, formatAssistCode } from "../packages/desktop/src/tray-ui.ts";
import {
  isHostTrayActionMsg,
  isHostServiceStatusMsg,
  isHostPermissionsReportMsg,
} from "../packages/protocol/src/v9-types.ts";

interface HttpResult {
  status: number;
  body: string;
  json: unknown;
  headers: Record<string, string | string[] | undefined>;
}

function rawRequest(opts: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method || "GET",
        path: opts.path || "/",
        headers: opts.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = body ? JSON.parse(body) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, body, json, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function jsonOf(result: HttpResult): Record<string, unknown> {
  return result.json as Record<string, unknown>;
}

const liveDaemons: TrayDaemon[] = [];
afterEach(async () => {
  while (liveDaemons.length) {
    const daemon = liveDaemons.pop();
    if (daemon) await daemon.stop().catch(() => undefined);
  }
});

function makeDaemon(extra: ConstructorParameters<typeof TrayDaemon>[0] = {}): TrayDaemon {
  const codes = ["111222333", "444555666", "777888999", "123456789"];
  let idx = 0;
  const executor: TrayExecutor = async () => ({ stdout: "", stderr: "", code: 0 });
  const daemon = new TrayDaemon({
    deviceId: "dev-tray-1",
    deviceName: "Studio Rig",
    port: 0,
    assistCode: "111222333",
    codeGenerator: () => codes[idx++ % codes.length] ?? "999888777",
    executor,
    platform: "linux",
    sessions: [
      { sessionId: "sess-1", guestName: "Alice", roomId: "room-1", mode: "control", activePath: "p2p_direct" },
      { sessionId: "sess-2", guestName: "Bob", roomId: "room-2", mode: "view", activePath: "ws_relay" },
    ],
    ...extra,
  });
  liveDaemons.push(daemon);
  return daemon;
}

async function authHeaders(daemon: TrayDaemon): Promise<Record<string, string>> {
  return { "X-YoYo-Tray-Token": daemon.token };
}

async function postAction(
  daemon: TrayDaemon,
  action: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  return rawRequest({
    port: daemon.port,
    method: "POST",
    path: "/api/tray/action",
    headers: { "Content-Type": "application/json", ...(await authHeaders(daemon)), ...headers },
    body: JSON.stringify({ action, ...extra }),
  });
}

// ---------------------------------------------------------------------------
// Token generation & assist code helpers
// ---------------------------------------------------------------------------

test("generateTrayToken returns distinct 64-char hex CSPRNG tokens", () => {
  const a = generateTrayToken();
  const b = generateTrayToken();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.match(b, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});

test("generateAssistCode returns a 9-digit code; formatting uses XXX-XXX-XXX", () => {
  const code = generateAssistCode();
  assert.match(code, /^[0-9]{9}$/);
  assert.equal(formatDeviceCode("123456789"), "123-456-789");
  assert.equal(formatAssistCode("123456789"), "123-456-789");
  assert.equal(formatDeviceCode("12-34"), "1234");
});

test("TrayDaemon rejects a non-loopback bind host", () => {
  assert.throws(() => new TrayDaemon({ host: "0.0.0.0" }), /loopback-only/);
});

test("parseTrayCliArgs handles --port/--device-id/--device-name/--no-open", () => {
  const parsed = parseTrayCliArgs(["--port", "4317", "--device-id=dev-x", "--device-name", "Rig", "--no-open"]);
  assert.equal(parsed.port, 4317);
  assert.equal(parsed.deviceId, "dev-x");
  assert.equal(parsed.deviceName, "Rig");
  assert.equal(parsed.noOpen, true);
  assert.equal(parsed.help, false);
  assert.throws(() => parseTrayCliArgs(["--bogus"]), /unknown flag/);
  assert.throws(() => parseTrayCliArgs(["--port", "99999"]), /invalid --port/);
});

// ---------------------------------------------------------------------------
// Live HTTP: auth, Host check, status, assist code, HTML
// ---------------------------------------------------------------------------

test("loopback server starts, GET / serves the console without a token", async () => {
  const daemon = makeDaemon();
  const { port, url } = await daemon.start();
  assert.ok(port > 0);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const res = await rawRequest({ port, path: "/" });
  assert.equal(res.status, 200);
  assert.match(String(res.headers["content-type"]), /text\/html/);
  assert.match(res.body, /YoYoRemote/);
  assert.match(res.body, /Studio Rig/);
  assert.match(res.body, /111-222-333/);
  assert.match(res.body, /Allow Remote Control/);
  assert.match(res.body, /Active Sessions/);
  assert.match(res.body, /Disconnect/);
  assert.match(res.body, /Lock Screen/);
  assert.match(res.body, /Service Status/);
  assert.match(res.body, /Permissions/);
  assert.match(res.body, /data-action="copy_assist_code"/);
  assert.match(res.body, /data-action="toggle_remote"/);
  assert.match(res.body, /data-action="quit"/);
});

test("GET /api/tray/status requires the token and returns protocol-valid host messages", async () => {
  const daemon = makeDaemon();
  await daemon.start();

  const noToken = await rawRequest({ port: daemon.port, path: "/api/tray/status" });
  assert.equal(noToken.status, 401);

  const wrong = await rawRequest({
    port: daemon.port,
    path: "/api/tray/status",
    headers: { "X-YoYo-Tray-Token": "deadbeef".repeat(8) },
  });
  assert.equal(wrong.status, 401);

  const ok = await rawRequest({
    port: daemon.port,
    path: "/api/tray/status",
    headers: await authHeaders(daemon),
  });
  assert.equal(ok.status, 200);
  const body = jsonOf(ok);
  assert.equal(body.deviceId, "dev-tray-1");
  assert.equal(body.deviceName, "Studio Rig");
  assert.equal(body.assistCode, "111222333");
  assert.equal(body.assistCodeFormatted, "111-222-333");
  assert.equal(body.allowRemote, true);
  assert.equal((body.sessions as unknown[]).length, 2);
  assert.equal(isHostServiceStatusMsg(body.service), true);
  assert.equal(isHostPermissionsReportMsg(body.permissionsReport), true);
  const tray = body.tray as Record<string, unknown>;
  assert.equal(tray.backend, "StatusNotifierItem");
  assert.equal(tray.activationAction, "show_main");
});

test("DNS-rebinding Host headers are rejected with 403 on every route", async () => {
  const daemon = makeDaemon();
  await daemon.start();
  const headers = await authHeaders(daemon);

  for (const path of ["/", "/api/tray/status", "/api/tray/assist-code"]) {
    const res = await rawRequest({ port: daemon.port, path, headers: { ...headers, Host: "evil.example.com" } });
    assert.equal(res.status, 403, `expected 403 for Host on ${path}, got ${res.status}`);
    assert.equal(jsonOf(res).error, "forbidden_host");
  }

  const rebinding = await rawRequest({
    port: daemon.port,
    method: "POST",
    path: "/api/tray/action",
    headers: { ...headers, "Content-Type": "application/json", Host: "attacker.local:80" },
    body: JSON.stringify({ action: "quit" }),
  });
  assert.equal(rebinding.status, 403);

  // localhost is also rejected: only the literal loopback IP is allowed.
  const localhost = await rawRequest({ port: daemon.port, path: "/api/tray/status", headers: { ...headers, Host: "localhost" } });
  assert.equal(localhost.status, 403);

  // Correct loopback Host with explicit port still works.
  const ok = await rawRequest({
    port: daemon.port,
    path: "/api/tray/status",
    headers: { ...headers, Host: `127.0.0.1:${daemon.port}` },
  });
  assert.equal(ok.status, 200);
});

test("POST /api/tray/action without token is 401; unknown action is 400", async () => {
  const daemon = makeDaemon();
  await daemon.start();

  const noToken = await rawRequest({
    port: daemon.port,
    method: "POST",
    path: "/api/tray/action",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "show_main" }),
  });
  assert.equal(noToken.status, 401);

  const bad = await postAction(daemon, "explode_everything");
  assert.equal(bad.status, 400);
  assert.equal(jsonOf(bad).error, "unknown_action");
  assert.deepEqual(jsonOf(bad).actions, [
    "show_main",
    "toggle_remote",
    "copy_assist_code",
    "lock_screen",
    "disconnect_all",
    "check_update",
    "restart_service",
    "quit",
  ]);

  const malformed = await rawRequest({
    port: daemon.port,
    method: "POST",
    path: "/api/tray/action",
    headers: { "Content-Type": "application/json", ...(await authHeaders(daemon)) },
    body: "{not json",
  });
  assert.equal(malformed.status, 400);
});

test("GET /api/tray/assist-code requires token and returns the 9-digit code", async () => {
  const daemon = makeDaemon();
  await daemon.start();

  const denied = await rawRequest({ port: daemon.port, path: "/api/tray/assist-code" });
  assert.equal(denied.status, 401);

  const ok = await rawRequest({ port: daemon.port, path: "/api/tray/assist-code", headers: await authHeaders(daemon) });
  assert.equal(ok.status, 200);
  const body = jsonOf(ok);
  assert.equal(body.assistCode, "111222333");
  assert.equal(body.assistCodeFormatted, "111-222-333");
  assert.equal(body.deviceCode, "111222333");
});

// ---------------------------------------------------------------------------
// All 8 host.tray.action transitions
// ---------------------------------------------------------------------------

test("all 8 tray actions transition state and echo protocol-valid messages", async () => {
  const daemon = makeDaemon();
  await daemon.start();
  const seen: string[] = [];

  const exercise = async (action: string, extra: Record<string, unknown> = {}) => {
    const res = await postAction(daemon, action, extra);
    assert.equal(res.status, 200, `${action} -> ${res.status} ${res.body}`);
    const body = jsonOf(res);
    assert.equal(body.ok, true);
    assert.equal(body.action, action);
    assert.equal(isHostTrayActionMsg(body.message), true);
    seen.push(action);
    return body;
  };

  // 1. show_main
  let body = await exercise("show_main");
  assert.equal(body.deviceId, "dev-tray-1");

  // 2. toggle_remote (explicit + implicit flip)
  body = await exercise("toggle_remote", { allowRemote: false });
  assert.equal(body.allowRemote, false);
  assert.equal(daemon.allowRemote, false);
  body = await exercise("toggle_remote");
  assert.equal(body.allowRemote, true);

  // 3. copy_assist_code (no refresh keeps the code)
  body = await exercise("copy_assist_code");
  assert.equal(body.assistCode, "111222333");
  assert.equal(body.assistCodeFormatted, "111-222-333");

  // 4. lock_screen
  body = await exercise("lock_screen");
  assert.equal(body.locked, true);
  assert.equal(daemon.locked, true);

  // 5. disconnect_all (single session, then all)
  body = await exercise("disconnect_all", { sessionId: "sess-1" });
  assert.equal((body.sessions as unknown[]).length, 1);
  assert.equal(daemon.getSessions()[0]?.sessionId, "sess-2");
  body = await exercise("disconnect_all");
  assert.equal((body.sessions as unknown[]).length, 0);

  // 6. check_update
  body = await exercise("check_update");
  assert.equal(body.checkUpdateAvailable, false);
  assert.ok(daemon.updateCheckedAt !== undefined);

  // 7. restart_service
  body = await exercise("restart_service");
  assert.equal(body.serviceStatus, "running");

  assert.deepEqual([...new Set(seen)].sort(), [
    "check_update",
    "copy_assist_code",
    "disconnect_all",
    "lock_screen",
    "restart_service",
    "show_main",
    "toggle_remote",
  ]);
  assert.equal(daemon.actionLog.length, seen.length);
  for (const msg of daemon.actionLog) assert.equal(isHostTrayActionMsg(msg), true);
});

test("quit action responds 200 then shuts the server down cleanly", async () => {
  const daemon = makeDaemon();
  await daemon.start();
  const port = daemon.port;

  const res = await postAction(daemon, "quit");
  assert.equal(res.status, 200);
  assert.equal(jsonOf(res).action, "quit");
  assert.equal(isHostTrayActionMsg(jsonOf(res).message), true);

  // Poll until the listener is gone (quit schedules stop via setImmediate).
  const deadline = Date.now() + 3000;
  let refused = false;
  while (Date.now() < deadline) {
    try {
      await rawRequest({ port, path: "/api/tray/status", headers: await authHeaders(daemon) });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ECONNREFUSED" || code === "ECONNRESET") refused = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(refused, true, "server should refuse connections after quit");
  assert.equal(daemon.isRunning, false);
});

test("assist code refresh rotates the 9-digit code (copy action with refresh)", async () => {
  const daemon = makeDaemon();
  await daemon.start();

  const res = await postAction(daemon, "copy_assist_code", { refresh: true });
  assert.equal(res.status, 200);
  const body = jsonOf(res);
  assert.match(String(body.assistCode), /^[0-9]{9}$/);
  assert.notEqual(body.assistCode, "111222333");
  assert.equal(String(body.assistCodeFormatted), formatDeviceCode(String(body.assistCode)));

  const check = await rawRequest({ port: daemon.port, path: "/api/tray/assist-code", headers: await authHeaders(daemon) });
  assert.equal(jsonOf(check).assistCode, body.assistCode);
});

test("unknown routes are 404 and status reflects toggled state", async () => {
  const daemon = makeDaemon();
  await daemon.start();

  const missing = await rawRequest({ port: daemon.port, path: "/nope", headers: await authHeaders(daemon) });
  assert.equal(missing.status, 404);

  await postAction(daemon, "toggle_remote", { allowRemote: false });
  const status = await rawRequest({ port: daemon.port, path: "/api/tray/status", headers: await authHeaders(daemon) });
  assert.equal(jsonOf(status).allowRemote, false);

  const html = await rawRequest({ port: daemon.port, path: "/" });
  assert.match(html.body, /Allow Remote Control/);
  assert.match(html.body, /data-action="disconnect_all"/);
  assert.match(html.body, /data-action="restart_service"/);
  assert.match(html.body, /Alice/);
  assert.match(html.body, /Bob/);
});

// ---------------------------------------------------------------------------
// HTML rendering units
// ---------------------------------------------------------------------------

test("renderTrayHtml escapes user data and renders every console section", () => {
  const html = renderTrayHtml({
    csrfToken: "tok123",
    status: {
      deviceId: "dev-1",
      deviceName: `<script>alert(1)</script>`,
      platform: "linux",
      version: "9.0.0",
      assistCode: "999888777",
      assistCodeFormatted: "999-888-777",
      allowRemote: false,
      locked: true,
      serviceStatus: "running",
      serviceManager: "systemd",
      sessions: [{ sessionId: "s1", guestName: "Eve <b>", mode: "view" }],
      permissions: [
        { name: "Input Device", status: "denied", detail: "Run: usermod -aG input $USER" },
        { name: "Screen Recording", status: "granted" },
      ],
    },
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /999-888-777/);
  assert.match(html, /Eve &lt;b&gt;/);
  assert.match(html, /denied/);
  assert.match(html, /usermod/);
  assert.match(html, /X-YoYo-Tray-Token/);
});

test("renderTrayHtml shows an empty-sessions state", () => {
  const html = renderTrayHtml({
    csrfToken: "tok",
    status: {
      deviceId: "d",
      deviceName: "Host",
      platform: "darwin",
      version: "9.0.0",
      assistCode: "123456789",
      assistCodeFormatted: "123-456-789",
      allowRemote: true,
      locked: false,
      serviceStatus: "stopped",
      sessions: [],
      permissions: [],
    },
  });
  assert.match(html, /No active sessions/);
  assert.match(html, /No permission data/);
});

// ---------------------------------------------------------------------------
// OsTrayAdapter
// ---------------------------------------------------------------------------

test("OsTrayAdapter describes per-OS backends and bridge specs deterministically", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const executor: TrayExecutor = async (command, args) => {
    calls.push({ command, args });
    return { stdout: "", stderr: "", code: 0 };
  };

  const linux = new OsTrayAdapter({ platform: "linux", executor });
  assert.equal(linux.backend, "StatusNotifierItem");
  const linuxSpec = linux.bridgeSpec("show_main");
  assert.equal(linuxSpec.command, "notify-send");
  const notified = await linux.notify("YoYoRemote", "Alice connected");
  assert.equal(notified.command, "notify-send");
  assert.deepEqual(notified.args, ["YoYoRemote", "Alice connected"]);

  const mac = new OsTrayAdapter({ platform: "darwin", executor });
  assert.equal(mac.backend, "NSStatusItem");
  assert.equal(mac.bridgeSpec("quit").command, "osascript");
  await mac.notify("YoYoRemote", "Locked");
  assert.equal(calls[calls.length - 1]?.command, "osascript");

  const win = new OsTrayAdapter({ platform: "win32", executor });
  assert.equal(win.backend, "Shell_NotifyIcon");
  const winSpec = win.bridgeSpec("lock_screen");
  assert.equal(winSpec.command, "powershell.exe");
  assert.match(winSpec.args.join(" "), /Shell_NotifyIcon|NotifyIcon/);
  const dispatched = await win.dispatch("check_update");
  assert.equal(dispatched.command, "powershell.exe");
  assert.equal(dispatched.code, 0);
});

test("OsTrayAdapter menu mirrors the 8 tray actions plus status/separators", () => {
  const adapter = new OsTrayAdapter({ platform: "linux", executor: async () => ({ stdout: "", stderr: "", code: 0 }) });
  const menu = adapter.describeTray({
    deviceId: "d",
    deviceName: "Rig",
    platform: "linux",
    version: "9.0.0",
    assistCode: "123456789",
    assistCodeFormatted: "123-456-789",
    allowRemote: true,
    locked: false,
    serviceStatus: "running",
    sessions: [{ sessionId: "s1", guestName: "Alice" }],
    permissions: [],
  });
  const ids = menu.menu.map((m) => m.id);
  for (const action of ["show_main", "toggle_remote", "copy_assist_code", "lock_screen", "disconnect_all", "check_update", "restart_service", "quit"]) {
    assert.ok(ids.includes(action as never), `menu missing ${action}`);
  }
  assert.equal(menu.activationAction, "show_main");
  assert.match(menu.tooltip, /Rig/);
});

// ---------------------------------------------------------------------------
// CLI entry point (real subprocess)
// ---------------------------------------------------------------------------

test("CLI --help exits 0 and lists the tray flags", async () => {
  const result = await runCli(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /yoyo-tray/);
  assert.match(result.stdout, /--port/);
  assert.match(result.stdout, /--no-open/);
});

test("CLI launches the daemon, prints the loopback URL, and serves the console", async () => {
  const child = spawn(process.execPath, ["packages/desktop/src/index.ts", "--no-open", "--device-name", "CLI Rig"], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for CLI banner; got: ${buffer}`)), 10000);
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const match = buffer.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early with code ${code}: ${buffer}`));
      });
    });
    const port = Number(new URL(url).port);
    const res = await rawRequest({ port, path: "/" });
    assert.equal(res.status, 200);
    assert.match(res.body, /CLI Rig/);
    assert.match(res.body, /Guest Assist Code/);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve(undefined);
      });
    });
  }
});

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["packages/desktop/src/index.ts", ...args], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("scaffold temp dir lifecycle (isolated, cleaned up)", () => {
  const dir = mkdtempSync(join(tmpdir(), "yoyo-tray-"));
  try {
    assert.ok(dir.includes("yoyo-tray-"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
