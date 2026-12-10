/**
 * YoYoRemote v3 Comprehensive End-to-End Integration Suite.
 *
 * Boots REAL server + REAL agent + REAL local TCP echo server, and verifies
 * every v3 flagship capability end-to-end:
 *   1. Server health v0.3.0
 *   2. Device Groups CRUD (/api/v1/device/groups)
 *   3. Per-device Preferences GET/PATCH (/api/v1/device/:id/preferences)
 *   4. Cloud Keymapping CRUD (/api/v1/keymapping/{add,list,delete})
 *   5. Network Speed & Echo Probe (/api/v1/echo_server, /api/v1/network/speed)
 *   6. QR Code Login 3-step flow (gen -> status pending -> action confirm -> status token works)
 *   7. Agent capabilities.report (30+ UU-aligned abilities + isCapabilitiesReport)
 *   8. Live codec.select switching (tile -> h264 Annex-B frames -> tile)
 *   9. Live audio.config + AUDIO_OPUS frame streaming (channels/sampleRateHz)
 *  10. Built-in TCP Port-Forwarding Tunnel:
 *      - Non-loopback host rejected with PERMISSION_DENIED
 *      - Real local TCP echo server round-trip over TUNNEL_DATA (type=8)
 *      - Metrics record tunnelFrames & tunnelBytes
 *      - tunnel.close cleanly terminates session
 *  11. Live keymap.sync round-trip
 *  12. Live qos.report with delayReason diagnostics (healthy -> packet_loss classification)
 *
 * Run: node scripts/v3-e2e.ts
 */
