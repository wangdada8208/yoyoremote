/**
 * v6 protocol contract conformance checks (additive UU Remote 4.50 parity types).
 * 100% backward compatible: PROTOCOL_VERSION stays 1, v6 messages are flat v:1
 * JSON objects in a new additive namespace (annotate.*, superscreen, privacy,
 * file.pause/resume/status, clipboard.image, record.*, input.*, host.unlock,
 * power.cancel).
 *
 * Run via node --test test/v6-protocol.test.ts or npm test.
 *
 * Points:
 *  - all 17 V6_MESSAGE_TYPES are unique and accepted by isV6Message
 *  - runtime validators accept valid payloads and reject malformed ones
 *  - direction whitelists have exact membership
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  V6_MESSAGE_TYPES,
  V6_AGENT_TO_SERVER,
  V6_SERVER_TO_AGENT,
  V6_CONTROLLER_TO_SERVER,
  V6_SERVER_TO_CONTROLLER,
  V6_CONTROLLER_ONLY,
  isV6Message,
  isAnnotateStroke,
  isAnnotateClear,
  isAnnotateMode,
  isVirtualDisplayToggle,
  isVirtualDisplayState,
  isPrivacyConfigMsg,
  isFilePauseMsg,
  isFileResumeMsg,
  isFileStatusMsg,
  isClipboardImageMsg,
  isTouchGestureMsg,
  isInputModeMsg,
  isRecordControlMsg,
  isRecordStatusMsg,
  isHostUnlockReq,
  isHostUnlockRes,
  isPowerCancelMsg,
  V6_VALIDATORS,
} from "../packages/protocol/src/v6-types.ts";

// ---------------------------------------------------------------------------
// Fixtures: one minimal valid payload per type
// ---------------------------------------------------------------------------

const valid = (type: string): Record<string, unknown> => {
  switch (type) {
    case "annotate.stroke":
      return {
        v: 1,
        type: "annotate.stroke",
        roomId: "room-1",
        strokeId: "stroke-1",
        mode: "realtime",
        color: "#ff0000",
        width: 3,
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.5, y: 0.8 },
        ],
        done: false,
      };
    case "annotate.clear":
      return { v: 1, type: "annotate.clear", roomId: "room-1" };
    case "annotate.mode":
      return { v: 1, type: "annotate.mode", roomId: "room-1", enabled: true, mode: "deferred" };
    case "display.virtual":
      return { v: 1, type: "display.virtual", roomId: "room-1", enabled: true };
    case "display.virtual.state":
      return { v: 1, type: "display.virtual.state", roomId: "room-1", active: true, width: 1920, height: 1080, fps: 30, physicalOff: false };
    case "privacy.config":
      return { v: 1, type: "privacy.config", roomId: "room-1", enabled: true, text: "do not look" };
    case "file.pause":
      return { v: 1, type: "file.pause", roomId: "room-1", transferId: "tx-1" };
    case "file.resume":
      return { v: 1, type: "file.resume", roomId: "room-1", transferId: "tx-1" };
    case "file.status":
      return { v: 1, type: "file.status", roomId: "room-1", transferId: "tx-1", offset: 512, size: 1024, paused: false, percent: 50 };
    case "clipboard.image":
      return {
        v: 1,
        type: "clipboard.image",
        roomId: "room-1",
        direction: "to_agent",
        mime: "image/png",
        base64: Buffer.from("fake-png").toString("base64"),
        sha256: "a".repeat(64),
      };
    case "record.control":
      return { v: 1, type: "record.control", roomId: "room-1", action: "start" };
    case "record.status":
      return { v: 1, type: "record.status", roomId: "room-1", recording: true, frameCount: 100, totalBytes: 2048, durationMs: 5000 };
    case "input.touch":
      return { v: 1, type: "input.touch", roomId: "room-1", kind: "tap", x: 0.5, y: 0.5 };
    case "input.mode":
      return { v: 1, type: "input.mode", roomId: "room-1", tabletMode: true };
    case "host.unlock":
      return { v: 1, type: "host.unlock", roomId: "room-1", credential: "s3cret" };
    case "host.unlock.ack":
      return { v: 1, type: "host.unlock.ack", roomId: "room-1", ok: true, unlocked: true, message: "unlocked" };
    case "power.cancel":
      return { v: 1, type: "power.cancel", roomId: "room-1" };
    default:
      throw new Error(`no fixture for type ${type}`);
  }
};

const VALIDATOR_BY_TYPE: Record<string, (v: unknown) => boolean> = {
  "annotate.stroke": isAnnotateStroke,
  "annotate.clear": isAnnotateClear,
  "annotate.mode": isAnnotateMode,
  "display.virtual": isVirtualDisplayToggle,
  "display.virtual.state": isVirtualDisplayState,
  "privacy.config": isPrivacyConfigMsg,
  "file.pause": isFilePauseMsg,
  "file.resume": isFileResumeMsg,
  "file.status": isFileStatusMsg,
  "clipboard.image": isClipboardImageMsg,
  "record.control": isRecordControlMsg,
  "record.status": isRecordStatusMsg,
};

const ALL_TYPES = [
  ...V6_MESSAGE_TYPES,
  "input.touch",
  "input.mode",
  "host.unlock",
  "host.unlock.ack",
  "power.cancel",
];

// ---------------------------------------------------------------------------
// Type registry
// ---------------------------------------------------------------------------

test("V6_MESSAGE_TYPES contains the 17 UU-parity type literals, all unique", () => {
  assert.equal(V6_MESSAGE_TYPES.length, 17);
  assert.equal(new Set(V6_MESSAGE_TYPES).size, 17);
  const expected = new Set([
    "annotate.stroke",
    "annotate.clear",
    "annotate.mode",
    "display.virtual",
    "display.virtual.state",
    "privacy.config",
    "file.pause",
    "file.resume",
    "file.status",
    "clipboard.image",
    "record.control",
    "record.status",
    "input.touch",
    "input.mode",
    "host.unlock",
    "host.unlock.ack",
    "power.cancel",
  ]);
  for (const t of expected) assert.ok((V6_MESSAGE_TYPES as readonly string[]).includes(t), `missing type ${t}`);
});

test("isV6Message accepts every declared type and rejects unknown/non-objects", () => {
  for (const type of V6_MESSAGE_TYPES) {
    assert.ok(isV6Message({ type }), `isV6Message rejected known type ${type}`);
  }
  // All 22 v6 type literals (17 registry + 5 more in the union) pass the guard.
  for (const type of ALL_TYPES) {
    assert.ok(isV6Message({ type }), `isV6Message rejected type ${type}`);
  }
  assert.ok(!isV6Message({ type: "hello" }), "v1 type must not count as v6");
  assert.ok(!isV6Message({ type: "annotate.stroke.extra" }), "prefix of a known type must not count");
  assert.ok(!isV6Message(null));
  assert.ok(!isV6Message(undefined));
  assert.ok(!isV6Message(42));
  assert.ok(!isV6Message("annotate.stroke"));
  assert.ok(!isV6Message([]));
  assert.ok(!isV6Message({ nope: true }));
  assert.ok(!isV6Message({ type: 42 }));
});

test("direction whitelists have exact membership", () => {
  const sorted = (xs: readonly string[]): string[] => [...xs].sort();
  assert.deepEqual(sorted(V6_AGENT_TO_SERVER), sorted([
    "annotate.stroke",
    "file.status",
    "record.status",
    "input.mode",
    "host.unlock.ack",
  ]));
  assert.deepEqual(sorted(V6_SERVER_TO_AGENT), sorted([
    "annotate.stroke",
    "annotate.clear",
    "annotate.mode",
    "display.virtual",
    "privacy.config",
    "file.pause",
    "file.resume",
    "clipboard.image",
    "record.control",
    "record.status",
    "input.touch",
    "host.unlock",
    "power.cancel",
  ]));
  assert.deepEqual(sorted(V6_CONTROLLER_TO_SERVER), sorted([
    "annotate.stroke",
    "annotate.clear",
    "annotate.mode",
    "display.virtual",
    "privacy.config",
    "file.pause",
    "file.resume",
    "clipboard.image",
    "record.control",
    "record.status",
    "input.touch",
    "input.mode",
    "host.unlock",
    "power.cancel",
  ]));
  assert.deepEqual(sorted(V6_SERVER_TO_CONTROLLER), sorted([
    "annotate.stroke",
    "annotate.clear",
    "display.virtual.state",
    "file.status",
    "clipboard.image",
    "record.status",
    "input.mode",
    "host.unlock.ack",
  ]));
  assert.deepEqual(sorted(V6_CONTROLLER_ONLY), sorted([
    "annotate.clear",
    "annotate.mode",
    "display.virtual",
    "privacy.config",
    "file.pause",
    "file.resume",
    "record.control",
    "host.unlock",
    "power.cancel",
  ]));
  // Every whitelist entry must be a known v6 type.
  const known = new Set<string>(ALL_TYPES);
  for (const list of [
    V6_AGENT_TO_SERVER,
    V6_SERVER_TO_AGENT,
    V6_CONTROLLER_TO_SERVER,
    V6_SERVER_TO_CONTROLLER,
    V6_CONTROLLER_ONLY,
  ]) {
    for (const t of list) assert.ok(known.has(t), `whitelist contains unknown type ${t}`);
  }
});

test("V6_CONTROLLER_ONLY is a subset of controller-to-server messages", () => {
  for (const t of V6_CONTROLLER_ONLY) {
    assert.ok(V6_CONTROLLER_TO_SERVER.includes(t), `${t} must be controller->server`);
  }
});

// ---------------------------------------------------------------------------
// Runtime validators: valid payloads accepted, malformed rejected
// ---------------------------------------------------------------------------

test("isAnnotateStroke accepts valid strokes and rejects malformed ones", () => {
  const ok = valid("annotate.stroke");
  assert.ok(isAnnotateStroke(ok));
  assert.ok(isAnnotateStroke({ ...ok, mode: "deferred", done: true, author: "dev-1" }));

  const bad: Array<[string, Record<string, unknown>]> = [
    ["missing v", (() => { const { v, ...rest } = ok; return rest; })()],
    ["wrong v", { ...ok, v: 2 }],
    ["wrong type", { ...ok, type: "annotate.clear" }],
    ["missing roomId", (() => { const { roomId, ...rest } = ok; return rest; })()],
    ["empty roomId", { ...ok, roomId: "" }],
    ["missing strokeId", (() => { const { strokeId, ...rest } = ok; return rest; })()],
    ["invalid mode", { ...ok, mode: "batch" }],
    ["missing color", (() => { const { color, ...rest } = ok; return rest; })()],
    ["empty color", { ...ok, color: "" }],
    ["zero width", { ...ok, width: 0 }],
    ["negative width", { ...ok, width: -1 }],
    ["missing points", (() => { const { points, ...rest } = ok; return rest; })()],
    ["points not array", { ...ok, points: "nope" }],
    ["point out of range", { ...ok, points: [{ x: 1.2, y: 0.5 }] }],
    ["negative point", { ...ok, points: [{ x: -0.1, y: 0.5 }] }],
    ["point missing y", { ...ok, points: [{ x: 0.5 }] }],
    ["missing done", (() => { const { done, ...rest } = ok; return rest; })()],
    ["non-boolean done", { ...ok, done: "true" }],
    ["non-string author", { ...ok, author: 42 }],
  ];
  for (const [name, payload] of bad) {
    assert.ok(!isAnnotateStroke(payload), `isAnnotateStroke wrongly accepted: ${name}`);
  }
  assert.ok(!isAnnotateStroke(null));
  assert.ok(!isAnnotateStroke("annotate.stroke"));
});

test("isAnnotateClear accepts both clear-all and undo-one-stroke forms", () => {
  assert.ok(isAnnotateClear(valid("annotate.clear")));
  assert.ok(isAnnotateClear({ v: 1, type: "annotate.clear", roomId: "room-1", strokeId: "stroke-9" }));
  assert.ok(!isAnnotateClear({ v: 1, type: "annotate.clear" }));
  assert.ok(!isAnnotateClear({ v: 1, type: "annotate.clear", roomId: "", strokeId: "s" }));
  assert.ok(!isAnnotateClear({ v: 1, type: "annotate.clear", roomId: "r", strokeId: 7 }));
});

test("isAnnotateMode accepts valid payloads and rejects malformed ones", () => {
  assert.ok(isAnnotateMode(valid("annotate.mode")));
  assert.ok(isAnnotateMode({ v: 1, type: "annotate.mode", roomId: "r", enabled: false, mode: "realtime" }));
  assert.ok(!isAnnotateMode({ v: 1, type: "annotate.mode", roomId: "r", enabled: "yes", mode: "realtime" }));
  assert.ok(!isAnnotateMode({ v: 1, type: "annotate.mode", roomId: "r", enabled: true, mode: "instant" }));
  assert.ok(!isAnnotateMode({ v: 1, type: "annotate.mode", mode: "realtime", enabled: true }));
  assert.ok(!isAnnotateMode({ type: "annotate.mode", roomId: "r", enabled: true, mode: "realtime" }));
});

test("isVirtualDisplayToggle accepts valid payloads and rejects malformed ones", () => {
  assert.ok(isVirtualDisplayToggle(valid("display.virtual")));
  assert.ok(isVirtualDisplayToggle({
    v: 1,
    type: "display.virtual",
    roomId: "room-1",
    enabled: true,
    width: 2560,
    height: 1440,
    fps: 60,
    turnOffPhysical: true,
  }));
  assert.ok(!isVirtualDisplayToggle({ v: 1, type: "display.virtual", roomId: "room-1", enabled: "true" }));
  assert.ok(!isVirtualDisplayToggle({ v: 1, type: "display.virtual", roomId: "room-1" }));
  assert.ok(!isVirtualDisplayToggle({ v: 1, type: "display.virtual", roomId: "", enabled: true }));
  assert.ok(!isVirtualDisplayToggle({ v: 1, type: "display.virtual", roomId: "r", enabled: true, width: 0 }));
  assert.ok(!isVirtualDisplayToggle({ v: 1, type: "display.virtual", roomId: "r", enabled: true, fps: -10 }));
  assert.ok(!isVirtualDisplayToggle({ v: 1, type: "display.virtual", roomId: "r", enabled: true, turnOffPhysical: "yes" }));
});

test("isVirtualDisplayState accepts valid payloads and rejects malformed ones", () => {
  assert.ok(isVirtualDisplayState(valid("display.virtual.state")));
  assert.ok(isVirtualDisplayState({
    v: 1,
    type: "display.virtual.state",
    roomId: "room-1",
    active: false,
    width: 1280,
    height: 720,
    fps: 15,
    physicalOff: true,
    message: "driver fallback",
  }));
  assert.ok(!isVirtualDisplayState({ v: 1, type: "display.virtual.state", roomId: "room-1", active: true, width: 1920, height: 1080, fps: 30 }));
  assert.ok(!isVirtualDisplayState({ v: 1, type: "display.virtual.state", roomId: "room-1", active: true, width: 0, height: 1080, fps: 30, physicalOff: false }));
  assert.ok(!isVirtualDisplayState({ v: 1, type: "display.virtual.state", roomId: "room-1", active: true, width: 1920, height: 1080, fps: 0, physicalOff: false }));
  assert.ok(!isVirtualDisplayState({ v: 1, type: "display.virtual.state", roomId: "room-1", active: 1, width: 1920, height: 1080, fps: 30, physicalOff: false }));
});

test("isPrivacyConfigMsg accepts valid payloads and rejects malformed ones", () => {
  assert.ok(isPrivacyConfigMsg(valid("privacy.config")));
  assert.ok(isPrivacyConfigMsg({ v: 1, type: "privacy.config", roomId: "r", enabled: false }));
  assert.ok(isPrivacyConfigMsg({
    v: 1,
    type: "privacy.config",
    roomId: "r",
    enabled: true,
    text: "t",
    wallpaperBase64: Buffer.from("img").toString("base64"),
    muteHostAudio: true,
  }));
  assert.ok(!isPrivacyConfigMsg({ v: 1, type: "privacy.config", roomId: "r", enabled: 1 }));
  assert.ok(!isPrivacyConfigMsg({ v: 1, type: "privacy.config", enabled: true }));
  assert.ok(!isPrivacyConfigMsg({ v: 1, type: "privacy.config", roomId: "r", enabled: true, text: 42 }));
  assert.ok(!isPrivacyConfigMsg({ v: 1, type: "privacy.config", roomId: "r", enabled: true, wallpaperBase64: {} }));
  assert.ok(!isPrivacyConfigMsg({ v: 1, type: "privacy.config", roomId: "r", enabled: true, muteHostAudio: "on" }));
});

test("isFilePauseMsg / isFileResumeMsg accept valid refs and reject malformed ones", () => {
  assert.ok(isFilePauseMsg(valid("file.pause")));
  assert.ok(isFileResumeMsg(valid("file.resume")));
  assert.ok(!isFilePauseMsg({ v: 1, type: "file.pause", roomId: "room-1" }));
  assert.ok(!isFilePauseMsg({ v: 1, type: "file.pause", transferId: "tx-1" }));
  assert.ok(!isFilePauseMsg({ v: 1, type: "file.pause", roomId: "", transferId: "tx" }));
  assert.ok(!isFilePauseMsg({ v: 1, type: "file.resume", roomId: "room-1", transferId: "tx-1" }));
  assert.ok(!isFileResumeMsg({ v: 1, type: "file.pause", roomId: "room-1", transferId: "tx-1" }));
  assert.ok(!isFileResumeMsg({ v: 2, type: "file.resume", roomId: "room-1", transferId: "tx-1" }));
});

test("isClipboardImageMsg accepts valid payloads and rejects malformed ones", () => {
  const sha = "b".repeat(64);
  assert.ok(isClipboardImageMsg({
    v: 1,
    type: "clipboard.image",
    roomId: "room-1",
    direction: "to_controller",
    mime: "image/jpeg",
    base64: Buffer.from("jpeg-bytes").toString("base64"),
    sha256: sha,
  }));
  assert.ok(isClipboardImageMsg({
    v: 1,
    type: "clipboard.image",
    roomId: "room-1",
    direction: "to_agent",
    mime: "image/webp",
    base64: "AAAA",
    sha256: "c".repeat(64),
  }));

  const base = {
    v: 1,
    type: "clipboard.image",
    roomId: "room-1",
    direction: "to_agent",
    mime: "image/png",
    base64: "AAAA",
    sha256: "d".repeat(64),
  } as const;
  const bad: Array<[string, Record<string, unknown>]> = [
    ["bad mime", { ...base, mime: "image/gif" }],
    ["bad mime text", { ...base, mime: "text/plain" }],
    ["bad mime case", { ...base, mime: "IMAGE/PNG" }],
    ["bad direction", { ...base, direction: "sideways" }],
    ["empty base64", { ...base, base64: "" }],
    ["short sha256", { ...base, sha256: "abc123" }],
    ["uppercase sha256", { ...base, sha256: "E".repeat(64) }],
    ["non-hex sha256", { ...base, sha256: "z".repeat(64) }],
    ["missing roomId", (() => { const { roomId, ...rest } = base as Record<string, unknown>; return rest; })()],
    ["missing v", (() => { const { v, ...rest } = base as Record<string, unknown>; return rest; })()],
  ];
  for (const [name, payload] of bad) {
    assert.ok(!isClipboardImageMsg(payload), `isClipboardImageMsg wrongly accepted: ${name}`);
  }
});

test("isTouchGestureMsg accepts valid kinds and rejects invalid ones", () => {
  const kinds = ["tap", "double_tap", "long_press", "pinch", "two_finger_scroll", "rotate"];
  for (const kind of kinds) {
    assert.ok(isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "room-1", kind, x: 0.5, y: 0.5 }), `rejected kind ${kind}`);
  }
  assert.ok(isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "room-1", kind: "pinch", x: 0, y: 1, scale: 2.5 }));
  assert.ok(isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "room-1", kind: "two_finger_scroll", x: 0.25, y: 0.75, deltaX: -0.1, deltaY: 0.4 }));

  assert.ok(!isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "room-1", kind: "swipe", x: 0.5, y: 0.5 }));
  assert.ok(!isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "room-1", x: 0.5, y: 0.5 }));
  assert.ok(!isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "room-1", kind: "tap", x: 1.5, y: 0.5 }));
  assert.ok(!isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "room-1", kind: "tap", x: 0.5, y: -0.2 }));
  assert.ok(!isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "room-1", kind: "pinch", x: 0.5, y: 0.5, scale: 0 }));
  assert.ok(!isTouchGestureMsg({ v: 1, type: "input.touch", roomId: "", kind: "tap", x: 0.5, y: 0.5 }));
});

test("isInputModeMsg accepts valid mode switches and rejects malformed ones", () => {
  assert.ok(isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", tabletMode: true }));
  assert.ok(isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", naturalScroll: false }));
  assert.ok(isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", rotationDeg: 270 }));
  assert.ok(isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", rotationDeg: 0, smartMouse: true }));
  assert.ok(isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1" }));

  assert.ok(!isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", rotationDeg: 45 }));
  assert.ok(!isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", rotationDeg: 360 }));
  assert.ok(!isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", rotationDeg: 90.5 }));
  assert.ok(!isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", tabletMode: "yes" }));
  assert.ok(!isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", naturalScroll: 1 }));
  assert.ok(!isInputModeMsg({ v: 1, type: "input.mode", roomId: "room-1", smartMouse: "on" }));
  assert.ok(!isInputModeMsg({ v: 1, type: "input.mode", tabletMode: true }));
  assert.ok(!isInputModeMsg({ type: "input.mode", roomId: "room-1", tabletMode: true }));
});

test("isV6Message dispatches to per-type validators consistently", () => {
  for (const type of Object.keys(V6_VALIDATORS) as Array<keyof typeof V6_VALIDATORS>) {
    const payload = valid(type);
    assert.ok(V6_VALIDATORS[type](payload), `V6_VALIDATORS rejected valid ${type}`);
    const broken = { ...payload, v: 0 };
    assert.ok(!V6_VALIDATORS[type](broken), `V6_VALIDATORS accepted broken ${type}`);
  }
  for (const type of Object.keys(V6_VALIDATORS)) {
    const payload = valid(type);
    assert.ok(isV6Message(payload), `isV6Message rejected valid ${type}`);
    assert.ok(!isV6Message({ ...payload, type: `${type}x` }), `isV6Message accepted unknown type for ${type}`);
  }
});
