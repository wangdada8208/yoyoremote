/**
 * Reconnect smoke test using the REAL agent process:
 *  1. boot server, spawn agent -> wait for auth.ok
 *  2. kill server, wait, reboot server
 *  3. agent's own retry loop must reconnect + re-auth (watch its stdout)
 *  4. device must reappear online via the API
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 8950 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const USER = "reconnect";
const PASS = "reconnect-pass";

let server = startServer();
let agent = null;
let agentOut = "";
process.on("exit", () => {
  try { agent?.kill("SIGTERM"); } catch {}
  try { server.kill("SIGTERM"); } catch {}
});

function startServer() {
  return spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), YOYO_DATA_DIR: "/tmp/yoyo-reconnect-test" },
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function startAgent() {
  const a = spawn(process.execPath, [join(ROOT, "packages/agent/src/index.ts"), "--server", `ws://127.0.0.1:${PORT}`, "--user", USER, "--pass", PASS, "--name", "Recon Machine"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  a.stdout.setEncoding("utf8");
  a.stdout.on("data", (d) => { agentOut += d; });
  a.stderr.setEncoding("utf8");
  a.stderr.on("data", (d) => { agentOut += d; });
  return a;
}

async function waitUp() {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return true;
    } catch {}
    await sleep(200);
  }
  return false;
}



async function waitForCount(pattern, n, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((agentOut.match(new RegExp(pattern, "g")) || []).length >= n) return true;
    await sleep(150);
  }
  throw new Error(`timeout: ${label} (want ${n} matches)\n--- agent output ---\n${agentOut}`);
}

// 1. register account, boot agent, wait for first auth
if (!(await waitUp())) { console.error("FAIL: server never came up"); process.exit(1); }
await fetch(`${BASE}/api/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: USER, password: PASS }),
}).catch(() => {});
agent = startAgent();
await waitForCount("authenticated", 1, 15000, "agent first auth");
console.log("PASS: agent authenticated on first connect");

// 2. kill the server
server.kill("SIGTERM");
await sleep(800);
console.log("PASS: server killed");

// 3. reboot; the agent's retry loop must reconnect by itself
server = startServer();
if (!(await waitUp())) { console.error("FAIL: server never rebooted"); process.exit(1); }
await waitForCount("authenticated", 2, 20000, "agent reconnect after reboot");
await waitForCount("reconnecting", 1, 5000, "retry log line");
console.log("PASS: agent reconnected on its own (retry loop worked)");

// 4. device online via API
await sleep(500);
const res = await fetch(`${BASE}/api/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: USER, password: PASS }),
});
const { token } = await res.json();
const dev = await fetch(`${BASE}/api/devices`, { headers: { Authorization: `Bearer ${token}` } });
const { devices } = await dev.json();
const mine = devices.find((d) => d.name === "Recon Machine");
if (!mine?.online) { console.error(`FAIL: device not online: ${JSON.stringify(mine)}`); process.exit(1); }
console.log("PASS: device online after reconnect");

agent.kill("SIGTERM");
server.kill("SIGTERM");
console.log("\nALL RECONNECT CHECKS PASSED");
process.exit(0);
