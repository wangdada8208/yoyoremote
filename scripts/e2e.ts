/**
 * End-to-end smoke test for YoYoRemote.
 *
 * Boots the server in-process, registers an account, connects a synthetic
 * agent and a controller, runs a remote-control session, and verifies:
 *   1. agent registers + appears in the device list
 *   2. controller can start a session against the agent
 *   3. binary media frames flow agent -> server -> controller
 *   4. input events flow controller -> server -> agent and get acked
 *   5. quality switches flow controller -> agent (quality.set)
 *   5. session teardown propagates to both sides
 *
 * Run: node scripts/e2e.ts
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { encodeVideoFrame, decodeHeader, FrameType } from "@yoyoremote/protocol";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const PORT = Number(process.env.E2E_PORT ?? 8700 + Math.floor(Math.random() * 200));
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.error(`  ✗ ${name}`, extra ?? "");
  }
}

async function http(path: string, body?: unknown): Promise<any> {
  const res = await fetch(BASE + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

function wsConnect(path: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_BASE + path);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

function nextMessage(ws: WebSocket, filter?: (m: any) => boolean, timeoutMs = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", handler);
      reject(new Error("timeout waiting for message"));
    }, timeoutMs);
    function handler(data: WebSocket.RawData) {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return; // ignore binary
      }
      if (filter && !filter(msg)) return;
      clearTimeout(timer);
      ws.off("message", handler);
      resolve(msg);
    }
    ws.on("message", handler);
  });
}

async function main() {
  console.log("== YoYoRemote e2e ==");

  // 1. boot server
  const server = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), YOYO_DATA_DIR: "/tmp/yoyo-e2e-data" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const cleanup = () => {
    try {
      server.kill("SIGTERM");
    } catch {}
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  // wait for it to listen
  let up = false;
  for (let i = 0; i < 50; i++) {
    try {
      const h = await fetch(`${BASE}/api/health`);
      if (h.ok) {
        up = true;
        break;
      }
    } catch {
      await sleep(200);
    }
  }
  check("server is up", up);
  if (!up) process.exit(1);

  // 2. register (idempotent) + login
  const reg = await http("/api/register", { username: "e2euser", password: "e2e-secret" });
  check("register ok (or already exists)", reg.ok === true || reg.error === "用户名已存在", reg);
  const login = await http("/api/login", { username: "e2euser", password: "e2e-secret" });
  check("login ok", login.ok === true && !!login.token, login);
  const token: string = login.token;

  // 3. agent connects and authenticates
  const agent = await wsConnect("/ws/agent");
  agent.send(
    JSON.stringify({
      v: 1,
      type: "hello",
      username: "e2euser",
      password: "e2e-secret",
      deviceName: "E2E Machine",
      os: "linux",
    }),
  );
  const agentAuth = await nextMessage(agent, (m) => m.type === "auth.ok" || m.type === "auth.fail");
  check("agent auth.ok", agentAuth.type === "auth.ok", agentAuth);
  const deviceId: string = agentAuth.deviceId;

  // 4. controller connects, logs in, sees the device
  const ctrl = await wsConnect("/ws/controller");
  ctrl.send(JSON.stringify({ v: 1, type: "login", token }));
  const ctrlAuth = await nextMessage(ctrl, (m) => m.type === "auth.ok" || m.type === "auth.fail");
  check("controller auth.ok", ctrlAuth.type === "auth.ok", ctrlAuth);
  const devicesMsg = await nextMessage(ctrl, (m) => m.type === "devices");
  check(
    "device list contains agent",
    Array.isArray(devicesMsg.items) && devicesMsg.items.some((d: any) => d.id === deviceId),
    devicesMsg,
  );

  // 5. controller starts a session
  ctrl.send(JSON.stringify({ v: 1, type: "session.start", deviceId }));
  const sessionReq = await nextMessage(agent, (m) => m.type === "session.request");
  check("agent got session.request", sessionReq.type === "session.request", sessionReq);
  const sessionId: string = sessionReq.sessionId;

  // agent replies session.ready
  agent.send(
    JSON.stringify({ v: 1, type: "session.ready", sessionId, width: 640, height: 360, fps: 10 }),
  );
  const started = await nextMessage(ctrl, (m) => m.type === "session.started");
  check("controller got session.started", started.type === "session.started", started);

  // 6. media frames flow
  const framePromise = new Promise<any>((resolve) => {
    ctrl.on("message", function onFrame(data: WebSocket.RawData, isBinary: boolean) {
      if (!isBinary) return;
      ctrl.off("message", onFrame);
      resolve(data);
    });
  });
  const frame = encodeVideoFrame({
    seq: 1,
    timestampMs: Date.now(),
    sessionId,
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(0xff),
    keyframe: true,
  });
  agent.send(frame);
  const received = await Promise.race([framePromise, sleep(3000).then(() => null)]);
  check("controller received binary frame", received != null);
  if (received) {
    const header = decodeHeader(new Uint8Array(received as Buffer));
    check("frame header decodes", header != null && header.seq === 1 && header.width === 4, header);
  }

  // 7. input events flow controller -> agent
  const inputPromise = new Promise<any>((resolve) => {
    agent.on("message", function onInput(data: WebSocket.RawData) {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type !== "input") return;
      agent.off("message", onInput);
      resolve(msg);
    });
  });
  ctrl.send(
    JSON.stringify({
      v: 1,
      type: "input",
      sessionId,
      seq: 1,
      event: { kind: "mouse.move", x: 100, y: 200 },
    }),
  );
  const inputMsg = await Promise.race([inputPromise, sleep(3000).then(() => null)]);
  check("agent received input", inputMsg != null && inputMsg.event.kind === "mouse.move", inputMsg);

  // agent acks the input
  const ackPromise = new Promise<any>((resolve) => {
    ctrl.on("message", function onAck(data: WebSocket.RawData) {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type !== "input.ack") return;
      ctrl.off("message", onAck);
      resolve(msg);
    });
  });
  agent.send(JSON.stringify({ v: 1, type: "input.ack", sessionId, seq: 1, applied: true }));
  const ack = await Promise.race([ackPromise, sleep(3000).then(() => null)]);
  check("controller received input.ack", ack != null && ack.applied === true, ack);

  // 7b. quality switch flows controller -> agent
  const qualPromise = new Promise<any>((resolve) => {
    agent.on("message", function onQual(data: WebSocket.RawData) {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type !== "quality.set") return;
      agent.off("message", onQual);
      resolve(msg);
    });
  });
  ctrl.send(JSON.stringify({ v: 1, type: "session.quality", sessionId, quality: "hd" }));
  const qual = await Promise.race([qualPromise, sleep(3000).then(() => null)]);
  check("agent got quality.set", qual != null && qual.quality === "hd", qual);

  // 8. session teardown
  const endedPromise = new Promise<any>((resolve) => {
    agent.on("message", function onEnded(data: WebSocket.RawData) {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type !== "session.ended") return;
      agent.off("message", onEnded);
      resolve(msg);
    });
  });
  ctrl.send(JSON.stringify({ v: 1, type: "session.end", sessionId }));
  const ended = await Promise.race([endedPromise, sleep(3000).then(() => null)]);
  check("agent got session.ended", ended != null, ended);

  // cleanup
  agent.close();
  ctrl.close();
  server.kill("SIGTERM");
  await sleep(300);

  if (failures > 0) {
    console.error(`\n${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("\nAll e2e checks passed ✅");
  process.exit(0);
}

main().catch((err) => {
  console.error("e2e crashed:", err);
  process.exit(1);
});
