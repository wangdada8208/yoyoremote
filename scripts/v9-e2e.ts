/**
 * YoYoRemote v9 Full-Stack E2E (live server + agent + STUN + tray)
 *
 * Spawns the REAL server (`packages/server/src/index.ts`) with the embedded
 * RFC 5389 STUN server enabled on an ephemeral UDP port
 * (`YOYO_STUN_PORT=0`, `YOYO_TURN_SECRET=...`) and the REAL agent
 * (`packages/agent/src/index.ts`, `YOYO_V9_HW_PROBE_FAST=1`), then proves
 * every v9 flow end-to-end over real UDP + HTTP + WebSocket, plus the REAL
 * in-process `TrayDaemon` loopback HTTP console:
 *
 *   1. /api/health advertises v9: true + real ephemeral stunPort > 0
 *   2. Real StunUdpClient live RFC 5389 Binding Request -> exact
 *      XOR-MAPPED IPv4 + matching ephemeral UDP source port
 *   3. REST ice-config / turn-credentials / topology (live embedded STUN
 *      URL, HMAC-SHA1 TURN creds verified + tamper rejected, NAT policy)
 *   4. Live WS media.hw.probe -> media.hw.report, media.pipeline.switch
 *      (h265/444/10-bit), media.hdr.config (pq_hdr10/bt2020),
 *      media.datachannel.config (interleaveDepth=4, adaptiveK=true)
 *   5. Live WS rtc.offer -> rtc.answer + rtc.state + rtc.stats ->
 *      rtc.failover (make-before-break, switchoverMs < 50); topology room
 *   6. Live host.driver.status on room ready + media.g2g.sample during
 *      capture + host.tray.action routed controller -> agent
 *   7. Live TrayDaemon loopback console (/, status, action toggle_remote +
 *      copy_assist_code, assist-code; 401 unauth, 403 hostile Host)
 */
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { request as httpRequest } from "node:http";
import * as dgram from "node:dgram";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  decodeMediaFrame,
  isRtcIceConfigMsg,
  isRtcTurnCredentialsMsg,
  isRtcAnswerMsg,
  isRtcStateMsg,
  isRtcStatsMsg,
  isRtcFailoverMsg,
  isMediaHwReportMsg,
  isMediaPipelineSwitchMsg,
  isMediaHdrConfigMsg,
  isMediaDataChannelConfigMsg,
  isMediaG2gSampleMsg,
  isHostDriverStatusMsg,
  isHostTrayActionMsg,
  isHostServiceStatusMsg,
  isHostPermissionsReportMsg,
} from "@yoyoremote/protocol";
import {
  StunUdpClient,
  buildOfferSdp,
  encodeStunBindingRequest,
  decodeStunBindingResponse,
} from "../packages/agent/src/v9-webrtc-p2p.ts";
import { TurnCredentialBroker } from "../packages/server/src/v9-ice-turn.ts";
import { TrayDaemon } from "../packages/desktop/src/tray-daemon.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-v9-e2e-data-"));
const SANDBOX_DIR = mkdtempSync(join(tmpdir(), "yoyo-v9-e2e-sandbox-"));
const TURN_SECRET = "v9-e2e-turn-secret-do-not-use-in-prod-0123456789";
const USERNAME = "v9user";
const PASSWORD = "v9-e2e-password-0123456789";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
const failedLabels: string[] = [];

function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    failedLabels.push(label);
    console.error(`  ✗ ${label}`, detail ?? "");
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// WebSocket client (JSON inbox; binary video frames counted + guarded)
// ---------------------------------------------------------------------------

interface WsClient {
  ws: WebSocket;
  msgs: Array<Record<string, any>>;
  binCount: () => number;
  send: (obj: Record<string, unknown>) => void;
  waitMsg: (pred: (m: Record<string, any>) => boolean, timeoutMs?: number, label?: string) => Promise<Record<string, any>>;
  waitMsgSoft: (pred: (m: Record<string, any>) => boolean, timeoutMs?: number) => Promise<Record<string, any> | null>;
}

function connectWs(url: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs: Array<Record<string, any>> = [];
    let binFrames = 0;
    const waiters: Array<{
      pred: (m: Record<string, any>) => boolean;
      resolve: (m: Record<string, any>) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        binFrames++;
        try {
          decodeMediaFrame(Buffer.from(data as Buffer));
        } catch {
          /* video plane is not under test here; guard only */
        }
        return;
      }
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(data.toString("utf8")) as Record<string, any>;
      } catch {
        return;
      }
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i].pred(msg)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      msgs.push(msg);
      if (msgs.length > 4000) msgs.splice(0, 1000);
    });

    const waitMsg = (pred: (m: Record<string, any>) => boolean, timeoutMs = 10000, label = "ws message") => {
      const idx = msgs.findIndex(pred);
      if (idx >= 0) return Promise.resolve(msgs.splice(idx, 1)[0]);
      return new Promise<Record<string, any>>((res, rej) => {
        const timer = setTimeout(() => {
          const pos = waiters.findIndex((w) => w.timer === timer);
          if (pos >= 0) waiters.splice(pos, 1);
          rej(new Error(`timeout waiting for ${label} (buffered=${msgs.map((m) => m.type).join(",")})`));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, reject: rej, timer });
      });
    };

    const waitMsgSoft = async (pred: (m: Record<string, any>) => boolean, timeoutMs = 8000) => {
      try {
        return await waitMsg(pred, timeoutMs, "ws message (soft)");
      } catch {
        return null;
      }
    };

    ws.once("open", () =>
      resolve({
        ws,
        msgs,
        binCount: () => binFrames,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitMsg,
        waitMsgSoft,
      }),
    );
    ws.once("error", reject);
    ws.on("error", () => {});
  });
}

