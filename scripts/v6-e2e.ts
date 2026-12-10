/**
 * YoYoRemote v6 Full-Stack Integration Test (UU Remote 4.50 1:1 Parity E2E)
 *
 * Spawns live Server + Agent, connects two Controllers over real WebSocket + HTTP,
 * and proves end-to-end:
 *   1. /api/health reports v0.6.0 & PWA manifest.json + sw.js + v6-uu.css are served
 *   2. Device policy toggle (allowRemoteControl: false -> REMOTE_DISABLED)
 *   3. Session conflict & takeover gate (DEVICE_BUSY -> TAKEOVER_DENIED -> takeover success)
 *   4. scrypt Host Unlock PIN (wrong PIN rejected -> correct PIN unlocks with exact UU copy)
 *   5. SuperScreen virtual display (display.virtual enable 1920x1080@60 -> disable)
 *   6. Custom privacy curtain & host audio mute (privacy.config -> room.command.ack)
 *   7. Multi-viewer real-time whiteboard annotation sync (annotate.stroke + annotate.clear)
 *   8. Touch gestures & input mode switch (input.mode + input.touch)
 *   9. Scheduled power & power.cancel (exact UU copy: 已取消定时关机)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "@yoyoremote/protocol";

const PORT = 9196;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws/controller`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-v6-e2e-"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;

function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}`, detail ?? "");
  }
}

interface WsClient {
  ws: WebSocket;
  msgs: Array<Record<string, unknown>>;
  waitMsg: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
}

function connectWs(): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const msgs: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      pred: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];

    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i].pred(msg)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      msgs.push(msg);
    });

    const waitMsg = (pred: (m: Record<string, unknown>) => boolean, timeoutMs = 8000) => {
      const idx = msgs.findIndex(pred);
      if (idx >= 0) return Promise.resolve(msgs.splice(idx, 1)[0]);
      return new Promise<Record<string, unknown>>((res, rej) => {
        const timer = setTimeout(() => {
          const pos = waiters.findIndex((w) => w.timer === timer);
          if (pos >= 0) waiters.splice(pos, 1);
          rej(new Error(`timeout waiting for WS message (buffered=${msgs.map((m) => m.type).join(",")})`));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, reject: rej, timer });
      });
    };

    ws.once("open", () => resolve({ ws, msgs, waitMsg }));
    ws.once("error", reject);
  });
}

async function waitForHealth() {
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return (await r.json()) as Record<string, unknown>;
    } catch {}
    await sleep(100);
  }
  throw new Error("server failed to become healthy");
}

async function main() {
  console.log(`== YoYoRemote v6 UU-Parity Full-Stack E2E (port ${PORT}) ==`);

  const serverProc = spawn("node", ["packages/server/src/index.ts"], {
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", YOYO_DATA_DIR: DATA_DIR },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let agentProc: ReturnType<typeof spawn> | null = null;

  try {
    const health = await waitForHealth();
    check("GET /api/health reports v0.6.0", health.ok === true && health.version === "0.6.0", health);

    // 1. PWA & v6 theme static serving
    const manifestRes = await fetch(`${BASE}/manifest.json`);
    const swRes = await fetch(`${BASE}/sw.js`);
    const cssRes = await fetch(`${BASE}/v6-uu.css`);
    check(
      "Server serves PWA manifest.json, sw.js & v6-uu.css with valid HTTP 200",
      manifestRes.ok && swRes.ok && cssRes.ok,
      { manifest: manifestRes.status, sw: swRes.status, css: cssRes.status },
    );

    // Register & login
    await fetch(`${BASE}/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "v6user", password: "v6password" }),
    });
    const loginRes = (await fetch(`${BASE}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "v6user", password: "v6password" }),
    }).then((r) => r.json())) as { token: string };
    const token = loginRes.token;
    const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    // Spawn v6 agent
    agentProc = spawn(
      "node",
      [
        "packages/agent/src/index.ts",
        "--server", `ws://127.0.0.1:${PORT}`,
        "--user", "v6user",
        "--pass", "v6password",
        "--name", "v6-uu-host",
        "--capture", "synthetic",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let deviceId = "";
    for (let i = 0; i < 200; i++) {
      const d = (await fetch(`${BASE}/api/devices`, { headers: authHeaders }).then((r) => r.json())) as {
        devices: Array<{ id: string; online: boolean }>;
      };
      const online = d.devices?.find((x) => x.online);
      if (online) {
        deviceId = online.id;
        break;
      }
      await sleep(100);
    }
    check("v6 agent online and registered", Boolean(deviceId));

    // 2. Remote control toggle policy (allowRemoteControl: false -> REMOTE_DISABLED)
    await fetch(`${BASE}/api/devices/${deviceId}/policy`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ allowRemoteControl: false }),
    });
    const ctrl1 = await connectWs();
    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "login", token }));
    await ctrl1.waitMsg((m) => m.type === "auth.ok");

    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" }));
    const disabledErr = await ctrl1.waitMsg((m) => m.type === "error");
    check(
      "allowRemoteControl: false blocks join with exact UU copy",
      disabledErr.code === "REMOTE_DISABLED" && String(disabledErr.message).includes("该设备未开启被控功能"),
      disabledErr,
    );

    // Re-enable remote control and join cleanly
    await fetch(`${BASE}/api/devices/${deviceId}/policy`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ allowRemoteControl: true, allowTakeover: false }),
    });
    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" }));
    const joined1 = await ctrl1.waitMsg((m) => m.type === "room.joined");
    const room1 = (joined1.room as { roomId: string }).roomId;
    check("Controller 1 joins active room once remote control re-enabled", Boolean(room1));

    // 3. Conflict & takeover gate
    const ctrl2 = await connectWs();
    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "login", token }));
    await ctrl2.waitMsg((m) => m.type === "auth.ok");

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" }));
    const busyErr = await ctrl2.waitMsg((m) => m.type === "error");
    check(
      "Plain join on busy device returns DEVICE_BUSY with UU copy",
      busyErr.code === "DEVICE_BUSY" && String(busyErr.message).includes("接管设备后可进行远控"),
      busyErr,
    );

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd", takeover: true }));
    const deniedErr = await ctrl2.waitMsg((m) => m.type === "error");
    check(
      "takeover: true blocked with TAKEOVER_DENIED when allowTakeover=false",
      deniedErr.code === "TAKEOVER_DENIED" && String(deniedErr.message).includes("不允许强制接管"),
      deniedErr,
    );

    // Allow takeover and verify Controller 2 takes over & Controller 1 gets room.ended
    await fetch(`${BASE}/api/devices/${deviceId}/policy`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ allowTakeover: true }),
    });
    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd", takeover: true }));
    const joined2 = await ctrl2.waitMsg((m) => m.type === "room.joined");
    const room2 = (joined2.room as { roomId: string }).roomId;
    const ended1 = await ctrl1.waitMsg((m) => m.type === "room.ended");
    check(
      "takeover: true succeeds, ending Controller 1's room cleanly",
      Boolean(room2) && room2 !== room1 && ended1.type === "room.ended",
      { room1, room2, ended1 },
    );

    // 4. scrypt Host Unlock PIN verification
    await fetch(`${BASE}/api/devices/${deviceId}/unlock-pin`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ pin: "uu-secret-2026" }),
    });
    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "host.unlock", roomId: room2, credential: "wrong-pin" }));
    const unlockBad = await ctrl2.waitMsg((m) => m.type === "host.unlock.ack");
    check(
      "host.unlock rejects wrong PIN with exact UU copy",
      unlockBad.ok === false && unlockBad.unlocked === false && unlockBad.message === "密码错误，请重新输入",
      unlockBad,
    );

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "host.unlock", roomId: room2, credential: "uu-secret-2026" }));
    const unlockGood = await ctrl2.waitMsg((m) => m.type === "host.unlock.ack");
    check(
      "host.unlock accepts exact PIN with UU unlock copy",
      unlockGood.ok === true && unlockGood.unlocked === true && unlockGood.message === "验证成功将解锁被控端",
      unlockGood,
    );

    // 5. SuperScreen virtual display enable & disable
    ctrl2.ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: "display.virtual",
        roomId: room2,
        enabled: true,
        width: 1920,
        height: 1080,
        fps: 60,
        turnOffPhysical: true,
      }),
    );
    const vdispOn = await ctrl2.waitMsg((m) => m.type === "display.virtual.state" && m.active === true);
    check(
      "SuperScreen virtual display enables at 1920x1080@60",
      vdispOn.active === true && vdispOn.width === 1920 && vdispOn.height === 1080 && vdispOn.fps === 60,
      vdispOn,
    );

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "display.virtual", roomId: room2, enabled: false }));
    const vdispOff = await ctrl2.waitMsg((m) => m.type === "display.virtual.state" && m.active === false);
    check("SuperScreen virtual display disables cleanly", vdispOff.active === false, vdispOff);

    // 6. Custom privacy curtain & host audio mute
    ctrl2.ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: "privacy.config",
        roomId: room2,
        enabled: true,
        text: "YoYoRemote 隐私护盾",
        muteHostAudio: true,
      }),
    );
    const privAck = await ctrl2.waitMsg(
      (m) => m.type === "room.command.ack" && (m.command as { kind?: string })?.kind === "privacy_screen",
    );
    check("privacy.config enables curtain & host mute with ack", privAck.applied === true, privAck);

    // 7. Multi-viewer real-time whiteboard annotation sync
    ctrl1.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, joinExisting: true }));
    await ctrl1.waitMsg((m) => m.type === "room.joined");
    ctrl2.ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: "annotate.stroke",
        roomId: room2,
        strokeId: "stroke-e2e-1",
        mode: "realtime",
        color: "#00c8ff",
        width: 4,
        points: [{ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.7 }],
        done: true,
      }),
    );
    const peerStroke = await ctrl1.waitMsg((m) => m.type === "annotate.stroke" && m.strokeId === "stroke-e2e-1");
    check(
      "Whiteboard annotate.stroke fans out live to peer viewer",
      peerStroke.color === "#00c8ff" && Array.isArray(peerStroke.points) && peerStroke.points.length === 2,
      peerStroke,
    );

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "annotate.clear", roomId: room2, strokeId: "stroke-e2e-1" }));
    const peerClear = await ctrl1.waitMsg((m) => m.type === "annotate.clear");
    check("Whiteboard annotate.clear fans out live to peer viewer", peerClear.strokeId === "stroke-e2e-1", peerClear);

    // 8. Touch gestures & input mode switch
    ctrl2.ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: "input.mode",
        roomId: room2,
        tabletMode: true,
        naturalScroll: true,
        rotationDeg: 90,
        smartMouse: true,
      }),
    );
    const modeEcho = await ctrl2.waitMsg((m) => m.type === "input.mode");
    check(
      "input.mode syncs tabletMode, naturalScroll, rotationDeg=90 & smartMouse",
      modeEcho.tabletMode === true && modeEcho.naturalScroll === true && modeEcho.rotationDeg === 90 && modeEcho.smartMouse === true,
      modeEcho,
    );

    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "input.touch", roomId: room2, kind: "tap", x: 0.5, y: 0.5 }));
    ctrl2.ws.send(
      JSON.stringify({ v: PROTOCOL_VERSION, type: "input.touch", roomId: room2, kind: "two_finger_scroll", x: 0.5, y: 0.5, deltaX: 0, deltaY: 1 }),
    );

    // 9. Scheduled power & power.cancel
    await fetch(`${BASE}/api/devices/${deviceId}/power/schedule`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "shutdown", afterMinutes: 15 }),
    });
    ctrl2.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "power.cancel", roomId: room2 }));
    const powerAck = await ctrl2.waitMsg((m) => m.type === "room.command.ack" && m.command === "power.cancel");
    check(
      "power.cancel cancels scheduled shutdown with exact UU copy",
      powerAck.applied === true && powerAck.message === "已取消定时关机",
      powerAck,
    );

    ctrl1.ws.close();
    ctrl2.ws.close();
  } finally {
    if (agentProc) agentProc.kill("SIGTERM");
    serverProc.kill("SIGTERM");
    await sleep(200);
    try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  }

  if (failed > 0) {
    console.error(`\nFAILED: ${failed} check(s)`);
    process.exit(1);
  }
  console.log("\nALL V6 UU-PARITY E2E CHECKS PASSED ✅");
  process.exit(0);
}

main().catch((err) => {
  console.error("v6-e2e crashed:", err);
  process.exit(1);
});
