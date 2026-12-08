import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AgentHealthTelemetry,
  Sha256RemoteUpdater,
  compareSemver,
  computeSha256Hex,
  timingSafeSha256Equal,
} from "../packages/agent/src/updater.ts";
import { isAgentHealthMsg, isAgentUpdateStatusMsg } from "../packages/protocol/src/v7-types.ts";

describe("v7 AgentHealthTelemetry & Watchdog", () => {
  it("collects valid AgentHealthMsg snapshots and evaluates severity", () => {
    let fakeNow = 1_700_000_000_000;
    const reports: unknown[] = [];
    const telemetry = new AgentHealthTelemetry({
      deviceId: "dev-host-1",
      version: "7.0.0",
      getRuntimeStats: () => ({ activeRooms: 2, captureFps: 59.8, encodeDropRate: 0.02 }),
      onReport: (m) => reports.push(m),
      now: () => fakeNow,
    });
    telemetry.setRoomId("room-alpha");
    fakeNow += 12_000;

    const snap = telemetry.collect();
    assert.equal(isAgentHealthMsg(snap), true);
    assert.equal(snap.deviceId, "dev-host-1");
    assert.equal(snap.roomId, "room-alpha");
    assert.equal(snap.uptimeSec, 12);
    assert.equal(snap.activeRooms, 2);
    assert.equal(snap.captureFps, 59.8);
    assert.equal(telemetry.getHistory().length, 1);

    assert.equal(telemetry.evaluateSeverity({ ...snap, cpuPct: 20, memUsedMb: 2000, memTotalMb: 16000, encodeDropRate: 0.01, watchdogRestarts: 0 }), "healthy");
    assert.equal(telemetry.evaluateSeverity({ ...snap, cpuPct: 85, memUsedMb: 2000, memTotalMb: 16000, encodeDropRate: 0.01, watchdogRestarts: 0 }), "degraded");
    assert.equal(telemetry.evaluateSeverity({ ...snap, cpuPct: 97, memUsedMb: 2000, memTotalMb: 16000, encodeDropRate: 0.01, watchdogRestarts: 0 }), "critical");
    assert.equal(reports.length, 0);
  });

  it("triggers watchdog recovery when active capture pipeline stalls", async () => {
    let fakeNow = 1_700_000_000_000;
    const triggers: Array<{ stalledMs: number; restartCount: number }> = [];
    const telemetry = new AgentHealthTelemetry({
      deviceId: "dev-host-2",
      version: "7.0.0",
      watchdogTimeoutMs: 5_000,
      getRuntimeStats: () => ({ activeRooms: 1, captureFps: 0, encodeDropRate: 0.5 }),
      onWatchdogTrigger: (info) => {
        triggers.push(info);
      },
      now: () => fakeNow,
    });

    fakeNow += 3_000;
    assert.equal(await telemetry.checkWatchdog(), false);
    telemetry.recordHeartbeat();
    fakeNow += 4_000;
    assert.equal(await telemetry.checkWatchdog(), false);

    fakeNow += 6_000;
    const snap = await telemetry.tick();
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].restartCount, 1);
    assert.equal(snap.watchdogRestarts, 1);
  });
});

