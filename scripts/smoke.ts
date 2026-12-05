/**
 * Integration smoke test: boots the real server + real agent, then connects a
 * controller over WS, registers/logs in, and verifies the agent shows up in
 * the device list. Run: node scripts/smoke.ts
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;

const server = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), YOYO_DATA_DIR: "/tmp/yoyo-smoke-data" },
  stdio: ["ignore", "inherit", "inherit"],
});

// give the server a moment to bind
await sleep(800);

// register the account the agent will use
const reg = await fetch(`${BASE}/api/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "smoke", password: "{{SECRET_j7xzdyoa}}" }),
});
console.log("register:", await reg.text());

const agent = spawn(process.execPath, [join(ROOT, "packages/agent/src/index.ts"), "--server", `ws://127.0.0.1:${PORT}`, "--user", "smoke", "--pass", "{{SECRET_j7xzdyoa}}", "--name", "SmokeBox"], {
  stdio: ["ignore", "inherit", "inherit"],
});

// wait for the agent to connect + authenticate
await sleep(1500);

// connect a controller and list devices
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/controller`);
const login = await fetch(`${BASE}/api/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "smoke", password: "{{SECRET_j7xzdyoa}}" }),
});
const { token } = await login.json();

ws.on("open", () => {
  ws.send(JSON.stringify({ v: 1, type: "login", token }));
});
ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.type === "devices") {
    console.log("DEVICES:", JSON.stringify(msg.devices ?? msg.items ?? msg, null, 2));
    const list = JSON.stringify(msg);
    const ok = list.includes("SmokeBox");
    console.log(ok ? "SMOKE OK ✅" : "SMOKE FAILED ❌");
    ws.close();
    agent.kill("SIGTERM");
    server.kill("SIGTERM");
    process.exit(ok ? 0 : 1);
  }
});
ws.on("error", (err) => {
  console.error("ws error:", err.message);
  process.exit(1);
});

// safety timeout
setTimeout(() => {
  console.error("SMOKE TIMEOUT ❌");
  agent.kill("SIGTERM");
  server.kill("SIGTERM");
  process.exit(1);
}, 10_000);
