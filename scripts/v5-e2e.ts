/**
 * YoYoRemote v5 Full-Stack End-to-End Integration Suite.
 *
 * Boots REAL server + REAL agent (with --record-dir and --file-root) and verifies:
 *   1. RelayPool /api/v1/echo_server returns selected node + live load
 *   2. Binary Image Clipboard sync (clipboard.image PNG controller -> agent -> controller + SHA-256)
 *   3. File Transfer Pause & Resume mid-upload (file.pause -> file.status paused -> file.resume -> complete SHA-256)
 *   4. Live Binary Session Recording (record.control start -> live frames -> stop -> .yrmrec SHA-256 verified)
 *   5. Live Recorded Frame Dissection via scripts/yrp-dissector.ts (dissectFrame valid === true)
 *
 * Run: node scripts/v5-e2e.ts
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  FrameType,
  FILE_CHUNK_FLAG_LAST,
  encodeMediaFrame,
  encodeFileChunkPayload,
  transferIdHash,
} from "@yoyoremote/protocol";
import { readRecording, verifyRecordingSha256 } from "../packages/agent/src/recorder.ts";
import { dissectFrame } from "./yrp-dissector.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 9160 + Math.floor(Math.random() * 50);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-v5-data-"));
const FILE_ROOT = mkdtempSync(join(tmpdir(), "yoyo-v5-files-"));
const RECORD_DIR = mkdtempSync(join(tmpdir(), "yoyo-v5-recs-"));
const USER = "v5tester";
const PASS = "v5-secret-pass";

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
      "--name", "V5-Flagship-Host",
      "--capture", "synthetic",
      "--codec", "tile",
      "--file-root", FILE_ROOT,
      "--record-dir", RECORD_DIR,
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
    ws.on("open", () => resolve({ ws, msgs, bins, waitMsg }));
    ws.on("error", reject);
  });
}

async function main() {
  console.log(`== YoYoRemote v5 Full-Stack E2E (port ${PORT}) ==`);

  try {
    bootServer();
    await waitServer();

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

    bootAgent();
    let deviceId = "";
    for (let i = 0; i < 40; i++) {
      const d = await fetch(`${BASE}/api/v1/device/list`, { headers: authHeaders }).then((r) => r.json());
      const item = (d.devices ?? []).find((x: { name: string; online: boolean }) => x.name === "V5-Flagship-Host" && x.online);
      if (item) {
        deviceId = item.id;
        break;
      }
      await sleep(150);
    }
    check("v5 agent registered & online", Boolean(deviceId));

    // 1. RelayPool /api/v1/echo_server
    const echo = await fetch(`${BASE}/api/v1/echo_server?region=local`).then((r) => r.json());
    check(
      "RelayPool /api/v1/echo_server returns selected node & healthy pool",
      echo.ok === true && echo.selected?.id === "self-hosted-primary" && Array.isArray(echo.nodes) && echo.nodes.length >= 1,
    );

    // Connect controller & join room
    const ctrl = await connectWs();
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "login", token }));
    await ctrl.waitMsg((m) => m.type === "auth.ok");
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" }));
    const joined = await ctrl.waitMsg((m) => m.type === "room.joined");
    const roomId = (joined.room as { roomId: string }).roomId;

    // 2. Binary Image Clipboard sync
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
    const expectedImgSha = createHash("sha256").update(pngBytes).digest("hex");
    ctrl.ws.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      type: "clipboard.image",
      roomId,
      direction: "to_agent",
      mime: "image/png",
      base64: pngBytes.toString("base64"),
      sha256: expectedImgSha,
    }));
    const imgEcho = await ctrl.waitMsg((m) => m.type === "clipboard.image" && m.direction === "to_controller");
    check(
      "binary clipboard.image round-trips PNG with exact SHA-256",
      imgEcho.mime === "image/png" && imgEcho.sha256 === expectedImgSha && imgEcho.base64 === pngBytes.toString("base64"),
    );

    // 3. File Transfer Pause & Resume mid-upload
    const transferId = "up-pause-v5";
    const part1 = Buffer.from("FIRST_HALF_OF_PAUSED_FILE_");
    const part2 = Buffer.from("SECOND_HALF_RESUMED_OK!");
    const full = Buffer.concat([part1, part2]);
    const expectedFileSha = createHash("sha256").update(full).digest("hex");
    ctrl.ws.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      type: "file.offer",
      roomId,
      transferId,
      name: "paused-upload.txt",
      path: "paused-upload.txt",
      direction: "upload",
      size: full.length,
    }));
    await ctrl.waitMsg((m) => m.type === "file.accept" && m.transferId === transferId);

    // Send chunk 1
    ctrl.ws.send(
      encodeMediaFrame({
        type: FrameType.FILE_CHUNK,
        payload: encodeFileChunkPayload({ offset: 0, flags: 0, data: part1 }),
        seq: 1,
        timestampMs: Date.now() % 0x100000000,
        roomId,
        width: transferIdHash(transferId),
        height: 65536,
      }),
      { binary: true },
    );
    await sleep(120);

    // Pause upload -> expect file.status paused=true
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "file.pause", roomId, transferId }));
    const pausedStatus = await ctrl.waitMsg((m) => m.type === "file.status" && m.transferId === transferId && m.paused === true);
    check("file.pause pauses active upload & reports committed offset", pausedStatus.paused === true && pausedStatus.offset === part1.length);

    // Resume upload -> expect file.status paused=false
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "file.resume", roomId, transferId }));
    const resumedStatus = await ctrl.waitMsg((m) => m.type === "file.status" && m.transferId === transferId && m.paused === false);
    check("file.resume unpauses upload at exact committed offset", resumedStatus.paused === false && resumedStatus.offset === part1.length);

    // Send chunk 2 (LAST)
    ctrl.ws.send(
      encodeMediaFrame({
        type: FrameType.FILE_CHUNK,
        payload: encodeFileChunkPayload({ offset: part1.length, flags: FILE_CHUNK_FLAG_LAST, data: part2 }),
        seq: 2,
        timestampMs: Date.now() % 0x100000000,
        roomId,
        width: transferIdHash(transferId),
        height: 65536,
      }),
      { binary: true },
    );
    const doneUpload = await ctrl.waitMsg((m) => m.type === "file.complete" && m.transferId === transferId);
    const onDisk = readFileSync(join(FILE_ROOT, "paused-upload.txt"));
    check(
      "resumed upload completes with exact bytes & SHA-256 on disk",
      doneUpload.sha256 === expectedFileSha && onDisk.equals(full),
    );

    // 4. Live Binary Session Recording -> .yrmrec + SHA-256 + YRP Dissector verification
    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "record.control", roomId, action: "start" }));
    const recStarted = await ctrl.waitMsg((m) => m.type === "record.status" && m.recording === true);
    check("record.control start activates live .yrmrec binary recording", recStarted.recording === true);

    // Let live frames flow into the recording
    await sleep(600);

    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "record.control", roomId, action: "stop" }));
    const recStopped = await ctrl.waitMsg((m) => m.type === "record.status" && m.recording === false && typeof m.sha256 === "string");
    const recPath = String(recStopped.filePath ?? "");
    const recSha = String(recStopped.sha256 ?? "");
    check(
      "record.control stop flushes .yrmrec manifest with frames & SHA-256",
      Number(recStopped.frameCount) >= 2 && verifyRecordingSha256(recPath, recSha),
    );

    const parsedRec = readRecording(recPath);
    const firstDissected = dissectFrame(parsedRec.frames[0].frame);
    check(
      "yrp-dissector cleanly dissects live recorded YRM1 frame from .yrmrec",
      parsedRec.frames.length >= 2 && firstDissected.valid === true && firstDissected.header?.typeName === "VIDEO_TILE_DIFF",
      firstDissected.header?.typeName ?? firstDissected.error,
    );

    ctrl.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "room.end", roomId }));
    ctrl.ws.close();
  } finally {
    for (const p of procs) {
      try { p.kill("SIGTERM"); } catch {}
    }
    try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
    try { rmSync(FILE_ROOT, { recursive: true, force: true }); } catch {}
    try { rmSync(RECORD_DIR, { recursive: true, force: true }); } catch {}
  }

  if (failures > 0) {
    console.error(`\n${failures} V5 E2E CHECK(S) FAILED ❌`);
    process.exit(1);
  }
  console.log("\nALL V5 E2E CHECKS PASSED ✅");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  for (const p of procs) {
    try { p.kill("SIGTERM"); } catch {}
  }
  try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  try { rmSync(FILE_ROOT, { recursive: true, force: true }); } catch {}
  try { rmSync(RECORD_DIR, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
