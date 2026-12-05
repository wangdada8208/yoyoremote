/**
 * Full session test with the REAL agent process: boot server + agent, connect
 * a controller, start a session, verify binary frames stream in, send input,
 * verify the ack comes back, then tear down. Run: node scripts/session.ts
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { decodeHeader } from "@yoyoremote/protocol";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;

const server = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), YOYO_DATA_DIR: "/tmp/yoyo-session-data" },
  stdio: ["ignore", "ignore", "inherit"],
});
await sleep(800);

await fetch(`${BASE}/api/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "sessuser", password: "{{SECRET_tj014v6s}}" }),
});

const agent = spawn(
  process.execPath,
  [join(ROOT, "packages/agent/src/index.ts"), "--server", `ws://127.0.0.1:${PORT}`, "--user", "sessuser", "--pass", "{{SECRET_tj014v6s}}", "--name", "SessionBox"],
  { stdio: ["ignore", "ignore", "inherit"] },
);
await sleep(1200);

const login = await fetch(`${BASE}/api/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "sessuser", password: "{{SECRET_tj014v6s}}" }),
});
const { token } = await login.json();

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/controller`);
let frames = 0;
let acked = false;
let deviceId = "";

ws.on("open", () => {
  ws.send(JSON.stringify({ v: 1, type: "login", token }));
});

ws.on("message", (data, isBinary) => {
  if (isBinary) {
    // binary frame from agent
    const header = decodeHeader(new Uint8Array(data));
    if (header) frames++;
    return;
  }
  const msg = JSON.parse(String(data));
  if (msg.type === "devices" || msg.type === "device.status") {
    const list = msg.items ?? msg.devices ?? [msg.device];
    for (const d of list) if (d && d.name === "SessionBox") deviceId = d.id;
  }
  if (msg.type === "session.started") {
    console.log("session started:", msg.session);
    // send some input once frames are flowing
    setTimeout(() => {
      ws.send(JSON.stringify({ v: 1, type: "input", sessionId: msg.session.sessionId, seq: 1, event: { kind: "mouse.move", x: 64, y: 32 } }));
      ws.send(JSON.stringify({ v: 1, type: "input", sessionId: msg.session.sessionId, seq: 2, event: { kind: "key.down", code: "KeyA", key: "a", modifiers: { ctrl: false, shift: false, alt: false, meta: false } } }));
    }, 500);
  }
  if (msg.type === "input.ack") {
    acked = true;
  }
});

async function main() {
  await new Promise((r) => ws.on("open", r));
  // wait for device list, then start session
  for (let i = 0; i < 20 && !deviceId; i++) await sleep(200);
  if (!deviceId) throw new Error("device not found");
  ws.send(JSON.stringify({ v: 1, type: "session.start", deviceId }));

  // wait for frames + ack
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && (frames < 3 || !acked)) await sleep(200);

  console.log(`frames received: ${frames}, input acked: ${acked}`);
  const ok = frames >= 3 && acked;
  console.log(ok ? "SESSION OK ✅" : "SESSION FAILED ❌");

  ws.close();
  agent.kill("SIGTERM");
  server.kill("SIGTERM");
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error("session crashed:", err);
  agent.kill("SIGTERM");
  server.kill("SIGTERM");
  process.exit(1);
});

setTimeout(() => {
  console.error("SESSION TIMEOUT ❌");
  agent.kill("SIGTERM");
  server.kill("SIGTERM");
  process.exit(1);
}, 20_000);
