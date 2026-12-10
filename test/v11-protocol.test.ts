/**
 * YRP v11 protocol tests — all 35 control-plane message types.
 *
 * Validates every v11 schema (media color/bitrate/quirks/qos, display/privacy/
 * wol/healthd, input/pen/macro/touch/keymap, rich clipboard + parallel
 * transfer, audio DSP/routing, session windows) plus malformed rejections,
 * family guards, and the `packages/protocol/src/index.ts` re-export.
 *
 * Run: TMPDIR=/tmp node --test test/v11-protocol.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  V11_MESSAGE_TYPES,
  V11_VALIDATORS,
  isV11AudioMessage,
  isV11ClipboardMessage,
  isV11ControlMessage,
  isV11DisplayMessage,
  isV11InputMessage,
  isV11MediaMessage,
  isV11MessageType,
  isV11SessionMessage,
  isV11MediaColorConfigMsg,
  isV11MediaBitrateSetMsg,
  isV11MediaQosStatsMsg,
  isV11HostWolSendMsg,
  isV11InputPenMsg,
  isV11ClipTextChangeMsg,
  isV11FileParallelInitMsg,
  isV11AudioDspConfigMsg,
} from "../packages/protocol/src/v11-types.ts";
import { isV11ControlMessage as isV11ControlMessageFromIndex } from "../packages/protocol/src/index.ts";

const SHA = "a".repeat(64);
const stage = (avgMs: number) => ({ avgMs, p50Ms: avgMs, p90Ms: avgMs + 1, p99Ms: avgMs + 2 });

const VALID: Record<string, Record<string, unknown>> = {
  "media.color.config": {
    v: 1, type: "media.color.config", chromaSampling: "444", bitDepthMinus8: 2,
    hdr: true, colorEncoding: "bt2020", fullRange: true, pixelFormat: "Y410",
    hdrMeta: {
      red: { x: 0.708, y: 0.292 }, green: { x: 0.17, y: 0.797 },
      blue: { x: 0.131, y: 0.046 }, whitePoint: { x: 0.3127, y: 0.329 },
      luminanceMin: 0.0001, luminanceMax: 10000, bitsPerColor: 10,
    },
    codec: "hevc", width: 3840, height: 2160,
  },
  "media.bitrate.set": {
    v: 1, type: "media.bitrate.set", minBps: 500000, startBps: 8000000,
    maxBps: 50000000, maxProbeBps: 60000000, tier: "ultra",
  },
  "media.quirks.report": {
    v: 1, type: "media.quirks.report", encoder: "nvenc", quirkId: "nv-444-gt710",
    action: "force_420", codec: "h264", vendor: "NVIDIA", details: "no YUV444",
    matched: true, gpuFingerprint: "abc123", adapterId: 0,
    quirks: [{ id: "q1", action: "force_8bit", details: "driver bug" }],
  },
  "media.qos.stats": {
    v: 1, type: "media.qos.stats",
    stages: {
      capture: stage(2), encode: stage(4), pacer: stage(1),
      network: stage(8), decode: stage(3), render: stage(2),
    },
    total: stage(20),
    fps: { capture: 60, encode: 60, recv: 59, render: 60 },
    fec: { recovered: 12, lost: 1, recoveredPct: 92.3, lostPct: 7.7 },
    transport: "p2p_direct", timestamp: 1700000000000,
    bitrateBps: 40000000, lossPct: 0.4, jitterMs: 2.5, rttMs: 9,
  },
  "display.topology.apply": {
    v: 1, type: "display.topology.apply", mode: "popout", chooseType: "extend",
    activeScreenId: "scr-1", windowCaptureId: null,
    screens: [{ id: "scr-1", width: 2560, height: 1440, primary: true, scaleFactor: 1.25 }],
  },
  "display.virtual.create": {
    v: 1, type: "display.virtual.create", width: 1920, height: 1080,
    refreshRate: 144, virtualId: "virt-1", screenId: "scr-2", edidPreset: "4k60",
  },
  "display.virtual.remove": { v: 1, type: "display.virtual.remove", screenId: "scr-2", virtualId: "virt-1" },
  "privacy.curtain.set": { v: 1, type: "privacy.curtain.set", mode: "enhanced" },
  "privacy.curtain.state": {
    v: 1, type: "privacy.curtain.state", mode: "normal", active: true,
    restored: true, reason: "healthd-restore",
  },
  "host.power.action": { v: 1, type: "host.power.action", action: "CAD_SAS", confirm: true },
  "host.wol.send": { v: 1, type: "host.wol.send", mac: "00:11:22:33:44:FF", broadcast: "192.168.1.255", port: 9 },
  "healthd.status": {
    v: 1, type: "healthd.status", status: "healthy",
    supervised: ["agent", "capture"], restarts: 1, uptimeSec: 3600,
    lastCrashReason: "agent-crash", privacyRestored: true,
  },
  "input.fps_lock.set": {
    v: 1, type: "input.fps_lock.set", enabled: true, sensitivity: 1.5,
    curve: "smoothstep", aggregation: true,
  },
  "input.hotkeys.config": {
    v: 1, type: "input.hotkeys.config", sendSystemShortcuts: true,
    localExceptions: ["Ctrl+Alt+Del"], unlockCombo: "Ctrl+Shift+O",
  },
  "input.kbd.heartbeat": { v: 1, type: "input.kbd.heartbeat", seq: 42, keysDown: ["Shift"], timestamp: 1700000000000 },
  "input.pen": {
    v: 1, type: "input.pen", pressure: 0.75, pressure8192: 6144,
    tiltX: 12, tiltY: -8, twist: 45,
    buttons: { tip: true, barrel: false, eraser: false },
    hover: false, x: 0.25, y: 0.5,
  },
  "input.macro.run": {
    v: 1, type: "input.macro.run", id: "macro-1", name: "reload",
    steps: [
      { action: "press", key: "r" },
      { action: "delay", delayMs: 120 },
      { action: "text", text: "hello" },
    ],
  },
  "input.multitouch": {
    v: 1, type: "input.multitouch",
    points: [
      { id: 1, x: 0.1, y: 0.2, pressure: 0.5, phase: "move" },
      { id: 2, x: 0.9, y: 0.8, phase: "down" },
    ],
  },
  "keymap.vkplan.sync": {
    v: 1, type: "keymap.vkplan.sync", vkPlan: { buttons: [{ id: "A", x: 0.8, y: 0.6 }] },
    planId: "plan-1", revision: 3, action: "push",
  },
  "clip.format_list": {
    v: 1, type: "clip.format_list",
    formats: ["text/plain", { mime: "image/png", size: 2048, sha256: SHA }],
    transferId: "t-1", seq: 1,
  },
  "clip.ask": { v: 1, type: "clip.ask", transferId: "t-1", mime: "image/png", sizeBytes: 10_000_000, reason: "large" },
  "clip.confirm": { v: 1, type: "clip.confirm", transferId: "t-1", accepted: true },
  "clip.block": {
    v: 1, type: "clip.block", transferId: "t-1", index: 0, totalIndexes: 4,
    mime: "image/png", dataB64: "aGVsbG8=", sha256: SHA,
  },
  "clip.text_change": { v: 1, type: "clip.text_change", text: "hello clipboard", sha256: SHA, seq: 7 },
  "file.ole_drop": {
    v: 1, type: "file.ole_drop", transferId: "f-1",
    files: [{ name: "report.pdf", size: 12345, mime: "application/pdf", sha256: SHA }],
    x: 0.4, y: 0.6, screenId: "scr-1",
  },
  "file.parallel.init": {
    v: 1, type: "file.parallel.init", transferId: "f-1", fileName: "movie.mkv",
    sizeBytes: 1_000_000_000, chunkSize: 262144, parallelism: 4,
    chunkCount: 3815, mime: "video/x-matroska", sha256: SHA,
  },
  "file.parallel.chunk": {
    v: 1, type: "file.parallel.chunk", transferId: "f-1", index: 17,
    offset: 4456448, dataB64: "aGVsbG8=", sha256: SHA, isLast: false,
  },
  "file.parallel.ack": { v: 1, type: "file.parallel.ack", transferId: "f-1", index: 17, receivedBytes: 4718592, ok: true },
  "file.parallel.resume": {
    v: 1, type: "file.parallel.resume", transferId: "f-1",
    receivedIndexes: [0, 1, 2], receivedBytes: 786432, nextIndex: 3,
  },
  "audio.privacy_mute.set": { v: 1, type: "audio.privacy_mute.set", muteHostSpeakers: true },
  "audio.dsp.config": {
    v: 1, type: "audio.dsp.config", hpf: 80, ans: true, agc2: true,
    aec: true, vad: true, dtx: false, fec: true, profile: "voice",
  },
  "audio.route.set": {
    v: 1, type: "audio.route.set", playbackDeviceId: "spk-1",
    captureDeviceId: "mic-1", scene: "privacy", muteHostSpeakers: true,
  },
  "session.window.list": { v: 1, type: "session.window.list", requestId: "req-1" },
  "session.window.list.res": {
    v: 1, type: "session.window.list.res", requestId: "req-1",
    windows: [{
      id: "win-1", title: "Editor", appName: "code.exe", pid: 4242,
      bounds: { x: 0, y: 0, width: 1280, height: 720 }, screenId: "scr-1", minimized: false,
    }],
  },
  "session.window.capture": {
    v: 1, type: "session.window.capture", windowId: "win-1",
    mode: "window", activeScreenId: "scr-1",
  },
};

test("registry lists exactly 35 unique v11 message types", () => {
  assert.equal(V11_MESSAGE_TYPES.length, 35);
  assert.equal(new Set(V11_MESSAGE_TYPES).size, 35);
  assert.equal(Object.keys(V11_VALIDATORS).length, 35);
  assert.deepEqual(Object.keys(VALID).sort(), [...V11_MESSAGE_TYPES].sort());
});

test("every fixture validates via isV11ControlMessage and its guard", () => {
  for (const [type, msg] of Object.entries(VALID)) {
    assert.equal(isV11ControlMessage(msg), true, `${type} should validate: ${JSON.stringify(msg)}`);
    assert.equal(V11_VALIDATORS[type as keyof typeof V11_VALIDATORS](msg), true);
  }
});

test("index.ts re-exports v11 validators", () => {
  for (const msg of Object.values(VALID)) {
    assert.equal(isV11ControlMessageFromIndex(msg), true);
  }
});

test("family guards classify correctly and reject cross-family", () => {
  assert.equal(isV11MediaMessage(VALID["media.qos.stats"]), true);
  assert.equal(isV11MediaMessage(VALID["input.pen"]), false);
  assert.equal(isV11DisplayMessage(VALID["privacy.curtain.set"]), true);
  assert.equal(isV11DisplayMessage(VALID["healthd.status"]), true);
  assert.equal(isV11DisplayMessage(VALID["host.wol.send"]), true);
  assert.equal(isV11InputMessage(VALID["input.pen"]), true);
  assert.equal(isV11InputMessage(VALID["keymap.vkplan.sync"]), true);
  assert.equal(isV11ClipboardMessage(VALID["clip.block"]), true);
  assert.equal(isV11ClipboardMessage(VALID["file.parallel.chunk"]), true);
  assert.equal(isV11ClipboardMessage(VALID["media.qos.stats"]), false);
  assert.equal(isV11AudioMessage(VALID["audio.dsp.config"]), true);
  assert.equal(isV11AudioMessage(VALID["audio.route.set"]), true);
  assert.equal(isV11SessionMessage(VALID["session.window.capture"]), true);
  assert.equal(isV11SessionMessage(VALID["session.window.list.res"]), true);
});

test("isV11MessageType membership", () => {
  assert.equal(isV11MessageType("media.color.config"), true);
  assert.equal(isV11MessageType("session.window.list.res"), true);
  assert.equal(isV11MessageType("media.unknown"), false);
  assert.equal(isV11MessageType(42), false);
  assert.equal(isV11MessageType(undefined), false);
});

test("rejects non-objects, wrong version, unknown types", () => {
  for (const bad of [null, undefined, 42, "x", [], true]) {
    assert.equal(isV11ControlMessage(bad), false);
  }
  const base = VALID["clip.text_change"];
  assert.equal(isV11ControlMessage({ ...base, v: 2 }), false);
  assert.equal(isV11ControlMessage({ ...base, v: "1" }), false);
  assert.equal(isV11ControlMessage({ ...base, v: 0 }), false);
  const noV = { ...base } as Record<string, unknown>;
  delete noV.v;
  assert.equal(isV11ControlMessage(noV), false);
  assert.equal(isV11ControlMessage({ ...base, type: "clip.unknown" }), false);
  assert.equal(isV11ControlMessage({ ...base, type: "rtc.offer" }), false);
});

test("media malformed rejections", () => {
  const color = VALID["media.color.config"];
  assert.equal(isV11MediaColorConfigMsg({ ...color, chromaSampling: "422" }), false);
  assert.equal(isV11MediaColorConfigMsg({ ...color, bitDepthMinus8: 1 }), false);
  assert.equal(isV11MediaColorConfigMsg({ ...color, bitDepthMinus8: 8 }), false);
  assert.equal(isV11MediaColorConfigMsg({ ...color, colorEncoding: "bt2100" }), false);
  assert.equal(isV11MediaColorConfigMsg({ ...color, pixelFormat: "MJPEG" }), false);
  assert.equal(isV11MediaColorConfigMsg({ ...color, hdr: "yes" }), false);
  assert.equal(isV11MediaColorConfigMsg({ ...color, hdrMeta: { red: { x: 1 } } }), false);
  assert.equal(isV11MediaColorConfigMsg(null), false);

  const br = VALID["media.bitrate.set"];
  assert.equal(isV11MediaBitrateSetMsg(br), true);
  assert.equal(isV11MediaBitrateSetMsg({ ...br, minBps: 9000000 }), false); // min > start
  assert.equal(isV11MediaBitrateSetMsg({ ...br, maxProbeBps: 1000 }), false); // probe < max
  assert.equal(isV11MediaBitrateSetMsg({ ...br, tier: "extreme" }), false);
  assert.equal(isV11MediaBitrateSetMsg({ ...br, startBps: -1 }), false);
  assert.equal(isV11MediaBitrateSetMsg({ ...br, startBps: 1.5 }), false);

  const qos = VALID["media.qos.stats"] as Record<string, unknown>;
  assert.equal(isV11MediaQosStatsMsg(qos), true);
  const badStages = {
    ...(qos.stages as Record<string, unknown>),
    encode: { avgMs: 5, p50Ms: 9, p90Ms: 4, p99Ms: 10 }, // p50 > p90
  };
  assert.equal(isV11MediaQosStatsMsg({ ...qos, stages: badStages }), false);
  assert.equal(isV11MediaQosStatsMsg({ ...qos, transport: "carrier_pigeon" }), false);
  assert.equal(isV11MediaQosStatsMsg({ ...qos, fec: { recovered: -1, lost: 0 } }), false);
  assert.equal(isV11MediaQosStatsMsg({ ...qos, fps: { capture: 60 } }), false);
});

test("display / wol / healthd malformed rejections", () => {
  assert.equal(isV11ControlMessage({ ...VALID["display.topology.apply"], mode: "triple" }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "display.virtual.create", width: 0, height: 1080 }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "display.virtual.remove" }), false);
  assert.equal(isV11ControlMessage({ ...VALID["privacy.curtain.set"], mode: "stealth" }), false);
  assert.equal(isV11ControlMessage({ ...VALID["host.power.action"], action: "EXPLODE" }), false);
  assert.equal(isV11HostWolSendMsg(VALID["host.wol.send"]), true);
  assert.equal(isV11HostWolSendMsg({ ...VALID["host.wol.send"], mac: "not-a-mac" }), false);
  assert.equal(isV11HostWolSendMsg({ ...VALID["host.wol.send"], mac: "00:11:22:33:44" }), false);
  assert.equal(isV11HostWolSendMsg({ ...VALID["host.wol.send"], port: 70000 }), false);
  assert.equal(isV11ControlMessage({ ...VALID["healthd.status"], status: "on-fire" }), false);
});

test("input pen / fps-lock malformed rejections", () => {
  const pen = VALID["input.pen"];
  assert.equal(isV11InputPenMsg(pen), true);
  assert.equal(isV11InputPenMsg({ ...pen, pressure: 1.5 }), false);
  assert.equal(isV11InputPenMsg({ ...pen, pressure8192: 8193 }), false);
  assert.equal(isV11InputPenMsg({ ...pen, tiltX: 120 }), false);
  assert.equal(isV11InputPenMsg({ ...pen, twist: 400 }), false);
  assert.equal(isV11InputPenMsg({ ...pen, x: 1.2 }), false);
  assert.equal(isV11InputPenMsg({ ...pen, buttons: { tip: "yes", barrel: false, eraser: false } }), false);
  assert.equal(isV11InputPenMsg({ ...pen, buttons: 3 }), true); // bitmask form accepted

  assert.equal(isV11ControlMessage({ ...VALID["input.fps_lock.set"], curve: "log" }), false);
  assert.equal(isV11ControlMessage({ ...VALID["input.fps_lock.set"], enabled: 1 }), false);
  assert.equal(isV11ControlMessage({ ...VALID["input.hotkeys.config"], localExceptions: "Ctrl+C" }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "input.macro.run", id: "m", steps: "nope" }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "input.multitouch", points: [{ id: 1, x: 2, y: 0 }] }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "keymap.vkplan.sync", vkPlan: "nope" }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "keymap.vkplan.sync", plan: { buttons: [] } }), true);
});

test("clipboard / parallel-transfer malformed rejections", () => {
  assert.equal(isV11ClipTextChangeMsg(VALID["clip.text_change"]), true);
  assert.equal(isV11ClipTextChangeMsg({ ...VALID["clip.text_change"], text: 42 }), false);
  assert.equal(isV11ClipTextChangeMsg({ ...VALID["clip.text_change"], sha256: "zz" }), false);
  assert.equal(isV11FileParallelInitMsg(VALID["file.parallel.init"]), true);
  assert.equal(isV11FileParallelInitMsg({ ...VALID["file.parallel.init"], parallelism: 99 }), false);
  assert.equal(isV11FileParallelInitMsg({ ...VALID["file.parallel.init"], parallelism: 0 }), false);
  assert.equal(isV11FileParallelInitMsg({ ...VALID["file.parallel.init"], chunkSize: 0 }), false);
  assert.equal(isV11ControlMessage({ ...VALID["clip.block"], dataB64: 123 }), false);
  assert.equal(isV11ControlMessage({ ...VALID["clip.confirm"], accepted: "yes" }), false);
  assert.equal(isV11ControlMessage({ ...VALID["file.ole_drop"], x: -0.5 }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "file.parallel.resume", transferId: "f", receivedIndexes: [-1] }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "clip.format_list", formats: [42] }), false);
});

test("audio malformed rejections", () => {
  const dsp = VALID["audio.dsp.config"];
  assert.equal(isV11AudioDspConfigMsg(dsp), true);
  assert.equal(isV11AudioDspConfigMsg({ ...dsp, agc2: "on" }), false);
  assert.equal(isV11AudioDspConfigMsg({ ...dsp, profile: "studio" }), false);
  assert.equal(isV11AudioDspConfigMsg({ ...dsp, hpf: "80hz" }), false);
  assert.equal(isV11AudioDspConfigMsg({ ...dsp, hpf: true }), true);
  assert.equal(isV11ControlMessage({ v: 1, type: "audio.route.set" }), false); // nothing to route
  assert.equal(isV11ControlMessage({ ...VALID["audio.route.set"], scene: "club" }), false);
  assert.equal(isV11ControlMessage({ ...VALID["audio.privacy_mute.set"], muteHostSpeakers: "true" }), false);
});

test("session window malformed rejections", () => {
  assert.equal(isV11ControlMessage({ v: 1, type: "session.window.capture" }), false);
  assert.equal(isV11ControlMessage({ v: 1, type: "session.window.list.res", windows: [{ id: "w" }] }), false); // missing title
  assert.equal(isV11ControlMessage({ v: 1, type: "session.window.list.res", windows: [] }), true);
  assert.equal(isV11ControlMessage({ ...VALID["session.window.capture"], windowId: "" }), false);
});
