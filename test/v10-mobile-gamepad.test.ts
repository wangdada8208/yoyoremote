/**
 * v10 Mobile/Gamepad/Gyro tests (Zero-Build Browser Physical Gamepad
 * 120Hz Poller + Dual-Rumble Haptics + Mobile Multi-Touch & Gyro
 * Aiming Engine):
 *   - apps/controller/v10-mobile-gamepad.js  (window.YoYoMobileGamepadV10 + CJS)
 *
 * Run via: TMPDIR=/tmp node --test test/v10-mobile-gamepad.test.ts
 *
 * Points:
 *  - UMD shape: classic-script parse (vm, no window/module), CJS
 *    require, and window.YoYoMobileGamepadV10 exposure.
 *  - GamepadBridgeV10: 4-slot `navigator.getGamepads()` polling,
 *    radial stick deadzone (default 0.08, rescaled), delta-dedup
 *    (no `gamepad.state` when unchanged / inside the deadzone),
 *    standard-mapping button names, connect/disconnect edges,
 *    `handleRumble` dispatching `vibrationActuator.playEffect(
 *    "dual-rumble", {duration, strongMagnitude, weakMagnitude,
 *    startDelay)` with clamping + `navigator.vibrate` fallback,
 *    interval start/stop, and graceful no-API fallback.
 *  - MobileTouchGestureV10: 1-finger tap / drag / long-press
 *    right-click, 2-finger pinch `zoom` & `mouse.wheel` scroll
 *    (natural + inverted + toggled live), 3-finger swipe shortcuts
 *    (keyboard / toolbar / escape) and 3-finger tap, drag->2-finger
 *    handoff, cancelled taps, attach/detach.
 *  - GyroAimControllerV10: degree-delta math with deadzone +
 *    sensitivity + sub-pixel accumulation, angle wrapping, seed /
 *    recalibrate, invert-X/Y, enable/disable (baseline keeps
 *    tracking), max-delta clamp, null-axis safety, iOS permission
 *    flow, and attach/detach.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const UMD_PATH = new URL("../apps/controller/v10-mobile-gamepad.js", import.meta.url);
const UMD_SRC = readFileSync(UMD_PATH, "utf8");

/**
 * Load the UMD file the way a CommonJS host would: wrap the source in
 * the standard (exports, require, module, __filename, __dirname)
 * function. A plain `require()` cannot be used here — the repo root is
 * `"type": "module"`, so Node serves `.js` requires through the ESM
 * loader and the UMD's `module.exports` is silently dropped. (Same
 * loading trick as test/v9-webcodecs.test.ts.)
 */
function loadUmdCjs(): AnyObj {
  const mod: AnyObj = { exports: {} };
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", UMD_SRC);
  wrapper(mod.exports, () => ({}), mod, "v10-mobile-gamepad.js", ".");
  return mod.exports;
}

const api: AnyObj = loadUmdCjs();
const {
  GamepadBridgeV10,
  MobileTouchGestureV10,
  GyroAimControllerV10,
  createV10MobileEngine,
  applyDeadzone,
  applyRadialDeadzone,
  normalizeAxes,
  normalizeGamepad,
  shortestAngleDelta,
  MAX_GAMEPAD_SLOTS,
  DEFAULT_DEADZONE,
  DEFAULT_POLL_HZ,
  STANDARD_BUTTON_NAMES,
} = api;

/* ------------------------------------------------------------------ */
/* Realistic mocks                                                     */
/* ------------------------------------------------------------------ */

function makeButtons(n = 17, pressedIdx: number[] = []): AnyObj[] {
  return Array.from({ length: n }, (_, i) => ({
    pressed: pressedIdx.includes(i),
    value: pressedIdx.includes(i) ? 1 : 0,
  }));
}

function makePad(over: AnyObj = {}): AnyObj {
  return {
    index: 0,
    id: "Xbox 360 Controller (XInput STANDARD GAMEPAD)",
    mapping: "standard",
    connected: true,
    timestamp: 0,
    axes: [0, 0, 0, 0],
    buttons: makeButtons(),
    vibrationActuator: null,
    ...over,
  };
}

function makeRumblePad(over: AnyObj = {}) {
  const calls: AnyObj[] = [];
  const pad = makePad({
    vibrationActuator: {
      playEffect(type: string, effect: AnyObj) {
        calls.push({ type, effect });
        return Promise.resolve("ok");
      },
    },
    ...over,
  });
  return { pad, calls };
}

function makeClock(start = 1000) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
    get t() {
      return t;
    },
  };
}

function makeTimerKit(clk: ReturnType<typeof makeClock>) {
  const timers = new Map<number, { fn: () => void; at: number }>();
  let nextId = 1;
  const setTimeoutFn = (fn: () => void, ms: number) => {
    const id = nextId++;
    timers.set(id, { fn, at: clk.t + ms });
    return id;
  };
  const clearTimeoutFn = (id: number) => {
    timers.delete(id);
  };
  const runDue = () => {
    for (const [id, timer] of [...timers]) {
      if (timer.at <= clk.t) {
        timers.delete(id);
        timer.fn();
      }
    }
  };
  const pending = () => timers.size;
  return { setTimeoutFn, clearTimeoutFn, runDue, pending };
}

/** Touch kit with an injected fake clock + fake timers. */
function makeTouchKit(opts: AnyObj = {}) {
  const clk = makeClock();
  const timers = makeTimerKit(clk);
  const t = new MobileTouchGestureV10({
    now: clk.now,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    roomId: "room-1",
    ...opts,
  });
  const touches: AnyObj[] = [];
  const wheels: AnyObj[] = [];
  const zooms: AnyObj[] = [];
  const gestures: AnyObj[] = [];
  const shortcuts: AnyObj[] = [];
  const events: AnyObj[] = [];
  t.onTouch = (e: AnyObj) => touches.push(e);
  t.onWheel = (e: AnyObj) => wheels.push(e);
  t.onZoom = (e: AnyObj) => zooms.push(e);
  t.onGesture = (e: AnyObj) => gestures.push(e);
  t.onShortcut = (e: AnyObj) => shortcuts.push(e);
  t.onEvent = (e: AnyObj) => events.push(e);
  const pt = (id: number, x: number, y: number) => ({ identifier: id, clientX: x, clientY: y });
  return {
    t,
    clk,
    timers,
    touches,
    wheels,
    zooms,
    gestures,
    shortcuts,
    events,
    start: (id: number, x: number, y: number) => t.touchStart([pt(id, x, y)], clk.t),
    move: (id: number, x: number, y: number) => t.touchMove([pt(id, x, y)], clk.t),
    end: (id: number, x: number, y: number) => t.touchEnd([pt(id, x, y)], clk.t),
  };
}

/** Gyro kit recording every emitted aim event. */
function makeGyroKit(opts: AnyObj = {}) {
  const aims: AnyObj[] = [];
  const g = new GyroAimControllerV10({ roomId: "room-1", ...opts });
  g.onAim = (e: AnyObj) => aims.push(e);
  return { g, aims };
}

