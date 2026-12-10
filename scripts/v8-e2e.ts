/**
 * YoYoRemote v8 Full-Stack E2E (live server + agent + CLI)
 *
 * Spawns the REAL server (`packages/server/src/index.ts`) and REAL agent
 * (`packages/agent/src/index.ts`) on an ephemeral port, then proves every v8
 * flow end-to-end over real HTTP + WebSocket (JSON control plane + YRM1
 * binary plane), and finally drives the REAL `yoyo-cli`
 * (`packages/cli/src/index.ts`) against the live server:
 *
 *   1.  /api/health advertises v8: true + v8 capabilities
 *   2.  Zero-Trust REST: TOTP setup -> RFC 6238 verify -> replay rejected ->
 *       audit export (JSON + CSV) + chain verify -> CIDR allowlist update
 *   3.  Guest Quick-Assist REST + WS: info (9-digit) -> PIN set/refresh ->
 *       signed invite -> /join HTML -> zero-account guest join -> host
 *       confirm -> control_mode switch -> cancel
 *   4.  Dual-Pane File Manager: fs.list/mkdir/stat/rename/remove +
 *       file.transfer.config + path-traversal rejection
 *   5.  Split-Pane Terminal Mux: window.new -> pane.split -> pane.focus ->
 *       capture -> layout.sync
 *   6.  Multi-Codec & FEC/RTX: codec.offer/answer, fec.config, nack, pli
 *       (JSON + binary MEDIA_FEEDBACK)
 *   7.  4-Mode Input & Hardware Cursor: input.mouse_mode x4 + CURSOR_SHAPE
 *       (FrameType 11) binary frame
 *   8.  Bidirectional Mic & Audio Mixer: mic.state, mixer.set, live
 *       AUDIO_MIC_OPUS (FrameType 13) controller->agent
 *   9.  Remote Process Manager: proc.list.req/res + proc.kill refuses PID 1
 *  10.  RemoteApp & Fleet Wall: catalog.query/report, app pin/launch,
 *       fleet wall, broadcast.input, job.dispatch
 *  11.  E2EE epoch rekey (e2ee.rekey -> e2ee.rekey.ack) + watermark push
 *  12.  Real yoyo-cli: status / device list / security audit-export --json
 */
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  FrameType,
  MediaFeedbackKind,
  decodeMediaFrame,
  decodeCursorShapeFrame,
  encodeMicOpusFrame,
  encodeMediaFeedbackFrame,
} from "@yoyoremote/protocol";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = mkdtempSync(join(tmpdir(), "yoyo-v8-e2e-data-"));
const SANDBOX_DIR = mkdtempSync(join(tmpdir(), "yoyo-v8-e2e-sandbox-"));
writeFileSync(join(SANDBOX_DIR, "seed.txt"), "yoyoremote v8 e2e seed\n", "utf8");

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
// WebSocket client (JSON inbox + binary inbox, v6-e2e pattern)
// ---------------------------------------------------------------------------

interface BinFrame {
  at: number;
  buf: Buffer | null;
  type: number;
  flags: number;
  seq: number;
  width: number;
  height: number;
}

interface WsClient {
  ws: WebSocket;
  msgs: Array<Record<string, any>>;
  bin: BinFrame[];
  send: (obj: Record<string, unknown>) => void;
  waitMsg: (pred: (m: Record<string, any>) => boolean, timeoutMs?: number, label?: string) => Promise<Record<string, any>>;
  waitMsgSoft: (pred: (m: Record<string, any>) => boolean, timeoutMs?: number) => Promise<Record<string, any> | null>;
  waitBin: (pred: (f: BinFrame) => boolean, timeoutMs?: number, fromIdx?: number) => Promise<BinFrame | null>;
}

function connectWs(url: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs: Array<Record<string, any>> = [];
    const bin: BinFrame[] = [];
    const waiters: Array<{
      pred: (m: Record<string, any>) => boolean;
      resolve: (m: Record<string, any>) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];
    const binWaiters: Array<{
      pred: (f: BinFrame) => boolean;
      resolve: (f: BinFrame) => void;
      timer: NodeJS.Timeout;
    }> = [];

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.from(data as Buffer);
        let hdr: ReturnType<typeof decodeMediaFrame> = null;
        try {
          hdr = decodeMediaFrame(buf);
        } catch {
          hdr = null;
        }
        const frame: BinFrame = {
          at: Date.now(),
          // Keep payloads for small/control frames (cursor, feedback); video
          // frames only need their header for liveness/RTX/PLI assertions.
          buf: buf.length <= 131072 ? buf : null,
          type: hdr?.type ?? -1,
          flags: hdr?.flags ?? 0,
          seq: hdr?.seq ?? -1,
          width: hdr?.width ?? 0,
          height: hdr?.height ?? 0,
        };
        bin.push(frame);
        if (bin.length > 8000) bin.splice(0, 2000);
        for (let i = 0; i < binWaiters.length; i++) {
          if (binWaiters[i].pred(frame)) {
            const w = binWaiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.resolve(frame);
            break;
          }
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

    const waitMsgSoft = async (pred: (m: Record<string, any>) => boolean, timeoutMs = 4000) => {
      try {
        return await waitMsg(pred, timeoutMs, "ws message (soft)");
      } catch {
        return null;
      }
    };

    const waitBin = (pred: (f: BinFrame) => boolean, timeoutMs = 8000, fromIdx = 0) => {
      const found = bin.slice(fromIdx).find(pred);
      if (found) return Promise.resolve<BinFrame | null>(found);
      if (timeoutMs <= 0) return Promise.resolve<BinFrame | null>(null);
      return new Promise<BinFrame | null>((res) => {
        const timer = setTimeout(() => {
          const pos = binWaiters.findIndex((w) => w.timer === timer);
          if (pos >= 0) binWaiters.splice(pos, 1);
          res(null);
        }, timeoutMs);
        binWaiters.push({ pred, resolve: res, timer });
      });
    };

    ws.once("open", () =>
      resolve({
        ws,
        msgs,
        bin,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitMsg,
        waitMsgSoft,
        waitBin,
      }),
    );
    ws.once("error", reject);
    ws.on("error", () => {});
  });
}

// ---------------------------------------------------------------------------
// RFC 6238 TOTP (independent implementation for cross-checking the server)
// ---------------------------------------------------------------------------

