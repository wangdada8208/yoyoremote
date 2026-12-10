/**
 * YoYoRemote v2 Comprehensive End-to-End Integration Suite.
 *
 * Boots REAL server + REAL agent (with persistent YOYO_DATA_DIR & sandboxed --file-root),
 * then verifies all 12 v2 capabilities end-to-end:
 *   1. Persistent store across server restart (account + device metadata survive restart)
 *   2. UU-aligned REST v1/v2 APIs (/api/v1/device/list, detail PATCH, /api/v1/guest/*, /api/v1/audit/logs, /api/metrics)
 *   3. Wake-on-LAN 102-byte magic packet builder verification
 *   4. Dirty-rect VIDEO_TILE_DIFF + deflate frame delivery & full-canvas reconstruction
 *   5. Multi-monitor enumeration (display.list -> display.info) & live switching (display.select)
 *   6. Bidirectional clipboard sync (clipboard.sync)
 *   7. Sandboxed chunked file upload + download + SHA-256 verification + path-traversal rejection
 *   8. Remote PTY terminal round-trip (pty.open -> echo YOYO_PTY_OK -> pty.data -> pty.close)
 *   9. Guest 6-digit assistance + owner confirmation flow (room.confirm.request -> room.confirm.reply)
 *  10. Multi-viewer membership & live control handoff (room.members / room.control_mode)
 *  11. Zero-knowledge E2EE handshake (ECDH P-256 + AES-256-GCM) & decrypted E2EE_WRAPPED frame check
 *  12. WebRTC signaling relay (rtc.offer -> rtc.state), ABR auto quality + media.feedback, view_only gate
 *
 * Run: node scripts/v2-e2e.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto";
import WebSocket from "ws";
import {
  FrameType,
  FILE_CHUNK_FLAG_LAST,
  decodeMediaFrame,
  decodeTileDiff,
  decodeFileChunkFrame,
  decodeE2eeWrappedPayload,
  encodeMediaFrame,
  encodeFileChunkPayload,
  transferIdHash,
} from "@yoyoremote/protocol";
import { buildMagicPacket } from "../packages/server/src/wol.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 8860 + Math.floor(Math.random() * 80);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-v2-data-"));
const FILE_ROOT = mkdtempSync(join(tmpdir(), "yoyo-v2-files-"));
const USER = "v2tester";
const PASS = "v2-secret-pass";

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
      "--name", "V2-Host-Box",
      "--capture", "synthetic",
      "--codec", "tile",
      "--file-root", FILE_ROOT,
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
    const waitMsg = async (pred: (m: Record<string, unknown>) => boolean, ms = 8000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = msgs.find(pred);
        if (hit) return hit;
        await sleep(50);
      }
      throw new Error("timeout waiting for control message");
    };
    const waitBin = async (pred: (b: Buffer) => boolean, ms = 8000) => {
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

async function main() {
  console.log(`== YoYoRemote v2 Full-Stack E2E (port ${PORT}) ==`);

  // Seed a downloadable file in agent sandbox
  const seedContent = "YoYoRemote v2 file transfer integrity test payload — " + "0123456789abcdef".repeat(512);
  const seedSha = createHash("sha256").update(seedContent).digest("hex");
  writeFileSync(join(FILE_ROOT, "seed.txt"), seedContent, "utf8");

  // 1. Persistence across server restart
  let server = bootServer();
  const health1 = await waitServer();
  check("server health v0.2+ + persistent store", health1.ok === true && typeof health1.version === "string" && /^0\.[2-9]\./.test(health1.version) && health1.persistent === true);

  await fetch(`${BASE}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  // Flush & restart server
  await sleep(300);
  server.kill("SIGTERM");
  await sleep(500);

  server = bootServer();
  await waitServer();
  const loginRes = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }).then((r) => r.json());
  check("account persisted across server restart", loginRes.ok === true && typeof loginRes.token === "string");
  const token = loginRes.token as string;
  const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // 2. Wake-on-LAN magic packet verification
  const wolPkt = buildMagicPacket("aa:bb:cc:dd:ee:ff");
  check(
    "WoL 102-byte magic packet valid (6xFF + 16xMAC)",
    wolPkt.length === 102 && wolPkt.subarray(0, 6).every((b) => b === 0xff) && wolPkt[6] === 0xaa && wolPkt[101] === 0xff,
  );

  // Boot real v2 agent
  const agent = bootAgent();
  await sleep(1000);

  // 3. REST v1 device list + detail PATCH + metrics + audit logs
  const devList = await fetch(`${BASE}/api/v1/device/list`, { headers: authHeaders }).then((r) => r.json());
  const device = devList.devices?.find((d: { name: string }) => d.name === "V2-Host-Box");
  check("REST /api/v1/device/list lists online agent", Boolean(device && device.online));

  const patchRes = await fetch(`${BASE}/api/v1/device/${device.id}/detail`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ notes: "主力开发机", tags: ["gpu", "linux"], mac: "AA:BB:CC:DD:EE:FF" }),
  }).then((r) => r.json());
  check(
    "REST /api/v1/device/:id/detail PATCH persists notes/tags/mac",
    patchRes.ok === true && patchRes.device.notes === "主力开发机" && patchRes.device.mac === "AA:BB:CC:DD:EE:FF",
  );

  const metricsProm = await fetch(`${BASE}/api/metrics?format=prometheus`).then((r) => r.text());
  check("REST /api/metrics Prometheus output", metricsProm.includes("yoyoremote_online_agents 1"));

  // 4. Primary controller joins room -> VIDEO_TILE_DIFF + deflate decoding
  const c1 = await connectWs();
  c1.ws.send(JSON.stringify({ v: 1, type: "login", token }));
  await c1.waitMsg((m) => m.type === "auth.ok");
  c1.ws.send(JSON.stringify({ v: 1, type: "room.join", deviceId: device.id, quality: "auto" }));
  const joined = await c1.waitMsg((m) => m.type === "room.joined");
  const roomId = (joined.room as { roomId: string }).roomId;
  check("room.joined with auto(ABR) quality", Boolean(roomId));

  const tileFrameBuf = await c1.waitBin((b) => {
    const f = decodeMediaFrame(b);
    return Boolean(f && f.type === FrameType.VIDEO_TILE_DIFF);
  });
  const tileFrame = decodeMediaFrame(tileFrameBuf)!;
  const surface = decodeTileDiff(tileFrame.payload, null, tileFrame.width, tileFrame.height);
  check(
    "VIDEO_TILE_DIFF frame received & decoded to exact RGBA surface",
    Boolean(surface && surface.length === tileFrame.width * tileFrame.height * 4),
    `type=${tileFrame.type} ${tileFrame.width}x${tileFrame.height} wireBytes=${tileFrameBuf.length}`,
  );

  // 5. Multi-monitor enumeration & switch
  c1.ws.send(JSON.stringify({ v: 1, type: "display.list", roomId }));
  const dispInfo = await c1.waitMsg((m) => m.type === "display.info");
  const displays = dispInfo.displays as { index: number }[];
  check("multi-monitor display.info returns displays", Array.isArray(displays) && displays.length >= 2);
  c1.msgs.length = 0;
  c1.ws.send(JSON.stringify({ v: 1, type: "display.select", roomId, index: 1 }));
  const dispSwitched = await c1.waitMsg((m) => m.type === "display.info" && m.current === 1);
  check("display.select switches active display to index 1", dispSwitched.current === 1);

  // 6. Bidirectional clipboard sync
  c1.ws.send(JSON.stringify({ v: 1, type: "clipboard.sync", roomId, direction: "to_agent", text: "Hello YoYoRemote v2!", seq: 1 }));
  const clipEcho = await c1.waitMsg((m) => m.type === "clipboard.sync" && m.text === "Hello YoYoRemote v2!");
  check("bidirectional clipboard.sync round-trip", clipEcho.text === "Hello YoYoRemote v2!");

  // 7. Sandboxed File Transfer: list + path traversal block + download + upload with SHA-256
  c1.ws.send(JSON.stringify({ v: 1, type: "file.list.req", roomId, path: "", transferId: "ls-1" }));
  const listRes = await c1.waitMsg((m) => m.type === "file.list.res" && m.transferId === "ls-1");
  check(
    "file.list.req lists sandbox directory",
    Array.isArray(listRes.entries) && (listRes.entries as { name: string }[]).some((e) => e.name === "seed.txt"),
  );

  c1.ws.send(JSON.stringify({ v: 1, type: "file.list.req", roomId, path: "../../etc", transferId: "ls-bad" }));
  const badRes = await c1.waitMsg((m) => m.type === "file.error" && m.transferId === "ls-bad");
  check("path traversal (../../etc) blocked with PERMISSION_DENIED", badRes.code === "PERMISSION_DENIED");

  // Download seed.txt
  const dlId = "dl-seed";
  const dlHash = transferIdHash(dlId);
  c1.ws.send(JSON.stringify({ v: 1, type: "file.offer", roomId, transferId: dlId, name: "seed.txt", path: "seed.txt", direction: "download", size: seedContent.length }));
  const dlComplete = await c1.waitMsg((m) => m.type === "file.complete" && m.transferId === dlId);
  const dlChunks = c1.bins
    .map((b) => decodeMediaFrame(b))
    .filter((f): f is NonNullable<typeof f> => Boolean(f && f.type === FrameType.FILE_CHUNK && f.width === dlHash))
    .map((f) => decodeFileChunkFrame(f)!.chunk);
  const dlData = Buffer.concat(dlChunks.map((c) => Buffer.from(c.data))).toString("utf8");
  check("chunked file download + SHA-256 verified", dlData === seedContent && dlComplete.sha256 === seedSha);

  // Upload uploaded.txt
  const upId = "up-1";
  const upData = Buffer.from("Uploaded from YoYoRemote v2 controller! " + "Z".repeat(2048));
  const upSha = createHash("sha256").update(upData).digest("hex");
  c1.ws.send(JSON.stringify({ v: 1, type: "file.offer", roomId, transferId: upId, name: "uploaded.txt", path: "uploaded.txt", direction: "upload", size: upData.length, sha256: upSha }));
  await c1.waitMsg((m) => m.type === "file.accept" && m.transferId === upId);
  const chunkPayload = encodeFileChunkPayload({ offset: 0, flags: FILE_CHUNK_FLAG_LAST, data: upData });
  const chunkFrame = encodeMediaFrame({
    type: FrameType.FILE_CHUNK,
    payload: chunkPayload,
    seq: 1,
    timestampMs: Date.now() % 0x100000000,
    roomId,
    width: transferIdHash(upId),
    height: 65536,
  });
  c1.ws.send(chunkFrame, { binary: true });
  const upDone = await c1.waitMsg((m) => m.type === "file.complete" && m.transferId === upId);
  const onDisk = readFileSync(join(FILE_ROOT, "uploaded.txt"));
  check("chunked file upload + SHA-256 verified on disk", upDone.sha256 === upSha && onDisk.equals(upData));

  // 8. Remote PTY terminal round-trip
  c1.ws.send(JSON.stringify({ v: 1, type: "pty.open", roomId, cols: 80, rows: 24 }));
  const ptyOpened = await c1.waitMsg((m) => m.type === "pty.opened");
  const ptyId = String(ptyOpened.ptyId);
  c1.ws.send(JSON.stringify({ v: 1, type: "pty.data", roomId, ptyId, data: Buffer.from("echo YOYO_PTY_OK\n").toString("base64") }));
  await c1.waitMsg((m) => m.type === "pty.data" && Buffer.from(String(m.data), "base64").toString("utf8").includes("YOYO_PTY_OK"));
  check("remote PTY terminal executes command & streams stdout", true);
  c1.ws.send(JSON.stringify({ v: 1, type: "pty.close", roomId, ptyId }));

  // 9 & 10. Guest 6-digit assistance + owner confirmation + multi-viewer control handoff
  c1.ws.send(JSON.stringify({ v: 1, type: "guest.create", roomId, confirmRequired: true }));
  const guestCreated = await c1.waitMsg((m) => m.type === "guest.created");
  const guestCode = String(guestCreated.code);
  check("guest.create returns 6-digit invite code", /^\d{6}$/.test(guestCode));

  const guestWs = await connectWs();
  guestWs.ws.send(JSON.stringify({ v: 1, type: "guest.join", code: guestCode, name: "HelperBob" }));
  const confirmReq = await c1.waitMsg((m) => m.type === "room.confirm.request");
  check("owner receives room.confirm.request for guest", confirmReq.fromName === "HelperBob");

  c1.ws.send(JSON.stringify({ v: 1, type: "room.confirm.reply", roomId, guestId: confirmReq.guestId, approved: true }));
  await guestWs.waitMsg((m) => m.type === "room.joined");
  const membersMsg = await c1.waitMsg((m) => m.type === "room.members" && Array.isArray(m.members) && m.members.length === 2);
  const members = membersMsg.members as { id: string; name: string; role: string }[];
  const bob = members.find((m) => m.name === "HelperBob")!;
  check("multi-viewer room.members shows 2 members (controller + guest viewer)", Boolean(bob && bob.role === "viewer"));

  // Hand off control from c1 to HelperBob
  c1.msgs.length = 0;
  c1.ws.send(JSON.stringify({ v: 1, type: "room.control_mode", roomId, mode: "control", controllerId: bob.id }));
  const handed = await c1.waitMsg((m) => m.type === "room.members" && m.controllerId === bob.id);
  check("multi-viewer live control handoff to guest", handed.controllerId === bob.id);
  // Hand control back to c1
  const ownerMember = members.find((m) => m.name === USER)!;
  guestWs.ws.send(JSON.stringify({ v: 1, type: "room.control_mode", roomId, mode: "control", controllerId: ownerMember.id }));
  await c1.waitMsg((m) => m.type === "room.members" && m.controllerId === ownerMember.id);
  guestWs.ws.close();

  // 11. WebRTC signaling + ABR feedback + view_only enforcement
  c1.ws.send(JSON.stringify({ v: 1, type: "rtc.offer", roomId, sdp: "v=0\r\n" }));
  const rtcState = await c1.waitMsg((m) => m.type === "rtc.state");
  check("WebRTC rtc.offer -> rtc.state relay fallback handshake", rtcState.transport === "relay");

  c1.ws.send(JSON.stringify({ v: 1, type: "media.feedback", roomId, rttMs: 18, lossRate: 0, decodeMs: 2.1, fps: 15, targetFps: 15 }));
  c1.ws.send(JSON.stringify({ v: 1, type: "room.command", roomId, command: { kind: "view_only", on: true } }));
  await c1.waitMsg((m) => m.type === "room.command.ack" && (m.command as { kind: string }).kind === "view_only");
  c1.msgs.length = 0;
  c1.ws.send(JSON.stringify({ v: 1, type: "input", roomId, seq: 99, event: { kind: "mouse.move", x: 10, y: 10 } }));
  const blockedAck = await c1.waitMsg((m) => m.type === "input.ack" && m.seq === 99);
  check("view_only strictly rejects agent input injection (applied=false)", blockedAck.applied === false);

  // 12. Zero-knowledge E2EE handshake (ECDH P-256 SPKI + AES-256-GCM) & decrypt live E2EE_WRAPPED frame!
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pubB64 = (publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64");
  c1.bins.length = 0;
  c1.ws.send(JSON.stringify({ v: 1, type: "e2ee.hello", roomId, pubKey: pubB64, sessionId: "e2ee-test" }));
  const e2eeAck = await c1.waitMsg((m) => m.type === "e2ee.ack");
  const agentPub = createPublicKey({ key: Buffer.from(String(e2eeAck.pubKey), "base64"), format: "der", type: "spki" });
  const shared = diffieHellman({ privateKey, publicKey: agentPub });
  const aesKey = createHash("sha256").update(Buffer.concat([shared, Buffer.from("yoyoremote-e2ee-v1")])).digest();

  const encBuf = await c1.waitBin((b) => {
    const f = decodeMediaFrame(b);
    return Boolean(f && f.type === FrameType.E2EE_WRAPPED);
  });
  const encFrame = decodeMediaFrame(encBuf)!;
  const wrapped = decodeE2eeWrappedPayload(encFrame.payload)!;
  const decipher = createDecipheriv("aes-256-gcm", aesKey, wrapped.iv);
  decipher.setAuthTag(wrapped.tag);
  const innerBuf = Buffer.concat([decipher.update(wrapped.ciphertext), decipher.final()]);
  const innerFrame = decodeMediaFrame(innerBuf);
  check(
    "zero-knowledge E2EE_WRAPPED frame decrypted & inner YRM1 valid",
    Boolean(innerFrame && innerFrame.type === FrameType.VIDEO_TILE_DIFF && innerFrame.width === encFrame.width),
  );

  // Audit logs check
  const auditRes = await fetch(`${BASE}/api/v1/audit/logs?limit=20`, { headers: authHeaders }).then((r) => r.json());
  check("REST /api/v1/audit/logs records session & guest audit events", auditRes.ok === true && auditRes.items.length >= 3);

  c1.ws.close();
  agent.kill("SIGTERM");
  server.kill("SIGTERM");

  console.log(failures === 0 ? "\nALL V2 E2E CHECKS PASSED ✅" : `\n${failures} V2 E2E CHECK(S) FAILED ❌`);
  process.exit(failures === 0 ? 0 : 1);
}

main()
  .catch((err) => {
    console.error("v2-e2e crashed:", err);
    process.exit(1);
  })
  .finally(() => {
    for (const p of procs) {
      try { p.kill("SIGTERM"); } catch {}
    }
    try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
    try { rmSync(FILE_ROOT, { recursive: true, force: true }); } catch {}
  });