/* ------------------------------------------------------------------ */
/* UMD shape                                                           */
/* ------------------------------------------------------------------ */

describe("v10-mobile-gamepad UMD shape", () => {
  it("exports the full API via the CJS wrapper (module.exports)", () => {
    assert.equal(typeof GamepadBridgeV10, "function");
    assert.equal(typeof MobileTouchGestureV10, "function");
    assert.equal(typeof GyroAimControllerV10, "function");
    assert.equal(typeof createV10MobileEngine, "function");
    assert.equal(typeof applyDeadzone, "function");
    assert.equal(typeof normalizeGamepad, "function");
    assert.equal(MAX_GAMEPAD_SLOTS, 4);
    assert.equal(DEFAULT_DEADZONE, 0.08);
    assert.equal(DEFAULT_POLL_HZ, 120);
    assert.equal(STANDARD_BUTTON_NAMES.length, 17);
    assert.equal(STANDARD_BUTTON_NAMES[0], "cross");
    assert.equal(STANDARD_BUTTON_NAMES[16], "home");
  });

  it("has no ES-module syntax (classic script safe)", () => {
    assert.ok(!/^\s*import\s/m.test(UMD_SRC), "no import statements");
    assert.ok(!/^\s*export\s/m.test(UMD_SRC), "no export statements");
  });

  it("parses and runs as a classic script in a bare vm context", () => {
    const sandbox: AnyObj = {};
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(UMD_SRC, sandbox));
    const exposed = sandbox.YoYoMobileGamepadV10 ?? sandbox.globalThis?.YoYoMobileGamepadV10;
    assert.ok(exposed, "global YoYoMobileGamepadV10 exposed");
    assert.equal(typeof exposed.GamepadBridgeV10, "function");
    assert.equal(typeof exposed.MobileTouchGestureV10, "function");
    assert.equal(typeof exposed.GyroAimControllerV10, "function");
    assert.equal(sandbox.module, undefined);
  });

  it("exposes window.YoYoMobileGamepadV10 when window exists", () => {
    const win: AnyObj = {};
    const sandbox: AnyObj = { window: win, console };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(UMD_SRC, sandbox);
    assert.ok(win.YoYoMobileGamepadV10, "window.YoYoMobileGamepadV10 exposed");
    assert.equal(typeof win.YoYoMobileGamepadV10.GamepadBridgeV10, "function");
  });
});

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

describe("v10 deadzone + angle helpers", () => {
  it("axial deadzone rescales unit axes (full deflection stays 1)", () => {
    assert.equal(applyDeadzone(0.05, 0.08, true), 0);
    assert.equal(applyDeadzone(1, 0.08, true), 1);
    assert.equal(applyDeadzone(-1, 0.08, true), -1);
    assert.ok(Math.abs(applyDeadzone(0.5, 0.08, true) - 0.4565217391304348) < 1e-12);
  });

  it("pass-through deadzone (gyro degrees) only removes the band", () => {
    assert.equal(applyDeadzone(0.4, 0.5), 0);
    assert.equal(applyDeadzone(1, 0.5), 0.5);
    assert.equal(applyDeadzone(6, 0.5), 5.5);
    assert.equal(applyDeadzone(-3, 0.5), -2.5);
  });

  it("radial deadzone collapses inside, rescales outside, caps at 1", () => {
    assert.deepEqual(applyRadialDeadzone(0.03, 0.04, 0.08), [0, 0]);
    assert.deepEqual(applyRadialDeadzone(0, 0, 0.08), [0, 0]);
    const [x, y] = applyRadialDeadzone(0.6, 0.8, 0.08);
    // magnitude 1.0 -> rescaled to 1.0, direction preserved.
    assert.ok(Math.abs(x - 0.6) < 1e-12 && Math.abs(y - 0.8) < 1e-12);
    const [x2] = applyRadialDeadzone(2, 0, 0.08);
    assert.equal(x2, 1); // over-deflection capped
  });

  it("normalizeAxes deadzones stick pairs independently", () => {
    assert.deepEqual(normalizeAxes([0.05, 0, 0.5, 0], 0.08), [0, 0, 0.4565, 0]);
    assert.deepEqual(normalizeAxes([1, 0, 0, 1], 0.08), [1, 0, 0, 1]);
    assert.deepEqual(normalizeAxes([], 0.08), []);
    assert.deepEqual(normalizeAxes(undefined, 0.08), []);
  });

  it("shortestAngleDelta wraps across 360", () => {
    assert.equal(shortestAngleDelta(359, 1), 2);
    assert.equal(shortestAngleDelta(1, 359), -2);
    assert.equal(shortestAngleDelta(10, 350), -20);
    assert.equal(shortestAngleDelta(0, 180), 180);
    assert.equal(shortestAngleDelta(0, 190), -170);
    assert.equal(shortestAngleDelta(null, 5), 0);
  });

  it("normalizeGamepad names standard buttons and deadzones axes", () => {
    const snap = normalizeGamepad(
      makePad({ axes: [0.05, 0, 0, 0], buttons: makeButtons(17, [0, 9]) }),
      { deadzone: 0.08, padIndex: 2 }
    );
    // The pad's own `index` wins over the slot hint in standalone use;
    // GamepadBridgeV10 overrides both to the polled slot afterwards.
    assert.equal(snap.padIndex, 0);
    assert.equal(snap.mapping, "standard");
    assert.deepEqual(snap.axes, [0, 0, 0, 0]);
    assert.equal(snap.buttons[0].name, "cross");
    assert.equal(snap.buttons[0].pressed, true);
    assert.equal(snap.buttons[9].name, "start");
    assert.equal(snap.namedButtons.cross, true);
    assert.equal(snap.namedButtons.start, true);
    assert.equal(snap.namedButtons.circle, false);
  });
});

/* ------------------------------------------------------------------ */
/* GamepadBridgeV10 — polling                                          */
/* ------------------------------------------------------------------ */

