/**
 * YoYoRemote — HTTP body size limits, pre-read rate limiting, and speed-probe
 * stream-hardening unit + black-box HTTP integration tests.
 *
 * Run: TMPDIR=/tmp node --test test/http-body-limits.test.ts
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import {
  AUTH_JSON_MAX_BYTES,
  PayloadTooLargeError,
  SPEED_PROBE_MAX_BYTES,
  parseContentLength,
  parsePositiveIntEnv,
  readJson,
} from "../packages/server/src/http-body.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "packages/server/src/index.ts");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = netServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ServerHandle {
  child: ChildProcess;
  port: number;
  base: string;
  dataDir: string;
  logs: () => string;
  stop: () => Promise<void>;
}

async function startServer(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-http-limits-"));
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: "/tmp",
    HOST: "127.0.0.1",
    PORT: String(port),
    YOYO_DATA_DIR: dataDir,
    YOYO_STUN_PORT: "0",
    YOYO_TURN_PORT: "0",
    YOYO_REGION: "local",
    YOYO_METRICS_TOKEN: "metrics-token-for-tests",
    ...extraEnv,
  };
  const child = spawn(process.execPath, [ENTRY], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let logBuf = "";
  child.stdout?.on("data", (d) => (logBuf += d.toString()));
  child.stderr?.on("data", (d) => (logBuf += d.toString()));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        return {
          child,
          port,
          base,
          dataDir,
          logs: () => logBuf,
          stop: async () => {
            if (child.exitCode === null) child.kill("SIGTERM");
            await Promise.race([new Promise((r2) => child.once("exit", r2)), sleep(8_000)]);
            if (child.exitCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {}
            }
            try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
          },
        };
      }
    } catch { /* retry until healthy */ }
    await sleep(150);
  }
  try {
    child.kill("SIGKILL");
  } catch {}
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  throw new Error(`server not healthy\n${logBuf.slice(-2500)}`);
}

interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  body: any;
  bytesWritten: number;
}

/**
 * Send a raw HTTP POST with explicit Content-Length (fast-reject tests).
 * Tolerates EPIPE/ECONNRESET on the write side when the server closes early
 * with HTTP 413 + Connection: close.
 */
function postWithContentLength(
  port: number,
  path: string,
  payload: Buffer,
  extraHeaders: Record<string, string> = {},
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(payload.length),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString("utf8");
          let body: any = null;
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body, bytesWritten: payload.length });
        });
      },
    );
    req.on("error", (err) => {
      // Expected write-side reset after server sends 413 + Connection: close.
      if (settled) return;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPIPE" || code === "ECONNRESET") return;
      settled = true;
      reject(err);
    });
    req.end(payload);
  });
}

/**
 * Stream a chunked POST (no Content-Length) until either `totalChunks` have
 * been sent or the server responds and closes the connection early.
 */
function postChunkedStream(
  port: number,
  path: string,
  opts: { chunkSize: number; maxChunks: number; intervalMs?: number; contentType?: string; headers?: Record<string, string> },
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let bytesWritten = 0;
    let chunksSent = 0;
    let timer: NodeJS.Timeout | null = null;
    const chunk = Buffer.alloc(opts.chunkSize, 0x61); // 'a'

    const stopTimer = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": opts.contentType ?? "application/json",
          "Transfer-Encoding": "chunked",
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        stopTimer();
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString("utf8");
          let body: any = null;
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body, bytesWritten });
        });
      },
    );

    req.on("error", (err) => {
      stopTimer();
      if (settled) return;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPIPE" || code === "ECONNRESET") return;
      settled = true;
      reject(err);
    });

    const writeNext = () => {
      if (settled || req.destroyed || req.writableEnded) {
        stopTimer();
        return;
      }
      if (chunksSent >= opts.maxChunks) {
        stopTimer();
        req.end();
        return;
      }
      chunksSent++;
      bytesWritten += chunk.length;
      try {
        req.write(chunk);
      } catch {
        stopTimer();
      }
    };

    writeNext();
    timer = setInterval(writeNext, opts.intervalMs ?? 5);
  });
}