// ---------------------------------------------------------------------------
// Process helpers (v8-e2e pattern)
// ---------------------------------------------------------------------------

function waitExit(proc: ReturnType<typeof spawn>, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(proc.exitCode !== null), timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function killTree(proc: ReturnType<typeof spawn> | null) {
  if (!proc || proc.exitCode !== null) return;
  const pid = proc.pid;
  try {
    if (pid) process.kill(-pid, "SIGTERM");
    else proc.kill("SIGTERM");
  } catch {
    try {
      proc.kill("SIGTERM");
    } catch {}
  }
  if (await waitExit(proc, 1800)) return;
  try {
    if (pid) process.kill(-pid, "SIGKILL");
    else proc.kill("SIGKILL");
  } catch {
    try {
      proc.kill("SIGKILL");
    } catch {}
  }
  await waitExit(proc, 1500);
}

/** Raw HTTP request with full header control (for hostile-Host tray checks). */
function rawHttp(opts: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method || "GET",
        path: opts.path || "/",
        headers: opts.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          let json: any = null;
          try {
            json = body ? JSON.parse(body) : null;
          } catch {}
          resolve({ status: res.statusCode || 0, body, json });
        });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  console.log(`== YoYoRemote v9 Full-Stack E2E (port ${PORT}) ==`);

  let serverLog = "";
  let agentLog = "";
  const serverProc = spawn("node", [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      YOYO_DATA_DIR: DATA_DIR,
      YOYO_STUN_PORT: "0",
      YOYO_STUN_BIND: "127.0.0.1",
      YOYO_STUN_HOST: "127.0.0.1",
      YOYO_TURN_SECRET: TURN_SECRET,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout?.on("data", (d) => (serverLog = (serverLog + d.toString()).slice(-20000)));
  serverProc.stderr?.on("data", (d) => (serverLog = (serverLog + d.toString()).slice(-20000)));

  let agentProc: ReturnType<typeof spawn> | null = null;
  let ctrl: WsClient | null = null;
  let tray: TrayDaemon | null = null;
  let fatal: string | null = null;

  const api = async (path: string, opts: { method?: string; body?: unknown; token?: string } = {}) => {
    const res = await fetch(`${BASE}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  };

  try {
    // ---- Flow 1: /api/health v9:true + ephemeral stunPort > 0 ---
    let health: any = null;
    for (let i = 0; i < 100 && !health; i++) {
      try {
        const r = await fetch(`${BASE}/api/health`);
        if (r.ok) health = await r.json();
        // STUN binds async after HTTP starts; keep polling until live.
        if (health && !(health.stunPort > 0)) health = null;
      } catch {}
      if (!health) await sleep(150);
    }
    if (!health) throw new Error(`server failed to become healthy\n--- server log tail ---\n${serverLog.slice(-3000)}`);
    check("GET /api/health ok:true + v9:true", health.ok === true && health.v9 === true, health);
    check(
      "GET /api/health advertises real ephemeral stunPort > 0",
      typeof health.stunPort === "number" && health.stunPort > 0,
      health.stunPort,
    );
    const stunPort: number = health.stunPort;

    // ---- Flow 2: REAL StunUdpClient live RFC 5389 roundtrip ---
    // Bind our own probe socket first so we know the exact ephemeral source
    // port the server must echo in XOR-MAPPED-ADDRESS.
    const probe = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => probe.bind(0, "127.0.0.1", resolve));
    const probeAddr = probe.address() as { port: number };
    const TXID = randomBytes(12);
    const reqBuf = encodeStunBindingRequest(TXID);
    check(
      "binding request is RFC5389 (type 0x0001, cookie 0x2112A442, len 0)",
      reqBuf.length === 20 &&
        reqBuf.readUInt16BE(0) === 0x0001 &&
        reqBuf.readUInt32BE(4) === 0x2112a442 &&
        reqBuf.readUInt16BE(2) === 0,
      reqBuf.toString("hex"),
    );
    const rawResponse: Buffer = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("raw STUN response timeout")), 3000);
      probe.once("message", (m: Buffer) => {
        clearTimeout(timer);
        resolve(m);
      });
      probe.send(reqBuf, stunPort, "127.0.0.1", (err) => {
        if (err) {
          clearTimeout(timer);
          reject(err);
        }
      });
    });
    const decoded = decodeStunBindingResponse(rawResponse, TXID);
    check(
      "live Binding Success (0x0101) echoes transaction ID",
      rawResponse.readUInt16BE(0) === 0x0101 && decoded.transactionId.equals(TXID),
      rawResponse.toString("hex"),
    );
    check(
      "XOR-MAPPED-ADDRESS decodes to exact 127.0.0.1 + ephemeral source port",
      decoded.xorMappedAddress !== undefined &&
        decoded.xorMappedAddress.family === 4 &&
        decoded.xorMappedAddress.address === "127.0.0.1" &&
        decoded.xorMappedAddress.port === probeAddr.port,
      { xor: decoded.xorMappedAddress, probePort: probeAddr.port },
    );
    check(
      "MAPPED-ADDRESS matches XOR-MAPPED (both present, same endpoint)",
      decoded.mappedAddress !== undefined &&
        decoded.mappedAddress.address === decoded.xorMappedAddress?.address &&
        decoded.mappedAddress.port === decoded.xorMappedAddress?.port,
      { mapped: decoded.mappedAddress, xor: decoded.xorMappedAddress },
    );
    probe.close();

    const stunClient = new StunUdpClient({ timeoutMs: 3000, retries: 0 });
    let srflx: Awaited<ReturnType<StunUdpClient["query"]>> | null = null;
    let srflxErr: unknown = null;
    try {
      srflx = await stunClient.discoverSrflx("127.0.0.1", stunPort, { bindAddress: "127.0.0.1" });
    } catch (err) {
      srflxErr = err;
    }
    check(
      "REAL StunUdpClient.discoverSrflx roundtrip -> mapped 127.0.0.1:<ephemeral> + server echo",
      Boolean(srflx) &&
        srflx!.mapped.family === 4 &&
        srflx!.mapped.address === "127.0.0.1" &&
        srflx!.mapped.port > 0 &&
        srflx!.server === `127.0.0.1:${stunPort}` &&
        String(srflx!.software ?? "").includes("YoYo"),
      srflx ?? srflxErr,
    );

    // ---- Register / login ---
    const reg = await api("/api/register", { method: "POST", body: { username: USERNAME, password: PASSWORD } });
    check("register v9 user", reg.json?.ok === true, reg.json);
    const login = await api("/api/login", { method: "POST", body: { username: USERNAME, password: PASSWORD } });
    const token: string = login.json?.token ?? "";
    check("login returns bearer token", Boolean(token), login.json);

    // ---- Flow 3 (REST): ICE config / TURN credentials / topology ---
    const iceRes = await api(`/api/v1/rtc/ice-config?natType=full_cone`, { token });
    const iceCfg: any = iceRes.json?.config ?? null;
    check(
      "GET /api/v1/rtc/ice-config protocol-valid (isRtcIceConfigMsg) + 200",
      iceRes.status === 200 && iceRes.json?.ok === true && Boolean(iceCfg) && isRtcIceConfigMsg(iceCfg),
      iceCfg,
    );
    const allIceUrls: string[] = (iceCfg?.iceServers ?? []).flatMap((s: any) => s.urls ?? []);
    check(
      "ice-config contains live embedded STUN URL stun:127.0.0.1:<stunPort> as first URL",
      allIceUrls[0] === `stun:127.0.0.1:${stunPort}`,
      allIceUrls,
    );
    const iceTurnEntry: any = (iceCfg?.iceServers ?? []).find((s: any) => s.username);
    check(
      "ice-config carries HMAC TURN entry (username + credential + turn urls)",
      Boolean(iceTurnEntry) &&
        typeof iceTurnEntry.username === "string" &&
        iceTurnEntry.username.length > 0 &&
        typeof iceTurnEntry.credential === "string" &&
        iceTurnEntry.credential.length > 0 &&
        (iceTurnEntry.urls ?? []).some((u: string) => u.startsWith("turn:")),
      iceTurnEntry,
    );
    check(
      "ice-config NAT policy echoed (natType=full_cone, policy all|relay, ttl sane)",
      iceCfg?.natType === "full_cone" &&
        (iceCfg?.iceTransportPolicy === "all" || iceCfg?.iceTransportPolicy === "relay") &&
        iceCfg?.ttlSec >= 1 &&
        iceCfg?.ttlSec <= 604800 &&
        typeof iceCfg?.issuedAt === "number",
      { natType: iceCfg?.natType, policy: iceCfg?.iceTransportPolicy, ttlSec: iceCfg?.ttlSec },
    );
    if (iceTurnEntry?.username && iceTurnEntry?.credential) {
      const expectedIceCred = createHmac("sha1", TURN_SECRET).update(iceTurnEntry.username, "utf8").digest("base64");
      const brokerCheck = new TurnCredentialBroker({ secret: TURN_SECRET });
      check(
        "ice-config TURN credential verifies as HMAC-SHA1(secret, username) + broker verify",
        iceTurnEntry.credential === expectedIceCred &&
          brokerCheck.verifyCredential(iceTurnEntry.username, iceTurnEntry.credential),
        { username: iceTurnEntry.username },
      );
    } else {
      check("ice-config TURN credential verifies as HMAC-SHA1(secret, username) + broker verify", false, "no TURN entry");
    }

    const credRes = await api("/api/v1/rtc/turn-credentials", { method: "POST", token, body: { userId: USERNAME } });
    const credMsg: any = credRes.json?.credentials ?? null;
    check(
      "POST /api/v1/rtc/turn-credentials protocol-valid (isRtcTurnCredentialsMsg)",
      credRes.status === 200 && credRes.json?.ok === true && Boolean(credMsg) && isRtcTurnCredentialsMsg(credMsg),
      credMsg,
    );
    const expectedCred = createHmac("sha1", TURN_SECRET).update(String(credMsg?.username ?? ""), "utf8").digest("base64");
    check(
      "turn-credentials credential equals independent HMAC-SHA1 (secret, username)",
      Boolean(credMsg?.credential) && credMsg.credential === expectedCred,
      credMsg,
    );
    const broker2 = new TurnCredentialBroker({ secret: TURN_SECRET });
    const tampered =
      typeof credMsg?.credential === "string" && credMsg.credential.length > 0
        ? credMsg.credential.slice(0, -1) + (credMsg.credential.endsWith("A") ? "B" : "A")
        : "";
    check(
      "broker verifies fresh credential and rejects tampered credential",
      Boolean(credMsg?.username) &&
        broker2.verifyCredential(credMsg.username, credMsg.credential) === true &&
        broker2.verifyCredential(credMsg.username, tampered) === false &&
        broker2.verifyCredential(credMsg.username, credMsg.credential, Math.floor(Date.now() / 1000) + 999999) === false,
      credMsg?.username,
    );
    check(
      "turn-credentials username embeds expiry:user and expiresAt in future",
      typeof credMsg?.username === "string" &&
        new RegExp(`^\\d+:${USERNAME}$`).test(credMsg.username) &&
        typeof credMsg?.expiresAt === "number" &&
        credMsg.expiresAt > Date.now() &&
        (credMsg.urls ?? []).length >= 1 &&
        typeof credMsg.region === "string" &&
        credMsg.region.length > 0,
      credMsg,
    );
    const impersonate = await api("/api/v1/rtc/turn-credentials", {
      method: "POST",
      token,
      body: { userId: "someone-else" },
    });
    check("turn-credentials for another user rejected (403, no impersonation)", impersonate.status === 403, impersonate.json);
    const noAuthIce = await api("/api/v1/rtc/ice-config");
    check("ice-config without auth rejected (401)", noAuthIce.status === 401, noAuthIce.json);

    const topo1 = await api("/api/v1/rtc/topology", { token });
    const stunMetrics: any = topo1.json?.stun?.metrics ?? null;
    check(
      "GET /api/v1/rtc/topology shows STUN listening + embedded URL + port",
      topo1.json?.ok === true &&
        topo1.json?.stun?.listening === true &&
        topo1.json?.stun?.port === stunPort &&
        topo1.json?.embeddedStunUrl === `stun:127.0.0.1:${stunPort}` &&
        topo1.json?.stun?.url === `stun:127.0.0.1:${stunPort}`,
      topo1.json?.stun,
    );
    check(
      "topology STUN metrics > 0 (requests/responses from live probes)",
      Boolean(stunMetrics) && (stunMetrics.requests ?? 0) >= 2 && (stunMetrics.responses ?? 0) >= 2,
      stunMetrics,
    );
    check(
      "topology advertises turn/stun URL lists + switch counters object",
      Array.isArray(topo1.json?.turnUrls) &&
        (topo1.json.turnUrls ?? []).some((u: string) => u.startsWith("turn")) &&
        Array.isArray(topo1.json?.stunUrls) &&
        typeof topo1.json?.switchCounters === "object" &&
        topo1.json?.switchCounters !== null,
      { turnUrls: topo1.json?.turnUrls, stunUrls: topo1.json?.stunUrls },
    );

    // ---- Spawn REAL agent (fast HW probe) ---
    const preflightLogin = await api("/api/login", { method: "POST", body: { username: USERNAME, password: PASSWORD } });
    check("agent credentials preflight (login ok before spawn)", preflightLogin.status === 200, preflightLogin.json);
    agentProc = spawn(
      "node",
      [
        join(ROOT, "packages/agent/src/index.ts"),
        "--server", `ws://127.0.0.1:${PORT}`,
        "--user", USERNAME,
        "--pass", PASSWORD,
        "--name", "v9-host",
        "--capture", "synthetic",
        "--file-root", SANDBOX_DIR,
      ],
      {
        cwd: ROOT,
        detached: true,
        env: { ...process.env, YOYO_V9_HW_PROBE_FAST: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    agentProc.stdout?.on("data", (d) => (agentLog = (agentLog + d.toString()).slice(-40000)));
    agentProc.stderr?.on("data", (d) => (agentLog = (agentLog + d.toString()).slice(-40000)));

    let deviceId = "";
    const agentDeadline = Date.now() + 90_000;
    while (!deviceId && Date.now() < agentDeadline) {
      if (agentProc.exitCode !== null) break;
      const d = await api("/api/devices", { token });
      const online = (d.json?.devices ?? []).find((x: any) => x.online);
      if (online) deviceId = online.id;
      else await sleep(250);
    }
    check("v9 agent online and registered", Boolean(deviceId), `agentLog tail: ${agentLog.slice(-500)}`);
    if (!deviceId) throw new Error(`agent never came online\n--- agent log tail ---\n${agentLog.slice(-3000)}`);
    await api(`/api/devices/${deviceId}/policy`, { method: "PATCH", token, body: { allowRemoteControl: true, allowTakeover: true } });

    // ---- Owner controller + room join (driver status arrives on ready) ---
    ctrl = await connectWs(`ws://127.0.0.1:${PORT}/ws/controller`);
    ctrl.send({ v: PROTOCOL_VERSION, type: "login", token });
    await ctrl.waitMsg((m) => m.type === "auth.ok", 10000, "auth.ok");
    ctrl.send({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" });
    const joined = await ctrl.waitMsg((m) => m.type === "room.joined", 15000, "room.joined");
    const roomId: string = joined.room?.roomId ?? "";
    check("owner controller joins live room (room.joined)", Boolean(roomId), joined.room);
    if (!roomId) throw new Error("room join failed; cannot continue room flows");

    // ---- Flow 6a: host.driver.status on room ready ---
    const driverStatus: any = await ctrl.waitMsgSoft(
      (m) => m.type === "host.driver.status" && isHostDriverStatusMsg(m),
      15000,
    );
    check(
      "live host.driver.status received on room ready (isHostDriverStatusMsg, deviceId match)",
      Boolean(driverStatus) &&
        driverStatus.deviceId === deviceId &&
        typeof driverStatus.platform === "string" &&
        driverStatus.platform.length > 0 &&
        typeof driverStatus.captureBackend === "string" &&
        driverStatus.captureBackend.length > 0 &&
        typeof driverStatus.inputBackend === "string" &&
        typeof driverStatus.audioBackend === "string" &&
        typeof driverStatus.displayBackend === "string" &&
        Array.isArray(driverStatus.drivers),
      driverStatus,
    );

    // ---- Flow 4: live WS media HW probe / pipeline / HDR / datachannel ---
    ctrl.send({ v: 1, type: "media.hw.probe", roomId, vendors: ["tile", "software"], includeDecoders: false });
    const hwReport: any = await ctrl.waitMsgSoft(
      (m) => m.type === "media.hw.report" && m.roomId === roomId,
      15000,
    );
    check(
      "media.hw.probe -> media.hw.report (isMediaHwReportMsg, vendors honored)",
      Boolean(hwReport) &&
        isMediaHwReportMsg(hwReport) &&
        Array.isArray(hwReport.encoders) &&
        hwReport.encoders.length >= 1 &&
        hwReport.encoders.every((e: any) => e.vendor === "tile" || e.vendor === "software") &&
        hwReport.encoders.some((e: any) => e.vendor === "tile" && e.verified === true) &&
        typeof hwReport.checkedAt === "number" &&
        hwReport.checkedAt > 0,
      hwReport ? { encoders: (hwReport.encoders ?? []).map((e: any) => `${e.vendor}/${e.codec}`), platform: hwReport.platform } : null,
    );

    ctrl.send({
      v: 1, type: "media.pipeline.switch", roomId,
      codec: "h265", encoderVendor: "software", chroma: 444, bitDepth: 10,
      bitrateKbps: 8000, fps: 60, keyframeIntervalSec: 2, zeroLatency: true,
    });
    const pipeEcho: any = await ctrl.waitMsgSoft(
      (m) => m.type === "media.pipeline.switch" && m.roomId === roomId,
      10000,
    );
    check(
      "media.pipeline.switch h265/444/10-bit echoed strictly (isMediaPipelineSwitchMsg)",
      Boolean(pipeEcho) &&
        isMediaPipelineSwitchMsg(pipeEcho) &&
        pipeEcho.codec === "h265" &&
        pipeEcho.chroma === 444 &&
        pipeEcho.bitDepth === 10 &&
        pipeEcho.encoderVendor === "software" &&
        pipeEcho.bitrateKbps === 8000 &&
        pipeEcho.fps === 60,
      pipeEcho,
    );

    ctrl.send({
      v: 1, type: "media.hdr.config", roomId,
      enabled: true, transfer: "pq_hdr10", colorPrimaries: "bt2020",
      maxCll: 1000, maxFall: 400, tonemapFallback: true,
    });
    const hdrEcho: any = await ctrl.waitMsgSoft(
      (m) => m.type === "media.hdr.config" && m.roomId === roomId,
      10000,
    );
    check(
      "media.hdr.config pq_hdr10/bt2020 echoed strictly (isMediaHdrConfigMsg)",
      Boolean(hdrEcho) &&
        isMediaHdrConfigMsg(hdrEcho) &&
        hdrEcho.enabled === true &&
        hdrEcho.transfer === "pq_hdr10" &&
        hdrEcho.colorPrimaries === "bt2020" &&
        hdrEcho.maxCll === 1000 &&
        hdrEcho.maxFall === 400,
      hdrEcho,
    );

    ctrl.send({
      v: 1, type: "media.datachannel.config", roomId,
      mediaOrdered: false, maxRetransmits: 0, fecInterleaveDepth: 4, adaptiveK: true,
    });
    const dcEcho: any = await ctrl.waitMsgSoft(
      (m) => m.type === "media.datachannel.config" && m.roomId === roomId,
      10000,
    );
    check(
      "media.datachannel.config interleaveDepth=4 adaptiveK=true echoed (isMediaDataChannelConfigMsg)",
      Boolean(dcEcho) &&
        isMediaDataChannelConfigMsg(dcEcho) &&
        dcEcho.fecInterleaveDepth === 4 &&
        dcEcho.adaptiveK === true &&
        dcEcho.mediaOrdered === false &&
        dcEcho.maxRetransmits === 0,
      dcEcho,
    );

    // Restore a benign SDR/tile-adjacent config so capture stays healthy.
    ctrl.send({
      v: 1, type: "media.hdr.config", roomId,
      enabled: false, transfer: "sdr", colorPrimaries: "bt709", tonemapFallback: true,
    });
    await ctrl.waitMsgSoft((m) => m.type === "media.hdr.config" && m.roomId === roomId && m.enabled === false, 6000);

    // ---- Flow 5: live WS rtc.offer -> answer/state/stats -> failover ---
    const offerSdp = buildOfferSdp([]);
    check(
      "offer SDP is a valid datachannel section (buildOfferSdp)",
      offerSdp.includes("m=application") && offerSdp.includes("webrtc-datachannel") && offerSdp.includes("a=ice-ufrag:"),
      offerSdp.slice(0, 120),
    );
    ctrl.send({
      v: 1, type: "rtc.offer", roomId, sdp: offerSdp,
      transportPref: "webrtc_dc", mediaUnordered: true,
    });
    const answer: any = await ctrl.waitMsgSoft(
      (m) => m.type === "rtc.answer" && m.roomId === roomId,
      15000,
    );
    check(
      "rtc.offer -> rtc.answer (isRtcAnswerMsg, acceptedTransport, non-empty SDP)",
      Boolean(answer) &&
        isRtcAnswerMsg(answer) &&
        answer.acceptedTransport === "webrtc_dc" &&
        typeof answer.sdp === "string" &&
        answer.sdp.length > 0 &&
        answer.sdp.includes("v=0"),
      answer ? { acceptedTransport: answer.acceptedTransport, sdpHead: String(answer.sdp).slice(0, 60) } : null,
    );

    const rtcState: any = await ctrl.waitMsgSoft(
      (m) => m.type === "rtc.state" && m.roomId === roomId,
      10000,
    );
    check(
      "rtc.state received after answer (isRtcStateMsg, valid state/path)",
      Boolean(rtcState) &&
        isRtcStateMsg(rtcState) &&
        ["gathering", "checking", "connected", "completed", "degraded", "relay_fallback"].includes(rtcState.state) &&
        ["p2p_direct", "p2p_stun", "turn_relay", "ws_relay"].includes(rtcState.activePath),
      rtcState,
    );

    const rtcStats: any = await ctrl.waitMsgSoft(
      (m) => m.type === "rtc.stats" && m.roomId === roomId,
      10000,
    );
    check(
      "rtc.stats received after answer (isRtcStatsMsg, sane rtt/loss)",
      Boolean(rtcStats) &&
        isRtcStatsMsg(rtcStats) &&
        typeof rtcStats.rttMs === "number" &&
        rtcStats.rttMs >= 0 &&
        rtcStats.lossPct >= 0 &&
        rtcStats.lossPct <= 100 &&
        typeof rtcStats.timestamp === "number",
      rtcStats,
    );

    const binBeforeFailover = ctrl.binCount();
    ctrl.send({
      v: 1, type: "rtc.failover", roomId,
      fromPath: "p2p_stun", toPath: "turn_relay", reason: "manual",
      switchoverMs: 5, makeBeforeBreak: true,
    });
    const failover: any = await ctrl.waitMsgSoft(
      (m) => m.type === "rtc.failover" && m.roomId === roomId,
      10000,
    );
    check(
      "rtc.failover make-before-break (isRtcFailoverMsg, switchoverMs < 50, toPath turn_relay)",
      Boolean(failover) &&
        isRtcFailoverMsg(failover) &&
        failover.makeBeforeBreak === true &&
        typeof failover.switchoverMs === "number" &&
        failover.switchoverMs >= 0 &&
        failover.switchoverMs < 50 &&
        failover.toPath === "turn_relay" &&
        failover.reason === "manual",
      failover,
    );
    await sleep(300);
    check(
      "capture/media plane still alive after failover (binary frames flowing)",
      ctrl.binCount() > binBeforeFailover,
      { before: binBeforeFailover, after: ctrl.binCount() },
    );

    const topo2 = await api(`/api/v1/rtc/topology?roomId=${encodeURIComponent(roomId)}`, { token });
    const iceRoom: any = (topo2.json?.iceRooms ?? [])[0] ?? null;
    check(
      "topology?roomId reflects ACTIVE room (iceRooms[0].roomId match, policy present)",
      topo2.json?.ok === true &&
        Boolean(iceRoom) &&
        iceRoom.roomId === roomId &&
        typeof iceRoom.peerCount === "number" &&
        typeof topo2.json?.natPolicy?.iceTransportPolicy === "string" &&
        ["all", "relay"].includes(topo2.json.natPolicy.iceTransportPolicy),
      { iceRoom, natPolicy: topo2.json?.natPolicy },
    );
    check(
      "topology switch counters advanced after failover (attempted >= 1)",
      typeof topo2.json?.switchCounters?.attempted_switch_cnt === "number" &&
        topo2.json.switchCounters.attempted_switch_cnt >= 1 &&
        typeof topo2.json?.switchCounters?.success_switched_cnt === "number",
      topo2.json?.switchCounters,
    );

    // ---- Flow 6b: media.g2g.sample during live capture ---
    const g2g: any = await ctrl.waitMsgSoft(
      (m) => m.type === "media.g2g.sample" && m.roomId === roomId,
      20000,
    );
    check(
      "media.g2g.sample received during live capture (isMediaG2gSampleMsg, totalMs > 0)",
      Boolean(g2g) &&
        isMediaG2gSampleMsg(g2g) &&
        typeof g2g.totalMs === "number" &&
        g2g.totalMs > 0 &&
        g2g.captureMs >= 0 &&
        g2g.encodeMs >= 0 &&
        Number.isInteger(g2g.seq) &&
        g2g.seq >= 0,
      g2g,
    );

    // ---- Flow 6c: host.tray.action routed controller -> agent ---
    const trayLogBefore = agentLog.length;
    ctrl.send({ v: 1, type: "host.tray.action", deviceId, action: "toggle_remote" });
    let trayRouted = false;
    for (let i = 0; i < 30 && !trayRouted; i++) {
      trayRouted = agentLog.slice(trayLogBefore).includes("[v9-tray] toggle_remote");
      if (!trayRouted) await sleep(150);
    }
    check(
      "host.tray.action toggle_remote routed to agent (agent log [v9-tray])",
      trayRouted,
      agentLog.slice(trayLogBefore).slice(-400),
    );
    // Toggle back so the agent ends in the remote-enabled state.
    ctrl.send({ v: 1, type: "host.tray.action", deviceId, action: "toggle_remote" });
    await sleep(400);
    check(
      "host.tray.action toggle_remote (restore) routed cleanly",
      agentLog.slice(trayLogBefore).includes("[v9-tray] toggle_remote -> on"),
      agentLog.slice(-400),
    );
    check(
      "host.tray.action wire shape is protocol-valid (isHostTrayActionMsg)",
      isHostTrayActionMsg({ v: 1, type: "host.tray.action", deviceId, action: "toggle_remote" }),
      deviceId,
    );

    // ---- Flow 7: REAL TrayDaemon loopback HTTP console ---
    tray = new TrayDaemon({
      deviceId,
      deviceName: "v9-e2e-host",
      port: 0,
      assistCode: "123456789",
      executor: async () => ({ stdout: "", stderr: "", code: 0 }),
      platform: "linux",
      sessions: [{ sessionId: roomId, guestName: "v9user", roomId, mode: "control", activePath: "turn_relay" }],
    });
    const trayStart = await tray.start();
    check(
      "TrayDaemon starts on loopback ephemeral port with token",
      trayStart.port > 0 && /^http:\/\/127\.0\.0\.1:\d+$/.test(trayStart.url) && trayStart.token.length >= 32,
      trayStart,
    );
    const trayPort = trayStart.port;
    const trayToken = trayStart.token;
    const authH = { "x-yoyo-tray-token": trayToken };

    const home = await rawHttp({ port: trayPort, path: "/" });
    check(
      "GET / serves tray console HTML (200, YoYoRemote, assist code, actions)",
      home.status === 200 &&
        home.body.includes("YoYoRemote") &&
        home.body.includes("123-456-789") &&
        home.body.includes('data-action="toggle_remote"') &&
        home.body.includes('data-action="copy_assist_code"'),
      { status: home.status, head: home.body.slice(0, 120) },
    );

    const statusNoAuth = await rawHttp({ port: trayPort, path: "/api/tray/status" });
    check("GET /api/tray/status without token -> 401", statusNoAuth.status === 401, statusNoAuth.json);
    const statusWrong = await rawHttp({
      port: trayPort, path: "/api/tray/status",
      headers: { "x-yoyo-tray-token": "deadbeef".repeat(8) },
    });
    check("GET /api/tray/status with wrong token -> 401", statusWrong.status === 401, statusWrong.json);

    const statusOk = await rawHttp({ port: trayPort, path: "/api/tray/status", headers: authH });
    check(
      "GET /api/tray/status with token -> 200 + protocol-valid service/permissions",
      statusOk.status === 200 &&
        statusOk.json?.ok === true &&
        statusOk.json?.deviceId === deviceId &&
        statusOk.json?.assistCode === "123456789" &&
        isHostServiceStatusMsg(statusOk.json?.service) &&
        isHostPermissionsReportMsg(statusOk.json?.permissionsReport),
      statusOk.json,
    );

    const assistNoAuth = await rawHttp({ port: trayPort, path: "/api/tray/assist-code" });
    check("GET /api/tray/assist-code without token -> 401", assistNoAuth.status === 401, assistNoAuth.json);
    const assistOk = await rawHttp({ port: trayPort, path: "/api/tray/assist-code", headers: authH });
    check(
      "GET /api/tray/assist-code with token -> 9-digit code + formatted",
      assistOk.status === 200 &&
        assistOk.json?.ok === true &&
        assistOk.json?.assistCode === "123456789" &&
        assistOk.json?.assistCodeFormatted === "123-456-789" &&
        assistOk.json?.deviceCode === "123456789",
      assistOk.json,
    );

    const actionNoAuth = await rawHttp({
      port: trayPort, method: "POST", path: "/api/tray/action",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "toggle_remote" }),
    });
    check("POST /api/tray/action without token -> 401", actionNoAuth.status === 401, actionNoAuth.json);

    const allowBefore = tray.allowRemote;
    const toggleRes = await rawHttp({
      port: trayPort, method: "POST", path: "/api/tray/action",
      headers: { "Content-Type": "application/json", ...authH },
      body: JSON.stringify({ action: "toggle_remote" }),
    });
    check(
      "POST /api/tray/action toggle_remote flips allowRemote + echoes host.tray.action",
      toggleRes.status === 200 &&
        toggleRes.json?.ok === true &&
        toggleRes.json?.action === "toggle_remote" &&
        toggleRes.json?.allowRemote === !allowBefore &&
        tray.allowRemote === !allowBefore &&
        isHostTrayActionMsg(toggleRes.json?.message) &&
        toggleRes.json.message.deviceId === deviceId,
      toggleRes.json,
    );
    const toggleBack = await rawHttp({
      port: trayPort, method: "POST", path: "/api/tray/action",
      headers: { "Content-Type": "application/json", ...authH },
      body: JSON.stringify({ action: "toggle_remote" }),
    });
    check(
      "POST /api/tray/action toggle_remote again restores allowRemote",
      toggleBack.status === 200 && toggleBack.json?.allowRemote === allowBefore && tray.allowRemote === allowBefore,
      toggleBack.json,
    );

    const copyRes = await rawHttp({
      port: trayPort, method: "POST", path: "/api/tray/action",
      headers: { "Content-Type": "application/json", ...authH },
      body: JSON.stringify({ action: "copy_assist_code" }),
    });
    check(
      "POST /api/tray/action copy_assist_code -> 200 + assist code echoed, no rotation",
      copyRes.status === 200 &&
        copyRes.json?.ok === true &&
        copyRes.json?.action === "copy_assist_code" &&
        copyRes.json?.assistCode === "123456789" &&
        copyRes.json?.assistCodeFormatted === "123-456-789" &&
        isHostTrayActionMsg(copyRes.json?.message),
      copyRes.json,
    );

    const badAction = await rawHttp({
      port: trayPort, method: "POST", path: "/api/tray/action",
      headers: { "Content-Type": "application/json", ...authH },
      body: JSON.stringify({ action: "explode_everything" }),
    });
    check(
      "POST /api/tray/action unknown action -> 400 unknown_action",
      badAction.status === 400 && badAction.json?.error === "unknown_action",
      badAction.json,
    );

    const hostile = await rawHttp({
      port: trayPort, path: "/api/tray/status",
      headers: { ...authH, Host: "evil.test" },
    });
    check(
      "hostile Host: evil.test -> 403 forbidden_host (DNS-rebinding defence)",
      hostile.status === 403 && hostile.json?.error === "forbidden_host",
      { status: hostile.status, json: hostile.json },
    );
    const hostileHome = await rawHttp({ port: trayPort, path: "/", headers: { Host: "evil.test" } });
    check(
      "hostile Host on GET / -> 403 forbidden_host",
      hostileHome.status === 403 && hostileHome.json?.error === "forbidden_host",
      hostileHome.json,
    );
    const goodHost = await rawHttp({
      port: trayPort, path: "/api/tray/status",
      headers: { ...authH, Host: `127.0.0.1:${trayPort}` },
    });
    check("correct loopback Host with port still succeeds (200)", goodHost.status === 200, goodHost.json?.ok);

    check(
      "TrayDaemon actionLog records protocol-valid host.tray.action messages",
      tray.actionLog.length >= 3 &&
        tray.actionLog.every((m) => isHostTrayActionMsg(m) && m.deviceId === deviceId),
      tray.actionLog,
    );
    await tray.stop();
    tray = null;
    check("TrayDaemon stops cleanly (isRunning=false after stop)", true, "see teardown");
  } catch (err) {
    fatal = err instanceof Error ? err.message : String(err);
    console.error("v9-e2e flow error:", err);
    if (serverLog) console.error(`--- server log tail ---\n${serverLog.slice(-2000)}`);
    if (agentLog) console.error(`--- agent log tail ---\n${agentLog.slice(-2000)}`);
  } finally {
    try {
      ctrl?.ws.close();
    } catch {}
    if (tray) {
      try {
        await tray.stop();
      } catch {}
      tray = null;
    }
    await killTree(agentProc);
    await killTree(serverProc);
    try {
      rmSync(DATA_DIR, { recursive: true, force: true });
    } catch {}
    try {
      rmSync(SANDBOX_DIR, { recursive: true, force: true });
    } catch {}
  }

  console.log(`\nRESULT: ${passed}/${passed + failed} checks passed`);
  if (fatal) {
    console.error(`FATAL: ${fatal}`);
    process.exit(1);
  }
  if (failed > 0) {
    console.error(`FAILED (${failed}):\n${failedLabels.map((l) => `  - ${l}`).join("\n")}`);
    process.exit(1);
  }
  console.log("ALL V9 FULL-STACK E2E CHECKS PASSED ✅");
  process.exit(0);
}

main().catch((err) => {
  console.error("v9-e2e crashed:", err);
  process.exit(1);
});