describe("GamepadBridgeV10 — 4-slot polling + deadzone + dedup", () => {
  it("polls up to 4 slots and stamps gamepad.state messages", () => {
    const pads = [makePad({ index: 0, id: "Pad A" }), makePad({ index: 1, id: "Pad B" }), null, makePad({ index: 3, id: "Pad D" })];
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => pads,
      onGamepadState: (m: AnyObj) => states.push(m),
      roomId: "room-9",
    });
    assert.equal(bridge.pollOnce(5000), 3);
    assert.deepEqual(states.map((s) => s.padIndex), [0, 1, 3]);
    for (const s of states) {
      assert.equal(s.v, 1);
      assert.equal(s.type, "gamepad.state");
      assert.equal(s.roomId, "room-9");
      assert.equal(s.connected, true);
      assert.equal(s.timestampMs, 5000);
      assert.equal(s.axes.length, 4);
      assert.equal(s.buttons.length, 17);
    }
    assert.equal(states[0].id, "Pad A");
    assert.equal(bridge.getStats().connectedPads, 3);
  });

  it("never polls beyond the 4 slots even when the browser lists more", () => {
    const pads = Array.from({ length: 6 }, (_, i) => makePad({ index: i, id: `P${i}` }));
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => pads,
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    bridge.pollOnce(0);
    assert.deepEqual(states.map((s) => s.padIndex), [0, 1, 2, 3]);
  });

  it("dedups unchanged snapshots (idle stick emits exactly once)", () => {
    const pad = makePad();
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [pad],
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    bridge.pollOnce(0);
    bridge.pollOnce(8);
    bridge.pollOnce(16);
    assert.equal(states.length, 1);
    assert.equal(bridge.getStats().suppressed, 2);
  });

  it("suppresses jitter inside the default 0.08 deadzone, emits past it", () => {
    const pad = makePad();
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [pad],
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    bridge.pollOnce(0);
    pad.axes = [0.05, 0.03, 0, 0]; // magnitude 0.058 < 0.08
    bridge.pollOnce(8);
    assert.equal(states.length, 1, "inside deadzone: no emission");
    pad.axes = [0.5, 0, 0, 0];
    bridge.pollOnce(16);
    assert.equal(states.length, 2, "past deadzone: emission");
    assert.equal(states[1].axes[0], 0.4565);
    pad.axes = [0.52, 0, 0, 0]; // tiny change still differs after quantization
    bridge.pollOnce(24);
    assert.equal(states.length, 3);
  });

  it("honors a custom deadzone", () => {
    const pad = makePad({ axes: [0.2, 0, 0, 0] });
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [pad],
      deadzone: 0.25,
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    bridge.pollOnce(0);
    assert.deepEqual(states[0].axes, [0, 0, 0, 0]);
    pad.axes = [0.3, 0, 0, 0];
    bridge.pollOnce(8);
    assert.equal(states.length, 2);
    assert.ok(states[1].axes[0] > 0);
  });

  it("emits on button press and on analog value change", () => {
    const pad = makePad();
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [pad],
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    bridge.pollOnce(0);
    pad.buttons[7] = { pressed: true, value: 0.6 }; // right trigger sweep
    bridge.pollOnce(8);
    assert.equal(states.length, 2);
    assert.equal(states[1].buttons[7].name, "rightTrigger");
    assert.equal(states[1].buttons[7].pressed, true);
    assert.equal(states[1].buttons[7].value, 0.6);
    assert.equal(states[1].namedButtons.rightTrigger, true);
    pad.buttons[7] = { pressed: true, value: 0.9 };
    bridge.pollOnce(16);
    assert.equal(states.length, 3);
    bridge.pollOnce(24); // unchanged now
    assert.equal(states.length, 3);
  });

  it("emits a disconnect edge once, then re-connect emits again", () => {
    const pad = makePad();
    let pads: AnyObj[] = [pad];
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => pads,
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    bridge.pollOnce(0);
    pads = [null];
    bridge.pollOnce(8);
    assert.equal(states.length, 2);
    assert.equal(states[1].connected, false);
    assert.equal(states[1].padIndex, 0);
    bridge.pollOnce(16); // still gone: silent
    assert.equal(states.length, 2);
    pads = [pad];
    bridge.pollOnce(24);
    assert.equal(states.length, 3);
    assert.equal(states[2].connected, true);
  });

  it("reads pads through an injected navigator.getGamepads", () => {
    const pad = makePad({ id: "Nav Pad" });
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      navigator: { getGamepads: () => [pad, null, null, null] },
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    assert.equal(bridge.available, true);
    bridge.pollOnce(0);
    assert.equal(states[0].id, "Nav Pad");
  });

  it("is a safe no-op when getGamepads is absent or throws", () => {
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      navigator: {},
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    assert.equal(bridge.available, false);
    assert.equal(bridge.pollOnce(0), 0);
    assert.equal(states.length, 0);

    const boom = new GamepadBridgeV10({
      getGamepads: () => {
        throw new Error("boom");
      },
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    assert.equal(boom.pollOnce(0), 0);
    assert.equal(boom.getStats().errors, 1);
  });

  it("keeps polling when the state callback throws", () => {
    const pad = makePad();
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [pad],
      onGamepadState: () => {
        throw new Error("consumer bug");
      },
    });
    assert.equal(bridge.pollOnce(0), 1);
    assert.equal(bridge.getStats().callbackErrors, 1);
    pad.axes = [0.9, 0, 0, 0];
    assert.equal(bridge.pollOnce(8), 1);
    assert.equal(bridge.getStats().callbackErrors, 2);
  });

  it("start() installs a 120Hz interval and stop() clears it", () => {
    const pad = makePad();
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextId = 1;
    const setIntervalFn = (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    };
    const clearIntervalFn = (id: number) => {
      timers.delete(id);
    };
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [pad],
      setIntervalFn,
      clearIntervalFn,
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    assert.equal(bridge.start(), true);
    assert.equal(bridge.running, true);
    const t = [...timers.values()][0];
    assert.ok(Math.abs(t.ms - 1000 / 120) < 1e-9, `120Hz interval, got ${t.ms}ms`);
    t.fn();
    t.fn();
    assert.equal(states.length, 1);
    pad.axes = [0.9, 0, 0, 0];
    t.fn();
    assert.equal(states.length, 2);
    assert.equal(bridge.start(), true); // idempotent
    assert.equal(timers.size, 1);
    bridge.stop();
    assert.equal(bridge.running, false);
    assert.equal(timers.size, 0);
    pad.axes = [0, 0, 0, 0];
    bridge.pollOnce(0); // manual poll still works after stop
    assert.equal(states.length, 3);
  });

  it("re-emits after setDeadzone and resetDedup", () => {
    const pad = makePad({ axes: [0.2, 0, 0, 0] });
    const states: AnyObj[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [pad],
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    bridge.pollOnce(0);
    bridge.pollOnce(8);
    assert.equal(states.length, 1);
    bridge.setDeadzone(0.3); // 0.2 now inside the deadzone
    bridge.pollOnce(16);
    assert.equal(states.length, 2);
    assert.deepEqual(states[1].axes, [0, 0, 0, 0]);
    bridge.resetDedup();
    bridge.pollOnce(24);
    assert.equal(states.length, 3);
  });

  it("polls immediately on gamepadconnected when an event target is attached", () => {
    const pad = makePad();
    let pads: AnyObj[] = [null];
    const states: AnyObj[] = [];
    const kinds: string[] = [];
    const listeners = new Map<string, (ev: AnyObj) => void>();
    const target = {
      addEventListener(name: string, fn: (ev: AnyObj) => void) {
        listeners.set(name, fn);
      },
      removeEventListener(name: string) {
        listeners.delete(name);
      },
    };
    const intervals = new Map<number, () => void>();
    const bridge = new GamepadBridgeV10({
      getGamepads: () => pads,
      eventTarget: target,
      setIntervalFn: (fn: () => void) => {
        intervals.set(1, fn);
        return 1;
      },
      clearIntervalFn: (id: number) => intervals.delete(id),
      onGamepadState: (m: AnyObj) => states.push(m),
      onGamepadEvent: (kind: string) => kinds.push(kind),
    });
    bridge.start();
    assert.ok(listeners.has("gamepadconnected"));
    pads = [pad];
    listeners.get("gamepadconnected")!({ type: "gamepadconnected", gamepad: pad });
    assert.deepEqual(kinds, ["gamepadconnected"]);
    assert.equal(states.length, 1);
    bridge.destroy();
    assert.ok(!listeners.has("gamepadconnected"));
  });
});