// ===========================================================================
// 1. Unit tests for packages/server/src/http-body.ts
// ===========================================================================
describe("http-body unit tests", () => {
  test("parseContentLength parses valid integers and rejects invalid/conflicting headers", () => {
    assert.equal(parseContentLength("0"), 0);
    assert.equal(parseContentLength(" 1024 "), 1024);
    assert.equal(parseContentLength(["512", "512"]), 512);
    assert.equal(parseContentLength(undefined), null);
    assert.equal(parseContentLength(""), null);
    assert.equal(parseContentLength("-5"), null);
    assert.equal(parseContentLength("12.34"), null);
    assert.equal(parseContentLength("100bytes"), null);
    assert.equal(parseContentLength(["100", "200"]), null);
  });

  test("parsePositiveIntEnv falls back safely on invalid values", () => {
    assert.equal(parsePositiveIntEnv("4096", 1024), 4096);
    assert.equal(parsePositiveIntEnv(undefined, 1024), 1024);
    assert.equal(parsePositiveIntEnv("0", 1024), 1024);
    assert.equal(parsePositiveIntEnv("-10", 1024), 1024);
    assert.equal(parsePositiveIntEnv("abc", 1024), 1024);
  });

  test("readJson fast-rejects on Content-Length > maxBytes without consuming stream", async () => {
    let readCalled = false;
    const stream = new Readable({
      read() {
        readCalled = true;
        this.push('{"ok":true}');
        this.push(null);
      },
    }) as unknown as http.IncomingMessage;
    stream.headers = { "content-length": "9999" };

    await assert.rejects(
      () => readJson(stream, 128),
      (err: unknown) => err instanceof PayloadTooLargeError && err.maxBytes === 128 && err.receivedBytes === 9999,
    );
    assert.equal(readCalled, false, "stream should not be read when Content-Length fast-rejects");
  });

  test("readJson falls through on invalid/missing Content-Length and aborts stream when exceeding maxBytes", async () => {
    const stream = Readable.from([
      Buffer.alloc(40, 0x61),
      Buffer.alloc(40, 0x62),
      Buffer.alloc(40, 0x63),
    ]) as unknown as http.IncomingMessage;
    stream.headers = { "content-length": "not-a-number" };

    await assert.rejects(
      () => readJson(stream, 64),
      (err: unknown) => err instanceof PayloadTooLargeError && err.maxBytes === 64,
    );
    assert.equal(stream.destroyed, true, "stream should be destroyed after overflow");
  });

  test("readJson accepts exact maxBytes boundary and returns null for empty or invalid JSON", async () => {
    const exactPayload = JSON.stringify({ a: "12345" });
    const exactStream = Readable.from([Buffer.from(exactPayload)]) as unknown as http.IncomingMessage;
    exactStream.headers = { "content-length": String(Buffer.byteLength(exactPayload)) };
    const parsed = await readJson(exactStream, Buffer.byteLength(exactPayload));
    assert.deepEqual(parsed, { a: "12345" });

    const emptyStream = Readable.from([]) as unknown as http.IncomingMessage;
    emptyStream.headers = {};
    assert.equal(await readJson(emptyStream, 64), null);

    const badJsonStream = Readable.from([Buffer.from("{bad-json")]) as unknown as http.IncomingMessage;
    badJsonStream.headers = {};
    assert.equal(await readJson(badJsonStream, 64), null);
  });
});

