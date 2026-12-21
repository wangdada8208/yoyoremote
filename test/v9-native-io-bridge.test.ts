/**
 * v9 native IO bridge tests — cross-platform input injection, virtual
 * audio, virtual display.
 *
 * Every OS interaction goes through an injected fake runner, so the suite
 * is deterministic on any host and never mutates the real OS: Linux
 * xdotool/ydotool/uinput-helper specs, Windows SendInput PowerShell specs,
 * macOS CGEvent helper specs, pactl null-sink create/teardown, xrandr
 * CVT mode apply/revert, and `host.driver.status` validator compliance.
 *
 * Run: TMPDIR=/tmp node --test test/v9-native-io-bridge.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DOM_KEY_MAP,
  NativeAudioBridge,
  NativeDisplayBridge,
  NativeInputBridge,
  WHEEL_DELTA_NOTCH,
  buildAudioCaptureSpec,
  buildAudioRenderSpec,
  buildHostDriverStatus,
  buildWindowsDisplayModeSpec,
  buildWindowsKeySpec,
  buildWindowsMouseSpec,
  buildXrandrModeCommands,
  detectBlackHole,
  domCodeToEvdevCode,
  domCodeToMacVirtualKeycode,
  domCodeToWindowsVk,
  domCodeToX11Keysym,
  normalizeNativeInputKind,
  parsePactlModuleIndex,
  parsePactlShortList,
  parseXrandrQuery,
  selectNativeAudioKind,
  selectNativeInputKind,
} from "../packages/agent/src/v9-native-io-bridge.ts";
import type { CommandRunResult, CommandSpec } from "../packages/agent/src/v9-native-io-bridge.ts";
import { calculateCvtRbModeline, EdidDisplayProfileManager } from "../packages/agent/src/v8-audio-edid-hw.ts";
import { isHostDriverStatusMsg, isV9ControlMessage } from "../packages/protocol/src/v9-types.ts";
import type { InputEvent } from "../packages/protocol/src/types.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type FakeHandler = (spec: CommandSpec) => CommandRunResult;

function fakeRunner(handler?: FakeHandler): {
  run: (spec: CommandSpec) => CommandRunResult;
  calls: CommandSpec[];
} {
  const calls: CommandSpec[] = [];
  const run = (spec: CommandSpec): CommandRunResult => {
    calls.push(spec);
    return handler ? handler(spec) : { ok: true, stdout: "" };
  };
  return { run, calls };
}

const NO_MODS = { ctrl: false, shift: false, alt: false, meta: false };
const keyDown = (code: string, key: string, modifiers = NO_MODS): InputEvent => ({ kind: "key.down", code, key, modifiers });
const keyUp = (code: string, key: string, modifiers = NO_MODS): InputEvent => ({ kind: "key.up", code, key, modifiers });
const scriptOf = (spec: CommandSpec): string => spec.args.join(" ");
const payloadOf = (spec: CommandSpec): Record<string, unknown> => JSON.parse(spec.args[spec.args.length - 1]);

// ---------------------------------------------------------------------------
// Keymaps & backend selection
// ---------------------------------------------------------------------------

describe("DOM code keymaps", () => {
  it("maps letters/digits/specials to xdotool keysyms", () => {
    assert.equal(domCodeToX11Keysym("KeyA"), "a");
    assert.equal(domCodeToX11Keysym("KeyZ"), "z");
    assert.equal(domCodeToX11Keysym("Digit7"), "7");
    assert.equal(domCodeToX11Keysym("Space"), "space");
    assert.equal(domCodeToX11Keysym("Enter"), "Return");
    assert.equal(domCodeToX11Keysym("Backspace"), "BackSpace");
    assert.equal(domCodeToX11Keysym("ShiftLeft"), "Shift_L");
    assert.equal(domCodeToX11Keysym("ControlRight"), "Control_R");
    assert.equal(domCodeToX11Keysym("MetaLeft"), "Super_L");
    assert.equal(domCodeToX11Keysym("ArrowUp"), "Up");
    assert.equal(domCodeToX11Keysym("PageDown"), "Page_Down");
    assert.equal(domCodeToX11Keysym("F12"), "F12");
    assert.equal(domCodeToX11Keysym("NoSuchCode"), null);
  });

  it("maps to Windows VK codes", () => {
    assert.equal(domCodeToWindowsVk("KeyA"), 0x41);
    assert.equal(domCodeToWindowsVk("KeyZ"), 0x5a);
    assert.equal(domCodeToWindowsVk("Digit0"), 0x30);
    assert.equal(domCodeToWindowsVk("Space"), 0x20);
    assert.equal(domCodeToWindowsVk("Escape"), 0x1b);
    assert.equal(domCodeToWindowsVk("Enter"), 0x0d);
    assert.equal(domCodeToWindowsVk("ShiftLeft"), 0xa0);
    assert.equal(domCodeToWindowsVk("F1"), 0x70);
    assert.equal(domCodeToWindowsVk("F12"), 0x7b);
    assert.equal(domCodeToWindowsVk("NoSuchCode"), null);
  });

  it("maps to evdev codes and macOS virtual keycodes", () => {
    assert.equal(domCodeToEvdevCode("KeyA"), 30);
    assert.equal(domCodeToEvdevCode("Enter"), 28);
    assert.equal(domCodeToEvdevCode("Space"), 57);
    assert.equal(domCodeToEvdevCode("ShiftLeft"), 42);
    assert.equal(domCodeToMacVirtualKeycode("KeyA"), 0);
    assert.equal(domCodeToMacVirtualKeycode("KeyS"), 1);
    assert.equal(domCodeToMacVirtualKeycode("Enter"), 36);
    assert.equal(domCodeToMacVirtualKeycode("Space"), 49);
    assert.equal(domCodeToMacVirtualKeycode("ShiftLeft"), 56);
    assert.equal(domCodeToMacVirtualKeycode("Insert"), null);
    assert.equal(domCodeToMacVirtualKeycode("NoSuchCode"), null);
  });

  it("covers the full letter/digit ranges", () => {
    for (let c = 65; c <= 90; c++) {
      const code = `Key${String.fromCharCode(c)}`;
      assert.ok(DOM_KEY_MAP[code], code);
    }
    for (let d = 0; d <= 9; d++) assert.ok(DOM_KEY_MAP[`Digit${d}`], `Digit${d}`);
    assert.ok(Object.keys(DOM_KEY_MAP).length >= 90);
  });
});

describe("backend selection", () => {
  it("picks xdotool on X11, uinput on Wayland-only, sendinput/cgevent elsewhere", () => {
    assert.equal(selectNativeInputKind("linux", { env: { DISPLAY: ":0" } }), "xdotool");
    assert.equal(selectNativeInputKind("linux", { env: { WAYLAND_DISPLAY: "wayland-1" } }), "uinput");
    assert.equal(selectNativeInputKind("linux", { env: { WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":0" } }), "xdotool");
    assert.equal(selectNativeInputKind("windows", { env: {} }), "sendinput");
    assert.equal(selectNativeInputKind("macos", { env: {} }), "cgevent");
  });

  it("honors YOYO_INPUT and explicit kinds, with aliases", () => {
    assert.equal(selectNativeInputKind("linux", { env: { YOYO_INPUT: "ydotool" } }), "ydotool");
    assert.equal(selectNativeInputKind("linux", { env: {}, kind: "synthetic" }), "synthetic");
    assert.equal(normalizeNativeInputKind("x11"), "xdotool");
    assert.equal(normalizeNativeInputKind("wayland"), "uinput");
    assert.equal(normalizeNativeInputKind("win32"), "sendinput");
    assert.equal(normalizeNativeInputKind("darwin"), "cgevent");
    assert.equal(normalizeNativeInputKind("bogus"), "auto");
    assert.equal(normalizeNativeInputKind(undefined), "auto");
    assert.equal(selectNativeAudioKind("linux"), "pulseaudio");
    assert.equal(selectNativeAudioKind("windows"), "wasapi");
    assert.equal(selectNativeAudioKind("macos"), "coreaudio");
  });
});

// ---------------------------------------------------------------------------
// NativeInputBridge — xdotool (live via fake runner)
// ---------------------------------------------------------------------------

describe("NativeInputBridge xdotool", () => {
  function xdotoolBridge(handler?: FakeHandler) {
    const fake = fakeRunner(handler);
    const bridge = new NativeInputBridge({ platform: "linux", kind: "xdotool", runner: fake.run, dryRun: false });
    return { bridge, fake };
  }

  it("moves, presses and releases mouse buttons with chaining", () => {
    const { bridge, fake } = xdotoolBridge();
    assert.equal(bridge.apply({ kind: "mouse.move", x: 100.4, y: 200.6 }), true);
    assert.deepEqual(fake.calls[0].args, ["mousemove", "--sync", "100", "201"]);

    assert.equal(bridge.apply({ kind: "mouse.down", button: 0, x: 100, y: 201 }), true);
    assert.deepEqual(fake.calls[1].args, ["mousemove", "--sync", "100", "201", "mousedown", "1"]);
    assert.deepEqual(bridge.holdState().buttons, [0]);
    assert.equal(bridge.state().mouseDown, true);

    assert.equal(bridge.apply({ kind: "mouse.up", button: 0, x: 100, y: 201 }), true);
    assert.deepEqual(fake.calls[2].args, ["mousemove", "--sync", "100", "201", "mouseup", "1"]);
    assert.deepEqual(bridge.holdState().buttons, []);
  });

  it("maps protocol buttons 0/1/2 to xdotool 1/2/3", () => {
    const { bridge, fake } = xdotoolBridge();
    bridge.apply({ kind: "mouse.down", button: 1, x: 0, y: 0 });
    bridge.apply({ kind: "mouse.down", button: 2, x: 0, y: 0 });
    assert.ok(fake.calls[0].args.includes("mousedown") && fake.calls[0].args.includes("2"));
    assert.ok(fake.calls[1].args.includes("mousedown") && fake.calls[1].args.includes("3"));
    assert.deepEqual(bridge.holdState().buttons, [1, 2]);
  });

  it("emits keyup on key.up (the xdotool stuck-key fix)", () => {
    const { bridge, fake } = xdotoolBridge();
    assert.equal(bridge.apply(keyDown("KeyA", "a")), true);
    assert.deepEqual(fake.calls[0].args, ["keydown", "a"]);
    assert.deepEqual(bridge.holdState().keys, ["KeyA"]);
    assert.equal(bridge.apply(keyUp("KeyA", "a")), true);
    assert.deepEqual(fake.calls[1].args, ["keyup", "a"]);
    assert.deepEqual(bridge.holdState().keys, []);
  });

  it("presses synthetic modifiers from event flags and releases them on key.up", () => {
    const { bridge, fake } = xdotoolBridge();
    const ctrl = { ctrl: true, shift: false, alt: false, meta: false };
    assert.equal(bridge.apply(keyDown("KeyC", "c", ctrl)), true);
    assert.deepEqual(fake.calls[0].args, ["keydown", "c"]);
    assert.deepEqual(fake.calls[1].args, ["keydown", "Control_L"]);
    assert.deepEqual(bridge.holdState().keys.sort(), ["KeyC", "mod:ctrl"]);

    assert.equal(bridge.apply(keyUp("KeyC", "c", ctrl)), true);
    assert.deepEqual(fake.calls[2].args, ["keyup", "c"]);
    assert.deepEqual(fake.calls[3].args, ["keyup", "Control_L"]);
    assert.deepEqual(bridge.holdState().keys, []);
  });

  it("shares the modifier token with an independently held ShiftLeft (refcount)", () => {
    const { bridge, fake } = xdotoolBridge();
    const shift = { ...NO_MODS, shift: true };
    bridge.apply(keyDown("ShiftLeft", "Shift", shift));
    assert.deepEqual(fake.calls[0].args, ["keydown", "Shift_L"]);
    assert.equal(fake.calls.length, 1); // no double synthetic Shift_L press

    bridge.apply(keyDown("KeyA", "A", shift));
    assert.deepEqual(fake.calls[1].args, ["keydown", "a"]);

    bridge.apply(keyUp("KeyA", "A", shift));
    // Shift must still be held: no keyup Shift_L yet.
    assert.ok(!fake.calls.some((c) => c.args[0] === "keyup" && c.args[1] === "Shift_L"));
    assert.deepEqual(bridge.holdState().buttons, []);

    bridge.apply(keyUp("ShiftLeft", "Shift", shift));
    assert.ok(fake.calls.some((c) => c.args[0] === "keyup" && c.args[1] === "Shift_L"));
    assert.deepEqual(bridge.holdState().keys, []);
  });

  it("releaseAllHeld unwinds keys+buttons, is idempotent, and close() uses it", () => {
    const { bridge, fake } = xdotoolBridge();
    bridge.apply(keyDown("ShiftLeft", "Shift", { ...NO_MODS, shift: true }));
    bridge.apply({ kind: "mouse.down", button: 0, x: 10, y: 10 });
    const before = fake.calls.length;

    const rel = bridge.releaseAllHeld();
    assert.equal(rel.ok, true);
    assert.deepEqual(rel.releasedButtons, [0]);
    assert.ok(rel.releasedKeys.includes("ShiftLeft"));
    const relSpecs = fake.calls.slice(before);
    assert.ok(relSpecs.some((c) => c.args[0] === "keyup" && c.args[1] === "Shift_L"));
    assert.ok(relSpecs.some((c) => c.args[0] === "mouseup" && c.args[1] === "1"));
    assert.deepEqual(bridge.holdState(), { keys: [], buttons: [] });

    const again = bridge.releaseAllHeld();
    assert.deepEqual(again, { ok: true, releasedKeys: [], releasedButtons: [], specs: [] });
    assert.equal(fake.calls.length, before + relSpecs.length);

    // close() releases anything still held, then blocks input.
    bridge.apply(keyDown("KeyB", "b"));
    bridge.close();
    assert.ok(fake.calls.some((c) => c.args[0] === "keyup" && c.args[1] === "b"));
    assert.equal(bridge.apply(keyDown("KeyB", "b")), false);
    const n = fake.calls.length;
    bridge.close(); // idempotent
    assert.equal(fake.calls.length, n);
  });

  it("setViewOnly(true) releases held inputs mid-press and blocks all input", () => {
    const { bridge, fake } = xdotoolBridge();
    bridge.apply(keyDown("ShiftLeft", "Shift", { ...NO_MODS, shift: true }));
    bridge.apply({ kind: "mouse.down", button: 2, x: 5, y: 5 });
    bridge.setViewOnly(true);
    assert.ok(fake.calls.some((c) => c.args[0] === "keyup"));
    assert.ok(fake.calls.some((c) => c.args[0] === "mouseup" && c.args[1] === "3"));
    assert.deepEqual(bridge.holdState().buttons, []);

    const n = fake.calls.length;
    assert.equal(bridge.apply({ kind: "mouse.move", x: 1, y: 1 }), false);
    assert.equal(bridge.apply(keyDown("KeyA", "a")), false);
    assert.equal(fake.calls.length, n);

    bridge.setViewOnly(false);
    assert.equal(bridge.apply({ kind: "mouse.move", x: 1, y: 1 }), true);
  });

  it("wheel: notch clicks, direction buttons, sub-notch accumulation, caps", () => {
    const { bridge, fake } = xdotoolBridge();
    assert.equal(WHEEL_DELTA_NOTCH, 120);
    bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: 120, x: 0, y: 0 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["click", "5"]);
    bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: 240, x: 0, y: 0 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["click", "5", "5"]);
    bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: -120, x: 0, y: 0 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["click", "4"]);
    bridge.apply({ kind: "mouse.wheel", deltaX: 120, deltaY: 0, x: 0, y: 0 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["click", "7"]);

    const n = fake.calls.length;
    assert.equal(bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: 60, x: 0, y: 0 }), true);
    assert.equal(fake.calls.length, n); // buffered sub-notch
    bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: 60, x: 0, y: 0 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["click", "5"]);

    bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: 99999, x: 0, y: 0 });
    const capped = fake.calls.at(-1)?.args ?? [];
    assert.equal(capped.filter((a) => a === "5").length, 10);
  });

  it("relative moves use mousemove_relative and advance state", () => {
    const { bridge, fake } = xdotoolBridge();
    bridge.apply({ kind: "mouse.move", x: 100, y: 100 });
    assert.equal(bridge.applyRelative(15, -5), true);
    assert.deepEqual(fake.calls.at(-1)?.args, ["mousemove_relative", "--sync", "15", "-5"]);
    assert.equal(bridge.state().mouseX, 115);
    assert.equal(bridge.state().mouseY, 95);
  });

  it("does not mark keys held when the OS command fails; retries release after failed up", () => {
    let failKeys = true;
    const { bridge } = xdotoolBridge((spec) => (failKeys && spec.args[0].startsWith("key") ? { ok: false, stderr: "nope" } : { ok: true, stdout: "" }));
    assert.equal(bridge.apply(keyDown("KeyA", "a")), false);
    assert.deepEqual(bridge.holdState().keys, []);

    failKeys = false;
    assert.equal(bridge.apply(keyDown("KeyA", "a")), true);
    failKeys = true;
    assert.equal(bridge.apply(keyUp("KeyA", "a")), false);
    assert.deepEqual(bridge.holdState().keys, ["KeyA"]); // still held -> releaseAll can retry
    failKeys = false;
    const rel = bridge.releaseAllHeld();
    assert.equal(rel.ok, true);
    assert.deepEqual(bridge.holdState().keys, []);
  });

  it("falls back to event.key for unmapped xdotool codes; rejects empty keys", () => {
    const { bridge, fake } = xdotoolBridge();
    assert.equal(bridge.apply(keyDown("Unidentified", "q")), true);
    assert.deepEqual(fake.calls.at(-1)?.args, ["keydown", "q"]);
    assert.equal(bridge.apply(keyDown("Unidentified", "")), false);
  });

  it("rejects invalid events without issuing specs", () => {
    const { bridge, fake } = xdotoolBridge();
    assert.equal(bridge.apply({ kind: "mouse.move", x: Number.NaN, y: 0 }), false);
    assert.equal(bridge.apply({ kind: "mouse.down", button: 9 as 0, x: 0, y: 0 }), false);
    assert.equal(bridge.apply(null as never), false);
    assert.equal(fake.calls.length, 0);
  });

  it("typeText uses xdotool type; viewOnly blocks it", () => {
    const { bridge, fake } = xdotoolBridge();
    assert.equal(bridge.typeText("hello"), true);
    assert.deepEqual(fake.calls.at(-1)?.args, ["type", "--clearmodifiers", "--", "hello"]);
    bridge.setViewOnly(true);
    assert.equal(bridge.typeText("x"), false);
  });

  it("touch is honestly unsupported on xdotool", () => {
    const { bridge, fake } = xdotoolBridge();
    assert.equal(bridge.applyTouch({ phase: "start", id: 1, x: 10, y: 10 }), false);
    assert.equal(fake.calls.length, 0);
  });

  it("custom mapPoint and normalizedCoordinates scaling", () => {
    const fake = fakeRunner();
    const scaled = new NativeInputBridge({
      platform: "linux", kind: "xdotool", runner: fake.run, dryRun: false,
      normalizedCoordinates: true, desktopWidth: 1920, desktopHeight: 1080,
    });
    scaled.apply({ kind: "mouse.move", x: 0.5, y: 0.25 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["mousemove", "--sync", "960", "270"]);

    const mapped = new NativeInputBridge({
      platform: "linux", kind: "xdotool", runner: fake.run, dryRun: false,
      mapPoint: (x, y) => ({ x: x * 2, y: y + 5 }),
    });
    mapped.apply({ kind: "mouse.move", x: 50, y: 50 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["mousemove", "--sync", "100", "55"]);
  });
});


describe("NativeInputBridge ydotool / uinput / synthetic", () => {
  it("ydotool: absolute move, evdev key down/up, wheel clicks", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({ platform: "linux", kind: "ydotool", runner: fake.run, dryRun: false });
    bridge.apply({ kind: "mouse.move", x: 10, y: 20 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["mousemove", "--absolute", "10", "20"]);
    bridge.apply(keyDown("KeyB", "b"));
    assert.deepEqual(fake.calls.at(-1)?.args, ["key", "48:1"]);
    bridge.apply(keyUp("KeyB", "b"));
    assert.deepEqual(fake.calls.at(-1)?.args, ["key", "48:0"]);
    bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: -240, x: 0, y: 0 });
    assert.deepEqual(fake.calls.at(-1)?.args, ["click", "4", "4"]);
    bridge.applyRelative(-3, 4);
    assert.deepEqual(fake.calls.at(-1)?.args, ["mousemove", "-3", "4"]);
  });

  it("uinput helper: JSON payloads for keys, buttons, wheel, touch; releaseAll emits key-ups", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({ platform: "linux", kind: "uinput", runner: fake.run, dryRun: false });
    bridge.apply(keyDown("KeyC", "c", { ...NO_MODS, ctrl: true }));
    assert.equal(fake.calls.at(-1)?.cmd, "yoyoremote-uinput-helper");
    assert.deepEqual(payloadOf(fake.calls.at(-1)!), { type: "key-down", code: "KeyC", key: "c", modifiers: ["ctrl"] });

    bridge.apply({ kind: "mouse.down", button: 2, x: 7, y: 8 });
    assert.deepEqual(payloadOf(fake.calls.at(-1)!), { type: "mouse-down", button: "right", x: 7, y: 8 });

    assert.equal(bridge.applyTouch({ phase: "move", id: 3, x: 9, y: 9, pressure: 0.5 }), true);
    assert.deepEqual(payloadOf(fake.calls.at(-1)!), { type: "touch", phase: "move", id: 3, x: 9, y: 9, pressure: 0.5 });

    const rel = bridge.releaseAllHeld();
    assert.equal(rel.ok, true);
    assert.deepEqual(rel.releasedKeys, ["KeyC"]);
    assert.deepEqual(rel.releasedButtons, [2]);
    const ups = fake.calls.slice(-2).map(payloadOf);
    assert.deepEqual(ups[0], { type: "key-up", code: "KeyC", key: "c", modifiers: ["ctrl"] });
    assert.deepEqual(ups[1], { type: "mouse-up", button: "right" });
  });

  it("synthetic kind tracks state/held without issuing specs", () => {
    const bridge = new NativeInputBridge({ platform: "linux", kind: "synthetic" });
    assert.equal(bridge.apply(keyDown("KeyA", "a")), true);
    assert.equal(bridge.apply({ kind: "mouse.down", button: 0, x: 3, y: 4 }), true);
    assert.deepEqual(bridge.holdState().keys, ["KeyA"]);
    assert.equal(bridge.history.length, 0);
    const rel = bridge.releaseAllHeld();
    assert.deepEqual(rel.specs, []);
    assert.deepEqual(rel.releasedKeys, ["KeyA"]);
    assert.equal(bridge.available, false);
    assert.equal(bridge.statusEntry().available, false);
  });
});

// ---------------------------------------------------------------------------
// NativeInputBridge — Windows SendInput & macOS CGEvent
// ---------------------------------------------------------------------------

describe("NativeInputBridge windows (SendInput)", () => {
  it("buildWindowsKeySpec embeds VK + KEYUP flag semantics", () => {
    const down = buildWindowsKeySpec(0x41, true);
    assert.equal(down.cmd, "powershell.exe");
    const s = scriptOf(down);
    assert.ok(s.includes("SendInput"));
    assert.ok(s.includes("wVk=0x41"));
    assert.ok(s.includes("dwFlags=0"));
    const up = buildWindowsKeySpec(0x41, false);
    assert.ok(scriptOf(up).includes("dwFlags=2"));
  });

  it("key down/up translate DOM codes to VK specs", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({ platform: "windows", kind: "sendinput", runner: fake.run, dryRun: false });
    bridge.apply(keyDown("KeyA", "a"));
    assert.ok(scriptOf(fake.calls.at(-1)!).includes("wVk=0x41"));
    bridge.apply(keyUp("KeyA", "a"));
    assert.ok(scriptOf(fake.calls.at(-1)!).includes("dwFlags=2"));
    bridge.apply(keyDown("Space", " "));
    assert.ok(scriptOf(fake.calls.at(-1)!).includes("wVk=0x20"));
  });

  it("absolute moves normalize to 0..65535; button flags combine with ABSOLUTE", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({
      platform: "windows", kind: "sendinput", runner: fake.run, dryRun: false,
      desktopWidth: 1920, desktopHeight: 1080,
    });
    bridge.apply({ kind: "mouse.move", x: 960, y: 540 });
    const moveScript = scriptOf(fake.calls.at(-1)!);
    assert.ok(moveScript.includes(`dx=${Math.round((960 / 1919) * 65535)}`));
    assert.ok(moveScript.includes(`dy=${Math.round((540 / 1079) * 65535)}`));
    assert.ok(moveScript.includes("dwFlags=0x8000"));

    bridge.apply({ kind: "mouse.down", button: 0, x: 960, y: 540 });
    assert.ok(scriptOf(fake.calls.at(-1)!).includes("dwFlags=0x8002")); // ABSOLUTE|LEFTDOWN

    bridge.applyRelative(5, -2);
    const relScript = scriptOf(fake.calls.at(-1)!);
    assert.ok(relScript.includes("$i.u.mi.dx=5"));
    assert.ok(relScript.includes("dwFlags=0x1")); // MOVE only, no ABSOLUTE
  });

  it("wheel uses MOUSEEVENTF_WHEEL with -120 per click mouseData", () => {
    const spec = buildWindowsMouseSpec({ dx: 0, dy: 0, absolute: false, wheelClicksY: 1 });
    const s = scriptOf(spec);
    assert.ok(s.includes("dwFlags=0x801"));
    assert.ok(s.includes(`mouseData=[uint32]${(-120) >>> 0}`));

    const fake = fakeRunner();
    const bridge = new NativeInputBridge({ platform: "windows", kind: "sendinput", runner: fake.run, dryRun: false });
    bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: 120, x: 0, y: 0 });
    assert.ok(scriptOf(fake.calls.at(-1)!).includes("mouseData=[uint32]4294967176"));
  });

  it("typeText uses KEYEVENTF_UNICODE units", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({ platform: "windows", kind: "sendinput", runner: fake.run, dryRun: false });
    assert.equal(bridge.typeText("Hi"), true);
    const s = scriptOf(fake.calls.at(-1)!);
    assert.ok(s.includes("$units=@(72,105)"));
    assert.ok(s.includes("dwFlags=4"));
    assert.ok(s.includes("dwFlags=6"));
  });

  it("with a helper path, payloads are JSON and touch is supported", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({
      platform: "windows", kind: "sendinput", runner: fake.run, dryRun: false,
      windowsHelperPath: "yoyo-input-helper.exe",
    });
    bridge.apply(keyDown("Enter", "Enter"));
    assert.equal(fake.calls.at(-1)?.cmd, "yoyo-input-helper.exe");
    assert.deepEqual(payloadOf(fake.calls.at(-1)!), { type: "key-down", code: "Enter", key: "Enter", modifiers: [] });
    assert.equal(bridge.applyTouch({ phase: "start", id: 1, x: 1, y: 2 }), true);
    assert.equal(payloadOf(fake.calls.at(-1)!).type, "touch");
  });

  it("touch without a helper is unsupported on Windows PowerShell path", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({ platform: "windows", kind: "sendinput", runner: fake.run, dryRun: false });
    assert.equal(bridge.applyTouch({ phase: "start", id: 1, x: 1, y: 1 }), false);
    assert.equal(fake.calls.length, 0);
  });
});

describe("NativeInputBridge macos (CGEvent helper)", () => {
  it("routes through the bundled helper with JSON payloads", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({ platform: "macos", kind: "cgevent", runner: fake.run, dryRun: false });
    bridge.apply(keyDown("KeyA", "a"));
    assert.equal(fake.calls.at(-1)?.cmd, "yoyoremote-input-helper");
    assert.deepEqual(payloadOf(fake.calls.at(-1)!), { type: "key-down", code: "KeyA", key: "a", modifiers: [] });
    bridge.apply({ kind: "mouse.move", x: 12, y: 34 });
    assert.deepEqual(payloadOf(fake.calls.at(-1)!), { type: "move", x: 12, y: 34, absolute: true });
    bridge.apply({ kind: "mouse.wheel", deltaX: 0, deltaY: 120, x: 0, y: 0 });
    assert.deepEqual(payloadOf(fake.calls.at(-1)!), { type: "wheel", clicksX: 0, clicksY: 1 });
  });

  it("honors a custom helper path; touch is unavailable (no public API)", () => {
    const fake = fakeRunner();
    const bridge = new NativeInputBridge({
      platform: "macos", kind: "cgevent", runner: fake.run, dryRun: false,
      macosHelperPath: "/opt/yoyo/cgevent-helper",
    });
    bridge.apply({ kind: "mouse.down", button: 0, x: 1, y: 1 });
    assert.equal(fake.calls.at(-1)?.cmd, "/opt/yoyo/cgevent-helper");
    const n = fake.calls.length;
    assert.equal(bridge.applyTouch({ phase: "start", id: 1, x: 1, y: 1 }), false);
    assert.equal(fake.calls.length, n);
  });
});

describe("dry-run safety (all bridges)", () => {
  it("never invokes the runner in dry-run mode (default), but records specs", () => {
    let calls = 0;
    const runner = () => {
      calls++;
      throw new Error("must not be called in dry-run");
    };
    const input = new NativeInputBridge({ platform: "linux", kind: "xdotool", runner });
    assert.equal(input.dryRun, true);
    assert.equal(input.apply(keyDown("KeyA", "a")), true);
    assert.equal(input.apply({ kind: "mouse.move", x: 1, y: 2 }), true);
    assert.ok(input.history.length >= 2);
    assert.equal(calls, 0);
  });
});

// ---------------------------------------------------------------------------
// NativeAudioBridge
// ---------------------------------------------------------------------------

const PACTL_SINKS =
  "0\talsa_output.pci-0000_00_1f.3-platform-soc\u0004module-alsa-card.c\ts16le 2ch 48000Hz\tRUNNING\n" +
  "5\tyoyoremote-virtual\tmodule-null-sink.c\tfloat32le 2ch 48000Hz\tIDLE\n";
const PACTL_SOURCES =
  "0\talsa_output.pci.monitor\tmodule-alsa-card.c\ts16le 2ch 48000Hz\tRUNNING\n" +
  "5\tyoyoremote-virtual.monitor\tmodule-null-sink.c\tfloat32le 2ch 48000Hz\tIDLE\n";

function pactlRunner(opts: { failLoad?: boolean } = {}) {
  return fakeRunner((spec) => {
    const a = spec.args.join(" ");
    if (a.startsWith("load-module")) return opts.failLoad ? { ok: false, stderr: "boom" } : { ok: true, stdout: "42\n" };
    if (a.startsWith("unload-module")) return { ok: true, stdout: "" };
    if (a === "info") return { ok: true, stdout: "Server: PipeWire" };
    if (a === "list short sinks") return { ok: true, stdout: PACTL_SINKS };
    if (a === "list short sources") return { ok: true, stdout: PACTL_SOURCES };
    return { ok: true, stdout: "" };
  });
}

describe("NativeAudioBridge linux (PulseAudio/PipeWire)", () => {
  it("parses pactl short lists and module indexes", () => {
    const sinks = parsePactlShortList(PACTL_SINKS);
    assert.equal(sinks.length, 2);
    assert.equal(sinks[1][1], "yoyoremote-virtual");
    assert.equal(parsePactlModuleIndex("42\n"), 42);
    assert.equal(parsePactlModuleIndex("nope"), null);
    assert.equal(detectBlackHole("BlackHole 2ch"), true);
    assert.equal(detectBlackHole("USB Audio"), false);
  });

  it("creates a null sink, tracks its module, and unloads it on teardown (idempotent)", () => {
    const fake = pactlRunner();
    const audio = new NativeAudioBridge({ platform: "linux", runner: fake.run, dryRun: false });
    const res = audio.ensureVirtualSink();
    assert.equal(res.ok, true);
    assert.equal(res.sink?.name, "yoyoremote-virtual");
    assert.equal(res.sink?.moduleIndex, 42);
    assert.equal(res.sink?.createdByUs, true);
    assert.equal(res.sink?.monitorSource, "yoyoremote-virtual.monitor");
    assert.deepEqual(res.specs[0].args, [
      "load-module", "module-null-sink", "sink_name=yoyoremote-virtual",
      "sink_properties=device.description=YoYoRemote Virtual",
    ]);
    assert.equal(audio.isVirtualSinkPresent(), true);
    assert.equal(audio.statusEntry().available, true);

    const n = fake.calls.length;
    const again = audio.ensureVirtualSink();
    assert.equal(again.ok, true);
    assert.deepEqual(again.specs, []);
    assert.equal(fake.calls.length, n);

    const td = audio.teardown();
    assert.equal(td.ok, true);
    assert.deepEqual(td.unloaded, ["yoyoremote-virtual"]);
    assert.deepEqual(fake.calls.at(-1)?.args, ["unload-module", "42"]);
    assert.equal(audio.isVirtualSinkPresent(), false);

    const n2 = fake.calls.length;
    const td2 = audio.teardown();
    assert.deepEqual(td2.unloaded, []);
    assert.deepEqual(td2.specs, []);
    assert.equal(fake.calls.length, n2);
  });

  it("probe reports parsed sinks/sources and virtual sink presence", () => {
    const fake = pactlRunner();
    const audio = new NativeAudioBridge({ platform: "linux", runner: fake.run, dryRun: false });
    const report = audio.probe();
    assert.equal(report.ok, true);
    assert.ok(report.sinks.includes("yoyoremote-virtual"));
    assert.ok(report.sources.includes("yoyoremote-virtual.monitor"));
    assert.equal(report.virtualSinkPresent, true);
    assert.equal(report.blackholePresent, null);
  });

  it("rejects invalid sink names and surfaces load failures without tracking", () => {
    const fake = pactlRunner();
    const audio = new NativeAudioBridge({ platform: "linux", runner: fake.run, dryRun: false });
    const bad = audio.ensureVirtualSink({ name: "bad/name!" });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /invalid-sink-name/);
    assert.equal(fake.calls.length, 0);

    const failing = pactlRunner({ failLoad: true });
    const audio2 = new NativeAudioBridge({ platform: "linux", runner: failing.run, dryRun: false });
    const res = audio2.ensureVirtualSink();
    assert.equal(res.ok, false);
    assert.equal(res.error, "load-module-failed");
    assert.equal(audio2.isVirtualSinkPresent(), false);
  });

  it("dry-run records the load spec without calling the runner", () => {
    let calls = 0;
    const audio = new NativeAudioBridge({ platform: "linux", runner: () => { calls++; throw new Error("no"); } });
    const res = audio.ensureVirtualSink();
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.ok(res.sink && res.sink.moduleIndex !== null && res.sink.moduleIndex >= 9000);
    assert.equal(calls, 0);
    const td = audio.teardown();
    assert.equal(td.specs[0].args[0], "unload-module");
    assert.equal(calls, 0);
  });

  it("supports custom sink names and sink muting specs", () => {
    const fake = pactlRunner();
    const audio = new NativeAudioBridge({ platform: "linux", runner: fake.run, dryRun: false });
    const res = audio.ensureVirtualSink({ name: "yoyo-mic" });
    assert.equal(res.sink?.monitorSource, "yoyo-mic.monitor");
    const mute = audio.setSinkMuted("yoyo-mic", true);
    assert.equal(mute.ok, true);
    assert.deepEqual(fake.calls.at(-1)?.args, ["set-sink-mute", "yoyo-mic", "1"]);
  });

  it("builds ffmpeg pulse capture/render specs from the monitor source", () => {
    const cap = buildAudioCaptureSpec("linux", { sinkName: "yoyoremote-virtual", sampleRateHz: 44100, channels: 1 });
    assert.equal(cap.cmd, "ffmpeg");
    assert.deepEqual(cap.args, ["-hide_banner", "-loglevel", "error", "-f", "pulse", "-i", "yoyoremote-virtual.monitor", "-f", "s16le", "-ac", "1", "-ar", "44100", "pipe:1"]);
    const ren = buildAudioRenderSpec("linux", { sinkName: "yoyoremote-virtual" });
    assert.ok(ren.args.includes("pulse") && ren.args.includes("yoyoremote-virtual"));
    const bridge = new NativeAudioBridge({ platform: "linux" });
    assert.equal(bridge.captureSpec().args.join(" "), buildAudioCaptureSpec("linux").args.join(" "));
  });
});

describe("NativeAudioBridge windows/macOS", () => {
  it("windows without helper: virtual cable is honestly unsupported, probe lists devices", () => {
    const fake = fakeRunner(() => ({ ok: true, stdout: "Realtek(R) Audio\r\nUSB Audio Device\r\n" }));
    const audio = new NativeAudioBridge({ platform: "windows", runner: fake.run, dryRun: false });
    const res = audio.ensureVirtualSink();
    assert.equal(res.ok, false);
    assert.equal(res.supported, false);
    assert.equal(res.error, "virtual-cable-helper-not-installed");
    assert.equal(fake.calls.length, 0);

    const report = audio.probe();
    assert.equal(report.ok, true);
    assert.deepEqual(report.devices, ["Realtek(R) Audio", "USB Audio Device"]);
    assert.equal(report.virtualSinkPresent, false);
    assert.ok(scriptOf(fake.calls.at(-1)!).includes("Win32_SoundDevice"));
  });

  it("windows with helper: ensure/remove virtual cable through the helper", () => {
    const fake = fakeRunner(() => ({ ok: true, stdout: "ok" }));
    const audio = new NativeAudioBridge({ platform: "windows", runner: fake.run, dryRun: false, helperPath: "yoyo-wasapi-helper.exe" });
    const res = audio.ensureVirtualSink();
    assert.equal(res.ok, true);
    assert.equal(res.sink?.createdByUs, true);
    assert.deepEqual(fake.calls.at(-1)?.args, ["--ensure-virtual-cable", "yoyoremote-virtual"]);
    const td = audio.teardown();
    assert.deepEqual(td.unloaded, ["yoyoremote-virtual"]);
    assert.deepEqual(fake.calls.at(-1)?.args, ["--remove-virtual-cable", "yoyoremote-virtual"]);
  });

  it("macos: BlackHole probe adopts the existing device; teardown never uninstalls it", () => {
    const fake = fakeRunner((spec) =>
      spec.cmd === "system_profiler"
        ? { ok: true, stdout: "Devices:\n\n    BlackHole 2ch:\n        Default Output Device: No\n" }
        : { ok: true, stdout: "" },
    );
    const audio = new NativeAudioBridge({ platform: "macos", runner: fake.run, dryRun: false });
    const report = audio.probe();
    assert.equal(report.blackholePresent, true);
    assert.equal(report.virtualSinkPresent, true);

    const res = audio.ensureVirtualSink();
    assert.equal(res.ok, true);
    assert.equal(res.sink?.name, "BlackHole 2ch");
    assert.equal(res.sink?.createdByUs, false);
    assert.match(res.detail ?? "", /never uninstalled/);

    const n = fake.calls.length;
    const td = audio.teardown();
    assert.deepEqual(td.unloaded, []);
    assert.deepEqual(td.specs, []);
    assert.equal(fake.calls.length, n);
    assert.match(td.detail ?? "", /does not unload/);
  });

  it("macos without BlackHole: ensure fails with remedy; dry-run ensure reports not-probed", () => {
    const fake = fakeRunner(() => ({ ok: true, stdout: "USB Audio\n" }));
    const audio = new NativeAudioBridge({ platform: "macos", runner: fake.run, dryRun: false });
    audio.probe();
    const res = audio.ensureVirtualSink();
    assert.equal(res.ok, false);
    assert.equal(res.error, "blackhole-not-installed");
    assert.match(res.detail ?? "", /BlackHole/);

    const dry = new NativeAudioBridge({ platform: "macos" });
    const dryRes = dry.ensureVirtualSink();
    assert.equal(dryRes.ok, false);
    assert.equal(dryRes.error, "blackhole-not-probed");
  });

  it("windows/macOS capture specs default to in-process native addons and honor explicit helperPath", () => {
    const winDefault = buildAudioCaptureSpec("windows", {});
    assert.equal(winDefault.cmd, "in-process:yoyo_win32");
    assert.deepEqual(winDefault.args.slice(0, 2), ["--wasapi-loopback", "--sample-rate"]);
    const winHelper = buildAudioCaptureSpec("windows", { helperPath: "h.exe" });
    assert.equal(winHelper.cmd, "h.exe");
    assert.deepEqual(winHelper.args.slice(0, 2), ["--wasapi-loopback", "--sample-rate"]);
    const mac = buildAudioCaptureSpec("macos", {});
    assert.equal(mac.cmd, "in-process:yoyo_macos");
    assert.equal(mac.args[0], "--screencapturekit-audio");
  });
});

// ---------------------------------------------------------------------------
// NativeDisplayBridge
// ---------------------------------------------------------------------------

const XRANDR_QUERY = [
  "Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384",
  "VIRTUAL1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 320mm x 180mm",
  "   1920x1080     60.00*+  59.94",
  "   2560x1440_120.00  120.00",
  "HDMI-1 disconnected (normal left inverted right x axis y axis)",
  "",
].join("\n");

describe("NativeDisplayBridge linux (xrandr)", () => {
  it("builds CVT-RB newmode/addmode/output commands matching the v8 modeline", () => {
    const m = calculateCvtRbModeline(1920, 1080, 60);
    const cmds = buildXrandrModeCommands({ width: 1920, height: 1080, refreshHz: 60 });
    assert.equal(cmds.length, 3);
    assert.deepEqual(cmds[0].args, [
      "--newmode", m.name, m.pixelClockMHz.toFixed(2),
      String(m.hActive), String(m.hSyncStart), String(m.hSyncEnd), String(m.hTotal),
      String(m.vActive), String(m.vSyncStart), String(m.vSyncEnd), String(m.vTotal),
      "-hsync", "+vsync",
    ]);
    assert.deepEqual(cmds[1].args, ["--addmode", "VIRTUAL1", "1920x1080_60.00"]);
    assert.deepEqual(cmds[2].args, ["--output", "VIRTUAL1", "--mode", "1920x1080_60.00", "--rate", "60"]);
    assert.ok(cmds.every((c) => c.cmd === "xrandr"));
  });

  it("parses xrandr --query outputs, modes, current/preferred flags", () => {
    const parsed = parseXrandrQuery(XRANDR_QUERY);
    assert.equal(parsed.outputs.length, 2);
    const v = parsed.outputs[0];
    assert.equal(v.name, "VIRTUAL1");
    assert.equal(v.connected, true);
    assert.equal(v.primary, true);
    assert.equal(v.modes.length, 2);
    assert.equal(v.modes[0].current, true);
    assert.equal(v.modes[0].preferred, true);
    assert.equal(v.modes[0].refreshHz, 60);
    assert.equal(v.modes[1].width, 2560);
    assert.equal(parsed.outputs[1].connected, false);
  });

  it("dry-run apply records commands and swaps current/previous; revert swaps back", () => {
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "x11" });
    assert.equal(display.currentProfile().id, "1080p60");
    const res = display.applyProfile("1440p120");
    assert.equal(res.ok, true);
    assert.equal(res.commands.length, 3);
    assert.equal(display.history.length, 3);
    assert.equal(display.currentProfile().id, "1440p120");
    assert.equal(display.previousProfile()?.id, "1080p60");
    assert.deepEqual(display.appliedModeInfo(), { output: "VIRTUAL1", modeName: "2560x1440_120.00" });
    assert.equal(res.modeline?.name, "2560x1440_120.00");

    const rev = display.revert();
    assert.equal(rev.ok, true);
    assert.equal(display.currentProfile().id, "1080p60");
    assert.equal(display.previousProfile()?.id, "1440p120");
    assert.equal(display.appliedModeInfo()?.modeName, "1920x1080_60.00");

    // revert of a revert re-applies
    assert.equal(display.revert().ok, true);
    assert.equal(display.currentProfile().id, "1440p120");
  });

  it("revert with no previous profile fails cleanly", () => {
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "x11" });
    const res = display.revert();
    assert.equal(res.ok, false);
    assert.equal(res.error, "no-previous-profile");
    assert.equal(display.history.length, 0);
  });

  it("live failure mid-sequence triggers a safe revert to the previous profile", () => {
    const fake = fakeRunner((spec) =>
      spec.args.includes("--addmode") ? { ok: false, stderr: "no such output" } : { ok: true, stdout: "" },
    );
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "x11", runner: fake.run, dryRun: false });
    const res = display.applyProfile("1440p120");
    assert.equal(res.ok, false);
    assert.equal(res.reverted, true);
    assert.match(res.error ?? "", /backend command failed/);
    // current profile untouched; revert commands for 1080p60 were attempted
    assert.equal(display.currentProfile().id, "1080p60");
    assert.ok(res.commands.some((c) => c.args.includes("1920x1080_60.00")));
    assert.equal(display.appliedModeInfo(), null);
  });

  it("applies custom specs and custom outputs; unknown ids fail without specs", () => {
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "x11", outputName: "VIRTUAL2" });
    const res = display.applyProfile({ width: 3440, height: 1440, refreshHz: 144 });
    assert.equal(res.ok, true);
    assert.deepEqual(display.appliedModeInfo(), { output: "VIRTUAL2", modeName: "3440x1440_144.00" });
    assert.ok(res.commands[1].args[1] === "VIRTUAL2");

    const n = display.history.length;
    const bad = display.applyProfile("does-not-exist");
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /unknown display profile/);
    assert.equal(display.history.length, n);
  });

  it("removeMode delmodes/rmmodes the applied mode, then becomes a no-op", () => {
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "x11" });
    display.applyProfile("1440p120");
    const rm = display.removeMode();
    assert.equal(rm.ok, true);
    assert.equal(rm.removedMode, "2560x1440_120.00");
    assert.deepEqual(rm.specs[0].args, ["--delmode", "VIRTUAL1", "2560x1440_120.00"]);
    assert.deepEqual(rm.specs[1].args, ["--rmmode", "2560x1440_120.00"]);
    assert.equal(display.appliedModeInfo(), null);
    const again = display.removeMode();
    assert.equal(again.ok, true);
    assert.deepEqual(again.specs, []);
  });

  it("Wayland sessions refuse mode-set honestly (report-only in v9)", () => {
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "wayland" });
    const res = display.applyProfile("1440p120");
    assert.equal(res.ok, false);
    assert.equal(res.error, "wayland-mode-set-unsupported");
    assert.equal(display.history.length, 0);
    assert.equal(display.statusEntry().available, false);
  });

  it("probe parses live xrandr output and detects the virtual output", () => {
    const fake = fakeRunner(() => ({ ok: true, stdout: XRANDR_QUERY }));
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "x11", runner: fake.run, dryRun: false });
    const report = display.probe();
    assert.equal(report.ok, true);
    assert.equal(report.virtualOutputPresent, true);
    assert.equal(report.currentMode, "1920x1080");
    assert.equal(report.outputs.length, 2);
  });

  it("uses an injected EdidDisplayProfileManager for profiles/modelines", () => {
    const manager = new EdidDisplayProfileManager({ backend: "synthetic", initialProfileId: "4k60" });
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "x11", manager });
    assert.equal(display.currentProfile().width, 3840);
    const res = display.applyProfile("1080p60");
    assert.equal(res.ok, true);
    assert.equal(display.previousProfile()?.id, "4k60");
    assert.equal(display.buildXrandrCommands(display.currentProfile())[2].args.join(" "), "--output VIRTUAL1 --mode 1920x1080_60.00 --rate 60");
  });
});

describe("NativeDisplayBridge windows/macOS", () => {
  it("windows dry-run apply builds a ChangeDisplaySettingsEx spec (physical only)", () => {
    const display = new NativeDisplayBridge({ platform: "windows" });
    const res = display.applyProfile("1440p120");
    assert.equal(res.ok, true);
    assert.equal(res.commands.length, 1);
    assert.equal(res.commands[0].cmd, "powershell.exe");
    const s = scriptOf(res.commands[0]);
    assert.ok(s.includes("ChangeDisplaySettingsEx"));
    assert.ok(s.includes("dmPelsWidth=2560"));
    assert.ok(s.includes("dmPelsHeight=1440"));
    assert.ok(s.includes("dmDisplayFrequency=120"));
    assert.match(res.detail ?? "", /physical/);
    assert.equal(display.currentProfile().id, "1440p120");

    const spec = buildWindowsDisplayModeSpec({ width: 1920, height: 1080, refreshHz: 60 });
    assert.ok(scriptOf(spec).includes("dmPelsWidth=1920"));
    assert.throws(() => buildWindowsDisplayModeSpec({ width: 100, height: 100 }), /width/);
  });

  it("windows live failure reverts by re-applying the previous spec", () => {
    let calls = 0;
    const fake = fakeRunner(() => {
      calls++;
      return calls === 1 ? { ok: false, stderr: "denied" } : { ok: true, stdout: "" };
    });
    const display = new NativeDisplayBridge({ platform: "windows", runner: fake.run, dryRun: false });
    const res = display.applyProfile("1440p120");
    assert.equal(res.ok, false);
    assert.equal(res.reverted, true);
    assert.equal(res.commands.length, 2);
    assert.ok(scriptOf(res.commands[1]).includes("dmPelsWidth=1920"));
    assert.equal(display.currentProfile().id, "1080p60");
  });

  it("macos without helper refuses honestly; with helper it builds --set-mode specs", () => {
    const noHelper = new NativeDisplayBridge({ platform: "macos" });
    const refused = noHelper.applyProfile("1440p120");
    assert.equal(refused.ok, false);
    assert.equal(refused.error, "display-helper-not-installed");
    assert.equal(noHelper.history.length, 0);
    assert.equal(noHelper.statusEntry().available, false);

    const withHelper = new NativeDisplayBridge({ platform: "macos", helperPath: "yoyo-display-helper" });
    const res = withHelper.applyProfile("1440p120");
    assert.equal(res.ok, true);
    assert.deepEqual(res.commands[0].args, ["--set-mode", "2560x1440@120"]);
    assert.equal(res.commands[0].cmd, "yoyo-display-helper");
  });

  it("removeMode is linux-only", () => {
    const win = new NativeDisplayBridge({ platform: "windows" });
    const rm = win.removeMode("whatever");
    assert.equal(rm.ok, false);
    assert.equal(rm.error, "remove-mode-unsupported");
  });
});

// ---------------------------------------------------------------------------
// buildHostDriverStatus
// ---------------------------------------------------------------------------

describe("buildHostDriverStatus", () => {
  it("produces protocol-valid defaults for all three OSes", () => {
    const linux = buildHostDriverStatus("dev-1", { platform: "linux" });
    assert.ok(isHostDriverStatusMsg(linux));
    assert.ok(isV9ControlMessage(linux));
    assert.equal(linux.type, "host.driver.status");
    assert.equal(linux.v, 1);
    assert.equal(linux.captureBackend, "x11grab");
    assert.equal(linux.inputBackend, "xdotool");
    assert.equal(linux.audioBackend, "pulseaudio");
    assert.equal(linux.displayBackend, "xrandr");
    assert.ok(linux.drivers.some((d) => d.kind === "input"));
    assert.ok(linux.drivers.some((d) => d.kind === "audio"));
    assert.ok(linux.drivers.some((d) => d.kind === "display"));

    const win = buildHostDriverStatus("dev-2", { platform: "windows" });
    assert.ok(isHostDriverStatusMsg(win));
    assert.equal(win.inputBackend, "sendinput");
    assert.equal(win.audioBackend, "wasapi");
    const vc = win.drivers.find((d) => d.name === "wasapi-virtual-cable");
    assert.equal(vc?.available, false);
    assert.ok(win.drivers.some((d) => d.name === "iddriver-virtual-display" && d.available === false));

    const mac = buildHostDriverStatus("dev-3", { platform: "macos" });
    assert.ok(isHostDriverStatusMsg(mac));
    assert.equal(mac.inputBackend, "cgevent");
    assert.equal(mac.audioBackend, "coreaudio");
    assert.ok(mac.drivers.some((d) => d.name === "blackhole" && d.available === false));
  });

  it("honors explicit backend/driver overrides and sanitizes invalid entries", () => {
    const msg = buildHostDriverStatus("dev-4", {
      platform: "linux",
      captureBackend: "pipewire",
      inputBackend: "uinput",
      drivers: [
        { name: "uinput", kind: "input", available: true, version: "1.0" },
        { name: "", kind: "input", available: true },
        { name: "bad", kind: "audio", available: "yes" as never },
        { name: "x", kind: "", available: false },
        null as never,
      ],
    });
    assert.ok(isHostDriverStatusMsg(msg));
    assert.equal(msg.captureBackend, "pipewire");
    assert.equal(msg.inputBackend, "uinput");
    assert.deepEqual(msg.drivers, [{ name: "uinput", kind: "input", available: true, version: "1.0" }]);
  });

  it("derives backends and entries from live bridges", () => {
    const input = new NativeInputBridge({ platform: "linux", kind: "xdotool" });
    const fake = pactlRunner();
    const audio = new NativeAudioBridge({ platform: "linux", runner: fake.run, dryRun: false });
    audio.ensureVirtualSink();
    const display = new NativeDisplayBridge({ platform: "linux", sessionKind: "x11" });

    const msg = buildHostDriverStatus("dev-5", { platform: "linux", input, audio, display });
    assert.ok(isHostDriverStatusMsg(msg));
    assert.equal(msg.inputBackend, "xdotool");
    assert.equal(msg.audioBackend, "pulseaudio");
    assert.equal(msg.displayBackend, "xrandr");
    const audioEntry = msg.drivers.find((d) => d.kind === "audio");
    assert.equal(audioEntry?.available, true);
    assert.equal(audioEntry?.name, "pulseaudio-null-sink");
    const inputEntry = msg.drivers.find((d) => d.kind === "input");
    assert.equal(inputEntry?.available, true);
    assert.match(inputEntry?.detail ?? "", /dry-run/);
  });

  it("shows synthetic input / unprobed audio honestly and stays valid", () => {
    const input = new NativeInputBridge({ platform: "linux", kind: "synthetic", dryRun: false });
    const audio = new NativeAudioBridge({ platform: "windows" });
    const msg = buildHostDriverStatus("dev-6", { platform: "windows", input, audio });
    assert.ok(isHostDriverStatusMsg(msg));
    assert.equal(msg.inputBackend, "synthetic");
    assert.equal(msg.drivers.find((d) => d.kind === "input")?.available, false);
    assert.equal(msg.drivers.find((d) => d.kind === "audio")?.available, false);
  });

  it("unknown platforms fall back to synthetic with an empty (valid) driver list", () => {
    const msg = buildHostDriverStatus("dev-7", { platform: "plan9" });
    assert.ok(isHostDriverStatusMsg(msg));
    assert.equal(msg.captureBackend, "synthetic");
    assert.deepEqual(msg.drivers, []);
  });

  it("caps drivers at the protocol limit and rejects an empty deviceId", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ name: `d${i}`, kind: "input", available: true }));
    const msg = buildHostDriverStatus("dev-8", { platform: "linux", drivers: many });
    assert.equal(msg.drivers.length, 256);
    assert.ok(isHostDriverStatusMsg(msg));
    assert.throws(() => buildHostDriverStatus("", {}), /deviceId/);
    assert.throws(() => buildHostDriverStatus("   ", {}), /deviceId/);
  });

  it("defaults platform from the host when omitted", () => {
    const msg = buildHostDriverStatus("dev-9");
    assert.ok(isHostDriverStatusMsg(msg));
    assert.ok(["linux", "windows", "macos"].includes(msg.platform));
  });
});