/* ------------------------------------------------------------------ */
/* GamepadBridgeV10 — rumble                                           */
/* ------------------------------------------------------------------ */

describe("GamepadBridgeV10 — handleRumble (dual-rumble dispatch)", () => {
  it('dispatches playEffect("dual-rumble", {...}) to the addressed pad', () => {
    const { pad, calls } = makeRumblePad();
    const bridge = new GamepadBridgeV10({ getGamepads: () => [pad] });
    const ok = bridge.handleRumble({
      v: 1,
      type: "gamepad.rumble",
      padIndex: 0,
      durationMs: 250,
      strongMagnitude: 0.8,
      weakMagnitude: 0.3,
      startDelayMs: 40,
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].type, "dual-rumble");
    assert.deepEqual(calls[0].effect, {
      duration: 250,
      strongMagnitude: 0.8,
      weakMagnitude: 0.3,
      startDelay: 40,
    });
    assert.equal(bridge.getStats().rumblesSent, 1);
  });

  it("targets the right slot among 4 pads", () => {
    const a = makeRumblePad({ index: 0 });
    const b = makeRumblePad({ index: 1, id: "Pad B" });
    const bridge = new GamepadBridgeV10({ getGamepads: () => [a.pad, b.pad, null, null] });
    bridge.handleRumble({ type: "gamepad.rumble", padIndex: 1, durationMs: 100 });
    assert.equal(a.calls.length, 0);
    assert.equal(b.calls.length, 1);
    // Defaults: strong/weak 0.5, startDelay 0.
    assert.deepEqual(b.calls[0].effect, { duration: 100, strongMagnitude: 0.5, weakMagnitude: 0.5, startDelay: 0 });
  });

  it("accepts alias fields (duration/startDelay/index, params envelope)", () => {
    const { pad, calls } = makeRumblePad();
    const bridge = new GamepadBridgeV10({ getGamepads: () => [pad] });
    bridge.handleRumble({ index: 0, duration: 120, strongMagnitude: 0.25, weakMagnitude: 0.75, startDelay: 5 });
    assert.deepEqual(calls[0].effect, { duration: 120, strongMagnitude: 0.25, weakMagnitude: 0.75, startDelay: 5 });
    bridge.handleRumble({ params: { padIndex: 0, durationMs: 60, strongMagnitude: 0.1, weakMagnitude: 0.2 } });
    assert.deepEqual(calls[1].effect, { duration: 60, strongMagnitude: 0.1, weakMagnitude: 0.2, startDelay: 0 });
    bridge.rumble(0, { durationMs: 90, strongMagnitude: 0.4, weakMagnitude: 0.6 });
    assert.deepEqual(calls[2].effect, { duration: 90, strongMagnitude: 0.4, weakMagnitude: 0.6, startDelay: 0 });
  });

  it("clamps magnitudes 0..1 and duration 0..10000ms", () => {
    const { pad, calls } = makeRumblePad();
    const bridge = new GamepadBridgeV10({ getGamepads: () => [pad] });
    bridge.handleRumble({ padIndex: 0, durationMs: 99999, strongMagnitude: 7, weakMagnitude: -2, startDelayMs: -50 });
    assert.deepEqual(calls[0].effect, { duration: 10000, strongMagnitude: 1, weakMagnitude: 0, startDelay: 0 });
  });

  it("falls back to navigator.vibrate when the actuator is absent", () => {
    const vibrated: number[] = [];
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [makePad({ vibrationActuator: null })],
      navigator: {
        getGamepads: () => [],
        vibrate: (ms: number) => {
          vibrated.push(ms);
          return true;
        },
      },
    });
    assert.equal(bridge.handleRumble({ padIndex: 0, durationMs: 180 }), true);
    assert.deepEqual(vibrated, [180]);
    assert.equal(bridge.getStats().rumbleFallbacks, 1);
    assert.equal(bridge.getStats().rumblesSent, 0);
  });

  it("falls back to vibrate when playEffect throws", () => {
    const vibrated: number[] = [];
    const pad = makePad({
      vibrationActuator: {
        playEffect() {
          throw new Error("actuator exploded");
        },
      },
    });
    const bridge = new GamepadBridgeV10({
      getGamepads: () => [pad],
      navigator: {
        getGamepads: () => [pad],
        vibrate: (ms: number) => {
          vibrated.push(ms);
          return true;
        },
      },
    });
    assert.equal(bridge.handleRumble({ padIndex: 0, durationMs: 150 }), true);
    assert.deepEqual(vibrated, [150]);
    assert.equal(bridge.getStats().rumbleErrors, 1);
    assert.equal(bridge.getStats().rumbleFallbacks, 1);
  });

  it("counts a rejected playEffect promise as a rumble error", async () => {
    const pad = makePad({
      vibrationActuator: { playEffect: () => Promise.reject(new Error("denied")) },
    });
    const bridge = new GamepadBridgeV10({ getGamepads: () => [pad] });
    assert.equal(bridge.handleRumble({ padIndex: 0, durationMs: 100 }), true);
    await new Promise((r) => setImmediate(r));
    assert.equal(bridge.getStats().rumbleErrors, 1);
  });

  it("never throws on missing pad / malformed messages", () => {
    const bridge = new GamepadBridgeV10({ getGamepads: () => [null, null], navigator: {} });
    assert.equal(bridge.handleRumble({ padIndex: 0, durationMs: 100 }), false);
    assert.equal(bridge.handleRumble(null), false);
    assert.equal(bridge.handleRumble(undefined), false);
    assert.equal(bridge.handleRumble({}), false);
    assert.ok(bridge.getStats().rumbleMissed >= 3);
  });
});

/* ------------------------------------------------------------------ */
/* MobileTouchGestureV10 — 1 finger                                    */
/* ------------------------------------------------------------------ */

