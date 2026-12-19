/**
 * YoYoRemote — Native OS input wiring tests (pen, multitouch, FPS relative mouse,
 * system hotkey routing, SendSAS, macOS KeyA keycode 0, viewOnly guardrails,
 * graceful fallback, and resource cleanup).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  NativeMacOsInputAdapter,
  NativeWin32InputAdapter,
  NativeX11InputAdapter,
  SyntheticInput,
  keyCodeToMacKeycode,
  type InputAdapter,
  type NativeMacOsInputLike,
  type NativePenInput,
  type NativeTouchContactInput,
  type NativeWin32InputLike,
  type NativeX11InputLike,
} from "../packages/agent/src/input.ts";
import {
  FpsRelativeMouseEngine,
  MultiTouchDispatcher,
  StylusPenBridge,
  SystemHotkeyRouter,
} from "../packages/agent/src/v11-input-pen-macro.ts";
import {
  dispatchMultitouchToInput,
  dispatchPenToInput,
  routeFpsRelativeDelta,
  routeKeyboardWithHotkeys,
} from "../packages/agent/src/v11-native-input-router.ts";
import { buildX11HidAddon, loadX11HidAddon } from "../packages/native-core/x11-hid.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// 1. macOS KeyA keycode 0 fix
// ---------------------------------------------------------------------------

describe("macOS KeyA keycode guard", () => {
  it("maps KeyA to 0 and unmapped keys to -1", () => {
    assert.equal(keyCodeToMacKeycode("KeyA", "a"), 0);
    assert.equal(keyCodeToMacKeycode("UnknownKey", "a"), 0);
    assert.equal(keyCodeToMacKeycode("UnknownKey", "€"), -1);
    assert.equal(keyCodeToMacKeycode("NonExistentCode"), -1);
  });

  it("injects inner.key(0, true) and inner.key(0, false) for KeyA on macOS", () => {
    const calls: Array<{ kc: number; down: boolean }> = [];
    const inner: NativeMacOsInputLike = {
      move: () => true,
      button: () => true,
      wheel: () => true,
      key: (kc, down) => {
        calls.push({ kc, down });
        return true;
      },
    };
    const adapter = new NativeMacOsInputAdapter({ inner });
    const mods = { ctrl: false, shift: false, alt: false, meta: false };

    assert.equal(adapter.apply({ kind: "key.down", code: "KeyA", key: "a", modifiers: mods }), true);
    assert.equal(adapter.apply({ kind: "key.up", code: "KeyA", key: "a", modifiers: mods }), true);
    // Unmapped key must not inject keycode 0 or -1.
    assert.equal(adapter.apply({ kind: "key.down", code: "IntlRo", key: "€", modifiers: mods }), true);

    assert.deepEqual(calls, [
      { kc: 0, down: true },
      { kc: 0, down: false },
    ]);
    adapter.close();
  });
});

// ---------------------------------------------------------------------------
// 2. FPS relative mouse routing across Windows, Linux, macOS
// ---------------------------------------------------------------------------

describe("FPS relative mouse routing", () => {
  it("routes deltas through FpsRelativeMouseEngine to Win32 injectMouseMove(..., false)", () => {
    const moves: Array<{ x: number; y: number; absolute?: boolean }> = [];
    const inner: NativeWin32InputLike = {
      move: (x, y, absolute) => {
        moves.push({ x, y, absolute });
        return true;
      },
      button: () => true,
      wheel: () => true,
      key: () => true,
    };
    const adapter = new NativeWin32InputAdapter({ inner });
    const fps = new FpsRelativeMouseEngine({ sensitivity: 2, curve: "linear", aggregation: false });
    fps.engagePointerLock();

    const r1 = routeFpsRelativeDelta(adapter, fps, 5, -3);
    assert.equal(r1.applied, true);
    assert.equal(r1.reports, 1);
    assert.deepEqual(moves, [{ x: 10, y: -6, absolute: false }]);
    adapter.close();
  });

  it("routes deltas through FpsRelativeMouseEngine to Linux X11 moveRelative", () => {
    const relMoves: Array<{ dx: number; dy: number }> = [];
    const inner: NativeX11InputLike = {
      move: () => true,
      moveRelative: (dx, dy) => {
        relMoves.push({ dx, dy });
        return true;
      },
      button: () => true,
      keycode: () => true,
      close: () => true,
    };
    const adapter = new NativeX11InputAdapter({ inner });
    const fps = new FpsRelativeMouseEngine({ sensitivity: 1.5, curve: "linear", aggregation: true, aggregateWindowMs: 10 });
    fps.engagePointerLock();

    // Two samples within window aggregate, then flush emits combined scaled delta.
    const r1 = routeFpsRelativeDelta(adapter, fps, 4, 2, { atMs: 100 });
    assert.equal(r1.applied, true);
    assert.equal(r1.pendingAggregation, true);
    assert.equal(relMoves.length, 0);

    const r2 = routeFpsRelativeDelta(adapter, fps, 2, 4, { atMs: 105, flushNow: true });
    assert.equal(r2.applied, true);
    assert.equal(r2.reports, 1);
    assert.deepEqual(relMoves, [{ dx: 9, dy: 9 }]);
    adapter.close();
  });

  it("routes deltas through FpsRelativeMouseEngine to macOS injectMouseMove(..., dx, dy, true)", () => {
    const moves: Array<{ x: number; y: number; dx?: number; dy?: number; relative?: boolean }> = [];
    const inner: NativeMacOsInputLike = {
      move: (x, y, dx, dy, relative) => {
        moves.push({ x, y, dx, dy, relative });
        return true;
      },
      button: () => true,
      wheel: () => true,
      key: () => true,
    };
    const adapter = new NativeMacOsInputAdapter({ inner });
    const fps = new FpsRelativeMouseEngine({ sensitivity: 1, curve: "linear" });
    fps.engagePointerLock();

    const r = routeFpsRelativeDelta(adapter, fps, -7, 12);
    assert.equal(r.applied, true);
    assert.deepEqual(moves, [{ x: 0, y: 0, dx: -7, dy: 12, relative: true }]);
    adapter.close();
  });

  it("falls back to mouse.move when InputAdapter has no applyRelativeMouse", () => {
    const applied: Array<{ kind: string; x?: number; y?: number }> = [];
    const minimalAdapter: InputAdapter = {
      apply: (ev) => {
        applied.push(ev as { kind: string; x?: number; y?: number });
        return true;
      },
      state: () => ({ mouseX: 100, mouseY: 100, mouseDown: false, typed: "", scrollY: 0 }),
      close: () => {},
    };
    const fps = new FpsRelativeMouseEngine({ sensitivity: 1 });
    fps.engagePointerLock();

    const r = routeFpsRelativeDelta(minimalAdapter, fps, 15, -20);
    assert.equal(r.applied, true);
    assert.deepEqual(applied, [{ kind: "mouse.move", x: 115, y: 80 }]);
  });
});

// ---------------------------------------------------------------------------
// 3. System hotkey routing + SendSAS
// ---------------------------------------------------------------------------

describe("System hotkey routing", () => {
  it("blocks unlockChord and localExceptions, gates disabled system shortcuts, and invokes SendSAS for Ctrl+Alt+Del", () => {
    const keys: Array<{ vk: number; down: boolean }> = [];
    let sasCalls = 0;
    const inner: NativeWin32InputLike = {
      move: () => true,
      button: () => true,
      wheel: () => true,
      key: (vk, _scan, down) => {
        keys.push({ vk, down });
        return true;
      },
      sendSas: () => {
        sasCalls++;
        return true;
      },
    };
    const adapter = new NativeWin32InputAdapter({ inner });
    const router = new SystemHotkeyRouter({
      sendSystemShortcuts: false,
      localExceptions: ["Alt+F4"],
      unlockChord: "Ctrl+Alt+Enter",
    });

    let unlocked = 0;
    // 1. Unlock chord stays local and triggers onUnlock callback
    const unlockRes = routeKeyboardWithHotkeys(
      adapter,
      router,
      { kind: "key.down", code: "Enter", key: "Enter", modifiers: { ctrl: true, shift: false, alt: true, meta: false } },
      { onUnlock: () => unlocked++ },
    );
    assert.equal(unlockRes.action, "unlock");
    assert.equal(unlockRes.applied, false);
    assert.equal(unlocked, 1);

    // 2. Local exception stays local
    const localRes = routeKeyboardWithHotkeys(adapter, router, {
      kind: "key.down",
      code: "F4",
      key: "F4",
      modifiers: { ctrl: false, shift: false, alt: true, meta: false },
    });
    assert.equal(localRes.action, "local");
    assert.equal(localRes.reason, "local_exception");
    assert.equal(localRes.applied, false);

    // 3. System shortcut blocked when sendSystemShortcuts=false
    const gatedRes = routeKeyboardWithHotkeys(adapter, router, {
      kind: "key.down",
      code: "Tab",
      key: "Tab",
      modifiers: { ctrl: false, shift: false, alt: true, meta: false },
    });
    assert.equal(gatedRes.action, "local");
    assert.equal(gatedRes.reason, "shortcut_disabled");
    assert.equal(gatedRes.applied, false);

    // 4. Enabling system shortcuts allows Alt+Tab to forward
    router.setSendSystemShortcuts(true);
    const fwdRes = routeKeyboardWithHotkeys(adapter, router, {
      kind: "key.down",
      code: "Tab",
      key: "Tab",
      modifiers: { ctrl: false, shift: false, alt: true, meta: false },
    });
    assert.equal(fwdRes.action, "forward");
    assert.equal(fwdRes.applied, true);

    // 5. Ctrl+Alt+Del triggers SendSAS, never synthesizes Delete keystroke
    const cadRes = routeKeyboardWithHotkeys(adapter, router, {
      kind: "key.down",
      code: "Delete",
      key: "Delete",
      modifiers: { ctrl: true, shift: false, alt: true, meta: false },
    });
    assert.equal(cadRes.action, "system_action");
    assert.equal(cadRes.applied, true);
    assert.equal(sasCalls, 1);
    assert.equal(keys.length, 1); // Only the forwarded Tab key reached Win32 key()
    adapter.close();
  });
});

// ---------------------------------------------------------------------------
// 4. Native Pen & Multitouch dispatch + graceful fallback
// ---------------------------------------------------------------------------

describe("Native pen & multitouch dispatch and fallback", () => {
  it("dispatches Win32 native PT_PEN and PT_TOUCH frames with full attributes", () => {
    const pens: NativePenInput[] = [];
    const touches: NativeTouchContactInput[][] = [];
    const inner: NativeWin32InputLike = {
      move: () => true,
      button: () => true,
      wheel: () => true,
      key: () => true,
      injectPen: (p) => {
        pens.push(p);
        return true;
      },
      injectTouch: (c) => {
        touches.push(c);
        return true;
      },
    };
    const adapter = new NativeWin32InputAdapter({ inner });
    const penBridge = new StylusPenBridge();
    const touchDisp = new MultiTouchDispatcher();

    const penRes = penBridge.handle({
      x: 0.5,
      y: 0.25,
      pressure: 0.75,
      tiltX: 15,
      tiltY: -10,
      twist: 45,
      buttons: { tip: true, barrel: true, eraser: false },
      contact: true,
    });
    const dPen = dispatchPenToInput(adapter, penRes, 1920, 1080);
    assert.equal(dPen.mode, "native");
    assert.equal(pens.length, 1);
    assert.equal(pens[0]!.x, 960);
    assert.equal(pens[0]!.y, 270);
    assert.equal(pens[0]!.pressure, 0.75);
    assert.equal(pens[0]!.tiltX, 15);
    assert.equal(pens[0]!.tiltY, -10);
    assert.equal(pens[0]!.twist, 45);
    assert.equal(pens[0]!.barrel, true);

    const tRes = touchDisp.dispatch({
      kind: "touch_event",
      points: [
        { id: 1, x: 0.2, y: 0.3, phase: "start", pressure: 0.6 },
        { id: 2, x: 0.8, y: 0.7, phase: "start", pressure: 0.8 },
      ],
    });
    const dTouch = dispatchMultitouchToInput(adapter, tRes, 1000, 1000);
    assert.equal(dTouch.mode, "native");
    assert.equal(touches.length, 1);
    assert.equal(touches[0]!.length, 2);
    assert.equal(touches[0]![0]!.x, 200);
    assert.equal(touches[0]![1]!.x, 800);
    adapter.close();
  });

  it("falls back cleanly to standard mouse events when Linux uinput is unavailable or in dry-run mode", () => {
    const moves: Array<{ x: number; y: number }> = [];
    const buttons: Array<{ b: number; down: boolean }> = [];
    const inner: NativeX11InputLike = {
      move: (x, y) => {
        moves.push({ x, y });
        return true;
      },
      button: (b, down) => {
        buttons.push({ b, down });
        return true;
      },
      keycode: () => true,
      injectPen: () => false, // Simulate missing /dev/uinput permission
      injectTouch: () => false,
      close: () => true,
    };
    const adapter = new NativeX11InputAdapter({ inner });
    const penBridge = new StylusPenBridge();
    const touchDisp = new MultiTouchDispatcher();

    const penRes = penBridge.handle({ x: 0.5, y: 0.5, pressure: 0.5, contact: true });
    const dPen = dispatchPenToInput(adapter, penRes, 1000, 1000);
    assert.equal(dPen.mode, "mouse_fallback");
    assert.ok(moves.length >= 1);
    assert.ok(buttons.some((b) => b.down));

    const tRes = touchDisp.dispatch({
      kind: "touch_event",
      points: [{ id: 1, x: 0.4, y: 0.6, phase: "start" }],
    });
    const dTouch = dispatchMultitouchToInput(adapter, tRes, 1000, 1000);
    assert.equal(dTouch.mode, "mouse_fallback");
    adapter.close();

    // Dry-run mode must also fall back without touching OS
    const dryAdapter = new NativeX11InputAdapter({ dryRun: true });
    const dDry = dispatchPenToInput(dryAdapter, penRes, 1000, 1000);
    assert.equal(dDry.mode, "mouse_fallback");
    dryAdapter.close();
  });

  it("supports macOS CGEvent stylus natively while keeping macOS multitouch on safe single-cursor fallback", () => {
    const pens: NativePenInput[] = [];
    const moves: Array<{ x: number; y: number }> = [];
    const inner: NativeMacOsInputLike = {
      move: (x, y) => {
        moves.push({ x, y });
        return true;
      },
      button: () => true,
      wheel: () => true,
      key: () => true,
      injectPen: (p) => {
        pens.push(p);
        return true;
      },
    };
    const adapter = new NativeMacOsInputAdapter({ inner });
    const penBridge = new StylusPenBridge();
    const touchDisp = new MultiTouchDispatcher();

    const penRes = penBridge.handle({ x: 0.25, y: 0.5, pressure: 0.9, tiltX: -20, tiltY: 30, twist: 90, contact: true });
    const dPen = dispatchPenToInput(adapter, penRes, 1600, 900);
    assert.equal(dPen.mode, "native");
    assert.equal(pens.length, 1);
    assert.equal(pens[0]!.pressure, 0.9);
    assert.equal(pens[0]!.tiltX, -20);

    const tRes = touchDisp.dispatch({
      kind: "touch_event",
      points: [{ id: 1, x: 0.5, y: 0.5, phase: "start" }],
    });
    const dTouch = dispatchMultitouchToInput(adapter, tRes, 1600, 900);
    assert.equal(dTouch.mode, "mouse_fallback");
    assert.ok(moves.length >= 1);
    adapter.close();
  });
});

// ---------------------------------------------------------------------------
// 5. viewOnly guardrails and resource cleanup
// ---------------------------------------------------------------------------

describe("viewOnly enforcement and cleanup", () => {
  it("blocks all native pen, multitouch, FPS relative mouse, and SendSAS calls when viewOnly is active", () => {
    let calls = 0;
    const bump = () => {
      calls++;
      return true;
    };
    let released = 0;
    let closed = 0;
    const inner: NativeWin32InputLike = {
      move: bump,
      button: bump,
      wheel: bump,
      key: bump,
      sendSas: bump,
      injectPen: bump,
      injectTouch: bump,
      releasePointers: () => {
        released++;
        return true;
      },
      close: () => {
        closed++;
        return true;
      },
    };
    const adapter = new NativeWin32InputAdapter({ inner });
    adapter.setViewOnly(true);
    assert.equal(released, 1, "setViewOnly(true) releases active pointers");

    const penBridge = new StylusPenBridge();
    const touchDisp = new MultiTouchDispatcher();
    const fps = new FpsRelativeMouseEngine();
    fps.engagePointerLock();
    const hotkeys = new SystemHotkeyRouter({ sendSystemShortcuts: true });

    const penRes = penBridge.handle({ x: 0.5, y: 0.5, pressure: 0.5, contact: true });
    const tRes = touchDisp.dispatch({ kind: "touch_event", points: [{ id: 1, x: 0.5, y: 0.5, phase: "start" }] });

    assert.equal(dispatchPenToInput(adapter, penRes, 1000, 1000, true).mode, "blocked");
    assert.equal(dispatchMultitouchToInput(adapter, tRes, 1000, 1000, true).mode, "blocked");
    assert.equal(routeFpsRelativeDelta(adapter, fps, 10, 10, { viewOnly: true }).applied, false);
    assert.equal(
      routeKeyboardWithHotkeys(
        adapter,
        hotkeys,
        { kind: "key.down", code: "Delete", key: "Delete", modifiers: { ctrl: true, shift: false, alt: true, meta: false } },
        { viewOnly: true },
      ).action,
      "blocked",
    );
    // Direct adapter calls also blocked by adapter-level viewOnly gate
    assert.equal(adapter.applyRelativeMouse(5, 5), false);
    assert.equal(adapter.sendSas(), false);
    assert.equal(calls, 0, "zero native OS calls permitted under viewOnly");

    // Clean idempotent close destroys native handles once
    adapter.close();
    adapter.close();
    assert.equal(closed, 1);
  });

  it("releases pointers and closes handles cleanly on NativeX11InputAdapter.close()", () => {
    let released = 0;
    let closed = 0;
    const inner: NativeX11InputLike = {
      move: () => true,
      button: () => true,
      keycode: () => true,
      releasePointers: () => {
        released++;
        return true;
      },
      close: () => {
        closed++;
        return true;
      },
    };
    const adapter = new NativeX11InputAdapter({ inner });
    adapter.close();
    adapter.close();
    assert.equal(released, 1);
    assert.equal(closed, 1);
    assert.equal(adapter.applyRelativeMouse(1, 1), false);
  });

  it("SyntheticInput enforces viewOnly on applyRelativeMouse", () => {
    const syn = new SyntheticInput();
    assert.equal(syn.applyRelativeMouse(10, -5), true);
    assert.equal(syn.state().mouseX, 650);
    assert.equal(syn.state().mouseY, 355);
    syn.setViewOnly(true);
    assert.equal(syn.applyRelativeMouse(10, 10), false);
    assert.equal(syn.state().mouseX, 650);
  });
});

// ---------------------------------------------------------------------------
// 6. Native C/ObjC source & compiled Linux addon verification
// ---------------------------------------------------------------------------

describe("Native addon implementations & agent wiring verification", () => {
  it("compiled Linux yoyo_x11_hid.node exports relative mouse, pen, touch, releasePointers, and probeUinput", (t) => {
    if (process.platform !== "linux") {
      t.skip("Linux-only native addon test");
      return;
    }
    const out = buildX11HidAddon();
    if (!existsSync(out)) {
      const incCandidates = [
        process.env.NODE_INCLUDE_DIR ?? "",
        join(dirname(process.execPath), "..", "include", "node"),
        join(process.env.HOME ?? "", ".cache", "node-gyp", process.version, "include", "node"),
        "/usr/local/include/node",
        "/usr/include/node",
      ].filter(Boolean);
      const inc = incCandidates.find((c) => existsSync(join(c, "node_api.h")));
      if (!inc) {
        t.skip("node_api.h unavailable to compile yoyo_x11_hid.node");
        return;
      }
      mkdirSync(dirname(out), { recursive: true });
      execFileSync(
        "gcc",
        ["-O3", "-fPIC", "-shared", "-std=c11", `-I${inc}`, join(ROOT, "packages/native-core/src/x11_hid.c"), "-o", out, "-ldl"],
        { stdio: "pipe" },
      );
    }
    const addon = loadX11HidAddon();
    assert.equal(typeof addon.injectMouseMoveRelative, "function");
    assert.equal(typeof addon.injectPen, "function");
    assert.equal(typeof addon.injectTouch, "function");
    assert.equal(typeof addon.releasePointers, "function");
    const u = addon.probeUinput();
    assert.equal(u.path, "/dev/uinput");
    assert.equal(typeof u.kernelVersion, "number");
    assert.ok(u.uiDevSetup !== 0 && u.uiAbsSetup !== 0 && u.uiDevCreate !== 0);
  });

  it("x11_hid.c preserves UI_GET_VERSION kernelVersion and implements uinput device setup/teardown", () => {
    const src = readFileSync(join(ROOT, "packages/native-core/src/x11_hid.c"), "utf8");
    assert.match(src, /kernel_version\s*=\s*version;/);
    assert.doesNotMatch(src, /re-derive without leaking/);
    for (const sym of [
      "XTestFakeRelativeMotionEvent",
      "UI_DEV_SETUP",
      "UI_ABS_SETUP",
      "UI_DEV_CREATE",
      "UI_DEV_DESTROY",
      "BTN_TOOL_PEN",
      "BTN_TOOL_RUBBER",
      "ABS_MT_SLOT",
      "ABS_MT_TRACKING_ID",
    ]) {
      assert.ok(src.includes(sym), `x11_hid.c missing ${sym}`);
    }
  });

  it("win_capture_hid.c implements CreateSyntheticPointerDevice & InjectSyntheticPointerInput for PT_PEN and PT_TOUCH", () => {
    const src = readFileSync(join(ROOT, "packages/native-core/src/win_capture_hid.c"), "utf8");
    for (const sym of [
      "CreateSyntheticPointerDevice",
      "InjectSyntheticPointerInput",
      "DestroySyntheticPointerDevice",
      "PT_PEN",
      "PT_TOUCH",
      "PEN_FLAG_BARREL",
      "PEN_FLAG_ERASER",
      "napi_add_env_cleanup_hook",
    ]) {
      assert.ok(src.includes(sym), `win_capture_hid.c missing ${sym}`);
    }
  });

  it("mac_capture_hid.m sets CGEvent tablet pointer fields for stylus injection", () => {
    const src = readFileSync(join(ROOT, "packages/native-core/src/mac_capture_hid.m"), "utf8");
    for (const sym of [
      "kCGEventMouseSubtypeTabletPoint",
      "kCGTabletEventPointPressure",
      "kCGTabletEventTiltX",
      "kCGTabletEventTiltY",
      "kCGTabletEventRotation",
      "fn_inject_pen",
    ]) {
      assert.ok(src.includes(sym), `mac_capture_hid.m missing ${sym}`);
    }
  });

  it("packages/agent/src/index.ts wires pen, multitouch, FPS relative mouse, and hotkey routing", () => {
    const src = readFileSync(join(ROOT, "packages/agent/src/index.ts"), "utf8");
    for (const sym of [
      "dispatchPenToInput",
      "dispatchMultitouchToInput",
      "routeFpsRelativeDelta",
      "routeKeyboardWithHotkeys",
      "releasePointers",
    ]) {
      assert.ok(src.includes(sym), `agent/src/index.ts missing ${sym}`);
    }
  });
});