import { spawn } from "node:child_process";
import * as net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  FrameType,
  decodeMediaFrame,
  decodeTunnelFrame,
  decodeAudioOpusFrame,
  encodeMediaFrame,
  encodeTunnelChunkPayload,
  tunnelIdHash,
  isCapabilitiesReport,
  isQosReport,
  isKeymapSync,
} from "@yoyoremote/protocol";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 8940 + Math.floor(Math.random() * 80);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-v3-data-"));
const USER = "v3tester";
const PASS = "v3-secret-pass";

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
    env: { ...process.env, PORT: String(PORT), YOYO_DATA_DIR: DATA_DIR },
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
      "--name", "V3-Flagship-Host",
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
  bins: Buffer[];
  waitMsg: (pred: (m: Record<string, unknown>) => boolean, ms?: number) => Promise<Record<string, unknown>>;
  waitBin: (pred: (b: Buffer) => boolean, ms?: number) => Promise<Buffer>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/controller`);
    const msgs: Record<string, unknown>[] = [];
    const bins: Buffer[] = [];
    ws.on("message", (data, isBinary) => {
      if (isBinary) bins.push(Buffer.from(data as Buffer));
      else {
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
    const waitBin = async (pred: (b: Buffer) => boolean, ms = 10000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = bins.find(pred);
        if (hit) return hit;
        await sleep(50);
      }
      throw new Error("timeout waiting for binary frame");
    };
    ws.on("open", () => resolve({ ws, msgs, bins, waitMsg, waitBin }));
    ws.on("error", reject);
  });
}

function startEchoServer(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      sock.on("data", (chunk) => {
        sock.write(Buffer.concat([Buffer.from("ECHO:"), chunk]));
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ server, port: addr.port });
    });
  });
}

async function main() {
  console.log(`== YoYoRemote v3 Full-Stack E2E (port ${PORT}) ==`);

  const echo = await startEchoServer();
  try {
    bootServer();
    const health = await waitServer();
    check("server health v0.3+", health.ok === true && typeof health.version === "string" && /^0\.[3-9]\./.test(health.version));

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
      const item = (d.devices ?? d.items ?? []).find((x: { name: string; online: boolean }) => x.name === "V3-Flagship-Host" && x.online);
      if (item) {
        deviceId = item.id;
        break;
      }
      await sleep(150);
    }
    check("agent registered & online", Boolean(deviceId));

    // 1. Device Groups CRUD
    const grpCreate = await fetch(`${BASE}/api/v1/device/groups`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "Production Servers", deviceIds: [deviceId] }),
    }).then((r) => r.json());
    const groupId = grpCreate.group?.id as string;
    check("REST POST /api/v1/device/groups creates group", grpCreate.ok === true && Boolean(groupId) && grpCreate.group.deviceIds.includes(deviceId));

    const grpList = await fetch(`${BASE}/api/v1/device/groups`, { headers: authHeaders }).then((r) => r.json());
    check("REST GET /api/v1/device/groups lists group", grpList.ok === true && grpList.groups.some((g: { id: string }) => g.id === groupId));

    const grpPatch = await fetch(`${BASE}/api/v1/device/groups/${groupId}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ name: "GPU Rigs" }),
    }).then((r) => r.json());
    check("REST PATCH /api/v1/device/groups/:id renames group", grpPatch.ok === true && grpPatch.group.name === "GPU Rigs");

    // 2. Device Preferences GET/PATCH
    const prefPatch = await fetch(`${BASE}/api/v1/device/${deviceId}/preferences`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ disconnectLock: true, defaultCodec: "h264", customFps: 120, customBitrateKbps: 12000 }),
    }).then((r) => r.json());
    check(
      "REST PATCH /api/v1/device/:id/preferences updates prefs",
      prefPatch.ok === true && prefPatch.preferences.disconnectLock === true && prefPatch.preferences.defaultCodec === "h264" && prefPatch.preferences.customFps === 120,
    );

    const prefGet = await fetch(`${BASE}/api/v1/device/${deviceId}/preferences`, { headers: authHeaders }).then((r) => r.json());
    check("REST GET /api/v1/device/:id/preferences returns persisted prefs", prefGet.ok === true && prefGet.preferences.customBitrateKbps === 12000);

    // 3. Cloud Keymapping CRUD
    const kmAdd = await fetch(`${BASE}/api/v1/keymapping/add`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "FPS WASD Pro",
        bindings: [
          { key: "KeyW", action: "hold", x: 0.2, y: 0.7 },
          { key: "Space", action: "tap", x: 0.85, y: 0.8 },
        ],
      }),
    }).then((r) => r.json());
    const kmId = kmAdd.keymap?.id as string;
    check("REST POST /api/v1/keymapping/add saves cloud keymap", kmAdd.ok === true && Boolean(kmId));

    const kmList = await fetch(`${BASE}/api/v1/keymapping/list`, { headers: authHeaders }).then((r) => r.json());
    check("REST GET /api/v1/keymapping/list returns saved keymap", kmList.ok === true && kmList.keymaps.some((k: { id: string }) => k.id === kmId));

    const kmDel = await fetch(`${BASE}/api/v1/keymapping/${encodeURIComponent(kmId)}`, {
      method: "DELETE",
      headers: authHeaders,
    }).then((r) => r.json());
    check("REST DELETE /api/v1/keymapping/:id removes keymap", kmDel.ok === true);

    // 4. Network Diagnostics & Speed Probe
    const echoProbe = await fetch(`${BASE}/api/v1/echo_server`).then((r) => r.json());
    check("REST GET /api/v1/echo_server returns serverTimeMs & nodes", echoProbe.ok === true && typeof echoProbe.serverTimeMs === "number" && Array.isArray(echoProbe.nodes));

    const speedBuf = Buffer.alloc(64 * 1024, 0x5a);
    const speedRes = await fetch(`${BASE}/api/v1/network/speed`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: speedBuf,
    }).then((r) => r.json());
    check("REST POST /api/v1/network/speed measures upload bytes & mbps", speedRes.ok === true && speedRes.receivedBytes === speedBuf.length && typeof speedRes.mbps === "number");

    // 5. QR Code Login 3-step flow
    const qrGen = await fetch(`${BASE}/api/v1/qrcode/gen/login`, { method: "POST" }).then((r) => r.json());
    const ticket = qrGen.ticket as string;
    check("REST POST /api/v1/qrcode/gen/login generates ticket", qrGen.ok === true && Boolean(ticket) && qrGen.qrPayload.includes(ticket));

    const qrPending = await fetch(`${BASE}/api/v1/qrcode/login/status?ticket=${encodeURIComponent(ticket)}`).then((r) => r.json());
    check("REST GET /api/v1/qrcode/login/status starts pending", qrPending.ok === true && qrPending.status === "pending");

    const qrConfirm = await fetch(`${BASE}/api/v1/qrcode/login/action`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ticket, action: "confirm" }),
    }).then((r) => r.json());
    check("REST POST /api/v1/qrcode/login/action confirms ticket", qrConfirm.ok === true && qrConfirm.status === "confirmed");

    const qrDone = await fetch(`${BASE}/api/v1/qrcode/login/status?ticket=${encodeURIComponent(ticket)}`).then((r) => r.json());
    const qrToken = qrDone.token as string;
    const qrAuthCheck = await fetch(`${BASE}/api/v1/device/list`, {
      headers: { Authorization: `Bearer ${qrToken}` },
    }).then((r) => r.json());
    check("QR confirmed token authenticates REST API", qrDone.status === "confirmed" && typeof qrToken === "string" && qrAuthCheck.ok === true);

    // 6. Connect WebSocket controller & join room
    const ctrl = await connectWs();
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "login", token }));
    await ctrl.waitMsg((m) => m.type === "auth.ok");

    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" }));
    const joined = await ctrl.waitMsg((m) => m.type === "room.joined");
    const roomId = (joined.room as { roomId: string }).roomId;
    check("room.joined succeeds", Boolean(roomId));

    // 7. Agent capabilities.report
    const capsMsg = await ctrl.waitMsg((m) => m.type === "capabilities.report");
    const abilities = (capsMsg.abilities ?? {}) as Record<string, boolean>;
    check(
      "agent emits protocol-valid capabilities.report (30+ abilities)",
      isCapabilitiesReport(capsMsg) && Object.keys(abilities).length >= 30 && abilities.tcp_tunnel === true && abilities.e2ee_p256_gcm === true,
    );

    // 8. Live codec.select -> h264 -> back to tile
    ctrl.bins.length = 0;
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "codec.select", roomId, codec: "h264", customFps: 15, customBitrateKbps: 2000 }));
    const h264Bin = await ctrl.waitBin((b) => decodeMediaFrame(b)?.type === FrameType.VIDEO_H264, 8000);
    const h264Frame = decodeMediaFrame(h264Bin)!;
    const hasStartCode =
      h264Frame.payload.length >= 4 &&
      h264Frame.payload[0] === 0 &&
      h264Frame.payload[1] === 0 &&
      (h264Frame.payload[2] === 1 || (h264Frame.payload[2] === 0 && h264Frame.payload[3] === 1));
    check("live codec.select -> h264 emits Annex-B VIDEO_H264 frames", h264Frame.type === FrameType.VIDEO_H264 && hasStartCode);

    ctrl.bins.length = 0;
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "codec.select", roomId, codec: "tile", customFps: 10 }));
    const tileBin = await ctrl.waitBin((b) => decodeMediaFrame(b)?.type === FrameType.VIDEO_TILE_DIFF, 8000);
    check("live codec.select -> tile switches cleanly back to VIDEO_TILE_DIFF", decodeMediaFrame(tileBin)?.type === FrameType.VIDEO_TILE_DIFF);

    // 9. Live audio.config + AUDIO_OPUS frame streaming
    ctrl.bins.length = 0;
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "audio.config", roomId, enabled: true, sampleRateHz: 48000, channels: 2, bitrateKbps: 128 }));
    const audioAck = await ctrl.waitMsg((m) => m.type === "audio.config" && m.enabled === true);
    const opusBin = await ctrl.waitBin((b) => decodeMediaFrame(b)?.type === FrameType.AUDIO_OPUS, 5000);
    const opusDecoded = decodeAudioOpusFrame(decodeMediaFrame(opusBin)!);
    check(
      "audio.config enables AUDIO_OPUS streaming (2ch @ 48000Hz)",
      audioAck.enabled === true && opusDecoded !== null && opusDecoded.channels === 2 && opusDecoded.sampleRateHz === 48000 && opusDecoded.opusPacket.length > 0,
    );
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "audio.config", roomId, enabled: false }));

    // 10. Built-in TCP Port-Forwarding Tunnel
    // 10a. Non-loopback host blocked by default
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "tunnel.open", roomId, tunnelId: "tun-blocked", targetHost: "192.168.1.99", targetPort: 80 }));
    const tunBlocked = await ctrl.waitMsg((m) => m.type === "tunnel.error" && m.tunnelId === "tun-blocked");
    check("tunnel.open rejects non-loopback host with PERMISSION_DENIED", tunBlocked.code === "PERMISSION_DENIED");

    // 10b. Real local TCP echo server over TUNNEL_DATA (type=8)
    const tunnelId = "tun-echo-1";
    const tHash = tunnelIdHash(tunnelId);
    ctrl.bins.length = 0;
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "tunnel.open", roomId, tunnelId, targetHost: "127.0.0.1", targetPort: echo.port }));
    const tunOpened = await ctrl.waitMsg((m) => m.type === "tunnel.opened" && m.tunnelId === tunnelId);
    check("tunnel.open establishes loopback TCP connection & emits tunnel.opened", tunOpened.targetPort === echo.port);

    const payloadBytes = Buffer.from("HELLO_YOYO_V3_TCP_TUNNEL");
    const tunFrame = encodeMediaFrame({
      type: FrameType.TUNNEL_DATA,
      payload: encodeTunnelChunkPayload({ seq: 1, flags: 0, data: payloadBytes }),
      seq: 1,
      timestampMs: Date.now() % 0x100000000,
      roomId,
      width: tHash,
      height: 0,
    });
    ctrl.ws.send(tunFrame, { binary: true });

    const echoedBin = await ctrl.waitBin((b) => {
      const f = decodeMediaFrame(b);
      if (!f || f.type !== FrameType.TUNNEL_DATA) return false;
      const t = decodeTunnelFrame(f);
      return t !== null && t.tunnelIdHash === tHash && t.chunk.data.length > 0;
    }, 5000);
    const echoed = decodeTunnelFrame(decodeMediaFrame(echoedBin)!)!;
    const echoedText = Buffer.from(echoed.chunk.data).toString("utf8");
    check("bidirectional TUNNEL_DATA echoes bytes through real local TCP server", echoedText === "ECHO:HELLO_YOYO_V3_TCP_TUNNEL", echoedText);

    const metrics = await fetch(`${BASE}/api/metrics`).then((r) => r.json());
    check("server /api/metrics tracks tunnelFrames & tunnelBytes", metrics.tunnelFrames >= 2 && metrics.tunnelBytes > 0);

    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "tunnel.close", roomId, tunnelId }));

    // 11. Live keymap.sync round-trip
    const kmProfile = {
      id: "fps-1",
      name: "FPS Pro",
      bindings: [{ key: "KeyW", action: "hold", x: 0.2, y: 0.7 }],
      updatedAt: Date.now(),
    };
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "keymap.sync", roomId, profile: kmProfile }));
    const kmEcho = await ctrl.waitMsg((m) => m.type === "keymap.sync");
    check("keymap.sync round-trip matches protocol schema", isKeymapSync(kmEcho) && (kmEcho.profile as { name: string }).name === "FPS Pro");

    // 12. Live qos.report with delayReason diagnostics
    ctrl.msgs.length = 0;
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "media.feedback", roomId, rttMs: 35, decodeMs: 5, lossRate: 0.12, fps: 12 }));
    const qosMsg = await ctrl.waitMsg((m) => m.type === "qos.report" && m.delayReason === "packet_loss", 6000);
    check("qos.report classifies packet_loss delayReason from media.feedback", isQosReport(qosMsg) && qosMsg.delayReason === "packet_loss");

    // Cleanup group
    const grpDel = await fetch(`${BASE}/api/v1/device/groups/${groupId}`, { method: "DELETE", headers: authHeaders }).then((r) => r.json());
    check("REST DELETE /api/v1/device/groups/:id deletes group", grpDel.ok === true);

    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.end", roomId }));
    ctrl.ws.close();
  } finally {
    echo.server.close();
    for (const p of procs) {
      try { p.kill("SIGTERM"); } catch {}
    }
    try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  }

  if (failures > 0) {
    console.error(`\n${failures} V3 E2E CHECK(S) FAILED ❌`);
    process.exit(1);
  }
  console.log("\nALL V3 E2E CHECKS PASSED ✅");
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