describe("MobileTouchGestureV10 — 1-finger tap / drag / long-press", () => {
  it("quick stationary tap emits down+up and a tap gesture", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    assert.equal(k.touches.length, 0, "nothing emitted on touchstart alone");
    k.clk.advance(60);
    k.end(1, 102, 101);
    assert.deepEqual(k.touches.map((e) => e.phase), ["down", "up"]);
    assert.equal(k.touches[0].type, "input.touch");
    assert.equal(k.touches[0].button, 0);
    assert.equal(k.touches[0].roomId, "room-1");
    assert.equal(k.touches[0].pressed, true);
    assert.equal(k.touches[1].pressed, false);
    assert.equal(k.gestures.some((g) => g.gesture === "tap"), true);
    assert.equal(k.t.getStats().taps, 1);
    assert.equal(k.timers.pending(), 0, "long-press timer cleared");
  });

  it("a slow press (past tap window, before long-press) emits nothing", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    k.clk.advance(400); // > tapMaxDurationMs (300), < longPressMs (500)
    k.end(1, 100, 100);
    assert.equal(k.touches.length, 0);
    assert.equal(k.gestures.length, 0);
  });

  it("drag: sub-threshold moves are silent, then down at start + moves", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    k.move(1, 105, 100); // 5px <= tapMaxMovePx
    assert.equal(k.touches.length, 0);
    k.move(1, 130, 100); // 30px: drag begins
    k.move(1, 160, 110);
    k.end(1, 160, 110);
    assert.deepEqual(k.touches.map((e) => `${e.phase}:${e.x},${e.y}`), [
      "down:100,100",
      "move:130,100",
      "move:160,110",
      "up:160,110",
    ]);
    assert.equal(k.t.getStats().drags, 1);
    assert.equal(k.t.getStats().taps, 0);
    assert.equal(k.timers.pending(), 0);
  });

  it("long-press fires button-2 down at 500ms and drags as right-button", () => {
    const k = makeTouchKit();
    k.start(1, 200, 200);
    k.clk.advance(500);
    k.timers.runDue();
    assert.deepEqual(k.touches.map((e) => `${e.phase}:${e.button}`), ["down:2"]);
    const lp = k.gestures.find((g) => g.gesture === "long-press");
    assert.ok(lp, "long-press gesture emitted");
    assert.equal(lp.action, "right-click");
    k.move(1, 215, 200);
    k.end(1, 215, 200);
    assert.deepEqual(k.touches.map((e) => `${e.phase}:${e.button}`), ["down:2", "move:2", "up:2"]);
    assert.equal(k.t.getStats().longPresses, 1);
  });

  it("long-press also fires lazily when release arrives past the threshold", () => {
    const k = makeTouchKit();
    k.start(1, 200, 200);
    k.clk.advance(650); // timer never run (no runDue): lazy path on end
    k.end(1, 200, 200);
    assert.deepEqual(k.touches.map((e) => `${e.phase}:${e.button}`), ["down:2", "up:2"]);
    assert.equal(k.t.getStats().longPresses, 1);
    assert.equal(k.t.getStats().taps, 0);
  });

  it("moving before 500ms cancels the long-press (becomes a drag)", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    k.move(1, 130, 100);
    k.clk.advance(600);
    k.timers.runDue();
    assert.equal(k.t.getStats().longPresses, 0);
    assert.equal(k.timers.pending(), 0);
    k.end(1, 130, 100);
    assert.deepEqual(k.touches.map((e) => e.phase), ["down", "move", "up"]);
  });

  it("touchCancel mid-drag emits a cancel phase and clears state", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    k.move(1, 130, 100);
    k.t.touchCancel([{ identifier: 1, clientX: 130, clientY: 100 }], k.clk.t);
    assert.deepEqual(k.touches.map((e) => e.phase), ["down", "move", "cancel"]);
    assert.equal(k.touches[2].pressed, false);
    assert.equal(k.t.getStats().activePoints, 0);
  });

  it("touchCancel of a pending tap emits nothing", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    k.t.touchCancel([{ identifier: 1, clientX: 100, clientY: 100 }], k.clk.t);
    assert.equal(k.touches.length, 0);
  });

  it("accepts pointer-shaped and TouchEvent-shaped inputs", () => {
    const k = makeTouchKit();
    k.t.pointerDown({ pointerId: 7, clientX: 50, clientY: 60 }, k.clk.t);
    k.clk.advance(40);
    k.t.pointerUp({ pointerId: 7, clientX: 52, clientY: 61 }, k.clk.t);
    assert.deepEqual(k.touches.map((e) => `${e.phase}:${e.pointerId}`), ["down:7", "up:7"]);

    k.t.touchStart(
      { touches: [{ identifier: 9, clientX: 10, clientY: 10 }], changedTouches: [{ identifier: 9, clientX: 10, clientY: 10 }] },
      k.clk.t
    );
    k.clk.advance(40);
    k.t.touchEnd({ changedTouches: [{ identifier: 9, clientX: 12, clientY: 11 }] }, k.clk.t);
    assert.deepEqual(k.touches.map((e) => `${e.phase}:${e.pointerId}`).slice(2), ["down:9", "up:9"]);
    assert.equal(k.t.getStats().taps, 2);
  });

  it("attach() wires DOM touch listeners and detach() removes them", () => {
    const k = makeTouchKit();
    const listeners = new Map<string, (ev: AnyObj) => void>();
    let prevented = 0;
    const el = {
      addEventListener(name: string, fn: (ev: AnyObj) => void) {
        listeners.set(name, fn);
      },
      removeEventListener(name: string) {
        listeners.delete(name);
      },
    };
    assert.equal(k.t.attach(el), true);
    assert.deepEqual([...listeners.keys()].sort(), ["touchcancel", "touchend", "touchmove", "touchstart"]);
    listeners.get("touchstart")!({
      touches: [{ identifier: 1, clientX: 0, clientY: 0 }],
      changedTouches: [{ identifier: 1, clientX: 0, clientY: 0 }],
      preventDefault() {
        prevented++;
      },
    });
    assert.equal(prevented, 1);
    assert.equal(k.t.getStats().activePoints, 1);
    listeners.get("touchend")!({ changedTouches: [{ identifier: 1, clientX: 1, clientY: 1 }] });
    assert.equal(k.t.getStats().activePoints, 0);
    assert.equal(k.t.getStats().taps, 1);
    k.t.detach();
    assert.equal(listeners.size, 0);
  });
});

/* ------------------------------------------------------------------ */
/* MobileTouchGestureV10 — 2 fingers                                   */
/* ------------------------------------------------------------------ */

