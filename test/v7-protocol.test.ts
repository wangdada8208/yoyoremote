import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  V7_MESSAGE_TYPES,
  V7_QUALITY_TIERS,
  V7_QUALITY_PRESETS,
  V7_SHARE_PERMISSIONS,
  V7_LATENCY_ROOT_CAUSES,
  V7_UPDATE_STAGES,
  V7_VALIDATORS,
  isV7MessageType,
  isV7ControlMessage,
  isStylusInputMsg,
  isGamepadRumbleMsg,
  isClipboardFilesMsg,
  isClipboardHistorySyncMsg,
  isClipboardHistoryPinMsg,
  isChatMessageMsg,
  isChatAckMsg,
  isChatTypingMsg,
  isRelayNodesMsg,
  isRelaySwitchReq,
  isRelaySwitchAck,
  isDiagLatencyMsg,
  isQualityCustomMsg,
  isAbilityQueryMsg,
  isAbilityReportMsg,
  isShareGrantMsg,
  isShareRevokeMsg,
  isShareStateMsg,
  isAgentHealthMsg,
  isAgentUpdateCheckMsg,
  isAgentUpdateApplyMsg,
  isAgentUpdateStatusMsg,
} from "../packages/protocol/src/index.ts";

const SHA256_OK = "a".repeat(64);

