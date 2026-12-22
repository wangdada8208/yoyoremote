/**
 * Tenant isolation and fail-closed capability RBAC tests across Fleet Wall,
 * Fleet Jobs (REST + WebSocket), and RTC Topology.
 *
 * Covers:
 * 1. FleetWallEngine unit tests:
 *    - Cross-tenant wall layout, tile reads, and promoteFocus (403 FORBIDDEN).
 *    - Revoked & expired shares immediately disappear from saved wall layouts
 *      and stop returning thumbnails and runningApps.
 *    - getJobForUser returns null for another tenant's jobId.
 *    - Fail-closed capability table in dispatchJob / dispatchJobFromMsg for
 *      viewer shares, restricted controller shares (canRunTerminal,
 *      canPowerControl, canTransferFiles, canInput), owner-only update, and
 *      unknown/unmapped jobTypes (including prototype keys like "toString").
 * 2. Live server E2E tests (REST + WebSocket):
 *    - GET / POST /api/v1/fleet/wall cross-tenant isolation & revoked share
 *      filtering.
 *    - GET /api/v1/fleet/jobs?jobId=<other_tenant_job> returns HTTP 404.
 *    - POST /api/v1/fleet/jobs and WS fleet.job.dispatch enforce viewer &
 *      fine-grained capability RBAC and never forward denied legs to agents.
 *    - GET /api/v1/rtc/topology returns only the caller's authorized ICE rooms
 *      with matching iceRoomCount, and rejects unauthorized ?roomId= with 404
 *      and no natPolicy.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as netServer } from "node:net";
import WebSocket from "ws";
import {
  FleetWallEngine,
  FleetError,
  checkerFromShareEngine,
} from "../packages/server/src/v8-remoteapp-fleet.ts";
import { DeviceShareEngine } from "../packages/server/src/device-share.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(ROOT, "packages/server/src/index.ts");
const PW = "FleetRbacPass42!";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = netServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Unit tests — FleetWallEngine tenant isolation & fail-closed RBAC
// ---------------------------------------------------------------------------

describe("FleetWallEngine tenant guards and capability RBAC (unit)", () => {
  function setup() {
    let now = 1_700_000_000_000;
    const owners = new Map<string, string>([
      ["dev-a1", "alice"],
      ["dev-b1", "bob"],
    ]);
    const shares = new DeviceShareEngine();
    const access = checkerFromShareEngine(shares, (id) => owners.get(id) ?? null);
    const dispatched: Array<{ jobId: string; deviceId: string; jobType: string }> = [];
    const wall = new FleetWallEngine({
      access,
      isOnline: () => true,
      now: () => now,
      onJobDispatch: (leg) => dispatched.push({ jobId: leg.jobId, deviceId: leg.deviceId, jobType: leg.jobType }),
    });
    wall.ingestThumbnail("dev-a1", { hash: "ha1", b64: "YWxpY2Utc2VjcmV0", capturedAt: now });
    wall.setRunningApps("dev-a1", ["secret-app-a"]);
    wall.ingestThumbnail("dev-b1", { hash: "hb1", b64: "Ym9iLXNlY3JldA==", capturedAt: now });
    wall.setRunningApps("dev-b1", ["secret-app-b"]);
    return {
      shares,
      wall,
      dispatched,
      now: () => now,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  test("setWallLayout, getWallTiles, getWallTilesForDevices filter unauthorized devices and promoteFocus throws 403", () => {
    const h = setup();
    const layout = h.wall.setWallLayout("alice", "4", ["dev-a1", "dev-b1"]);
    assert.deepEqual(layout.deviceIds, ["dev-a1"]);
    assert.equal(layout.focusDeviceId, "dev-a1");

    const tiles = h.wall.getWallTiles("alice");
    assert.deepEqual(tiles.map((t) => t.deviceId), ["dev-a1"]);

    const adhoc = h.wall.getWallTilesForDevices("alice", ["dev-b1", "dev-a1"], "dev-b1");
    assert.deepEqual(adhoc.map((t) => t.deviceId), ["dev-a1"]);
    assert.equal(adhoc.some((t) => t.thumb?.b64 === "Ym9iLXNlY3JldA=="), false);
    assert.equal(adhoc.some((t) => t.runningApps.includes("secret-app-b")), false);

    assert.throws(
      () => h.wall.promoteFocus("alice", "dev-b1"),
      (err: unknown) => err instanceof FleetError && err.code === "FORBIDDEN" && err.status === 403,
    );
  });

  test("revoking or expiring a share immediately drops device from saved wall layout and tiles", () => {
    const h = setup();
    const grant = h.shares.grantShare({
      deviceId: "dev-b1",
      ownerId: "bob",
      targetUser: "alice",
      role: "viewer",
      nowMs: h.now(),
    });
    h.wall.setWallLayout("alice", "4", ["dev-a1", "dev-b1"]);
    h.wall.promoteFocus("alice", "dev-b1");
    assert.deepEqual(h.wall.getWallTiles("alice").map((t) => t.deviceId), ["dev-a1", "dev-b1"]);
    assert.equal(h.wall.getWallLayout("alice")?.focusDeviceId, "dev-b1");

    // Revoke share: saved layout and tiles immediately omit dev-b1.
    const rev = h.shares.revokeShare(grant.shareId, "bob");
    assert.equal(rev.ok, true);
    assert.deepEqual(h.wall.getWallTiles("alice").map((t) => t.deviceId), ["dev-a1"]);
    assert.deepEqual(h.wall.getWallLayout("alice")?.deviceIds, ["dev-a1"]);
    assert.equal(h.wall.getWallLayout("alice")?.focusDeviceId, null);

    // Expiring share: expires after TTL and drops from wall.
    h.shares.grantShare({
      deviceId: "dev-b1",
      ownerId: "bob",
      targetUser: "alice",
      role: "viewer",
      ttlMs: 1_000,
      nowMs: Date.now(),
    });
    h.wall.setWallLayout("alice", "4", ["dev-a1", "dev-b1"]);
    assert.deepEqual(h.wall.getWallTiles("alice").map((t) => t.deviceId), ["dev-a1", "dev-b1"]);
    // Simulate expiration by granting an already-expired TTL via negative ttlMs? No, check expired grant directly:
    const shortShares = new DeviceShareEngine();
    let clock = 10_000;
    const shortAccess = {
      getPermissions(deviceId: string, userId: string) {
        const ownerId = deviceId === "dev-b1" ? "bob" : deviceId === "dev-a1" ? "alice" : null;
        if (!ownerId) return null;
        const eff = shortShares.getEffectiveAccess(deviceId, userId, ownerId, clock);
        return eff.allowed && eff.permissions ? { ...eff.permissions } : null;
      },
      isOwner(deviceId: string, userId: string) {
        return (deviceId === "dev-b1" && userId === "bob") || (deviceId === "dev-a1" && userId === "alice");
      },
    };
    const w2 = new FleetWallEngine({ access: shortAccess, isOnline: () => true, now: () => clock });
    w2.ingestThumbnail("dev-b1", { hash: "hb1", b64: "Ym9i", capturedAt: clock });
    w2.setRunningApps("dev-b1", ["secret-b"]);
    shortShares.grantShare({ deviceId: "dev-b1", ownerId: "bob", targetUser: "alice", role: "viewer", ttlMs: 5_000, nowMs: clock });
    w2.setWallLayout("alice", "4", ["dev-a1", "dev-b1"]);
    assert.deepEqual(w2.getWallTiles("alice").map((t) => t.deviceId), ["dev-a1", "dev-b1"]);
    clock += 6_000;
    assert.deepEqual(w2.getWallTiles("alice").map((t) => t.deviceId), ["dev-a1"]);
    assert.deepEqual(w2.getWallLayout("alice")?.deviceIds, ["dev-a1"]);
  });

  test("getJobForUser returns job only for its requester", () => {
    const h = setup();
    const { jobId } = h.wall.dispatchJob({
      fleetId: "f1",
      jobType: "shell",
      deviceIds: ["dev-a1"],
      payload: { cmd: "id" },
      requestedBy: "alice",
    });
    assert.ok(h.wall.getJobForUser(jobId, "alice"));
    assert.equal(h.wall.getJobForUser(jobId, "bob"), null);
    assert.equal(h.wall.getJobForUser(jobId, ""), null);
    assert.equal(h.wall.getJobForUser("missing-job", "alice"), null);
  });

  test("dispatchJob enforces fail-closed capability table across viewer, restricted controller, and owner", () => {
    const h = setup();
    // 1. Viewer share on dev-a1: denied for every mutating & unknown jobType.
    h.shares.grantShare({ deviceId: "dev-a1", ownerId: "alice", targetUser: "viewer1", role: "viewer", nowMs: h.now() });
    for (const jobType of ["shell", "power", "reboot", "wol", "launchApp", "closeApp", "fileTransfer", "update", "updateAgent", "customUnknown", "toString"]) {
      const { legs } = h.wall.dispatchJob({ fleetId: "fv", jobType, deviceIds: ["dev-a1"], requestedBy: "viewer1" });
      assert.equal(legs[0].status, "failed", `viewer should fail ${jobType}`);
      assert.ok(legs[0].error, `viewer failure for ${jobType} should carry error`);
    }
    assert.equal(h.dispatched.length, 0, "no denied viewer job should be dispatched");

    // 2. Controller with canRunTerminal=false, canPowerControl=false, canTransferFiles=false
    h.shares.grantShare({
      deviceId: "dev-a1",
      ownerId: "alice",
      targetUser: "ctrlRestricted",
      role: "controller",
      permissions: { canInput: true, canRunTerminal: false, canPowerControl: false, canTransferFiles: false },
      nowMs: h.now(),
    });
    assert.equal(h.wall.dispatchJob({ fleetId: "fc", jobType: "shell", deviceIds: ["dev-a1"], requestedBy: "ctrlRestricted" }).legs[0].status, "failed");
    assert.equal(h.wall.dispatchJob({ fleetId: "fc", jobType: "power", deviceIds: ["dev-a1"], requestedBy: "ctrlRestricted" }).legs[0].status, "failed");
    assert.equal(h.wall.dispatchJob({ fleetId: "fc", jobType: "fileTransfer", deviceIds: ["dev-a1"], requestedBy: "ctrlRestricted" }).legs[0].status, "failed");
    assert.equal(h.wall.dispatchJob({ fleetId: "fc", jobType: "update", deviceIds: ["dev-a1"], requestedBy: "ctrlRestricted" }).legs[0].status, "failed");
    assert.equal(h.wall.dispatchJob({ fleetId: "fc", jobType: "mysteryJob", deviceIds: ["dev-a1"], requestedBy: "ctrlRestricted" }).legs[0].status, "failed");
    // launchApp/closeApp allowed because canInput=true
    assert.equal(h.wall.dispatchJob({ fleetId: "fc", jobType: "launchApp", deviceIds: ["dev-a1"], requestedBy: "ctrlRestricted" }).legs[0].status, "queued");

    // 3. Full controller (all SharePermissions true) can run shell/power/fileTransfer/launchApp, but NOT update or unknown jobTypes
    h.shares.grantShare({
      deviceId: "dev-a1",
      ownerId: "alice",
      targetUser: "ctrlFull",
      role: "controller",
      permissions: { canInput: true, canRunTerminal: true, canPowerControl: true, canTransferFiles: true },
      nowMs: h.now(),
    });
    for (const allowed of ["shell", "power", "launchApp", "closeApp", "fileTransfer"]) {
      assert.equal(
        h.wall.dispatchJob({ fleetId: "ff", jobType: allowed, deviceIds: ["dev-a1"], requestedBy: "ctrlFull" }).legs[0].status,
        "queued",
        `full controller should be allowed ${allowed}`,
      );
    }
    for (const ownerOnly of ["update", "updateAgent", "unmappedOp"]) {
      assert.equal(
        h.wall.dispatchJob({ fleetId: "ff", jobType: ownerOnly, deviceIds: ["dev-a1"], requestedBy: "ctrlFull" }).legs[0].status,
        "failed",
        `non-owner controller must be denied ${ownerOnly}`,
      );
    }

    // 4. Owner can run all job types including update and custom/unmapped
    for (const jt of ["shell", "power", "launchApp", "closeApp", "fileTransfer", "update", "customOwnerJob"]) {
      assert.equal(
        h.wall.dispatchJob({ fleetId: "fo", jobType: jt, deviceIds: ["dev-a1"], requestedBy: "alice" }).legs[0].status,
        "queued",
        `owner should be allowed ${jt}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Live Server E2E tests — REST & WebSocket
// ---------------------------------------------------------------------------

interface ServerHandle {
  child: ChildProcess;
  base: string;
  wsBase: string;
  dataDir: string;
  logs: () => string;
  stop: () => Promise<void>;
}

async function startServer(): Promise<ServerHandle> {
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-fleet-rtc-rbac-"));
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: "/tmp",
    HOST: "127.0.0.1",
    PORT: String(port),
    YOYO_DATA_DIR: dataDir,
    YOYO_STUN_PORT: "0",
    YOYO_TURN_PORT: "0",
    YOYO_REGION: "local",
  };
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logBuf = "";
  child.stdout?.on("data", (d) => (logBuf += d.toString()));
  child.stderr?.on("data", (d) => (logBuf += d.toString()));
  const base = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        return {
          child,
          base,
          wsBase,
          dataDir,
          logs: () => logBuf,
          stop: async () => {
            if (child.exitCode === null) child.kill("SIGTERM");
            await Promise.race([new Promise((r2) => child.once("exit", r2)), sleep(6_000)]);
            if (child.exitCode === null) try { child.kill("SIGKILL"); } catch {}
            try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
          },
        };
      }
    } catch {}
    await sleep(100);
  }
  try { child.kill("SIGKILL"); } catch {}
  throw new Error(`server not healthy\n${logBuf.slice(-2500)}`);
}

async function reqJson(base: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

const authGet = (token: string): RequestInit => ({
  method: "GET",
  headers: { authorization: `Bearer ${token}` },
});

const authPost = (obj: unknown, token?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(obj),
});

const authDel = (token: string): RequestInit => ({
  method: "DELETE",
  headers: { authorization: `Bearer ${token}` },
});

async function registerAndLogin(base: string, username: string): Promise<string> {
  const reg = await reqJson(base, "/api/register", authPost({ username, password: PW }));
  assert.equal(reg.status, 200, `register ${username} failed: ${JSON.stringify(reg)}`);
  const log = await reqJson(base, "/api/login", authPost({ username, password: PW }));
  assert.equal(log.status, 200, `login ${username} failed: ${JSON.stringify(log)}`);
  return log.body.token;
}

interface WsClient {
  ws: WebSocket;
  msgs: any[];
  waitFor: (pred: (m: any) => boolean, ms?: number, fromIndex?: number) => Promise<any | null>;
  send: (obj: unknown) => void;
  close: () => void;
}

function connectWs(url: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs: any[] = [];
    const client: WsClient = {
      ws,
      msgs,
      waitFor: async (pred, ms = 4000, fromIndex = 0) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          for (let i = fromIndex; i < msgs.length; i++) if (pred(msgs[i])) return msgs[i];
          await sleep(15);
        }
        return null;
      },
      send: (obj) => { try { ws.send(JSON.stringify(obj)); } catch {} },
      close: () => { try { ws.close(); } catch {} },
    };
    ws.on("message", (d, isBinary) => {
      if (isBinary) return;
      try { msgs.push(JSON.parse(d.toString())); } catch { msgs.push({ __raw: d.toString() }); }
    });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}

async function connectFakeAgent(wsBase: string, username: string, deviceName: string): Promise<{ client: WsClient; deviceId: string }> {
  const client = await connectWs(`${wsBase}/ws/agent`);
  client.ws.on("message", (d, isBinary) => {
    if (isBinary) return;
    try {
      const m = JSON.parse(d.toString());
      if (m.type === "room.request" && typeof m.roomId === "string") {
        client.send({ v: 1, type: "room.ready", roomId: m.roomId, width: 1280, height: 720, fps: 30 });
      }
    } catch {}
  });
  client.send({
    v: 1,
    type: "hello",
    username,
    password: PW,
    deviceName,
    os: "linux",
  });
  const ok = await client.waitFor((m) => m.type === "auth.ok", 5000);
  assert.ok(ok && typeof ok.deviceId === "string", `agent auth.ok missing: ${JSON.stringify(client.msgs)}`);
  return { client, deviceId: ok.deviceId };
}

async function connectController(wsBase: string, token: string): Promise<WsClient> {
  const client = await connectWs(`${wsBase}/ws/controller`);
  client.send({ v: 1, type: "login", token });
  const ok = await client.waitFor((m) => m.type === "auth.ok", 5000);
  assert.ok(ok, `controller auth.ok missing: ${JSON.stringify(client.msgs)}`);
  return client;
}

describe("Fleet Wall, Fleet Jobs, and RTC Topology tenant isolation & RBAC (live server E2E)", () => {
  test("end-to-end REST + WS enforcement across tenants, shares, and capabilities", async () => {
    const srv = await startServer();
    const openClients: WsClient[] = [];
    try {
      const aliceTok = await registerAndLogin(srv.base, "alice");
      const bobTok = await registerAndLogin(srv.base, "bob");
      const viewerTok = await registerAndLogin(srv.base, "vieweruser");
      const ctrlTok = await registerAndLogin(srv.base, "ctrluser");

      const aliceAgent = await connectFakeAgent(srv.wsBase, "alice", "AliceHost");
      const bobAgent = await connectFakeAgent(srv.wsBase, "bob", "BobHost");
      openClients.push(aliceAgent.client, bobAgent.client);

      // -------------------------------------------------------------------
      // A. Cross-tenant Fleet Wall isolation & revoked share filtering
      // -------------------------------------------------------------------
      // Bob cannot read Alice's device via GET /api/v1/fleet/wall?deviceIds=
      const crossWallGet = await reqJson(
        srv.base,
        `/api/v1/fleet/wall?deviceIds=${encodeURIComponent(aliceAgent.deviceId)}`,
        authGet(bobTok),
      );
      assert.equal(crossWallGet.status, 200);
      assert.deepEqual(crossWallGet.body.tiles, []);

      // Bob cannot add Alice's device via POST /api/v1/fleet/wall
      const crossWallPost = await reqJson(
        srv.base,
        "/api/v1/fleet/wall",
        authPost({ layout: "4", deviceIds: [bobAgent.deviceId, aliceAgent.deviceId] }, bobTok),
      );
      assert.equal(crossWallPost.status, 200);
      assert.deepEqual(crossWallPost.body.wall.deviceIds, [bobAgent.deviceId]);
      assert.deepEqual(crossWallPost.body.tiles.map((t: any) => t.deviceId), [bobAgent.deviceId]);

      // Bob cannot focus Alice's device via POST /api/v1/fleet/wall focusDeviceId
      const crossFocus = await reqJson(
        srv.base,
        "/api/v1/fleet/wall",
        authPost({ layout: "4", deviceIds: [bobAgent.deviceId], focusDeviceId: aliceAgent.deviceId }, bobTok),
      );
      assert.equal(crossFocus.status, 403);

      // Share Alice's device with vieweruser -> vieweruser saves wall -> Alice revokes -> immediately dropped
      const viewerShareRes = await reqJson(
        srv.base,
        `/api/devices/${encodeURIComponent(aliceAgent.deviceId)}/shares`,
        authPost({ targetUser: "vieweruser", role: "viewer" }, aliceTok),
      );
      assert.equal(viewerShareRes.status, 200);
      const viewerShareId = viewerShareRes.body.share.shareId;

      const viewerWallSave = await reqJson(
        srv.base,
        "/api/v1/fleet/wall",
        authPost({ layout: "4", deviceIds: [aliceAgent.deviceId], focusDeviceId: aliceAgent.deviceId }, viewerTok),
      );
      assert.equal(viewerWallSave.status, 200);
      assert.deepEqual(viewerWallSave.body.tiles.map((t: any) => t.deviceId), [aliceAgent.deviceId]);

      // Revoke share
      const revokeRes = await reqJson(
        srv.base,
        `/api/devices/${encodeURIComponent(aliceAgent.deviceId)}/shares/${encodeURIComponent(viewerShareId)}`,
        authDel(aliceTok),
      );
      assert.equal(revokeRes.status, 200);

      const viewerWallAfterRevoke = await reqJson(srv.base, "/api/v1/fleet/wall", authGet(viewerTok));
      assert.equal(viewerWallAfterRevoke.status, 200);
      assert.deepEqual(viewerWallAfterRevoke.body.tiles, []);
      assert.deepEqual(viewerWallAfterRevoke.body.wall.deviceIds, []);
      assert.equal(viewerWallAfterRevoke.body.wall.focusDeviceId, null);

      // Re-grant viewer share for job dispatch tests below
      const viewerShare2 = await reqJson(
        srv.base,
        `/api/devices/${encodeURIComponent(aliceAgent.deviceId)}/shares`,
        authPost({ targetUser: "vieweruser", role: "viewer" }, aliceTok),
      );
      assert.equal(viewerShare2.status, 200);

      // -------------------------------------------------------------------
      // B. Cross-tenant Fleet Jobs lookup returns 404 (no enumeration/leak)
      // -------------------------------------------------------------------
      const aliceJobRes = await reqJson(
        srv.base,
        "/api/v1/fleet/jobs",
        authPost(
          { fleetId: "f-alice", jobType: "shell", deviceIds: [aliceAgent.deviceId], payload: { cmd: "secret-cmd" } },
          aliceTok,
        ),
      );
      assert.equal(aliceJobRes.status, 200);
      const aliceJobId = aliceJobRes.body.jobId;
      assert.equal(aliceJobRes.body.legs[0].status, "queued");

      // Owner can read their own job
      const ownerLookup = await reqJson(
        srv.base,
        `/api/v1/fleet/jobs?jobId=${encodeURIComponent(aliceJobId)}`,
        authGet(aliceTok),
      );
      assert.equal(ownerLookup.status, 200);
      assert.equal(ownerLookup.body.job.summary.jobId, aliceJobId);

      // Another tenant receives HTTP 404 and no job payload/legs
      const bobLookup = await reqJson(
        srv.base,
        `/api/v1/fleet/jobs?jobId=${encodeURIComponent(aliceJobId)}`,
        authGet(bobTok),
      );
      assert.equal(bobLookup.status, 404);
      assert.equal(bobLookup.body.job, undefined);

      // -------------------------------------------------------------------
      // C. Viewer & fine-grained capability RBAC over REST and WebSocket
      // -------------------------------------------------------------------
      const agentJobsBeforeViewer = aliceAgent.client.msgs.filter((m) => m.type === "fleet.job.dispatch").length;
      const viewerWs = await connectController(srv.wsBase, viewerTok);
      openClients.push(viewerWs);

      for (const jobType of ["shell", "power", "update", "launchApp", "closeApp", "fileTransfer", "unknownJobType"]) {
        // REST POST /api/v1/fleet/jobs
        const r = await reqJson(
          srv.base,
          "/api/v1/fleet/jobs",
          authPost({ fleetId: "f-viewer-rest", jobType, deviceIds: [aliceAgent.deviceId] }, viewerTok),
        );
        assert.equal(r.status, 200);
        assert.equal(r.body.legs[0].status, "failed", `REST viewer must fail ${jobType}`);

        // WS fleet.job.dispatch
        const idx = viewerWs.msgs.length;
        const wsJobId = `ws-viewer-${jobType}`;
        viewerWs.send({
          v: 1,
          type: "fleet.job.dispatch",
          fleetId: "f-viewer-ws",
          jobId: wsJobId,
          deviceId: aliceAgent.deviceId,
          jobType,
        });
        const st = await viewerWs.waitFor((m) => m.type === "fleet.job.status" && m.jobId === wsJobId, 3000, idx);
        assert.ok(st, `expected fleet.job.status for viewer WS ${jobType}`);
        assert.equal(st.status, "failed", `WS viewer must fail ${jobType}`);
      }
      await sleep(100);
      const agentJobsAfterViewer = aliceAgent.client.msgs.filter((m) => m.type === "fleet.job.dispatch").length;
      assert.equal(agentJobsAfterViewer, agentJobsBeforeViewer, "agent must receive zero dispatches from viewer");

      // Controller share with canRunTerminal=false and canPowerControl=false
      const ctrlShare1 = await reqJson(
        srv.base,
        `/api/devices/${encodeURIComponent(aliceAgent.deviceId)}/shares`,
        authPost(
          {
            targetUser: "ctrluser",
            role: "controller",
            permissions: { canInput: true, canRunTerminal: false, canPowerControl: false, canTransferFiles: false },
          },
          aliceTok,
        ),
      );
      assert.equal(ctrlShare1.status, 200);

      const ctrlWs = await connectController(srv.wsBase, ctrlTok);
      openClients.push(ctrlWs);

      for (const blockedType of ["shell", "power", "fileTransfer", "update", "unknownOp"]) {
        const restRes = await reqJson(
          srv.base,
          "/api/v1/fleet/jobs",
          authPost({ fleetId: "f-ctrl-rest", jobType: blockedType, deviceIds: [aliceAgent.deviceId] }, ctrlTok),
        );
        assert.equal(restRes.status, 200);
        assert.equal(restRes.body.legs[0].status, "failed", `REST restricted controller must fail ${blockedType}`);

        const idx = ctrlWs.msgs.length;
        const wsJobId = `ws-ctrl-blocked-${blockedType}`;
        ctrlWs.send({
          v: 1,
          type: "fleet.job.dispatch",
          fleetId: "f-ctrl-ws",
          jobId: wsJobId,
          deviceId: aliceAgent.deviceId,
          jobType: blockedType,
        });
        const st = await ctrlWs.waitFor((m) => m.type === "fleet.job.status" && m.jobId === wsJobId, 3000, idx);
        assert.ok(st);
        assert.equal(st.status, "failed", `WS restricted controller must fail ${blockedType}`);
      }

      // Grant canRunTerminal=true, canPowerControl=true -> shell & power succeed, update still fails
      const ctrlShare2 = await reqJson(
        srv.base,
        `/api/devices/${encodeURIComponent(aliceAgent.deviceId)}/shares`,
        authPost(
          {
            targetUser: "ctrluser",
            role: "controller",
            permissions: { canInput: true, canRunTerminal: true, canPowerControl: true, canTransferFiles: true },
          },
          aliceTok,
        ),
      );
      assert.equal(ctrlShare2.status, 200);

      const ctrlShellOk = await reqJson(
        srv.base,
        "/api/v1/fleet/jobs",
        authPost({ fleetId: "f-ctrl-ok", jobType: "shell", deviceIds: [aliceAgent.deviceId] }, ctrlTok),
      );
      assert.equal(ctrlShellOk.body.legs[0].status, "queued");
      const ctrlPowerOk = await reqJson(
        srv.base,
        "/api/v1/fleet/jobs",
        authPost({ fleetId: "f-ctrl-ok", jobType: "power", deviceIds: [aliceAgent.deviceId] }, ctrlTok),
      );
      assert.equal(ctrlPowerOk.body.legs[0].status, "queued");
      const ctrlUpdateDenied = await reqJson(
        srv.base,
        "/api/v1/fleet/jobs",
        authPost({ fleetId: "f-ctrl-ok", jobType: "update", deviceIds: [aliceAgent.deviceId] }, ctrlTok),
      );
      assert.equal(ctrlUpdateDenied.body.legs[0].status, "failed");

      // -------------------------------------------------------------------
      // D. Scoped RTC Topology (GET /api/v1/rtc/topology)
      // -------------------------------------------------------------------
      const aliceCtrl = await connectController(srv.wsBase, aliceTok);
      const bobCtrl = await connectController(srv.wsBase, bobTok);
      openClients.push(aliceCtrl, bobCtrl);

      aliceCtrl.send({ v: 1, type: "room.join", deviceId: aliceAgent.deviceId, quality: "hd" });
      const aliceJoined = await aliceCtrl.waitFor((m) => m.type === "room.joined");
      assert.ok(aliceJoined?.room?.roomId, "alice room.joined missing");
      const aliceRoomId: string = aliceJoined.room.roomId;

      bobCtrl.send({ v: 1, type: "room.join", deviceId: bobAgent.deviceId, quality: "hd" });
      const bobJoined = await bobCtrl.waitFor((m) => m.type === "room.joined");
      assert.ok(bobJoined?.room?.roomId, "bob room.joined missing");
      const bobRoomId: string = bobJoined.room.roomId;

      // Register ICE peers in both rooms via rtc.state so iceRouter tracks them
      aliceCtrl.send({ v: 1, type: "rtc.state", roomId: aliceRoomId, state: "connected", activePath: "p2p_direct", timestamp: Date.now() });
      bobCtrl.send({ v: 1, type: "rtc.state", roomId: bobRoomId, state: "connected", activePath: "turn_relay", timestamp: Date.now() });
      const aliceRtc = await aliceAgent.client.waitFor((m) => m.type === "rtc.state" && m.roomId === aliceRoomId, 3000);
      const bobRtc = await bobAgent.client.waitFor((m) => m.type === "rtc.state" && m.roomId === bobRoomId, 3000);
      assert.ok(aliceRtc, "alice rtc.state should relay to agent");
      assert.ok(bobRtc, "bob rtc.state should relay to agent");

      // Alice sees only her own ICE room
      const aliceTopo = await reqJson(srv.base, "/api/v1/rtc/topology", authGet(aliceTok));
      assert.equal(aliceTopo.status, 200);
      assert.equal(aliceTopo.body.ok, true);
      assert.deepEqual(
        aliceTopo.body.iceRooms.map((r: any) => r.roomId),
        [aliceRoomId],
      );
      assert.equal(aliceTopo.body.iceRoomCount, 1);

      // Alice querying her own roomId succeeds with natPolicy
      const aliceOwnRoom = await reqJson(
        srv.base,
        `/api/v1/rtc/topology?roomId=${encodeURIComponent(aliceRoomId)}`,
        authGet(aliceTok),
      );
      assert.equal(aliceOwnRoom.status, 200);
      assert.equal(aliceOwnRoom.body.iceRooms.length, 1);
      assert.equal(aliceOwnRoom.body.iceRooms[0].roomId, aliceRoomId);
      assert.ok(aliceOwnRoom.body.natPolicy && typeof aliceOwnRoom.body.natPolicy.iceTransportPolicy === "string");

      // Alice querying Bob's roomId returns 404 and omits natPolicy
      const aliceBobRoom = await reqJson(
        srv.base,
        `/api/v1/rtc/topology?roomId=${encodeURIComponent(bobRoomId)}`,
        authGet(aliceTok),
      );
      assert.equal(aliceBobRoom.status, 404);
      assert.equal(aliceBobRoom.body.natPolicy, undefined);

      // Bob shares his device with Alice -> Alice sees both rooms and can query bobRoomId
      const bobShare = await reqJson(
        srv.base,
        `/api/devices/${encodeURIComponent(bobAgent.deviceId)}/shares`,
        authPost({ targetUser: "alice", role: "viewer" }, bobTok),
      );
      assert.equal(bobShare.status, 200);

      const aliceTopoShared = await reqJson(srv.base, "/api/v1/rtc/topology", authGet(aliceTok));
      assert.equal(aliceTopoShared.status, 200);
      assert.equal(aliceTopoShared.body.iceRoomCount, 2);
      assert.deepEqual(
        aliceTopoShared.body.iceRooms.map((r: any) => r.roomId).sort(),
        [aliceRoomId, bobRoomId].sort(),
      );

      const aliceBobRoomShared = await reqJson(
        srv.base,
        `/api/v1/rtc/topology?roomId=${encodeURIComponent(bobRoomId)}`,
        authGet(aliceTok),
      );
      assert.equal(aliceBobRoomShared.status, 200);
      assert.equal(aliceBobRoomShared.body.iceRooms[0].roomId, bobRoomId);
      assert.ok(aliceBobRoomShared.body.natPolicy);

      // Revoke Bob's share -> Alice immediately loses visibility of Bob's ICE room
      const bobRevoke = await reqJson(
        srv.base,
        `/api/devices/${encodeURIComponent(bobAgent.deviceId)}/shares/${encodeURIComponent(bobShare.body.share.shareId)}`,
        authDel(bobTok),
      );
      assert.equal(bobRevoke.status, 200);

      const aliceTopoAfterRevoke = await reqJson(srv.base, "/api/v1/rtc/topology", authGet(aliceTok));
      assert.equal(aliceTopoAfterRevoke.status, 200);
      assert.equal(aliceTopoAfterRevoke.body.iceRoomCount, 1);
      assert.deepEqual(
        aliceTopoAfterRevoke.body.iceRooms.map((r: any) => r.roomId),
        [aliceRoomId],
      );
    } finally {
      for (const c of openClients) c.close();
      await srv.stop();
    }
  });
});