// ===========================================================================
// 2. HTTP integration tests — JSON body limits (Content-Length & chunked)
// ===========================================================================
describe("HTTP JSON body limits", () => {
  test("oversized Content-Length on auth/public routes returns 413 with Connection: close", async () => {
    const s = await startServer();
    try {
      const oversizedAuth = Buffer.from(JSON.stringify({ pad: "x".repeat(AUTH_JSON_MAX_BYTES + 1024) }));
      const publicRoutes = [
        "/api/register",
        "/api/login",
        "/api/v1/quick-assist/connect",
        "/api/v1/codec-policy/evaluate",
        "/api/v1/assist/join",
      ];
      for (const route of publicRoutes) {
        const res = await postWithContentLength(s.port, route, oversizedAuth);
        assert.equal(res.status, 413, `${route} expected 413, got ${res.status}: ${res.text}`);
        assert.equal(res.headers.connection, "close", `${route} expected Connection: close`);
        assert.deepEqual(res.body, { ok: false, error: "请求体过大" });
      }
    } finally {
      await s.stop();
    }
  });

  test("YOYO_MAX_JSON_BYTES configures default JSON route cap and rejects oversized Content-Length with 413", async () => {
    const s = await startServer({ YOYO_MAX_JSON_BYTES: "2048" });
    try {
      // Register & login with small payload (well under AUTH_JSON_MAX_BYTES)
      const reg = await fetch(`${s.base}/api/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "limit_user", password: "CorrectHorseBattery42" }),
      });
      assert.equal(reg.status, 200);
      const loginRes = await fetch(`${s.base}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "limit_user", password: "CorrectHorseBattery42" }),
      });
      assert.equal(loginRes.status, 200);
      const { token } = (await loginRes.json()) as { token: string };

      // Hit an authenticated JSON route using DEFAULT_JSON_MAX_BYTES with >2048 bytes
      const bigBody = Buffer.from(JSON.stringify({ allowlist: [], pad: "y".repeat(3000) }));
      const res = await postWithContentLength(s.port, "/api/v1/security/cidr", bigBody, {
        Authorization: `Bearer ${token}`,
      });
      assert.equal(res.status, 413, `expected 413, got ${res.status}: ${res.text}`);
      assert.equal(res.headers.connection, "close");
      assert.deepEqual(res.body, { ok: false, error: "请求体过大" });
    } finally {
      await s.stop();
    }
  });

  test("chunked stream without Content-Length exceeding cap returns 413, aborts stream early, and keeps server healthy", async () => {
    const s = await startServer();
    try {
      // Send 16 KiB chunks up to 200 chunks (3.2 MiB) to a 64 KiB capped route.
      // Server must reject after >64 KiB and tear down the stream well before 3.2 MiB.
      const res = await postChunkedStream(s.port, "/api/v1/codec-policy/evaluate", {
        chunkSize: 16 * 1024,
        maxChunks: 200,
        intervalMs: 10,
      });
      assert.equal(res.status, 413, `expected 413, got ${res.status}: ${res.text}`);
      assert.equal(res.headers.connection, "close");
      assert.deepEqual(res.body, { ok: false, error: "请求体过大" });
      assert.ok(
        res.bytesWritten < 512 * 1024,
        `expected early stream teardown well below 512 KiB, but wrote ${res.bytesWritten} bytes`,
      );

      // Server must remain responsive after aborting the oversized stream.
      const health = await fetch(`${s.base}/api/health`);
      assert.equal(health.status, 200);
    } finally {
      await s.stop();
    }
  });
});