describe("YRP v7 protocol types & runtime validators", () => {
  it("registers all 22 v7 message types in V7_VALIDATORS", () => {
    assert.equal(V7_MESSAGE_TYPES.length, 22);
    for (const t of V7_MESSAGE_TYPES) {
      assert.equal(isV7MessageType(t), true, `expected ${t} to be a v7 type`);
      assert.equal(typeof V7_VALIDATORS[t], "function", `missing validator for ${t}`);
    }
    assert.equal(isV7MessageType("annotate.stroke"), false);
    assert.equal(isV7MessageType("unknown.msg"), false);
    assert.equal(isV7MessageType(null), false);
  });

  it("defines all 7 quality tiers including esports144", () => {
    assert.equal(V7_QUALITY_TIERS.length, 7);
    assert.equal(V7_QUALITY_PRESETS.esports144.fps, 144);
    assert.equal(V7_QUALITY_PRESETS.master.colorSpace, "444");
    assert.equal(V7_SHARE_PERMISSIONS.length, 10);
    assert.equal(V7_LATENCY_ROOT_CAUSES.length, 7);
    assert.equal(V7_UPDATE_STAGES.length, 9);
  });

  it("validates input.stylus and rejects out-of-range pressure/tilt/coords", () => {
    const ok = {
      v: 1,
      type: "input.stylus",
      roomId: "room-1",
      phase: "move",
      x: 0.42,
      y: 0.73,
      pressure: 0.85,
      tiltX: -15,
      tiltY: 22,
      twist: 120,
      barrelButton: true,
      eraser: false,
    };
    assert.equal(isStylusInputMsg(ok), true);
    assert.equal(isV7ControlMessage(ok), true);
    assert.equal(isStylusInputMsg({ ...ok, pressure: 1.5 }), false);
    assert.equal(isStylusInputMsg({ ...ok, tiltX: 95 }), false);
    assert.equal(isStylusInputMsg({ ...ok, x: -0.01 }), false);
    assert.equal(isStylusInputMsg({ ...ok, phase: "drag" }), false);
  });

  it("validates gamepad.rumble and rejects invalid slot/magnitude/duration", () => {
    const ok = {
      v: 1,
      type: "gamepad.rumble",
      roomId: "room-1",
      padIndex: 0,
      strongMagnitude: 0.9,
      weakMagnitude: 0.4,
      durationMs: 350,
      startDelayMs: 10,
    };
    assert.equal(isGamepadRumbleMsg(ok), true);
    assert.equal(isV7ControlMessage(ok), true);
    assert.equal(isGamepadRumbleMsg({ ...ok, padIndex: 4 }), false);
    assert.equal(isGamepadRumbleMsg({ ...ok, strongMagnitude: -0.1 }), false);
    assert.equal(isGamepadRumbleMsg({ ...ok, durationMs: 20_000 }), false);
  });

  it("validates clipboard.files, clipboard.history.sync and clipboard.history.pin", () => {
    const filesMsg = {
      v: 1,
      type: "clipboard.files",
      roomId: "room-1",
      direction: "to_agent",
      action: "copy",
      files: [{ name: "report.pdf", size: 4096, mime: "application/pdf" }],
      sha256: SHA256_OK,
    };
    assert.equal(isClipboardFilesMsg(filesMsg), true);
    assert.equal(isClipboardFilesMsg({ ...filesMsg, files: [] }), false);
    assert.equal(isClipboardFilesMsg({ ...filesMsg, files: [{ name: "x", size: -1 }] }), false);

    const histSync = {
      v: 1,
      type: "clipboard.history.sync",
      roomId: "room-1",
      maxItems: 50,
      items: [
        { id: "c1", kind: "text", preview: "hello", sha256: SHA256_OK, createdAt: 1700000000000, pinned: true },
        { id: "c2", kind: "files", preview: "report.pdf", sha256: SHA256_OK, createdAt: 1700000001000, sizeBytes: 4096 },
      ],
    };
    assert.equal(isClipboardHistorySyncMsg(histSync), true);
    assert.equal(isClipboardHistorySyncMsg({ ...histSync, maxItems: 500 }), false);

    const pin = { v: 1, type: "clipboard.history.pin", roomId: "room-1", itemId: "c1", pinned: true };
    assert.equal(isClipboardHistoryPinMsg(pin), true);
    assert.equal(isClipboardHistoryPinMsg({ ...pin, pinned: "yes" }), false);
  });

  it("validates chat.message, chat.ack and chat.typing", () => {
    const msg = {
      v: 1,
      type: "chat.message",
      roomId: "room-1",
      msgId: "m-1",
      senderId: "u-1",
      senderName: "Alice",
      senderRole: "controller",
      text: "Switching to 144Hz!",
      timestamp: Date.now(),
      attachment: { name: "log.txt", size: 128, transferId: "tx-1" },
    };
    assert.equal(isChatMessageMsg(msg), true);
    assert.equal(isChatMessageMsg({ ...msg, text: "x".repeat(9000) }), false);
    assert.equal(isChatMessageMsg({ ...msg, senderRole: "admin" }), false);

    const ack = { v: 1, type: "chat.ack", roomId: "room-1", msgId: "m-1", status: "read", by: "u-2", timestamp: Date.now() };
    assert.equal(isChatAckMsg(ack), true);
    assert.equal(isChatAckMsg({ ...ack, status: "seen" }), false);

    const typing = { v: 1, type: "chat.typing", roomId: "room-1", senderId: "u-1", senderName: "Alice", typing: true };
    assert.equal(isChatTypingMsg(typing), true);
    assert.equal(isChatTypingMsg({ ...typing, typing: 1 }), false);
  });

  it("validates relay.nodes, relay.switch, relay.switch.ack, diag.latency and quality.custom", () => {
    const nodes = {
      v: 1,
      type: "relay.nodes",
      roomId: "room-1",
      currentNodeId: "cn-sh-1",
      nodes: [
        { id: "cn-sh-1", region: "cn-east", label: "上海 BGP-1", endpoint: "wss://sh1.example", rttMs: 14, lossPct: 0.1, loadPct: 35, available: true, recommended: true },
        { id: "cn-bj-1", region: "cn-north", label: "北京 BGP-1", endpoint: "wss://bj1.example", rttMs: 32, lossPct: 0, loadPct: 20, available: true },
      ],
    };
    assert.equal(isRelayNodesMsg(nodes), true);
    assert.equal(isRelayNodesMsg({ ...nodes, nodes: [{ ...nodes.nodes[0], lossPct: 120 }] }), false);

    assert.equal(isRelaySwitchReq({ v: 1, type: "relay.switch", roomId: "room-1", targetNodeId: "cn-bj-1", reason: "manual" }), true);
    assert.equal(isRelaySwitchReq({ v: 1, type: "relay.switch", roomId: "room-1", targetNodeId: "", reason: "manual" }), false);

    assert.equal(isRelaySwitchAck({ v: 1, type: "relay.switch.ack", roomId: "room-1", ok: true, activeNodeId: "cn-bj-1", previousNodeId: "cn-sh-1", estimatedRttMs: 28 }), true);

    const diag = {
      v: 1,
      type: "diag.latency",
      roomId: "room-1",
      totalRttMs: 42,
      captureMs: 4,
      encodeMs: 6,
      networkMs: 24,
      decodeMs: 5,
      renderMs: 3,
      jitterMs: 2.1,
      lossPct: 0.5,
      fps: 120,
      bitrateKbps: 18000,
      rootCause: "healthy",
      suggestion: "当前链路良好",
      timestamp: Date.now(),
    };
    assert.equal(isDiagLatencyMsg(diag), true);
    assert.equal(isDiagLatencyMsg({ ...diag, rootCause: "aliens" }), false);

    const qual = {
      v: 1,
      type: "quality.custom",
      roomId: "room-1",
      tier: "esports144",
      fps: 144,
      bitrateKbps: 35000,
      scale: 1,
      colorSpace: "420",
      hdr: false,
      lowLatencyMode: true,
    };
    assert.equal(isQualityCustomMsg(qual), true);
    assert.equal(isQualityCustomMsg({ ...qual, fps: 300 }), false);
    assert.equal(isQualityCustomMsg({ ...qual, tier: "ultra999" }), false);
  });

  it("validates ability.query, ability.report, share.*, agent.health and agent.update.*", () => {
    assert.equal(isAbilityQueryMsg({ v: 1, type: "ability.query", roomId: "room-1", categories: ["video", "input"] }), true);

    const report = {
      v: 1,
      type: "ability.report",
      roomId: "room-1",
      platform: "linux",
      agentVersion: "7.0.0",
      totalCount: 45,
      supportedCount: 41,
      abilities: [{ key: "video.h264", category: "video", supported: true, level: "native" }],
      checkedAt: Date.now(),
    };
    assert.equal(isAbilityReportMsg(report), true);
    assert.equal(isAbilityReportMsg({ ...report, supportedCount: 50 }), false);

    const grant = {
      v: 1,
      type: "share.grant",
      roomId: "room-1",
      deviceId: "dev-1",
      granteeId: "user-2",
      permissions: ["view", "mouse", "annotate"],
      expiresAt: Date.now() + 3600_000,
    };
    assert.equal(isShareGrantMsg(grant), true);
    assert.equal(isShareGrantMsg({ ...grant, permissions: [] }), false);
    assert.equal(isShareGrantMsg({ ...grant, permissions: ["root"] }), false);

    assert.equal(isShareRevokeMsg({ v: 1, type: "share.revoke", roomId: "room-1", deviceId: "dev-1", granteeId: "user-2", reason: "done" }), true);
    assert.equal(
      isShareStateMsg({
        v: 1,
        type: "share.state",
        roomId: "room-1",
        deviceId: "dev-1",
        activeGrants: [{ granteeId: "user-2", permissions: ["view"], connected: true }],
      }),
      true,
    );

    const health = {
      v: 1,
      type: "agent.health",
      deviceId: "dev-1",
      uptimeSec: 1200,
      cpuPct: 18.5,
      memUsedMb: 4096,
      memTotalMb: 16384,
      rssMb: 92,
      activeRooms: 2,
      captureFps: 60,
      encodeDropRate: 0.01,
      watchdogRestarts: 0,
      version: "7.0.0",
      timestamp: Date.now(),
    };
    assert.equal(isAgentHealthMsg(health), true);
    assert.equal(isAgentHealthMsg({ ...health, cpuPct: 105 }), false);

    assert.equal(isAgentUpdateCheckMsg({ v: 1, type: "agent.update.check", deviceId: "dev-1", currentVersion: "7.0.0", channel: "stable" }), true);
    const apply = {
      v: 1,
      type: "agent.update.apply",
      deviceId: "dev-1",
      targetVersion: "7.1.0",
      downloadUrl: "https://releases.yoyoremote.local/agent-7.1.0.tar.gz",
      sha256: SHA256_OK,
      sizeBytes: 12_345_678,
      rollbackOnFailure: true,
    };
    assert.equal(isAgentUpdateApplyMsg(apply), true);
    assert.equal(isAgentUpdateApplyMsg({ ...apply, sha256: "not-a-sha256" }), false);
    assert.equal(isAgentUpdateApplyMsg({ ...apply, sizeBytes: 0 }), false);

    const status = {
      v: 1,
      type: "agent.update.status",
      deviceId: "dev-1",
      stage: "verified",
      currentVersion: "7.1.0",
      targetVersion: "7.1.0",
      progressPct: 100,
      sha256Verified: true,
      timestamp: Date.now(),
    };
    assert.equal(isAgentUpdateStatusMsg(status), true);
    assert.equal(isAgentUpdateStatusMsg({ ...status, progressPct: 101 }), false);
  });
});