describe("v7 Sha256RemoteUpdater", () => {
  it("compares semver and checks timing-safe SHA-256 equality", () => {
    assert.equal(compareSemver("7.0.0", "7.1.0"), -1);
    assert.equal(compareSemver("7.1.0", "7.1.0"), 0);
    assert.equal(compareSemver("7.2.0", "7.1.9"), 1);
    assert.equal(compareSemver("7.1.0-beta.1", "7.1.0"), -1);

    const h = computeSha256Hex(Buffer.from("yoyo-v7-binary"));
    assert.equal(timingSafeSha256Equal(h, h), true);
    assert.equal(timingSafeSha256Equal(h, "0".repeat(64)), false);
    assert.equal(timingSafeSha256Equal("short", h), false);
  });

  it("verifies SHA-256, atomically activates update, and emits valid protocol statuses", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-upd-ok-"));
    try {
      const oldPayload = Buffer.from("yoyoremote-agent-7.0.0");
      await fsp.writeFile(path.join(workDir, "current.bin"), oldPayload);

      const newPayload = Buffer.from("yoyoremote-agent-7.1.0-release-binary");
      const sha256 = computeSha256Hex(newPayload);
      const statuses: unknown[] = [];

      const updater = new Sha256RemoteUpdater({
        deviceId: "dev-upd-1",
        currentVersion: "7.0.0",
        workDir,
        fetcher: async (_url, onProgress) => {
          onProgress(newPayload.byteLength);
          return newPayload;
        },
        verifyInstalled: async (installedPath) => {
          const data = await fsp.readFile(installedPath);
          return computeSha256Hex(data) === sha256;
        },
        onStatus: (s) => statuses.push(s),
      });

      const res = await updater.apply({
        v: 1,
        type: "agent.update.apply",
        deviceId: "dev-upd-1",
        targetVersion: "7.1.0",
        downloadUrl: "https://releases.yoyoremote.local/agent-7.1.0.bin",
        sha256,
        sizeBytes: newPayload.byteLength,
        rollbackOnFailure: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.stage, "verified");
      assert.equal(res.sha256Verified, true);
      assert.equal(res.rolledBack, false);
      assert.equal(updater.getCurrentVersion(), "7.1.0");
      assert.deepEqual(await fsp.readFile(updater.getActiveBinaryPath()), newPayload);
      assert.deepEqual(await fsp.readFile(updater.getBackupBinaryPath()), oldPayload);
      assert.ok(statuses.length >= 4);
      for (const s of statuses) {
        assert.equal(isAgentUpdateStatusMsg(s), true);
      }
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("rejects corrupted SHA-256 without overwriting active binary", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-upd-badsha-"));
    try {
      const oldPayload = Buffer.from("original-good-7.0.0");
      await fsp.writeFile(path.join(workDir, "current.bin"), oldPayload);
      const tampered = Buffer.from("tampered-payload-evil");

      const updater = new Sha256RemoteUpdater({
        deviceId: "dev-upd-2",
        currentVersion: "7.0.0",
        workDir,
        fetcher: async () => tampered,
      });

      const res = await updater.apply({
        v: 1,
        type: "agent.update.apply",
        deviceId: "dev-upd-2",
        targetVersion: "7.1.0",
        downloadUrl: "https://releases.yoyoremote.local/agent-7.1.0.bin",
        sha256: "f".repeat(64),
        sizeBytes: tampered.byteLength,
      });

      assert.equal(res.ok, false);
      assert.equal(res.stage, "failed");
      assert.equal(res.sha256Verified, false);
      assert.deepEqual(await fsp.readFile(updater.getActiveBinaryPath()), oldPayload);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("automatically rolls back to previous binary when post-install verification fails", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-upd-rb-"));
    try {
      const oldPayload = Buffer.from("stable-7.0.0");
      await fsp.writeFile(path.join(workDir, "current.bin"), oldPayload);
      const badNew = Buffer.from("crashing-7.1.0");
      const sha256 = computeSha256Hex(badNew);

      const updater = new Sha256RemoteUpdater({
        deviceId: "dev-upd-3",
        currentVersion: "7.0.0",
        workDir,
        fetcher: async () => badNew,
        verifyInstalled: async () => false,
      });

      const res = await updater.apply({
        v: 1,
        type: "agent.update.apply",
        deviceId: "dev-upd-3",
        targetVersion: "7.1.0",
        downloadUrl: "https://releases.yoyoremote.local/agent-7.1.0.bin",
        sha256,
        sizeBytes: badNew.byteLength,
        rollbackOnFailure: true,
      });

      assert.equal(res.ok, false);
      assert.equal(res.stage, "rolled_back");
      assert.equal(res.rolledBack, true);
      assert.equal(updater.getCurrentVersion(), "7.0.0");
      assert.deepEqual(await fsp.readFile(updater.getActiveBinaryPath()), oldPayload);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("defers silent update while active rooms exist and applies once idle", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-upd-defer-"));
    try {
      const payload = Buffer.from("silent-7.2.0");
      const sha256 = computeSha256Hex(payload);
      const updater = new Sha256RemoteUpdater({
        deviceId: "dev-upd-4",
        currentVersion: "7.0.0",
        workDir,
        deferWhenBusy: true,
        fetcher: async () => payload,
      });

      const deferred = await updater.apply(
        {
          v: 1,
          type: "agent.update.apply",
          deviceId: "dev-upd-4",
          targetVersion: "7.2.0",
          downloadUrl: "https://releases.yoyoremote.local/agent-7.2.0.bin",
          sha256,
          sizeBytes: payload.byteLength,
        },
        { activeRooms: 1 },
      );

      assert.equal(deferred.ok, true);
      assert.equal(deferred.deferred, true);
      assert.equal(updater.hasPendingUpdate(), true);
      assert.equal(updater.getCurrentVersion(), "7.0.0");

      assert.equal(await updater.applyDeferredIfIdle(1), null);
      const applied = await updater.applyDeferredIfIdle(0);
      assert.ok(applied);
      assert.equal(applied.ok, true);
      assert.equal(applied.stage, "verified");
      assert.equal(updater.getCurrentVersion(), "7.2.0");
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });

  it("rejects downgrade and insecure http:// download URLs", async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yoyo-upd-sec-"));
    try {
      const payload = Buffer.from("old-6.9.0");
      const sha256 = computeSha256Hex(payload);
      const updater = new Sha256RemoteUpdater({
        deviceId: "dev-upd-5",
        currentVersion: "7.0.0",
        workDir,
        fetcher: async () => payload,
      });

      const downgrade = await updater.apply({
        v: 1,
        type: "agent.update.apply",
        deviceId: "dev-upd-5",
        targetVersion: "6.9.0",
        downloadUrl: "https://releases.yoyoremote.local/agent-6.9.0.bin",
        sha256,
        sizeBytes: payload.byteLength,
      });
      assert.equal(downgrade.ok, false);
      assert.match(downgrade.message, /not newer/);

      const httpBad = await updater.apply({
        v: 1,
        type: "agent.update.apply",
        deviceId: "dev-upd-5",
        targetVersion: "7.1.0",
        downloadUrl: "http://evil.example/agent.bin",
        sha256,
        sizeBytes: payload.byteLength,
      });
      assert.equal(httpBad.ok, false);
      assert.match(httpBad.message, /disallowed/);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true });
    }
  });
});
