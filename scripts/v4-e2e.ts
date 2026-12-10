/**
 * YoYoRemote v4 Ultimate End-to-End Integration Suite.
 *
 * Boots REAL v0.4.0 server (with strict YOYO_RATE_LIMIT_MAX=5) + REAL agent and verifies:
 *   1. Server health v0.4.0
 *   2. Declarative codec-policy REST API (/api/v1/codec-policy + /api/v1/codec-policy/evaluate)
 *   3. Persistent detachable PTY mux (uuyc-mux parity) surviving full room disconnect & reattach with 64KiB scrollback replay
 *   4. Agent capabilities.report exposes persistent_pty_mux + declarative_codec_policy + policyDecision
 *   5. Graded disconnectCode on room.ended + automatic disconnectLock enforcement & audit trail
 *   6. Sliding-window RateLimiter returns HTTP 429 + Retry-After on login flood & exports Prometheus counter
 *
 * Run: node scripts/v4-e2e.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "@yoyoremote/protocol";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 9080 + Math.floor(Math.random() * 60);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-v4-data-"));
const USER = "v4tester";
const PASS = "v4-secret-pass";

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}${extra !== undefined ? ` — ${extra}` : ""}`);
  }
}

const procs: ReturnType<typeof spawn>[] = [];
function bootServer() {
  const p = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      YOYO_DATA_DIR: DATA_DIR,
      YOYO_RATE_LIMIT_MAX: "4",
      YOYO_RATE_LIMIT_WINDOW_MS: "60000",
      YOYO_RATE_LIMIT_BLOCK_MS: "5000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  procs.push(p);
  return p;
}

function bootAgent() {
  const p = spawn(
    process.execPath,
    [
      join(ROOT, "packages/agent/src/index.ts"),
      "--server", `ws://127.0.0.1:${PORT}`,
      "--user", USER,
      "--pass", PASS,
      "--name", "V4-Ultimate-Host",
      "--capture", "synthetic",
      "--codec", "tile",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  procs.push(p);
  return p;
}

async function waitServer() {
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(150);
  }
  throw new Error("server failed to start");
}

function connectWs(): Promise<{
  ws: WebSocket;
  msgs: Record<string, unknown>[];
  waitMsg: (pred: (m: Record<string, unknown>) => boolean, ms?: number) => Promise<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/controller`);
    const msgs: Record<string, unknown>[] = [];
    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        try { msgs.push(JSON.parse(data.toString())); } catch {}
      }
    });
    const waitMsg = async (pred: (m: Record<string, unknown>) => boolean, ms = 10000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = msgs.find(pred);
        if (hit) return hit;
        await sleep(50);
      }
      throw new Error("timeout waiting for control message");
    };
    ws.on("open", () => resolve({ ws, msgs, waitMsg }));
    ws.on("error", reject);
  });
}

async function main() {
  console.log(`== YoYoRemote v4 Ultimate Full-Stack E2E (port ${PORT}) ==`);

  try {
    bootServer();
    const health = await waitServer();
    check("server health v0.4+", health.ok === true && /^0\.[4-9]\./.test(String(health.version)));

    // 1. Declarative codec policy REST endpoints
    const polGet = await fetch(`${BASE}/api/v1/codec-policy`).then((r) => r.json());
    check(
      "REST GET /api/v1/codec-policy returns declarative ruleset",
      polGet.ok === true && polGet.policy?.version === 1 && Array.isArray(polGet.policy?.disable_h265_codec),
    );

    const evalLegacy = await fetch(`${BASE}/api/v1/codec-policy/evaluate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "controller", platform: "windows", gpuName: "NVIDIA GeForce GTX 980", driverYear: 2023 }),
    }).then((r) => r.json());
    check(
      "POST /api/v1/codec-policy/evaluate disables H.265 & forces SW decode on legacy GTX 980 (2023 driver)",
      evalLegacy.ok === true && evalLegacy.decision?.disableH265 === true && evalLegacy.decision?.forceSoftwareDecoder === true,
    );

    const evalHeadless = await fetch(`${BASE}/api/v1/codec-policy/evaluate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "controlled", platform: "linux", headless: true, hasHwH264: false }),
    }).then((r) => r.json());
    check(
      "POST /api/v1/codec-policy/evaluate selects SIMD tile codec for headless host",
      evalHeadless.ok === true && evalHeadless.decision?.preferredCodec === "tile",
    );

    // Register & login
    await fetch(`${BASE}/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    });
    const loginRes = await fetch(`${BASE}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }).then((r) => r.json());
    const token = loginRes.token as string;
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // Boot agent & wait until online
    bootAgent();
    let deviceId = "";
    for (let i = 0; i < 40; i++) {
      const d = await fetch(`${BASE}/api/v1/device/list`, { headers: authHeaders }).then((r) => r.json());
      const item = (d.devices ?? []).find((x: { name: string; online: boolean }) => x.name === "V4-Ultimate-Host" && x.online);
      if (item) {
        deviceId = item.id;
        break;
      }
      await sleep(150);
    }
    check("v4 agent registered & online", Boolean(deviceId));

    // Enable disconnectLock on device preferences
    const prefRes = await fetch(`${BASE}/api/v1/device/${deviceId}/preferences`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ disconnectLock: true }),
    }).then((r) => r.json());
    check("device preference disconnectLock enabled", prefRes.ok === true && prefRes.preferences?.disconnectLock === true);

    // 2. Controller 1 joins room 1, checks capabilities + spawns persistent PTY
    const ctrl1 = await connectWs();
    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "login", token }));
    await ctrl1.waitMsg((m) => m.type === "auth.ok");
    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" }));
    const joined1 = await ctrl1.waitMsg((m) => m.type === "room.joined");
    const room1 = (joined1.room as { roomId: string }).roomId;

    const caps = await ctrl1.waitMsg((m) => m.type === "capabilities.report");
    const ab = (caps.abilities ?? {}) as Record<string, boolean>;
    check(
      "capabilities.report advertises persistent_pty_mux, declarative_codec_policy & policyDecision",
      ab.persistent_pty_mux === true && ab.declarative_codec_policy === true && typeof caps.policyDecision === "object" && caps.policyDecision !== null,
    );

    // Open PTY in room 1, run a delayed command, then detach & end room 1
    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pty.open", roomId: room1, name: "ops-shell", cols: 80, rows: 24 }));
    const opened1 = await ctrl1.waitMsg((m) => m.type === "pty.opened");
    const ptyId = String(opened1.ptyId);
    check("pty.open creates named persistent session", Boolean(ptyId) && opened1.name === "ops-shell");

    const bgCmd = Buffer.from("sleep 0.25 && echo PERSIST_V4_SCROLLBACK_OK\n").toString("base64");
    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pty.data", roomId: room1, ptyId, data: bgCmd }));
    await sleep(50);

    // End room 1 -> should emit graded disconnectCode + trigger disconnectLock + detach PTY (NOT kill it!)
    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.end", roomId: room1 }));
    const ended1 = await ctrl1.waitMsg((m) => m.type === "room.ended" && m.roomId === room1);
    check(
      "room.ended carries canonical graded disconnectCode",
      ended1.disconnectCode === "ended_by_controller",
      ended1.disconnectCode,
    );
    ctrl1.ws.close();

    // Wait for background command to finish while detached!
    await sleep(450);

    // Verify disconnectLock audit entry was recorded
    const audit = await fetch(`${BASE}/api/v1/audit/logs`, { headers: authHeaders }).then((r) => r.json());
    check(
      "disconnectLock triggered & recorded in /api/v1/audit/logs",
      audit.ok === true && (audit.items ?? []).some((e: { kind: string }) => e.kind === "device.disconnect_lock"),
    );

    // 3. Controller 2 joins brand-new room 2, lists detached PTYs & reattaches with scrollback replay!
    const ctrl2 = await connectWs();
    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "login", token }));
    await ctrl2.waitMsg((m) => m.type === "auth.ok");
    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" }));
    const joined2 = await ctrl2.waitMsg((m) => m.type === "room.joined");
    const room2 = (joined2.room as { roomId: string }).roomId;

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pty.list", roomId: room2 }));
    const sessionsMsg = await ctrl2.waitMsg((m) => m.type === "pty.sessions");
    const sessions = (sessionsMsg.sessions ?? []) as Array<{ ptyId: string; detached: boolean; alive: boolean }>;
    const foundDetached = sessions.find((s) => s.ptyId === ptyId);
    check(
      "pty.list finds surviving detached shell from previous room",
      Boolean(foundDetached) && foundDetached!.detached === true && foundDetached!.alive === true,
    );

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pty.attach", roomId: room2, ptyId }));
    const reattached = await ctrl2.waitMsg((m) => m.type === "pty.opened" && m.ptyId === ptyId && m.reattached === true);
    check("pty.attach reattaches existing PTY to new room", reattached.reattached === true);

    const replayMsg = await ctrl2.waitMsg(
      (m) => m.type === "pty.data" && m.ptyId === ptyId && Buffer.from(String(m.data ?? ""), "base64").toString("utf8").includes("PERSIST_V4_SCROLLBACK_OK"),
      5000,
    );
    check("scrollback ring buffer replayed background output captured while detached", Boolean(replayMsg));

    // Live command after reattach
    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pty.data", roomId: room2, ptyId, data: Buffer.from("echo LIVE_AFTER_REATTACH_V4\n").toString("base64") }));
    const liveMsg = await ctrl2.waitMsg(
      (m) => m.type === "pty.data" && m.ptyId === ptyId && Buffer.from(String(m.data ?? ""), "base64").toString("utf8").includes("LIVE_AFTER_REATTACH_V4"),
      5000,
    );
    check("reattached PTY continues streaming live stdout", Boolean(liveMsg));

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pty.close", roomId: room2, ptyId }));
    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.end", roomId: room2 }));
    ctrl2.ws.close();

    // 4. Sliding-window rate limiter enforces HTTP 429 + Retry-After + Prometheus metric
    let got429 = false;
    let hasRetryAfter = false;
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${BASE}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: USER, password: "wrong-password" }),
      });
      if (r.status === 429) {
        got429 = true;
        hasRetryAfter = Boolean(r.headers.get("retry-after"));
        break;
      }
    }
    check("sliding-window RateLimiter returns HTTP 429 + Retry-After on login brute-force", got429 && hasRetryAfter);

    const prom = await fetch(`${BASE}/api/metrics?format=prometheus`).then((r) => r.text());
    check(
      "Prometheus /api/metrics exports yoyoremote_ratelimit_rejected_total >= 1",
      /yoyoremote_ratelimit_rejected_total [1-9]\d*/.test(prom),
    );
  } finally {
    for (const p of procs) {
      try { p.kill("SIGTERM"); } catch {}
    }
    try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  }

  if (failures > 0) {
    console.error(`\n${failures} V4 E2E CHECK(S) FAILED ❌`);
    process.exit(1);
  }
  console.log("\nALL V4 E2E CHECKS PASSED ✅");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  for (const p of procs) {
    try { p.kill("SIGTERM"); } catch {}
  }
  try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