describe("MobileTouchGestureV10 — 2-finger pinch & scroll", () => {
  it("pinch emits zoom events with scale relative to the start distance", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    k.start(2, 200, 100); // start distance 100
    k.move(2, 250, 100); // 150 -> scale 1.5
    k.move(1, 50, 100); // 200 -> scale 2
    assert.deepEqual(k.zooms.map((z) => z.scale), [1.5, 2]);
    assert.equal(k.zooms[0].type, "zoom");
    assert.equal(k.zooms[0].distance, 150);
    assert.equal(k.zooms[0].startDistance, 100);
    assert.equal(k.zooms[0].x, 175);
    assert.equal(k.zooms[0].roomId, "room-1");
    assert.equal(k.t.getStats().zooms, 2);
    k.end(1, 50, 100);
    k.end(2, 250, 100);
    assert.equal(k.touches.length, 0, "no phantom tap from the residual finger");
    assert.equal(k.t.getStats().taps, 0);
  });

  it("two-finger vertical scroll emits mouse.wheel (natural by default)", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    k.start(2, 200, 100);
    k.move(1, 100, 130); // centroid +30y/2 = +15
    k.move(2, 200, 130); // another +15
    assert.deepEqual(k.wheels.map((w) => w.deltaY), [15, 15]);
    assert.equal(k.wheels[0].type, "mouse.wheel");
    assert.equal(k.wheels[0].deltaX, 0);
    assert.equal(k.wheels[0].roomId, "room-1");
  });

  it("inverted scroll flips wheel deltas, and can be toggled live", () => {
    const k = makeTouchKit({ naturalScroll: false });
    k.start(1, 100, 100);
    k.start(2, 200, 100);
    k.move(1, 100, 120); // centroid +10 -> inverted -10
    assert.deepEqual(k.wheels.map((w) => w.deltaY), [-10]);
    k.t.setNaturalScroll(true);
    k.move(1, 100, 140); // +10 natural now
    assert.deepEqual(k.wheels.map((w) => w.deltaY), [-10, 10]);
    k.t.setInvertedScroll(true);
    k.move(1, 100, 160);
    assert.deepEqual(k.wheels.map((w) => w.deltaY), [-10, 10, -10]);
  });

  it("wheelSensitivity scales two-finger scroll deltas", () => {
    const k = makeTouchKit({ wheelSensitivity: 2.5 });
    k.start(1, 100, 100);
    k.start(2, 200, 100);
    k.move(1, 100, 120); // centroid +10 * 2.5 = 25
    assert.deepEqual(k.wheels.map((w) => w.deltaY), [25]);
  });

  it("a second finger closes an active drag and cancels a pending tap", () => {
    const k = makeTouchKit();
    k.start(1, 100, 100);
    k.move(1, 120, 100); // drag down+move emitted
    k.start(2, 220, 100);
    assert.deepEqual(k.touches.map((e) => `${e.phase}:${e.x}`), ["down:100", "move:120", "up:120"]);
    k.move(2, 270, 100); // pinch from the new baseline (100 -> 150)
    assert.deepEqual(k.zooms.map((z) => z.scale), [1.5]);
    k.end(2, 270, 100);
    k.end(1, 120, 100);
    assert.equal(k.t.getStats().taps, 0);

    const k2 = makeTouchKit();
    k2.start(1, 100, 100);
    k2.start(2, 200, 100); // pending tap cancelled before any emission
    k2.end(1, 100, 100);
    k2.end(2, 200, 100);
    assert.equal(k2.touches.length, 0);
    assert.equal(k2.timers.pending(), 0);
  });
});

/* ------------------------------------------------------------------ */
/* MobileTouchGestureV10 — 3 fingers                                   */
/* ------------------------------------------------------------------ */

describe("MobileTouchGestureV10 — 3-finger shortcuts", () => {
  it("3-finger swipe up fires show-keyboard (live, at threshold)", () => {
    const k = makeTouchKit();
    k.start(1, 100, 200);
    k.start(2, 200, 200);
    k.start(3, 300, 200);
    assert.equal(k.shortcuts.length, 0);
    k.move(1, 100, 140);
    k.move(2, 200, 140);
    k.move(3, 300, 140);
    assert.equal(k.shortcuts.length, 1);
    assert.equal(k.shortcuts[0].gesture, "three-finger-swipe");
    assert.equal(k.shortcuts[0].direction, "up");
    assert.equal(k.shortcuts[0].action, "show-keyboard");
    k.end(1, 100, 140);
    k.end(2, 200, 140);
    k.end(3, 300, 140);
    assert.equal(k.shortcuts.length, 1, "fires exactly once");
    assert.equal(k.touches.length, 0);
    assert.equal(k.wheels.length, 0);
    assert.equal(k.zooms.length, 0);
  });

  it("3-finger swipe down fires toggle-toolbar; left/right fire escape", () => {
    const down = makeTouchKit();
    down.start(1, 100, 100);
    down.start(2, 200, 100);
    down.start(3, 300, 100);
    down.move(1, 100, 170);
    down.move(2, 200, 170);
    down.move(3, 300, 170);
    down.end(1, 100, 170);
    down.end(2, 200, 170);
    down.end(3, 300, 170);
    assert.equal(down.shortcuts[0].direction, "down");
    assert.equal(down.shortcuts[0].action, "toggle-toolbar");

    const left = makeTouchKit();
    left.start(1, 300, 200);
    left.start(2, 400, 200);
    left.start(3, 500, 200);
    left.move(1, 230, 200);
    left.move(2, 330, 200);
    left.move(3, 430, 200);
    left.end(1, 230, 200);
    left.end(2, 330, 200);
    left.end(3, 430, 200);
    assert.equal(left.shortcuts[0].direction, "left");
    assert.equal(left.shortcuts[0].action, "escape");

    const right = makeTouchKit();
    right.start(1, 100, 200);
    right.start(2, 200, 200);
    right.start(3, 300, 200);
    right.move(1, 170, 200);
    right.move(2, 270, 200);
    right.move(3, 370, 200);
    right.end(1, 170, 200);
    right.end(2, 270, 200);
    right.end(3, 370, 200);
    assert.equal(right.shortcuts[0].direction, "right");
    assert.equal(right.shortcuts[0].action, "escape");
  });

  it("quick stationary 3-finger tap fires escape even lifting one by one", () => {
    const k = makeTouchKit();
    k.start(1, 100, 200);
    k.start(2, 200, 200);
    k.start(3, 300, 200);
    k.clk.advance(80);
    k.end(1, 100, 200);
    assert.equal(k.shortcuts.length, 0, "not before the last finger lifts");
    k.end(2, 200, 200);
    k.end(3, 300, 200);
    assert.equal(k.shortcuts.length, 1);
    assert.equal(k.shortcuts[0].gesture, "three-finger-tap");
    assert.equal(k.shortcuts[0].action, "escape");
    assert.equal(k.t.getStats().shortcuts, 1);
    assert.equal(k.touches.length, 0);
  });

  it("sub-threshold 3-finger motion / slow holds fire nothing", () => {
    const small = makeTouchKit();
    small.start(1, 100, 200);
    small.start(2, 200, 200);
    small.start(3, 300, 200);
    small.move(1, 100, 180); // only 20px < 40px threshold, > 10px tap radius
    small.move(2, 200, 180);
    small.move(3, 300, 180);
    small.clk.advance(60);
    small.end(1, 100, 180);
    small.end(2, 200, 180);
    small.end(3, 300, 180);
    assert.equal(small.shortcuts.length, 0);

    const slow = makeTouchKit();
    slow.start(1, 100, 200);
    slow.start(2, 200, 200);
    slow.start(3, 300, 200);
    slow.clk.advance(900); // held far past the tap window
    slow.end(1, 100, 200);
    slow.end(2, 200, 200);
    slow.end(3, 300, 200);
    assert.equal(slow.shortcuts.length, 0);
  });

  it("sequential 3-finger gestures re-arm cleanly", () => {
    const k = makeTouchKit();
    const swipeUp = () => {
      k.start(1, 100, 200);
      k.start(2, 200, 200);
      k.start(3, 300, 200);
      k.move(1, 100, 140);
      k.move(2, 200, 140);
      k.move(3, 300, 140);
      k.end(1, 100, 140);
      k.end(2, 200, 140);
      k.end(3, 300, 140);
    };
    swipeUp();
    swipeUp();
    assert.equal(k.shortcuts.length, 2);
    assert.equal(k.t.getStats().activePoints, 0);
  });
});