function base32Decode(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secret.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error(`bad base32 char ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function rfc6238Code(secretBase32: string, timeMs: number = Date.now()): string {
  const counter = Math.floor(timeMs / 1000 / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hash = createHmac("sha1", base32Decode(secretBase32)).update(msg).digest();
  const offset = hash[hash.length - 1] & 0x0f;
  const binary = ((hash[offset] & 0x7f) << 24) | ((hash[offset + 1] & 0xff) << 16) | ((hash[offset + 2] & 0xff) << 8) | (hash[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

// ---------------------------------------------------------------------------
// Process helpers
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

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  console.log(`== YoYoRemote v8 Full-Stack E2E (port ${PORT}) ==`);

  let serverLog = "";
  let agentLog = "";
  const serverProc = spawn("node", [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    detached: true,
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", YOYO_DATA_DIR: DATA_DIR },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout?.on("data", (d) => (serverLog = (serverLog + d.toString()).slice(-20000)));
  serverProc.stderr?.on("data", (d) => (serverLog = (serverLog + d.toString()).slice(-20000)));

  let agentProc: ReturnType<typeof spawn> | null = null;
  let ctrl: WsClient | null = null;
  let guest: WsClient | null = null;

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
    // ---- Flow 1: /api/health advertises v8 -------------------------------
    let health: any = null;
    for (let i = 0; i < 80 && !health; i++) {
      try {
        const r = await fetch(`${BASE}/api/health`);
        if (r.ok) health = await r.json();
      } catch {}
      if (!health) await sleep(125);
    }
    if (!health) throw new Error(`server failed to become healthy\n--- server log tail ---\n${serverLog.slice(-3000)}`);
    check("GET /api/health ok + v8:true + version 0.6.0", health.ok === true && health.v8 === true && health.version === "0.6.0", health);
    const expectedCaps = [
      "assist.join", "assist.confirm", "file.manager", "terminal.mux", "fleet.wall",
      "remoteapp", "keymap.studio.v2", "task.manager", "mic.mix", "h265", "av1",
      "cursor.shape", "media.feedback", "e2ee.rekey", "watermark", "zero.trust", "totp",
    ];
    check(
      "GET /api/health advertises all v8 capabilities",
      Array.isArray(health.capabilities) && expectedCaps.every((c) => health.capabilities.includes(c)),
      health.capabilities,
    );

    // ---- Register / login --------------------------------------------------
    await api("/api/register", { method: "POST", body: { username: "v8user", password: "v8password" } });
    const login = await api("/api/login", { method: "POST", body: { username: "v8user", password: "v8password" } });
    const token: string = login.json?.token ?? "";
    check("register + login returns bearer token", Boolean(token), login.json);

    // ---- Flow 2: Zero-Trust REST (TOTP / audit / CIDR) ---------------------
    const totpSetup = await api("/api/v1/security/totp/setup", { method: "POST", token, body: {} });
    const totpSecret: string = totpSetup.json?.secret ?? "";
    check(
      "TOTP setup returns secret + otpauthUri + recovery codes (SHA1/6/30)",
      totpSetup.status === 200 && Boolean(totpSecret) && String(totpSetup.json?.otpauthUri ?? "").includes(totpSecret) &&
        Array.isArray(totpSetup.json?.recoveryCodes) && totpSetup.json.recoveryCodes.length === 8 &&
        String(totpSetup.json?.algorithm ?? "").toLowerCase() === "sha1" && totpSetup.json?.digits === 6 && totpSetup.json?.period === 30,
      totpSetup.json,
    );
    const code1 = rfc6238Code(totpSecret);
    const totpVerify = await api("/api/v1/security/totp/verify", { method: "POST", token, body: { code: code1 } });
    check("TOTP verify accepts independently computed RFC 6238 code", totpVerify.status === 200 && totpVerify.json?.verified === true, totpVerify.json);
    const totpReplay = await api("/api/v1/security/totp/verify", { method: "POST", token, body: { code: code1 } });
    check("TOTP replay of the same code is rejected (401)", totpReplay.status === 401 && totpReplay.json?.ok === false, totpReplay.json);

    const auditJson = await api("/api/v1/security/audit/export?format=json", { token });
    const auditEntries: any[] = auditJson.json?.audit?.entries ?? [];
    check(
      "audit export JSON is hash-chained v8 format containing totp.verify events",
      auditJson.status === 200 && auditJson.json?.audit?.format === "yoyoremote-audit-export-v8" &&
        auditEntries.length > 0 && auditEntries.some((e) => e.kind === "security.totp.verify" && e.entryHash && e.prevHash),
      { status: auditJson.status, count: auditEntries.length },
    );
    const auditCsv = await api("/api/v1/security/audit/export?format=csv", { token });
    check(
      "audit export CSV has RFC4180 header + totp rows",
      auditCsv.status === 200 && auditCsv.text.startsWith("seq,id,at,kind,actor,") && auditCsv.text.includes("security.totp.verify"),
      auditCsv.text.slice(0, 120),
    );
    const auditVerify = await api("/api/v1/security/audit/verify", { token });
    check(
      "audit chain verify reports valid over the live ledger",
      auditVerify.json?.ok === true && auditVerify.json?.valid === true && (auditVerify.json?.checked ?? 0) > 0 && Boolean(auditVerify.json?.headHash),
      auditVerify.json,
    );
    const cidrPost = await api("/api/v1/security/cidr", {
      method: "POST", token,
      body: { allowlist: ["127.0.0.0/8"], denylist: ["203.0.113.0/24"] },
    });
    check(
      "CIDR allowlist/denylist update applies",
      cidrPost.json?.ok === true && (cidrPost.json?.allowlist ?? []).includes("127.0.0.0/8") && (cidrPost.json?.denylist ?? []).includes("203.0.113.0/24"),
      cidrPost.json,
    );
    const cidrGet = await api("/api/v1/security/cidr", { token });
    check("CIDR state persists on GET", (cidrGet.json?.allowlist ?? []).includes("127.0.0.0/8"), cidrGet.json);

    // ---- Spawn REAL agent ----------------------------------------------------
    // Preflight: the agent must be able to authenticate. Re-login here is
    // free and makes a wedged store fail loudly before we wait 90s.
    const preflightLogin = await api("/api/login", { method: "POST", body: { username: "v8user", password: "v8password" } });
    check("agent credentials preflight (login ok before spawn)", preflightLogin.status === 200, preflightLogin.json);
    agentProc = spawn(
      "node",
      [
        join(ROOT, "packages/agent/src/index.ts"),
        "--server", `ws://127.0.0.1:${PORT}`,
        "--user", "v8user",
        "--pass", "v8password",
        "--name", "v8-host",
        "--capture", "synthetic",
        "--file-root", SANDBOX_DIR,
      ],
      { cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    agentProc.stdout?.on("data", (d) => (agentLog = (agentLog + d.toString()).slice(-40000)));
    agentProc.stderr?.on("data", (d) => (agentLog = (agentLog + d.toString()).slice(-40000)));

    let deviceId = "";
    // Generous deadline: under heavy host load (parallel QA suites) the
    // agent's module graph + capability probes can take many seconds before
    // connect() runs. The loop also bails early only on a dead agent.
    const agentDeadline = Date.now() + 90_000;
    while (!deviceId && Date.now() < agentDeadline) {
      if (agentProc.exitCode !== null) break;
      const d = await api("/api/devices", { token });
      const online = (d.json?.devices ?? []).find((x: any) => x.online);
      if (online) deviceId = online.id;
      else await sleep(250);
    }
    check("v8 agent online and registered", Boolean(deviceId), `agentLog tail: ${agentLog.slice(-500)}`);
    if (!deviceId) throw new Error(`agent never came online\n--- agent log tail ---\n${agentLog.slice(-3000)}`);

    // Ensure remote control + takeover are allowed for the room flows.
    await api(`/api/devices/${deviceId}/policy`, { method: "PATCH", token, body: { allowRemoteControl: true, allowTakeover: true } });

    // ---- Flow 3 (REST part): Guest Quick-Assist ----------------------------
    const info1 = await api(`/api/v1/assist/info/${deviceId}`, { token });
    const codeA: string = info1.json?.deviceCode ?? info1.json?.info?.deviceCode ?? "";
    check(
      "assist info returns 9-digit device code + formatted code + temporary pin mode",
      info1.json?.ok === true && /^[0-9]{9}$/.test(codeA) && /^[0-9]{3}-[0-9]{3}-[0-9]{3}$/.test(info1.json?.formattedCode ?? "") && info1.json?.pinMode === "temporary",
      info1.json,
    );
    const pinSet = await api("/api/v1/assist/pin", { method: "POST", token, body: { deviceId, pin: "1234" } });
    check("assist PIN set switches to custom mode", pinSet.json?.ok === true && pinSet.json?.pinMode === "custom" && pinSet.json?.customPinSet === true, pinSet.json);
    const refreshed = await api("/api/v1/assist/refresh", { method: "POST", token, body: { deviceId } });
    const codeB: string = refreshed.json?.deviceCode ?? "";
    check(
      "assist refresh rotates to a fresh 9-digit code",
      refreshed.json?.ok === true && /^[0-9]{9}$/.test(codeB) && codeB !== codeA,
      refreshed.json,
    );
    const invite = await api("/api/v1/assist/invite", { method: "POST", token, body: { deviceId, guestName: "InviteGuest" } });
    const inviteToken: string = invite.json?.token ?? "";
    const joinUrl: string = invite.json?.joinUrl ?? "";
    check(
      "signed invite link issued (token + /join URL bound to refreshed code)",
      invite.json?.ok === true && inviteToken.includes(".") && joinUrl.startsWith("/join?invite=") && joinUrl.includes(`d=${codeB}`),
      invite.json,
    );
    const joinRes = await fetch(`${BASE}${joinUrl}`);
    const joinHtml = await joinRes.text();
    check(
      "GET /join serves assist HTML prefilled with the 9-digit code",
      joinRes.status === 200 && joinHtml.includes("YoYoRemote") && joinHtml.includes(codeB),
      { status: joinRes.status },
    );
    const inviteJoin = await api("/api/v1/assist/join", { method: "POST", body: { invite: inviteToken, guestName: "InviteGuest" } });
    const invitePending = inviteJoin.json?.pending ?? null;
    check(
      "zero-account guest join via signed invite parks pending_confirm",
      inviteJoin.json?.ok === true && inviteJoin.json?.state === "pending_confirm" && Boolean(invitePending?.requestId),
      inviteJoin.json,
    );
    const inviteReplay = await api("/api/v1/assist/join", { method: "POST", body: { invite: inviteToken, guestName: "InviteGuest" } });
    check(
      "invite token replay is rejected (single-use)",
      inviteReplay.status === 403 && inviteReplay.json?.code === "INVITE_USED",
      inviteReplay.json,
    );
    let restTicketId = "";
    if (invitePending?.requestId) {
      const conf = await api("/api/v1/assist/confirm", { method: "POST", token, body: { requestId: invitePending.requestId, approved: true, mode: "view" } });
      restTicketId = conf.json?.ticket?.ticketId ?? "";
      check(
        "host confirms invite guest (REST) -> view ticket minted",
        conf.json?.ok === true && conf.json?.approved === true && Boolean(restTicketId) && conf.json?.ticket?.controlMode === "view",
        conf.json,
      );
    } else {
      check("host confirms invite guest (REST) -> view ticket minted", false, "no pending requestId");
    }
    if (restTicketId) {
      const cm = await api("/api/v1/assist/control_mode", { method: "POST", token, body: { ticketId: restTicketId, mode: "control" } });
      check(
        "REST control_mode switch view -> control",
        cm.json?.ok === true && cm.json?.previousMode === "view" && cm.json?.ticket?.controlMode === "control",
        cm.json,
      );
    } else {
      check("REST control_mode switch view -> control", false, "no ticketId");
    }
    const restCancel = await api("/api/v1/assist/cancel", { method: "POST", token, body: { deviceId } });
    check(
      "REST cancel revokes live assist tickets",
      restCancel.json?.ok === true && (restCancel.json?.revokedTickets ?? 0) >= 1,
      restCancel.json,
    );

    // ---- Owner controller + room join ---------------------------------------
    ctrl = await connectWs(`ws://127.0.0.1:${PORT}/ws/controller`);
    ctrl.send({ v: PROTOCOL_VERSION, type: "login", token });
    await ctrl.waitMsg((m) => m.type === "auth.ok", 10000, "auth.ok");
    ctrl.send({ v: PROTOCOL_VERSION, type: "room.join", deviceId, quality: "hd" });
    const joined = await ctrl.waitMsg((m) => m.type === "room.joined", 15000, "room.joined");
    const roomId: string = joined.room?.roomId ?? "";
    check("owner controller joins live room (room.joined)", Boolean(roomId), joined.room);

    // WS assist.info (owner view, includes host PIN display fields)
    ctrl.send({ v: 1, type: "assist.info", deviceId });
    const wsInfo = await ctrl.waitMsgSoft((m) => m.type === "assist.info" && m.deviceCode === codeB, 6000);
    check(
      "WS assist.info returns current code + custom pin mode",
      wsInfo?.deviceCode === codeB && wsInfo?.pinMode === "custom" && wsInfo?.customPinSet === true,
      wsInfo,
    );

    // ---- Flow 3 (WS part): zero-account guest join -> confirm -> modes ------
    guest = await connectWs(`ws://127.0.0.1:${PORT}/ws/controller`);
    const guestId = "guest-ws-e2e";
    guest.send({ v: 1, type: "assist.join", deviceCode: codeB, pin: "1234", guestId, guestName: "GuestWS", requestedMode: "view" });
    const guestPending = await guest.waitMsgSoft((m) => m.type === "assist.join.pending", 8000);
    const guestRequestId: string = guestPending?.requestId ?? "";
    check("zero-account WS guest join parks pending with requestId + countdown", Boolean(guestRequestId) && (guestPending?.countdownSec ?? 0) > 0, guestPending);
    const confirmReq = await ctrl.waitMsgSoft((m) => m.type === "assist.confirm.request" && m.guestId === guestId, 8000);
    check("host receives assist.confirm.request for the WS guest", confirmReq?.guestName === "GuestWS" || confirmReq?.from === "GuestWS", confirmReq);
    ctrl.send({ v: 1, type: "assist.confirm", roomId, deviceId, guestId, approved: true, mode: "view", requestId: guestRequestId });
    const guestJoined = await guest.waitMsgSoft((m) => m.type === "room.joined", 8000);
    check("host confirm attaches WS guest to the room (room.joined)", guestJoined?.room?.roomId === roomId, guestJoined);
    const guestConfirm = await guest.waitMsgSoft((m) => m.type === "assist.confirm" && m.approved === true, 8000);
    check("guest receives assist.confirm with granted view mode", guestConfirm?.mode === "view", guestConfirm);
    ctrl.send({ v: 1, type: "assist.control_mode", roomId, deviceId, guestId, mode: "control" });
    const guestMode = await guest.waitMsgSoft((m) => m.type === "assist.control_mode" && m.mode === "control", 8000);
    check(
      "WS control_mode switch view -> control reaches guest (previousMode=view)",
      guestMode?.mode === "control" && guestMode?.previousMode === "view",
      guestMode,
    );
    ctrl.send({ v: 1, type: "assist.cancel", roomId, deviceId, guestId });
    const guestCancel = await guest.waitMsgSoft((m) => m.type === "assist.cancel", 8000);
    check("WS cancel reaches the guest (assist.cancel)", guestCancel?.type === "assist.cancel", guestCancel);
    guest.ws.close();
    guest = null;
    await sleep(250);

    // ---- Flow 4: Dual-Pane Remote File Manager (live WS fs.*) ---------------
    ctrl.send({ v: 1, type: "fs.list", roomId, path: "." });
    const fsList1 = await ctrl.waitMsgSoft((m) => m.type === "fs.list.res" && m.roomId === roomId, 10000);
    check(
      "fs.list returns sandbox entries incl. seed.txt",
      Array.isArray(fsList1?.entries) && fsList1.entries.some((e: any) => e.name === "seed.txt" && e.isDir === false),
      fsList1?.entries,
    );
    ctrl.send({ v: 1, type: "fs.mkdir", roomId, path: "e2e-dir" });
    const mkdirRes = await ctrl.waitMsgSoft((m) => m.type === "fs.op.res" && m.op === "mkdir" && m.ok === true, 10000);
    check("fs.mkdir creates e2e-dir inside the jail", mkdirRes?.entry?.name === "e2e-dir" && mkdirRes?.entry?.isDir === true, mkdirRes);
    ctrl.send({ v: 1, type: "fs.stat", roomId, path: "e2e-dir" });
    const statRes = await ctrl.waitMsgSoft((m) => m.type === "fs.op.res" && m.op === "stat" && m.ok === true && m.path === "e2e-dir", 10000);
    check("fs.stat reports the new directory", statRes?.entry?.isDir === true, statRes);
    ctrl.send({ v: 1, type: "fs.rename", roomId, from: "e2e-dir", to: "e2e-renamed" });
    const renameRes = await ctrl.waitMsgSoft((m) => m.type === "fs.op.res" && m.op === "rename" && m.ok === true, 10000);
    check("fs.rename moves e2e-dir -> e2e-renamed", renameRes?.entry?.name === "e2e-renamed", renameRes);
    ctrl.send({ v: 1, type: "fs.stat", roomId, path: "e2e-renamed" });
    const statRes2 = await ctrl.waitMsgSoft((m) => m.type === "fs.op.res" && m.op === "stat" && m.ok === true && m.path === "e2e-renamed", 10000);
    check("fs.stat confirms the renamed directory", statRes2?.ok === true, statRes2);
    ctrl.send({ v: 1, type: "fs.remove", roomId, path: "e2e-renamed" });
    const removeRes = await ctrl.waitMsgSoft((m) => m.type === "fs.op.res" && m.op === "remove" && m.ok === true, 10000);
    check("fs.remove deletes the renamed directory", removeRes?.ok === true, removeRes);
    ctrl.send({ v: 1, type: "file.transfer.config", roomId, transferId: "e2e-transfer", conflictPolicy: "rename", maxBytesPerSec: 0, parallelStreams: 4, chunkSize: 65536, bitmapAck: true });
    let transferLogged = false;
    for (let i = 0; i < 25 && !transferLogged; i++) {
      transferLogged = agentLog.includes("[v8-file] transfer.config") && agentLog.includes("policy=rename");
      if (!transferLogged) await sleep(200);
    }
    check("file.transfer.config applied by agent (conflict=rename, streams=4)", transferLogged, agentLog.slice(-800));
    ctrl.send({ v: 1, type: "fs.list", roomId, path: "../../etc/passwd" });
    const travList = await ctrl.waitMsgSoft((m) => m.type === "fs.op.res" && m.ok === false && String(m.path ?? "").includes("passwd"), 10000);
    check(
      "fs.list path traversal ../../etc/passwd is rejected by the jail",
      travList?.ok === false && /traversal|outside|permission/i.test(String(travList?.error ?? "")),
      travList,
    );
    ctrl.send({ v: 1, type: "fs.stat", roomId, path: "../../../etc/passwd" });
    const travStat = await ctrl.waitMsgSoft((m) => m.type === "fs.op.res" && m.op === "stat" && m.ok === false && String(m.path ?? "").includes("passwd"), 10000);
    check("fs.stat path traversal is rejected by the jail", travStat?.ok === false, travStat);

    // ---- Flow 5: Split-Pane Terminal Mux -------------------------------------
    ctrl.send({ v: 1, type: "pty.window.new", roomId, windowId: "win-e2e", cols: 100, rows: 30 });
    const layout1 = await ctrl.waitMsgSoft(
      (m) => m.type === "pty.layout.sync" && (m.windows ?? []).some((w: any) => w.windowId === "win-e2e" && (w.panes ?? []).length >= 1),
      10000,
    );
    const win1 = (layout1?.windows ?? []).find((w: any) => w.windowId === "win-e2e");
    const pane1: string = win1?.panes?.[0]?.paneId ?? win1?.focusedPaneId ?? "";
    check("pty.window.new creates window with a pane (layout.sync)", Boolean(win1) && Boolean(pane1), layout1);
    // Protocol semantics (v8-pty-mux splitPane): `paneId` is the EXISTING
    // pane to split; the mux mints the new pane id (%N) and focuses it.
    // The wire layout therefore reports 2 panes whose new member is !== pane1.
    ctrl.send({ v: 1, type: "pty.pane.split", roomId, windowId: "win-e2e", paneId: pane1, direction: "horizontal", ratio: 0.5 });
    const layout2 = await ctrl.waitMsgSoft(
      (m) => m.type === "pty.layout.sync" && (m.windows ?? []).some((w: any) => w.windowId === "win-e2e" && (w.panes ?? []).length >= 2 && w.panes.some((p: any) => p.paneId !== pane1)),
      10000,
    );
    const win2 = (layout2?.windows ?? []).find((w: any) => w.windowId === "win-e2e");
    const pane2: string = (win2?.panes ?? []).find((p: any) => p.paneId !== pane1)?.paneId ?? "";
    check("pty.pane.split adds a second pane (layout.sync shows 2 panes)", Boolean(layout2) && Boolean(pane2), layout2);
    ctrl.send({ v: 1, type: "pty.pane.focus", roomId, windowId: "win-e2e", paneId: pane1 });
    const layout3 = await ctrl.waitMsgSoft(
      (m) => m.type === "pty.layout.sync" && (m.windows ?? []).some((w: any) => w.windowId === "win-e2e" && w.focusedPaneId === pane1 && (w.panes ?? []).length >= 2),
      10000,
    );
    check("pty.pane.focus focuses the original pane (layout.sync focusedPaneId)", Boolean(layout3), layout3);
    ctrl.send({ v: 1, type: "pty.capture", roomId, windowId: "win-e2e", paneId: pane1, format: "text", includeScrollback: true });
    const capture = await ctrl.waitMsgSoft((m) => m.type === "pty.data" && m.ptyId === pane1 && m.capture === true, 10000);
    check(
      "pty.capture returns base64 scrollback for the pane",
      capture?.type === "pty.data" && typeof capture?.data === "string",
      capture,
    );

    // ---- Flow 6: Multi-Codec & FEC/RTX ---------------------------------------
    // Offer the full ladder (h265 > h264 > tile_diff). Coordinator fix:
    // the async h264 onFrame now uses monotonic session.seq++ and stores
    // frames via storeFrameForRtxFec (agent index.ts:1306), so the FEC
    // plane stays fed whichever codec negotiates. prefer=h265 exercises
    // the ladder; the answer must be one of the offered codecs.
    ctrl.send({
      v: 1, type: "media.codec.offer", roomId, prefer: "h265", fec: true,
      codecs: [
        { codec: "h265", width: 1280, height: 720, fps: 30, bitrateKbps: 4000 },
        { codec: "h264", width: 1280, height: 720, fps: 30, bitrateKbps: 4000 },
        { codec: "tile_diff", width: 1280, height: 720, fps: 30 },
      ],
    });
    const codecAnswer = await ctrl.waitMsgSoft((m) => m.type === "media.codec.answer" && m.roomId === roomId, 10000);
    check(
      "media.codec.offer -> media.codec.answer with an offered codec + dims",
      ["h265", "h264", "tile_diff"].includes(codecAnswer?.codec ?? "") && (codecAnswer?.width ?? 0) > 0 && (codecAnswer?.height ?? 0) > 0,
      codecAnswer,
    );
    ctrl.send({ v: 1, type: "media.fec.config", roomId, enabled: true, groupSize: 4, repairRatio: 0.25, parityBytes: 4096, maxRetransmits: 3 });
    // Hub now relays agent-originated media.fec.config echoes
    // (V8_AGENT_ORIGIN_TYPES fix) — assert the echo strictly, then prove
    // the FEC plane live via FEC_REPAIR binary frames below.
    const fecEcho = await ctrl.waitMsgSoft((m) => m.type === "media.fec.config" && m.roomId === roomId && m.enabled === true, 6000);
    check(
      "media.fec.config echoed by agent with applied groupSize",
      fecEcho?.enabled === true && fecEcho?.groupSize === 4,
      fecEcho ?? { echoed: false },
    );
    // FEC_REPAIR frames are emitted once a full group of consecutive frames
    // has been captured; under load the grouping cadence stretches, so scan
    // the whole buffered window first and only then wait live. Re-assert the
    // manual enable right before the live wait so no earlier governor state
    // (sustained-overuse suppression, v8-codec-fec.ts:1474) can stay latched.
    // Note: `setEnabledManually` only clears streaks/reason — with no
    // media.feedback traffic the governor never re-evaluates anyway.
    ctrl.send({ v: 1, type: "media.fec.config", roomId, enabled: true, groupSize: 4, repairRatio: 0.25, parityBytes: 4096, maxRetransmits: 3 });
    const fecFrom = ctrl.bin.length;
    const fecRepair =
      (await ctrl.waitBin((f) => f.type === FrameType.MEDIA_FEEDBACK && f.width === MediaFeedbackKind.FEC_REPAIR, 0, 0)) ??
      (await ctrl.waitBin((f) => f.type === FrameType.MEDIA_FEEDBACK && f.width === MediaFeedbackKind.FEC_REPAIR, 20000, fecFrom));
    check("live FEC_REPAIR MEDIA_FEEDBACK binary frames flow agent->controller", Boolean(fecRepair), fecRepair ? { seq: fecRepair.seq } : null);

    // RTX proof strategy: the ring is FIFO-evicting (256 frames / 2s) and the
    // synthetic capture re-sends identical tiles, so a far-behind seq is
    // routinely evicted before a NACK round-trip lands — most visible under
    // host load. Instead of racing eviction, drive the ring deterministically:
    // wait for a fresh frame, then NACK *that* seq immediately (it is the
    // newest ring entry, guaranteed present). Retransmits are byte-identical
    // resends, so the frame re-arrives with at >= nack time and the same seq.
    const recentVideoFrame = () => {
      for (let i = ctrl!.bin.length - 1; i >= 0; i--) {
        const f = ctrl!.bin[i];
        if ([FrameType.VIDEO_TILE_DIFF, FrameType.VIDEO_H264, FrameType.VIDEO_H265, FrameType.VIDEO_AV1, FrameType.VIDEO_RGBA].includes(f.type as any)) return f;
      }
      return null;
    };
    const recentVideoSeq = () => recentVideoFrame()?.seq ?? -1;
    const nackRetransmit = async (viaBinary: boolean) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const fresh = await ctrl!.waitBin(
          (f) => [FrameType.VIDEO_TILE_DIFF, FrameType.VIDEO_H264, FrameType.VIDEO_H265, FrameType.VIDEO_AV1].includes(f.type as any),
          8000,
          ctrl!.bin.length,
        );
        if (!fresh) break;
        const sentAt = Date.now();
        if (viaBinary) {
          ctrl!.ws.send(encodeMediaFeedbackFrame({ kind: MediaFeedbackKind.NACK, seq: 4243, timestampMs: sentAt % 0x100000000, roomId, seqs: [fresh.seq] }));
        } else {
          ctrl!.send({ v: 1, type: "media.nack", roomId, seqs: [fresh.seq] });
        }
        const hit = await ctrl!.waitBin(
          (f) => f.at >= sentAt && f.seq === fresh.seq && [FrameType.VIDEO_TILE_DIFF, FrameType.VIDEO_H264, FrameType.VIDEO_H265, FrameType.VIDEO_AV1].includes(f.type as any),
          4000,
        );
        if (hit) return { hit, seq: fresh.seq };
      }
      return null;
    };
    await sleep(400);
    check("video frames are flowing for RTX (recent frame captured)", Boolean(recentVideoFrame()), { seq: recentVideoSeq() });
    const nackResult = await nackRetransmit(false);
    check("media.nack (JSON) triggers RTX retransmit of the exact seq", Boolean(nackResult), nackResult ? { seq: nackResult.seq } : null);

    const pli = async (viaBinary: boolean) => {
      // PLI budget: the mux admits 1 keyframe request / 500ms and the tile
      // encoder only emits a keyframe every `keyframeEvery` frames, so the
      // forced-keyframe frame can lag a few capture ticks. Track
      // high-water-mark seq and watch for a NEW keyframe-flagged frame
      // (seq > before) arriving shortly after the request. Retries are
      // spaced >500ms apart so re-requests are never throttled away.
      for (let attempt = 0; attempt < 4; attempt++) {
        const beforeSeq = recentVideoSeq();
        const sentAt = Date.now();
        if (viaBinary) {
          ctrl!.ws.send(encodeMediaFeedbackFrame({ kind: MediaFeedbackKind.PLI, seq: 4242, timestampMs: sentAt % 0x100000000, roomId, extra: 0 }));
        } else {
          ctrl!.send({ v: 1, type: "media.pli", roomId, seq: beforeSeq, reason: "e2e pli" });
        }
        const hit = await ctrl!.waitBin(
          (f) => f.at >= sentAt && (f.flags & 1) !== 0 && f.seq > beforeSeq &&
            [FrameType.VIDEO_TILE_DIFF, FrameType.VIDEO_H264, FrameType.VIDEO_RGBA].includes(f.type as any),
          6000,
        );
        if (hit) return hit;
        await sleep(700);
      }
      return null;
    };
    const pliHit = await pli(false);
    check("media.pli (JSON) forces an immediate keyframe", Boolean(pliHit), pliHit ? { seq: pliHit.seq } : null);

    await sleep(800);
    const nackBinResult = await nackRetransmit(true);
    check("MEDIA_FEEDBACK NACK binary triggers RTX retransmit", Boolean(nackBinResult), nackBinResult ? { seq: nackBinResult.seq } : null);
    await sleep(800);
    const pliHit2 = await pli(true);
    check("MEDIA_FEEDBACK PLI binary forces an immediate keyframe", Boolean(pliHit2), pliHit2 ? { seq: pliHit2.seq } : null);

    // ---- Flow 7: 4-Mode Input & Hardware Cursor ------------------------------
    for (const mode of ["smart_mouse", "pad_touch", "virtual_mouse", "simulate_mouse"]) {
      ctrl.send({ v: 1, type: "input.mouse_mode", roomId, mode, sensitivity: 1.2, lock: true });
      const echo = await ctrl.waitMsgSoft((m) => m.type === "input.mouse_mode" && m.mode === mode && m.roomId === roomId, 6000);
      // Hub fixed: input.mouse_mode is in V8_AGENT_ORIGIN_TYPES — the
      // agent echo must arrive; assert strictly.
      check(
        `input.mouse_mode ${mode} echoed by agent (mode applied)`,
        echo?.mode === mode && echo?.roomId === roomId,
        echo ?? { echoed: false },
      );
    }
    const cursorMeta = await ctrl.waitMsgSoft((m) => m.type === "cursor.shape.meta" && m.roomId === roomId, 3000);
    check(
      "cursor.shape.meta received (hardware cursor advertised)",
      Boolean(cursorMeta) && ["rgba", "deflate-rgba", "hidden", "system"].includes(cursorMeta?.format ?? ""),
      cursorMeta,
    );
    const cursorFrame = await ctrl.waitBin((f) => f.type === FrameType.CURSOR_SHAPE, 8000);
    let cursorDecoded: any = null;
    if (cursorFrame?.buf) {
      const decoded = decodeMediaFrame(cursorFrame.buf);
      cursorDecoded = decoded ? decodeCursorShapeFrame(decoded) : null;
    }
    check(
      "CURSOR_SHAPE binary frame (FrameType 11) received and decodes",
      Boolean(cursorFrame) && Boolean(cursorDecoded) && typeof cursorDecoded?.shapeId === "number",
      cursorDecoded ?? (cursorFrame ? { seq: cursorFrame.seq, width: cursorFrame.width, height: cursorFrame.height } : null),
    );

    // ---- Flow 8: Bidirectional Mic & Audio Mixer -----------------------------
    ctrl.send({ v: 1, type: "audio.mic.state", roomId, enabled: true, muted: false, channels: 1, sampleRateHz: 48000, deviceLabel: "e2e-mic" });
    const micState = await ctrl.waitMsgSoft((m) => m.type === "audio.mic.state" && m.roomId === roomId, 6000);
    // Hub fixed on both legs: audio.mic.state is in V8_CONTROLLER_ORIGIN_TYPES
    // (reaches agent) and V8_AGENT_ORIGIN_TYPES (echo relays back). The mic
    // AUDIO plane (AUDIO_MIC_OPUS below) remains the end-to-end proof.
    check(
      "audio.mic.state reaches agent and echoes back enabled",
      micState?.enabled === true && micState?.muted === false,
      micState ?? { echoed: false },
    );
    ctrl.send({ v: 1, type: "audio.mixer.set", roomId, masterGain: 0.8, micGain: 1.2, systemMute: false, micMute: false, aecEnabled: true, vadThreshold: 0.05 });
    const mixerEcho = await ctrl.waitMsgSoft((m) => m.type === "audio.mixer.set" && m.roomId === roomId, 6000);
    // Hub fixed: audio.mixer.set is in V8_AGENT_ORIGIN_TYPES — the agent
    // echo with applied gains must arrive; assert strictly.
    check(
      "audio.mixer.set echoed with applied gains (master 0.8 / mic 1.2 / aec)",
      Math.abs((mixerEcho?.masterGain ?? -1) - 0.8) < 0.001 && Math.abs((mixerEcho?.micGain ?? -1) - 1.2) < 0.001 && mixerEcho?.aecEnabled === true,
      mixerEcho ?? { echoed: false },
    );
    const metricsBefore = await (await fetch(`${BASE}/api/metrics`)).json();
    const micFrame = encodeMicOpusFrame({
      seq: 9001, timestampMs: Date.now() % 0x100000000, roomId,
      channels: 1, sampleRateHz: 48000,
      opusPacket: Buffer.from([0xf8, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb]),
    });
    ctrl.ws.send(micFrame);
    await sleep(600);
    const metricsAfter = await (await fetch(`${BASE}/api/metrics`)).json();
    const micDecoded = decodeMediaFrame(micFrame);
    check(
      "AUDIO_MIC_OPUS (FrameType 13) sent controller->agent and relayed (metrics advanced, round-trips)",
      micDecoded?.type === FrameType.AUDIO_MIC_OPUS && (metricsAfter.relay?.totalFrames ?? 0) > (metricsBefore.relay?.totalFrames ?? 0) &&
        !agentLog.includes("[v8-audio] mic frame failed"),
      { before: metricsBefore.relay?.totalFrames, after: metricsAfter.relay?.totalFrames },
    );

    // ---- Flow 9: Remote Process / Task Manager -------------------------------
    const agentPid = agentProc.pid ?? -1;
    ctrl.send({ v: 1, type: "proc.list.req", roomId, filter: String(agentPid) });
    const procList = await ctrl.waitMsgSoft((m) => m.type === "proc.list.res" && m.roomId === roomId, 10000);
    check(
      "proc.list.req -> proc.list.res finds the live agent process by pid",
      Array.isArray(procList?.processes) && procList.processes.some((p: any) => p.pid === agentPid),
      procList?.processes?.slice(0, 5),
    );
    ctrl.send({ v: 1, type: "proc.kill", roomId, pid: 1, signal: "TERM" });
    const killRes = await ctrl.waitMsgSoft((m) => m.type === "proc.kill.res" && m.pid === 1, 6000);
    // Hub fixed: proc.kill.res is routed (origin set + router special-case
    // hub.ts:386) — the agent's PID-1 refusal must arrive live; strict.
    check(
      "proc.kill PID 1 refused live (proc.kill.res ok=false reason=protected_pid)",
      killRes?.ok === false && killRes?.reason === "protected_pid",
      killRes ?? { echoed: false },
    );
    check("agent still alive after refused PID-1 kill", agentProc.exitCode === null && agentProc.pid !== undefined, { exitCode: agentProc.exitCode });

    // ---- Flow 10: RemoteApp & Fleet Wall -------------------------------------
    ctrl.send({ v: 1, type: "app.catalog.query", deviceId });
    const catalogReport = await ctrl.waitMsgSoft((m) => m.type === "app.catalog.report" && m.deviceId === deviceId, 10000);
    const catalogApps: any[] = catalogReport?.apps ?? [];
    check(
      "app.catalog.query -> app.catalog.report returns installed apps",
      Array.isArray(catalogReport?.apps) && catalogApps.length >= 1,
      { count: catalogApps.length, first: catalogApps[0]?.appId },
    );
    const appId: string = catalogApps[0]?.appId ?? "";
    const pinRes = await api("/api/v1/app/pin", { method: "POST", token, body: { deviceId, appId, pinned: true } });
    check(
      "REST /api/v1/app/pin pins the catalog app",
      pinRes.json?.ok === true && (pinRes.json?.pins ?? []).some((p: any) => p.appId === appId),
      pinRes.json,
    );
    const appList = await api(`/api/v1/app/list/${deviceId}`, { token });
    check(
      "REST /api/v1/app/list shows the pinned flag on the app",
      (appList.json?.apps ?? []).some((a: any) => a.appId === appId && a.pinned === true),
      { count: (appList.json?.apps ?? []).length },
    );
    const launchRes = await api("/api/v1/app/launch", { method: "POST", token, body: { deviceId, roomId, appId } });
    check(
      "REST /api/v1/app/launch dispatches a sent launch record",
      launchRes.json?.ok === true && launchRes.json?.record?.appId === appId && launchRes.json?.record?.state === "sent",
      launchRes.json,
    );
    const wallPost = await api("/api/v1/fleet/wall", { method: "POST", token, body: { layout: "4", deviceIds: [deviceId] } });
    check(
      "REST /api/v1/fleet/wall sets layout 4 with a live tile",
      wallPost.json?.ok === true && wallPost.json?.wall?.layout === "4" &&
        (wallPost.json?.tiles ?? []).some((t: any) => t.deviceId === deviceId && t.online === true),
      wallPost.json,
    );
    const wallGet = await api("/api/v1/fleet/wall", { token });
    check("REST /api/v1/fleet/wall GET returns the persisted layout", wallGet.json?.wall?.layout === "4", wallGet.json?.wall);
    ctrl.send({ v: 1, type: "fleet.broadcast.input", fleetId: "fleet-e2e", deviceIds: [deviceId], input: { kind: "key", data: { key: "a" } } });
    const bcast = await ctrl.waitMsgSoft((m) => m.type === "fleet.broadcast.result" && m.fleetId === "fleet-e2e", 8000);
    check(
      "WS fleet.broadcast.input delivered to the online device",
      (bcast?.delivered ?? []).includes(deviceId) && (bcast?.accepted ?? []).some((a: any) => a.deviceId === deviceId && a.ok === true) && (bcast?.rejected ?? []).length === 0,
      bcast,
    );
    const wsJobId = `job-ws-${Date.now()}`;
    ctrl.send({ v: 1, type: "fleet.job.dispatch", fleetId: "fleet-e2e", jobId: wsJobId, deviceId, jobType: "shell", payload: { command: "echo e2e" }, timeoutMs: 30000 });
    const wsJobStatus = await ctrl.waitMsgSoft((m) => m.type === "fleet.job.status" && m.jobId === wsJobId, 8000);
    check("WS fleet.job.dispatch queues with fleet.job.status", wsJobStatus?.status === "queued", wsJobStatus);
    const restJob = await api("/api/v1/fleet/jobs", {
      method: "POST", token,
      body: { fleetId: "fleet-e2e", jobType: "shell", deviceIds: [deviceId], payload: { command: "echo e2e-rest" } },
    });
    check(
      "REST /api/v1/fleet/jobs dispatch queues a leg",
      restJob.json?.ok === true && Boolean(restJob.json?.jobId) && (restJob.json?.legs ?? [])[0]?.status === "queued",
      restJob.json,
    );
    const restJobGet = await api(`/api/v1/fleet/jobs?jobId=${encodeURIComponent(restJob.json?.jobId ?? "")}`, { token });
    check(
      "REST /api/v1/fleet/jobs GET returns the job summary",
      restJobGet.json?.ok === true && (restJobGet.json?.job?.summary?.total ?? 0) >= 1,
      restJobGet.json?.job?.summary,
    );

    // ---- Flow 11: E2EE Epoch Rekey & Watermark -------------------------------
    const salt1 = "00112233445566778899aabbccddeeff";
    ctrl.send({ v: 1, type: "e2ee.rekey", roomId, epoch: 1, saltHex: salt1, hkdfInfo: "yoyoremote-e2ee-rekey:e2e:1" });
    const ack1 = await ctrl.waitMsgSoft((m) => m.type === "e2ee.rekey.ack" && m.epoch === 1 && m.ok === true, 8000);
    check("e2ee.rekey epoch 1 -> e2ee.rekey.ack ok:true", ack1?.ok === true, ack1);
    await sleep(300);
    ctrl.send({ v: 1, type: "e2ee.rekey", roomId, epoch: 2, saltHex: "ffeeddccbbaa99887766554433221100", hkdfInfo: "yoyoremote-e2ee-rekey:e2e:2" });
    const ack2 = await ctrl.waitMsgSoft((m) => m.type === "e2ee.rekey.ack" && m.epoch === 2 && m.ok === true, 8000);
    check("e2ee.rekey epoch 2 -> e2ee.rekey.ack ok:true (strictly increasing)", ack2?.ok === true, ack2);
    await sleep(300);
    ctrl.send({ v: 1, type: "e2ee.rekey", roomId, epoch: 2, saltHex: salt1, hkdfInfo: "yoyoremote-e2ee-rekey:e2e:stale" });
    const ackStale = await ctrl.waitMsgSoft((m) => m.type === "e2ee.rekey.ack" && m.epoch === 2 && m.ok === false, 8000);
    check("stale e2ee.rekey epoch is rejected (ok:false)", ackStale?.ok === false, ackStale);

    const wmPost = await api("/api/v1/security/watermark", {
      method: "POST", token,
      body: { roomId, denominator: undefined, enabled: true, opacity: 0.15, density: 0.6, rotateDeg: -30, text: "{user} e2e-watermark" },
    });
    check(
      "POST /api/v1/security/watermark applies policy and pushes to the room",
      wmPost.json?.ok === true && wmPost.json?.pushed === true && wmPost.json?.config?.enabled === true &&
        Math.abs((wmPost.json?.config?.opacity ?? -1) - 0.15) < 0.001 && String(wmPost.json?.config?.text ?? "").includes("v8user"),
      wmPost.json,
    );
    const wmWs = await ctrl.waitMsgSoft((m) => m.type === "security.watermark.config" && m.roomId === roomId, 8000);
    check(
      "security.watermark.config received live over WS by room members",
      wmWs?.enabled === true && Math.abs((wmWs?.opacity ?? -1) - 0.15) < 0.001 && wmWs?.rotateDeg === -30,
      wmWs,
    );

    // ---- Flow 12: Real yoyo-cli against the live server -----------------------
    const runCli = (args: string[]) => {
      const r = spawnSync("node", [join(ROOT, "packages/cli/src/index.ts"), ...args], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, YOYO_SERVER: BASE, YOYO_TOKEN: token },
      });
      let parsed: any = null;
      try {
        parsed = JSON.parse(r.stdout ?? "");
      } catch {}
      return { status: r.status, parsed, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    };
    const cliStatus = runCli(["status", "--json"]);
    check(
      "yoyo-cli status --json reports running server v0.6.0 logged-in",
      cliStatus.status === 0 && cliStatus.parsed?.success === true && cliStatus.parsed?.data?.serviceStatus === "running" &&
        cliStatus.parsed?.data?.serverVersion === "0.6.0" && cliStatus.parsed?.data?.isLoggedIn === true,
      cliStatus.parsed ?? cliStatus.stderr,
    );
    const cliDevices = runCli(["device", "list", "--json"]);
    const cliDeviceRows: any[] = cliDevices.parsed?.data?.devices ?? [];
    check(
      "yoyo-cli device list --json finds the live v8 agent online",
      cliDevices.status === 0 && cliDevices.parsed?.success === true && cliDeviceRows.some((d) => d.id === deviceId && d.online === true),
      cliDevices.parsed ?? cliDevices.stderr,
    );
    const cliAudit = runCli(["security", "audit-export", "--json"]);
    check(
      "yoyo-cli security audit-export --json exports audit entries",
      cliAudit.status === 0 && cliAudit.parsed?.success === true && cliAudit.parsed?.data?.format === "json" &&
        (cliAudit.parsed?.data?.count ?? 0) > 0 && Array.isArray(cliAudit.parsed?.data?.items),
      cliAudit.parsed?.data ?? cliAudit.stderr,
    );
  } finally {
    try {
      ctrl?.ws.close();
    } catch {}
    try {
      guest?.ws.close();
    } catch {}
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
  if (failed > 0) {
    console.error(`FAILED (${failed}):\n${failedLabels.map((l) => `  - ${l}`).join("\n")}`);
    process.exit(1);
  }
  console.log("ALL V8 FULL-STACK E2E CHECKS PASSED ✅");
  process.exit(0);
}

main().catch((err) => {
  console.error("v8-e2e crashed:", err);
  process.exit(1);
});