// ===========================================================================
// 3. Pre-read rate limiting on public JSON routes
// ===========================================================================
describe("Pre-read rate limiting on public routes", () => {
  test("POST /api/v1/codec-policy/evaluate enforces rate limit before readJson (returns 429 even for oversized body)", async () => {
    const s = await startServer({ YOYO_RATE_LIMIT_MAX: "3", YOYO_RATE_LIMIT_WINDOW_MS: "60000" });
    try {
      for (let i = 0; i < 3; i++) {
        const r = await fetch(`${s.base}/api/v1/codec-policy/evaluate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: "controller", platform: "linux" }),
        });
        assert.equal(r.status, 200, `attempt ${i + 1} expected 200`);
      }

      // 4th request has an oversized body (> 64 KiB); because rate limit runs BEFORE
      // readJson, the server must return 429 with Retry-After rather than 413.
      const oversized = Buffer.from(JSON.stringify({ pad: "z".repeat(AUTH_JSON_MAX_BYTES + 2048) }));
      const blocked = await postWithContentLength(s.port, "/api/v1/codec-policy/evaluate", oversized);
      assert.equal(blocked.status, 429, `expected 429 before body read, got ${blocked.status}: ${blocked.text}`);
      assert.ok(blocked.headers["retry-after"], "429 should include Retry-After header");
    } finally {
      await s.stop();
    }
  });

  test("POST /api/v1/quick-assist/connect enforces rate limit and codeLimitCheck before readJson", async () => {
    const s = await startServer({ YOYO_RATE_LIMIT_MAX: "2", YOYO_RATE_LIMIT_WINDOW_MS: "60000" });
    try {
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`${s.base}/api/v1/quick-assist/connect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: "123456789" }),
        });
        assert.equal(r.status, 404);
      }

      // 3rd request with oversized body must hit 429 (enforceRateLimit) before readJson (413).
      const oversized = Buffer.from(JSON.stringify({ code: "123456789", pad: "z".repeat(AUTH_JSON_MAX_BYTES + 2048) }));
      const blocked = await postWithContentLength(s.port, "/api/v1/quick-assist/connect", oversized);
      assert.equal(blocked.status, 429, `expected 429 before body read, got ${blocked.status}: ${blocked.text}`);
      assert.ok(blocked.headers["retry-after"], "429 should include Retry-After header");
    } finally {
      await s.stop();
    }
  });

  test("POST /api/v1/quick-assist/connect enforces codeAttemptLimiter before readJson when rate limit is high", async () => {
    const s = await startServer({ YOYO_RATE_LIMIT_MAX: "100", YOYO_RATE_LIMIT_WINDOW_MS: "60000" });
    try {
      // Exhaust per-IP codeAttemptLimiter (default 10 attempts)
      let hit429 = false;
      for (let i = 0; i < 15 && !hit429; i++) {
        const code = String(100000000 + i * 111111).padStart(9, "0");
        const r = await fetch(`${s.base}/api/v1/quick-assist/connect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code }),
        });
        if (r.status === 429) hit429 = true;
      }
      assert.equal(hit429, true, "expected codeAttemptLimiter to trigger 429");

      // Once codeAttemptLimiter is active, an oversized body must still return 429 before readJson.
      const oversized = Buffer.from(JSON.stringify({ code: "999999999", pad: "z".repeat(AUTH_JSON_MAX_BYTES + 2048) }));
      const blocked = await postWithContentLength(s.port, "/api/v1/quick-assist/connect", oversized);
      assert.equal(blocked.status, 429, `expected 429 from codeLimitCheck before body read, got ${blocked.status}`);
    } finally {
      await s.stop();
    }
  });
});

// ===========================================================================
// 4. POST /api/v1/network/speed hardening
// ===========================================================================
describe("POST /api/v1/network/speed limits and streaming", () => {
  test("legitimate 64 KiB speed probe succeeds with identical payload shape", async () => {
    const s = await startServer();
    try {
      const payload = new Uint8Array(64 * 1024);
      const r = await fetch(`${s.base}/api/v1/network/speed`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: payload,
      });
      assert.equal(r.status, 200);
      const data = (await r.json()) as { ok: boolean; receivedBytes: number; elapsedMs: number; mbps: number };
      assert.equal(data.ok, true);
      assert.equal(data.receivedBytes, 65536);
      assert.equal(typeof data.elapsedMs, "number");
      assert.equal(typeof data.mbps, "number");
    } finally {
      await s.stop();
    }
  });

  test("speed probe > 2 MiB Content-Length fast-rejects with 413 and Connection: close", async () => {
    const s = await startServer();
    try {
      const oversized = Buffer.alloc(SPEED_PROBE_MAX_BYTES + 1024, 0x42);
      const res = await postWithContentLength(s.port, "/api/v1/network/speed", oversized, {
        "Content-Type": "application/octet-stream",
      });
      assert.equal(res.status, 413, `expected 413, got ${res.status}: ${res.text}`);
      assert.equal(res.headers.connection, "close");
      assert.deepEqual(res.body, { ok: false, error: "请求体过大" });
    } finally {
      await s.stop();
    }
  });

  test("chunked speed probe > 2 MiB aborts with 413 and Connection: close without draining unbounded stream", async () => {
    const s = await startServer();
    try {
      // Stream 256 KiB chunks up to 64 chunks (16 MiB total); must abort just past 2 MiB.
      const res = await postChunkedStream(s.port, "/api/v1/network/speed", {
        chunkSize: 256 * 1024,
        maxChunks: 64,
        intervalMs: 10,
        contentType: "application/octet-stream",
      });
      assert.equal(res.status, 413, `expected 413, got ${res.status}: ${res.text}`);
      assert.equal(res.headers.connection, "close");
      assert.deepEqual(res.body, { ok: false, error: "请求体过大" });
      assert.ok(
        res.bytesWritten < 6 * 1024 * 1024,
        `expected stream abort shortly after 2 MiB, wrote ${res.bytesWritten} bytes`,
      );
    } finally {
      await s.stop();
    }
  });

  test("speed probe enforces concurrency cap and releases slots in finally", async () => {
    const s = await startServer({
      YOYO_MAX_CONCURRENT_SPEED_PROBES: "2",
      YOYO_RATE_LIMIT_MAX: "100",
    });
    try {
      // Start 2 slow in-flight chunked speed probes that hold slots open until released.
      const openSlowProbe = () => {
        let resolveResp!: (status: number) => void;
        const done = new Promise<number>((resolve) => {
          resolveResp = resolve;
        });
        const req = http.request(
          {
            host: "127.0.0.1",
            port: s.port,
            path: "/api/v1/network/speed",
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              "Transfer-Encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveResp(res.statusCode ?? 0));
          },
        );
        req.on("error", () => resolveResp(0));
        // Flush headers + first small chunk so the server enters the handler loop.
        req.write(Buffer.alloc(1024, 0x31));
        return {
          finish: () => {
            req.end();
            return done;
          },
        };
      };

      const p1 = openSlowProbe();
      const p2 = openSlowProbe();
      // Give the server a moment to enter both speed probe loops.
      await sleep(150);

      // 3rd concurrent probe must be rejected with 429 due to MAX_CONCURRENT_SPEED_PROBES=2.
      const third = await fetch(`${s.base}/api/v1/network/speed`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(1024),
      });
      assert.equal(third.status, 429, `expected 429 on 3rd concurrent probe, got ${third.status}`);
      assert.ok(third.headers.get("retry-after"), "concurrency 429 should include Retry-After");

      // Finish both in-flight probes and confirm they succeeded.
      assert.equal(await p1.finish(), 200);
      assert.equal(await p2.finish(), 200);

      // Slots must be released in finally: a new 64 KiB probe now succeeds.
      const after = await fetch(`${s.base}/api/v1/network/speed`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(64 * 1024),
      });
      assert.equal(after.status, 200);
      const data = (await after.json()) as { ok: boolean; receivedBytes: number };
      assert.equal(data.ok, true);
      assert.equal(data.receivedBytes, 65536);
    } finally {
      await s.stop();
    }
  });

  test("speed probe enforces per-IP rate limit", async () => {
    const s = await startServer({ YOYO_RATE_LIMIT_MAX: "2", YOYO_RATE_LIMIT_WINDOW_MS: "60000" });
    try {
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`${s.base}/api/v1/network/speed`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: new Uint8Array(1024),
        });
        assert.equal(r.status, 200);
      }
      const blocked = await fetch(`${s.base}/api/v1/network/speed`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(1024),
      });
      assert.equal(blocked.status, 429);
      assert.ok(blocked.headers.get("retry-after"));
    } finally {
      await s.stop();
    }
  });
});