/* ------------------------------------------------------------------ */
/* GyroAimControllerV10                                                */
/* ------------------------------------------------------------------ */

describe("GyroAimControllerV10 — delta aiming math", () => {
  it("first event only seeds the baseline (no jump)", () => {
    const { g, aims } = makeGyroKit();
    assert.equal(g.handleOrientation({ alpha: 10, beta: 40, gamma: 0 }, 0), null);
    assert.equal(aims.length, 0);
    assert.equal(g.getStats().seeded, true);
  });

  it("converts gamma/beta deltas to mouse deltas at sensitivity px/deg", () => {
    const { g, aims } = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0.5 });
    g.handleOrientation({ alpha: 10, beta: 40, gamma: 0 }, 0);
    const evt = g.handleOrientation({ alpha: 10, beta: 46, gamma: 6 }, 16);
    // 6deg - 0.5deg deadzone band = 5.5deg * 2px = 11px? No: band is
    // removed only past the edge -> (6 - 0.5) * 2 = 11. Assert exact:
    assert.equal(evt.dx, 11);
    assert.equal(evt.dy, 11);
    assert.equal(evt.type, "gyro.aim");
    assert.equal(evt.kind, "mouse.relative");
    assert.equal(evt.roomId, "room-1");
    assert.equal(evt.timestampMs, 16);
    assert.equal(aims.length, 1);
    assert.deepEqual(aims[0], evt);
  });

  it("zero deadzone gives clean sensitivity math", () => {
    const { g } = makeGyroKit({ sensitivity: 3, deadzoneDeg: 0 });
    g.handleOrientation({ alpha: 0, beta: 10, gamma: 10 }, 0);
    const evt = g.handleOrientation({ alpha: 0, beta: 12, gamma: 8 }, 16);
    assert.equal(evt.dx, -6);
    assert.equal(evt.dy, 6);
  });

  it("deltas inside the deadzone emit nothing", () => {
    const { g, aims } = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0.5 });
    g.handleOrientation({ alpha: 0, beta: 40, gamma: 0 }, 0);
    assert.equal(g.handleOrientation({ alpha: 0, beta: 40.4, gamma: 0.3 }, 16), null);
    assert.equal(aims.length, 0);
    assert.equal(g.getStats().suppressed, 1);
    // Baseline advanced despite suppression: next delta is vs 40.4/0.3.
    const evt = g.handleOrientation({ alpha: 0, beta: 46.4, gamma: 6.3 }, 32);
    assert.equal(evt.dx, 11); // (6 - 0.5) * 2
    assert.equal(evt.dy, 11);
  });

  it("wraps angles the short way (359deg -> 1deg is +2deg)", () => {
    const { g } = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0 });
    g.handleOrientation({ alpha: 0, beta: 45, gamma: 359 }, 0);
    const evt = g.handleOrientation({ alpha: 0, beta: 45, gamma: 1 }, 16);
    assert.equal(evt.dx, 4);
    assert.equal(evt.dy, 0);
    const back = g.handleOrientation({ alpha: 0, beta: 45, gamma: 359 }, 32);
    assert.equal(back.dx, -4);
  });

  it("sub-pixel remainders accumulate across events", () => {
    const { g, aims } = makeGyroKit({ sensitivity: 0.4, deadzoneDeg: 0 });
    g.handleOrientation({ alpha: 0, beta: 0, gamma: 0 }, 0);
    // +1deg/event = 0.4px/event: emits on the 3rd event (1.2px -> 1).
    assert.equal(g.handleOrientation({ alpha: 0, beta: 0, gamma: 1 }, 16), null);
    assert.equal(g.handleOrientation({ alpha: 0, beta: 0, gamma: 2 }, 32), null);
    const third = g.handleOrientation({ alpha: 0, beta: 0, gamma: 3 }, 48);
    assert.equal(third.dx, 1);
    assert.equal(aims.length, 1);
    assert.equal(g.getStats().totalDx, 1);
  });

  it("invertY flips pitch (and invertX flips yaw)", () => {
    const pitch = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0, invertY: true });
    pitch.g.handleOrientation({ alpha: 0, beta: 10, gamma: 0 }, 0);
    assert.equal(pitch.g.handleOrientation({ alpha: 0, beta: 16, gamma: 0 }, 16).dy, -12);

    const yaw = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0, invertX: true });
    yaw.g.handleOrientation({ alpha: 0, beta: 10, gamma: 0 }, 0);
    assert.equal(yaw.g.handleOrientation({ alpha: 0, beta: 10, gamma: 6 }, 16).dx, -12);

    const live = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0 });
    live.g.handleOrientation({ alpha: 0, beta: 10, gamma: 0 }, 0);
    live.g.setInvertY(true);
    assert.equal(live.g.handleOrientation({ alpha: 0, beta: 16, gamma: 0 }, 16).dy, -12);
  });

  it("sensitivity/deadzone are settable live (incl. pxPerDegree alias)", () => {
    const { g } = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0 });
    g.handleOrientation({ alpha: 0, beta: 0, gamma: 0 }, 0);
    g.setSensitivity(5);
    assert.equal(g.handleOrientation({ alpha: 0, beta: 0, gamma: 2 }, 16).dx, 10);
    g.pxPerDegree = 1;
    assert.equal(g.sensitivity, 1);
    g.deadzone = 3;
    assert.equal(g.deadzoneDeg, 3);
    assert.equal(g.handleOrientation({ alpha: 0, beta: 0, gamma: 4 }, 32), null); // +2deg inside 3deg dz
  });

  it("clamps per-event deltas to maxDeltaPx", () => {
    const { g } = makeGyroKit({ sensitivity: 10, deadzoneDeg: 0, maxDeltaPx: 50 });
    g.handleOrientation({ alpha: 0, beta: 0, gamma: 0 }, 0);
    const evt = g.handleOrientation({ alpha: 0, beta: 30, gamma: 30 }, 16);
    assert.equal(evt.dx, 50);
    assert.equal(evt.dy, 50);
  });

  it("smoothing low-passes the emitted deltas", () => {
    const { g } = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0, smoothing: 0.5 });
    g.handleOrientation({ alpha: 0, beta: 0, gamma: 0 }, 0);
    // raw 20px -> smoothed 10px first event.
    assert.equal(g.handleOrientation({ alpha: 0, beta: 0, gamma: 10 }, 16).dx, 10);
  });

  it("recalibrate() re-seeds without a jump and clears accumulators", () => {
    const { g, aims } = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0 });
    g.handleOrientation({ alpha: 0, beta: 0, gamma: 0 }, 0);
    g.handleOrientation({ alpha: 0, beta: 0, gamma: 5 }, 16);
    assert.equal(aims.length, 1);
    g.recalibrate();
    assert.equal(g.getStats().seeded, false);
    assert.equal(g.handleOrientation({ alpha: 0, beta: 90, gamma: 90 }, 32), null);
    assert.equal(aims.length, 1, "no jump after recalibrate");
    assert.equal(g.handleOrientation({ alpha: 0, beta: 90, gamma: 95 }, 48).dx, 10);
  });

  it("null/partial orientation events are ignored safely", () => {
    const { g, aims } = makeGyroKit();
    assert.equal(g.handleOrientation(null), null);
    assert.equal(g.handleOrientation({ alpha: null, beta: null, gamma: null }), null);
    assert.equal(g.handleOrientation({ alpha: 5 }), null);
    assert.equal(g.getStats().ignored, 3);
    assert.equal(aims.length, 0);
    // A later valid event still seeds cleanly.
    g.handleOrientation({ alpha: 0, beta: 10, gamma: 10 }, 0);
    const evt = g.handleOrientation({ alpha: 0, beta: 13, gamma: 10 }, 16);
    assert.ok(evt && evt.dy > 0);
  });
});

describe("GyroAimControllerV10 — enable/disable + lifecycle", () => {
  it("disabled events track the baseline so re-enabling never jumps", () => {
    const { g, aims } = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0 });
    g.handleOrientation({ alpha: 0, beta: 0, gamma: 0 }, 0);
    g.disable();
    assert.equal(g.enabled, false);
    assert.equal(g.handleOrientation({ alpha: 0, beta: 20, gamma: 20 }, 16), null);
    assert.equal(g.handleOrientation({ alpha: 0, beta: 40, gamma: 40 }, 32), null);
    assert.equal(aims.length, 0);
    assert.equal(g.getStats().droppedDisabled, 2);
    g.enable();
    const evt = g.handleOrientation({ alpha: 0, beta: 43, gamma: 43 }, 48);
    assert.equal(evt.dx, 6, "only the post-enable delta, no catch-up jump");
    assert.equal(evt.dy, 6);
  });

  it("toggle() and the enabled property round-trip", () => {
    const { g } = makeGyroKit({ enabled: false });
    assert.equal(g.enabled, false);
    assert.equal(g.toggle(), true);
    assert.equal(g.enabled, true);
    g.enabled = false;
    assert.equal(g.getStats().enabled, false);
    g.setEnabled(true);
    assert.equal(g.enabled, true);
  });

  it("landscape orientation swaps yaw/pitch axes; autoSwapAxes:false keeps them", () => {
    const land = makeGyroKit({ orientation: "landscape", sensitivity: 2, deadzoneDeg: 0 });
    assert.equal(land.g.yawAxis, "beta");
    assert.equal(land.g.pitchAxis, "gamma");
    land.g.handleOrientation({ alpha: 0, beta: 0, gamma: 0 }, 0);
    const evt = land.g.handleOrientation({ alpha: 0, beta: 5, gamma: 0 }, 16);
    assert.equal(evt.dx, 10);

    const fixed = makeGyroKit({ orientation: "landscape", autoSwapAxes: false, sensitivity: 2, deadzoneDeg: 0 });
    assert.equal(fixed.g.yawAxis, "gamma");
    assert.equal(fixed.g.pitchAxis, "beta");
  });

  it("requestPermission resolves true without the ctor hook, false when denied", async () => {
    const plain = new GyroAimControllerV10({ DeviceOrientationEvent: class {} });
    assert.equal(await plain.requestPermission(), true);

    const granted = new GyroAimControllerV10({
      DeviceOrientationEvent: { requestPermission: () => Promise.resolve("granted") },
    });
    assert.equal(await granted.requestPermission(), true);

    const denied = new GyroAimControllerV10({
      DeviceOrientationEvent: { requestPermission: () => Promise.resolve("denied") },
    });
    assert.equal(await denied.requestPermission(), false);

    const rejecting = new GyroAimControllerV10({
      DeviceOrientationEvent: { requestPermission: () => Promise.reject(new Error("nope")) },
    });
    assert.equal(await rejecting.requestPermission(), false);
  });

  it("attach() listens for deviceorientation and detach() removes it", () => {
    const { g, aims } = makeGyroKit({ sensitivity: 2, deadzoneDeg: 0 });
    const listeners = new Map<string, (ev: AnyObj) => void>();
    const target = {
      addEventListener(name: string, fn: (ev: AnyObj) => void) {
        listeners.set(name, fn);
      },
      removeEventListener(name: string) {
        listeners.delete(name);
      },
    };
    assert.equal(g.attach(target), true);
    const fire = listeners.get("deviceorientation")!;
    fire({ alpha: 0, beta: 10, gamma: 10 });
    fire({ alpha: 0, beta: 13, gamma: 12 });
    assert.equal(aims.length, 1);
    assert.equal(aims[0].dx, 4);
    assert.equal(aims[0].dy, 6);
    g.detach();
    assert.ok(!listeners.has("deviceorientation"));
    fire({ alpha: 0, beta: 20, gamma: 20 }); // stale handler ref: no listener, but direct call still works
    g.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* Bundle factory                                                      */
/* ------------------------------------------------------------------ */

describe("createV10MobileEngine", () => {
  it("builds all three pieces and start/stop drive the poll loop", () => {
    const pad = makePad();
    const timers = new Map<number, () => void>();
    const states: AnyObj[] = [];
    const engine = createV10MobileEngine({
      getGamepads: () => [pad],
      setIntervalFn: (fn: () => void) => {
        timers.set(1, fn);
        return 1;
      },
      clearIntervalFn: (id: number) => timers.delete(id),
      onGamepadState: (m: AnyObj) => states.push(m),
    });
    assert.ok(engine.gamepad instanceof GamepadBridgeV10);
    assert.ok(engine.touch instanceof MobileTouchGestureV10);
    assert.ok(engine.gyro instanceof GyroAimControllerV10);
    assert.equal(engine.start(), true);
    timers.get(1)!();
    assert.equal(states.length, 1);
    engine.stop();
    assert.equal(timers.size, 0);
    engine.destroy();
  });
});
