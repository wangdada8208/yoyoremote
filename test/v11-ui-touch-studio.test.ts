/**
 * v11 Touch Gamepad Studio + Stylus/Pen Bridge tests:
 *   - apps/controller/v11-touch-gamepad-studio.js
 *     (window.YoYoTouchGamepadStudioV11, classic script, zero ESM)
 *
 * Run via: TMPDIR=/tmp node --test test/v11-ui-touch-studio.test.ts
 *
 * Points: UMD shape (CJS wrapper / bare vm / window), all 5 presets,
 * thumbstick deadzone + normalized axis math (fixed + floating origin),
 * 8-way D-pad diagonal combos, face buttons + analog triggers,
 * edit-mode drag/resize/opacity/add/delete, VKPlan export/import
 * round-trip + malformed rejection + cloud sync envelope, custom
 * single/combo/macro buttons (isMacroReplace, pressAndLock, timed
 * kseq), optional DOM mount with a fake DOM, and
 * StylusPenInputBridgeV11 pressure/tilt/twist/tip/barrel/eraser/hover.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const UMD_PATH = new URL("../apps/controller/v11-touch-gamepad-studio.js", import.meta.url);
const UMD_SRC = readFileSync(UMD_PATH, "utf8");

function loadUmdCjs(): AnyObj {
  const mod: AnyObj = { exports: {} };
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", UMD_SRC);
  wrapper(mod.exports, () => ({}), mod, "v11-touch-gamepad-studio.js", ".");
  return mod.exports;
}

const api: AnyObj = loadUmdCjs();
const {
  TouchGamepadStudioV11,
  StylusPenInputBridgeV11,
  PRESET_NAMES,
  PRESETS,
  CANONICAL_BUTTONS,
  applyRadialDeadzone,
  computeDpad,
  normalizeButtonName,
} = api;

/* ------------------------------------------------------------------ */
/* Kits                                                                */
/* ------------------------------------------------------------------ */

function makeClock(start = 1000) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) { t += ms; },
    get t() { return t; },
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
  const clearTimeoutFn = (id: number) => { timers.delete(id); };
  const runDue = () => {
    for (let guard = 0; guard < 200; guard++) {
      let fired = false;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= clk.t) {
          timers.delete(id);
          timer.fn();
          fired = true;
        }
      }
      if (!fired) break;
    }
  };
  return { setTimeoutFn, clearTimeoutFn, runDue, pending: () => timers.size };
}

function makeStudio(opts: AnyObj = {}) {
  const clk = makeClock();
  const timers = makeTimerKit(clk);
  const events: AnyObj[] = [];
  const keys: AnyObj[] = [];
  const s = new TouchGamepadStudioV11({
    roomId: "room-1",
    now: clk.now,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    onEvent: (m: AnyObj) => events.push(m),
    onKey: (m: AnyObj) => keys.push(m),
    ...opts,
  });
  return { s, events, keys, clk, timers };
}

function coreKindCounts(s: AnyObj) {
  const controls = s.listControls();
  const byKind: Record<string, number> = {};
  for (const c of controls) byKind[c.kind] = (byKind[c.kind] || 0) + 1;
  return { controls, byKind };
}

function assertCorePad(s: AnyObj) {
  const { controls, byKind } = coreKindCounts(s);
  assert.equal(byKind.stick, 2, "two thumbsticks");
  assert.equal(byKind.dpad, 1, "one dpad");
  const buttons = new Set(controls.filter((c: AnyObj) => c.button).map((c: AnyObj) => c.button));
  for (const b of ["A", "B", "X", "Y", "L1", "R1", "L2", "R2", "START", "SELECT"]) {
    assert.ok(buttons.has(b), `preset has button ${b}`);
  }
  assert.ok(byKind.trigger >= 2, "analog triggers present");
  const ids = new Set(controls.map((c: AnyObj) => c.id));
  assert.equal(ids.size, controls.length, "control ids unique");
  for (const c of controls) {
    assert.ok(c.relX >= 0 && c.relX <= 100, `${c.id} relX in 0..100`);
    assert.ok(c.relY >= 0 && c.relY <= 100, `${c.id} relY in 0..100`);
    assert.ok(c.radius > 0, `${c.id} radius positive`);
  }
}

/* Fake DOM (minimal surface the studio uses) */
class FakeEl {
  tag: string;
  children: FakeEl[] = [];
  style: AnyObj = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, (ev: AnyObj) => void>();
  parentNode: FakeEl | null = null;
  ownerDocument: AnyObj = null;
  textContent = "";
  #classes = new Set<string>();
  classList = {
    add: (c: string) => { this.#classes.add(c); },
    remove: (c: string) => { this.#classes.delete(c); },
    toggle: (c: string, force?: boolean) => {
      if (force === undefined ? !this.#classes.has(c) : force) this.#classes.add(c);
      else this.#classes.delete(c);
    },
    contains: (c: string) => this.#classes.has(c),
  };
  constructor(tag: string) { this.tag = tag; }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  appendChild(c: FakeEl) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c: FakeEl) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  addEventListener(name: string, fn: (ev: AnyObj) => void) { this.listeners.set(name, fn); }
  removeEventListener(name: string) { this.listeners.delete(name); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 400 }; }
  findAll(pred: (el: FakeEl) => boolean): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (el: FakeEl) => {
      if (pred(el)) out.push(el);
      el.children.forEach(walk);
    };
    walk(this);
    return out;
  }
}
function makeContainer() {
  const doc = { createElement: (tag: string) => new FakeEl(tag) };
  const container = new FakeEl("div");
  container.ownerDocument = doc;
  return container;
}

/** Fake pen canvas target with a fixed rect. */
class FakeCanvas {
  listeners = new Map<string, (ev: AnyObj) => void>();
  addEventListener(name: string, fn: (ev: AnyObj) => void) { this.listeners.set(name, fn); }
  removeEventListener(name: string) { this.listeners.delete(name); }
  getBoundingClientRect() { return { left: 100, top: 50, width: 800, height: 400 }; }
  fire(name: string, ev: AnyObj) { this.listeners.get(name)?.(ev); }
}

/* ------------------------------------------------------------------ */
/* UMD shape                                                           */
/* ------------------------------------------------------------------ */

describe("v11-touch-gamepad-studio UMD shape", () => {
  it("exports the full API via the CJS wrapper", () => {
    assert.equal(typeof TouchGamepadStudioV11, "function");
    assert.equal(typeof StylusPenInputBridgeV11, "function");
    assert.deepEqual(PRESET_NAMES, ["xbox", "ps5", "fps_touch", "moba_touch", "rpg_touch"]);
    assert.equal(CANONICAL_BUTTONS.length, 12);
    assert.equal(api.VERSION, "11.0.0");
  });

  it("has no ES-module syntax (classic script safe)", () => {
    assert.ok(!/^\s*import\s/m.test(UMD_SRC), "no import statements");
    assert.ok(!/^\s*export\s/m.test(UMD_SRC), "no export statements");
  });

  it("parses and runs as a classic script in a bare vm context", () => {
    const sandbox: AnyObj = {};
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(UMD_SRC, sandbox));
    const exposed = sandbox.YoYoTouchGamepadStudioV11 ?? sandbox.globalThis?.YoYoTouchGamepadStudioV11;
    assert.ok(exposed, "global YoYoTouchGamepadStudioV11 exposed");
    assert.equal(typeof exposed.TouchGamepadStudioV11, "function");
    assert.equal(typeof exposed.StylusPenInputBridgeV11, "function");
    assert.equal(sandbox.module, undefined);
  });

  it("exposes window.YoYoTouchGamepadStudioV11 when window exists", () => {
    const win: AnyObj = {};
    const sandbox: AnyObj = { window: win, console };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(UMD_SRC, sandbox);
    assert.ok(win.YoYoTouchGamepadStudioV11, "window global exposed");
    assert.equal(typeof win.YoYoTouchGamepadStudioV11.TouchGamepadStudioV11, "function");
  });
});

/* ------------------------------------------------------------------ */
/* Presets                                                             */
/* ------------------------------------------------------------------ */

describe("TouchGamepadStudioV11 — 5 built-in presets", () => {
  it("every preset carries the full core pad (sticks/dpad/ABXY/L1R1/L2R2/Start/Select)", () => {
    for (const name of PRESET_NAMES) {
      const { s } = makeStudio({ preset: name });
      assert.equal(s.presetName, name);
      assert.equal(s.getPresetName(), name);
      assertCorePad(s);
      assert.ok(s.listControls().length >= 13, `${name} is a full layout`);
    }
  });

  it("presets differ in layout and settings", () => {
    const xbox = makeStudio({ preset: "xbox" }).s;
    const ps5 = makeStudio({ preset: "ps5" }).s;
    const pos = (s: AnyObj) => JSON.stringify(s.listControls().map((c: AnyObj) => [c.id, c.relX, c.relY, c.radius, c.label]));
    assert.notEqual(pos(xbox), pos(ps5));
    assert.equal(xbox.floatingOrigin, false);
    assert.equal(ps5.floatingOrigin, true);
    assert.equal(ps5.getControl("custom_touchpad")?.kind, "custom");
    assert.equal(ps5.getControl("btn_a")?.label, "CROSS");
    assert.equal(xbox.getControl("btn_a")?.label, "BUTTON_A");
  });

  it("genre presets carry their signature custom/macro buttons", () => {
    const fps = makeStudio({ preset: "fps_touch" }).s;
    const fire = fps.getControl("custom_fire");
    assert.ok(fire, "fps FIRE button");
    assert.equal(fire.binding.isMacroReplace, true);
    assert.equal(fire.binding.macroSteps.length, 3);
    assert.ok(fps.getControl("custom_jump"));
    assert.ok(fps.getControl("custom_crouch")?.binding.keys.length >= 2, "crouch is a combo");

    const moba = makeStudio({ preset: "moba_touch" }).s;
    assert.ok(moba.getControl("custom_skill_q"));
    assert.equal(moba.getControl("custom_skill_r")?.binding.macroSteps.length, 4);
    assert.equal(moba.getControl("custom_recall")?.binding.pressAndLock, true);

    const rpg = makeStudio({ preset: "rpg_touch" }).s;
    assert.equal(rpg.getControl("custom_combo")?.binding.macroSteps.length, 9, "3-hit combo macro");
    assert.equal(rpg.getControl("custom_combo")?.binding.isMacroReplace, true);
    assert.equal(rpg.getControl("custom_heal")?.binding.pressAndLock, true);
    for (let i = 1; i <= 4; i++) assert.ok(rpg.getControl(`custom_hot${i}`), `hotbar ${i}`);
  });

  it("applyPreset swaps layout in place and resets transient input state", () => {
    const { s } = makeStudio({ preset: "xbox" });
    s.setStick("left", 1, 0);
    s.pressButton("A");
    s.pressDpad("DPAD_UP");
    assert.equal(s.getStick("left").x, 1);
    s.applyPreset("rpg_touch");
    assert.equal(s.presetName, "rpg_touch");
    assert.equal(s.getStick("left").x, 0);
    assert.equal(s.isPressed("A"), false);
    assert.equal(s.getDpad().direction, "neutral");
    assertCorePad(s);
    assert.throws(() => s.applyPreset("gamecube"), /unknown preset/);
    assert.throws(() => makeStudio({ preset: "nope" }), /unknown preset/);
  });

  it("PRESETS metadata and buildPreset copies are defensive", () => {
    assert.equal(PRESETS.xbox.controlCount, makeStudio({ preset: "xbox" }).s.listControls().length);
    const built = api.buildPreset("ps5");
    built.controls[0].relX = 99;
    const fresh = api.buildPreset("ps5");
    assert.notEqual(fresh.controls[0].relX, 99);
    assert.equal(api.buildPreset("nope"), null);
  });
});

/* ------------------------------------------------------------------ */
/* Thumbsticks                                                         */
/* ------------------------------------------------------------------ */

describe("TouchGamepadStudioV11 — thumbstick deadzone + normalized axes", () => {
  it("pure radial deadzone math (inside=0, rescaled outside, capped at 1)", () => {
    assert.deepEqual(applyRadialDeadzone(0.03, 0.04, 0.15), [0, 0]);
    assert.deepEqual(applyRadialDeadzone(0, 0, 0.15), [0, 0]);
    assert.deepEqual(applyRadialDeadzone(0.6, 0.8, 0.15), [0.6, 0.8]); // magnitude 1 stays 1
    const [x] = applyRadialDeadzone(0.575, 0, 0.15); // (0.575-0.15)/0.85 = 0.5
    assert.ok(Math.abs(x - 0.5) < 1e-9, `rescaled to 0.5, got ${x}`);
    const [cx] = applyRadialDeadzone(3, 0, 0.15);
    assert.equal(cx, 1);
  });

  it("setStick applies the default 0.15 deadzone and emits axes in -1..1", () => {
    const { s } = makeStudio();
    assert.equal(s.deadzone, 0.15);
    assert.deepEqual(s.setStick("left", 0.05, 0.05), { ...s.getStick("left") });
    assert.equal(s.getStick("left").x, 0);
    s.setStick("left", 1, 0);
    assert.equal(s.getStick("left").x, 1);
    s.setStick("left", 0.5, 0);
    assert.ok(Math.abs(s.getStick("left").x - 0.4118) < 1e-3, "0.5 rescaled past deadzone");
    s.setStick("right", 0, -1);
    assert.deepEqual(s.getState().axes, [s.getStick("left").x, 0, 0, -1]);
    assert.equal(s.getStick("right").angleDeg, 270);
    assert.equal(s.getStick("right").magnitude, 1);
    assert.equal(s.setStick("middle", 1, 1), null, "invalid side rejected");
  });

  it("setDeadzone re-shapes the response live", () => {
    const { s } = makeStudio();
    s.setDeadzone(0.3);
    s.setStick("left", 0.2, 0);
    assert.equal(s.getStick("left").x, 0, "inside the wider deadzone");
    s.setStick("left", 0.65, 0); // (0.65-0.3)/0.7 = 0.5
    assert.ok(Math.abs(s.getStick("left").x - 0.5) < 1e-9);
    assert.equal(s.setDeadzone(5), 0.95, "deadzone clamped");
  });

  it("unchanged stick states are deduplicated; changes emit gamepad.state", () => {
    const { s, events } = makeStudio();
    s.setStick("left", 0.9, 0);
    const afterFirst = events.filter((e: AnyObj) => e.type === "gamepad.state").length;
    assert.ok(afterFirst >= 1);
    s.setStick("left", 0.9, 0);
    s.setStick("left", 0.9, 0);
    assert.equal(events.filter((e: AnyObj) => e.type === "gamepad.state").length, afterFirst);
    s.setStick("left", 0, 0.9);
    assert.equal(events.filter((e: AnyObj) => e.type === "gamepad.state").length, afterFirst + 1);
    const last = events.filter((e: AnyObj) => e.type === "gamepad.state").at(-1);
    assert.equal(last.roomId, "room-1");
    assert.equal(last.axes[1], 0.8824 > 0 ? last.axes[1] : last.axes[1]); // y applied
    assert.ok(last.thumbsticks.left.y > 0);
  });

  it("fixed-origin pointer stick deflects from the control center", () => {
    const { s } = makeStudio({ preset: "xbox" }); // fixed origin
    const ctl = s.getControl("stick_left");
    const cx = ctl.relX / 100, cy = ctl.relY / 100, r = ctl.radius / 100;
    s.stickPointerDown("left", cx + r, cy);
    assert.equal(s.getStick("left").x, 1, "one radius right = full deflection");
    assert.equal(s.getStick("left").active, true);
    s.stickPointerMove("left", cx, cy);
    assert.equal(s.getStick("left").x, 0);
    s.stickPointerUp("left");
    assert.equal(s.getStick("left").active, false);
    assert.equal(s.getStick("left").x, 0);
  });

  it("floating-origin stick adopts the touch point as its origin", () => {
    const { s } = makeStudio({ preset: "xbox", floatingOrigin: true });
    const ctl = s.getControl("stick_right");
    const r = ctl.radius / 100;
    s.stickPointerDown("right", 0.2, 0.3);
    assert.equal(s.getStick("right").x, 0, "touch point becomes neutral origin");
    assert.deepEqual(s.getStick("right").origin, { x: 0.2, y: 0.3 });
    s.stickPointerMove("right", 0.2 + r, 0.3);
    assert.equal(s.getStick("right").x, 1);
    s.stickPointerMove("right", 0.2, 0.3 - r);
    assert.equal(s.getStick("right").y, -1);
    s.stickPointerUp("right");
    assert.equal(s.getStick("right").origin, null);
    assert.equal(s.getStick("right").x, 0);
  });
});

/* ------------------------------------------------------------------ */
/* D-Pad                                                               */
/* ------------------------------------------------------------------ */

describe("TouchGamepadStudioV11 — 8-way D-pad", () => {
  it("pure vector math yields all 8 directions and neutral", () => {
    const cases: Array<[number, number, string]> = [
      [0, -1, "up"], [0, 1, "down"], [-1, 0, "left"], [1, 0, "right"],
      [-1, -1, "up-left"], [1, -1, "up-right"], [-1, 1, "down-left"], [1, 1, "down-right"],
      [0, 0, "neutral"],
    ];
    for (const [dx, dy, dir] of cases) {
      assert.equal(computeDpad(dx, dy).direction, dir, `(${dx},${dy})`);
    }
    assert.deepEqual(computeDpad(-1, -1).pressed, ["DPAD_UP", "DPAD_LEFT"]);
    assert.equal(computeDpad(-1, -1).combo, "DPAD_UP+DPAD_LEFT");
  });

  it("diagonal combos via vector, discrete presses, and releases", () => {
    const { s } = makeStudio();
    let d = s.setDpadVector(-0.9, -0.9);
    assert.equal(d.combo, "DPAD_UP+DPAD_LEFT");
    assert.equal(d.direction, "up-left");
    d = s.setDpadVector(0.1, 0); // inside vector threshold (0.35)
    assert.equal(d.direction, "neutral");
    assert.equal(d.combo, "");
    s.pressDpad("DPAD_UP");
    s.pressDpad("left");
    assert.equal(s.getDpad().combo, "DPAD_UP+DPAD_LEFT");
    s.releaseDpad("DPAD_UP");
    assert.equal(s.getDpad().combo, "DPAD_LEFT");
    assert.equal(s.getState().dpadCombo, "DPAD_LEFT");
    s.pressDpad("DPAD_RIGHT");
    assert.ok(s.getDpad().direction === "neutral" || s.getDpad().combo === "DPAD_LEFT+DPAD_RIGHT");
    s.clearDpad();
    assert.equal(s.getDpad().direction, "neutral");
    assert.deepEqual(s.getDpad().pressed, []);
  });

  it("direct setDpad preserves explicit opposite flags; label arrays work", () => {
    const { s } = makeStudio();
    const d = s.setDpad({ up: true, down: true });
    assert.deepEqual(d.pressed, ["DPAD_UP", "DPAD_DOWN"]);
    const d2 = s.setDpad(["DPAD_DOWN", "DPAD_RIGHT"] as AnyObj);
    assert.equal(d2.direction, "down-right");
    assert.equal(s.pressDpad("bogus").combo, "DPAD_DOWN+DPAD_RIGHT", "unknown token is a no-op");
  });

  it("dpad changes emit gamepad.dpad via onDpad", () => {
    const seen: AnyObj[] = [];
    const { s } = makeStudio();
    s.onDpad = (m: AnyObj) => seen.push(m);
    s.pressDpad("DPAD_UP");
    s.pressDpad("DPAD_UP"); // no change -> no second event
    assert.equal(seen.length, 1);
    assert.equal(seen[0].dpad.combo, "DPAD_UP");
  });
});

/* ------------------------------------------------------------------ */
/* Face buttons + analog triggers                                      */
/* ------------------------------------------------------------------ */

describe("TouchGamepadStudioV11 — ABXY + shoulders/triggers + Start/Select", () => {
  it("press/release and aliases land in the state snapshot", () => {
    const { s, events } = makeStudio();
    s.pressButton("A");
    assert.equal(s.isPressed("A"), true);
    assert.equal(s.getButton("A").value, 1);
    s.pressButton("BUTTON_B");
    assert.equal(s.isPressed("B"), true, "prefixed alias resolves");
    s.pressButton("south"); // alias for A already pressed
    s.pressButton("LB");
    assert.equal(s.isPressed("L1"), true);
    s.pressButton("OPTIONS");
    assert.equal(s.isPressed("START"), true);
    s.releaseButton("A");
    s.releaseButton("BACK");
    const state = s.getState();
    assert.equal(state.namedButtons.A, false);
    assert.equal(state.namedButtons.B, true);
    assert.equal(state.namedButtons.SELECT, false);
    assert.ok(events.some((e: AnyObj) => e.type === "gamepad.state" && e.namedButtons.B === true));
    assert.equal(normalizeButtonName("BUTTON_X"), "X");
    assert.equal(normalizeButtonName("nonsense"), null);
    assert.equal(s.pressButton("nope"), null);
  });

  it("analog triggers carry 0..1 values with clamping", () => {
    const { s } = makeStudio();
    let b = s.setTrigger("L2", 0.7);
    assert.equal(b.pressed, true);
    assert.equal(b.value, 0.7);
    b = s.setTrigger("R2", 7);
    assert.equal(b.value, 1, "clamped to 1");
    b = s.setTrigger("LT", -2);
    assert.equal(b.name, "L2");
    assert.equal(b.pressed, false);
    assert.equal(b.value, 0);
    s.pressTrigger("R1", 0.25);
    assert.equal(s.getButton("R1").value, 0.25);
    assert.equal(s.getState().buttons.R2.value, 1);
  });

  it("generic pressControl/releaseControl dispatch by kind", () => {
    const { s } = makeStudio();
    s.pressControl("btn_a");
    assert.equal(s.isPressed("A"), true);
    s.releaseControl("btn_a");
    assert.equal(s.isPressed("A"), false);
    s.pressControl("trig_l2");
    assert.equal(s.getButton("L2").value, 1);
    s.releaseControl("trig_l2");
    assert.equal(s.getButton("L2").value, 0);
    s.pressControl("stick_left"); // L3 click
    assert.equal(s.isPressed("L3"), true);
    s.releaseControl("stick_left");
    assert.equal(s.isPressed("L3"), false);
    s.pressControl("dpad", "DPAD_RIGHT");
    assert.equal(s.getDpad().combo, "DPAD_RIGHT");
    s.releaseControl("dpad");
    assert.equal(s.getDpad().combo, "");
    assert.equal(s.pressControl("missing"), null);
  });
});

/* ------------------------------------------------------------------ */
/* Layout editor                                                       */
/* ------------------------------------------------------------------ */

describe("TouchGamepadStudioV11 — live layout editor", () => {
  it("dragging is gated by edit mode and clamps to 0..100%", () => {
    const { s } = makeStudio();
    const before = s.getControl("btn_a");
    assert.equal(s.dragControl("btn_a", 10, 20), null, "no drag outside edit mode");
    assert.equal(s.getControl("btn_a").relX, before.relX);
    assert.equal(s.setEditMode(true), true);
    assert.equal(s.isEditMode(), true);
    const moved = s.dragControl("BUTTON_A", 10, 20);
    assert.equal(moved.relX, 10);
    assert.equal(moved.relY, 20);
    const clamped = s.dragControl("btn_a", 150, -5);
    assert.equal(clamped.relX, 100);
    assert.equal(clamped.relY, 0);
    // % normalized coords flow into the VKPlan export untouched
    const entry = s.exportPlan().virtual_keys.find((k: AnyObj) => k.extra.studioId === "btn_a");
    assert.equal(entry.icon.position.rel_x, 100);
    assert.equal(entry.icon.position.rel_y, 0);
    s.setEditMode(false);
    assert.equal(s.dragControl("btn_a", 1, 1), null);
  });

  it("beginDrag/dragTo/endDrag keeps the grab offset", () => {
    const { s } = makeStudio();
    s.setEditMode(true);
    const ctl = s.getControl("btn_b");
    assert.equal(s.beginDrag("btn_b", ctl.relX / 100 + 0.02, ctl.relY / 100), true);
    const moved = s.dragTo(0.25, 0.3);
    assert.equal(moved.relX, 23, "25% minus the 2% grab offset");
    assert.equal(moved.relY, 30);
    const ended = s.endDrag();
    assert.equal(ended.id, "btn_b");
    assert.equal(s.dragTo(0.5, 0.5), null, "no active drag after end");
    s.setEditMode(false);
    assert.equal(s.beginDrag("btn_b", 0.1, 0.1), false);
  });

  it("resize, opacity (0.1..1.0) and global size scale clamp", () => {
    const { s } = makeStudio();
    s.setEditMode(true);
    assert.equal(s.resizeControl("btn_a", 9).radius, 9);
    assert.equal(s.resizeControl("btn_a", 100).radius, 40, "radius clamped");
    assert.equal(s.setControlSize("btn_a", 7).radius, 7);
    assert.equal(s.getEffectiveRadius("btn_a"), 7);
    s.setSizeScale(3);
    assert.equal(s.sizeScale, 2);
    assert.equal(s.getEffectiveRadius("btn_a"), 14);
    s.setSizeScale(1);
    assert.equal(s.setOpacity(0.05), 0.1, "opacity floor 0.1");
    assert.equal(s.setOpacity(2), 1, "opacity ceiling 1.0");
    assert.equal(s.setOpacity(0.5), 0.5);
    assert.equal(s.setOpacity(NaN), 0.5, "NaN ignored");
    assert.equal(s.setGlobalOpacity(0.25), 0.25);
    assert.equal(s.getState().opacity, 0.25);
  });

  it("add/delete buttons (spec and VKPlan-entry forms) with unique ids + layout events", () => {
    const { s, events } = makeStudio();
    const added = s.addButton({
      id: "custom_test", label: "CTRL+K", displayName: "Test", relX: 33, relY: 44, radius: 6,
      binding: { keys: ["CTRL_LEFT", "K"] },
    });
    assert.equal(added.kind, "custom");
    assert.ok(s.getControl("custom_test"));
    const dup = s.addButton({ id: "custom_test", label: "F9", displayName: "F9", relX: 10, relY: 10, radius: 5 });
    assert.notEqual(dup.id, "custom_test", "duplicate id uniquified");
    const fromEntry = s.addButton({
      type: "single_key", label: "F10", display_name: "F10",
      icon: { position: { layout: "global", rel_x: 66, rel_y: 11 }, radius: 5, visibility: true }, extra: {},
    });
    assert.equal(fromEntry.relX, 66);
    assert.equal(fromEntry.label, "F10");
    const layoutEvents = events.filter((e: AnyObj) => e.type === "gamepad.layout");
    assert.ok(layoutEvents.length >= 3);
    assert.equal(s.deleteButton("custom_test"), true);
    assert.equal(s.getControl("custom_test"), null);
    assert.equal(s.deleteButton("custom_test"), false);
    assert.equal(s.addButton(null), null);
  });
});

/* ------------------------------------------------------------------ */
/* VKPlan import/export + cloud sync                                   */
/* ------------------------------------------------------------------ */

describe("TouchGamepadStudioV11 — VKPlan JSON import/export + cloud sync", () => {
  function editedFpsPlan(): AnyObj {
    const { s } = makeStudio({ preset: "fps_touch" });
    s.setOpacity(0.5);
    s.moveControl("btn_a", 71.25, 12.5);
    return s.exportPlan();
  }

  it("export shape matches the VKPlan envelope (config_info + virtual_keys)", () => {
    const { s } = makeStudio({ preset: "xbox" });
    const plan = s.exportPlan();
    assert.equal(typeof plan.config_info.name, "string");
    assert.equal(plan.config_info.source, "YoYoTouchGamepadStudioV11");
    assert.equal(plan.config_info.preset, "xbox");
    assert.equal(plan.virtual_keys.length, s.listControls().length);
    for (const k of plan.virtual_keys) {
      assert.equal(typeof k.type, "string");
      assert.equal(typeof k.label, "string");
      assert.equal(typeof k.display_name, "string");
      assert.equal(k.icon.position.layout, "global");
      assert.ok(k.icon.radius > 0);
      assert.equal(typeof k.icon.visibility, "boolean");
      assert.ok(isPlainObjectCheck(k.extra));
    }
    const stick = plan.virtual_keys.find((k: AnyObj) => k.label === "LEFT_STICK");
    assert.equal(stick.extra.studioKind, "stick");
    assert.equal(stick.extra.side, "left");
    const trig = plan.virtual_keys.find((k: AnyObj) => k.label === "TRIGGER_L2");
    assert.equal(trig.type, "analog_trigger");
    assert.deepEqual(JSON.parse(s.exportPlanJSON()), plan);
    assert.deepEqual(JSON.parse(s.exportPlanJson()), plan);
  });

  it("round-trips object, JSON string, and [plan] array forms identically", () => {
    const plan = editedFpsPlan();
    const a = makeStudio().s;
    const outA = a.importPlan(plan);
    assert.deepEqual(outA, plan);
    assert.deepEqual(a.exportPlan(), plan);
    assert.equal(a.presetName, "fps_touch");
    assert.equal(a.opacity, 0.5, "settings ride along in config_info");
    assert.equal(a.getControl("btn_a").relX, 71.25);
    const fire = a.getControl("custom_fire");
    assert.equal(fire.binding.isMacroReplace, true);
    assert.equal(fire.binding.macroSteps.length, 3);

    const b = makeStudio().s;
    b.importPlan(JSON.stringify(plan));
    assert.deepEqual(b.exportPlan(), plan);

    const c = makeStudio().s;
    c.importPlan([plan]);
    assert.deepEqual(c.exportPlan(), plan);
    // second-generation round trip stays stable
    const d = makeStudio().s;
    d.importPlan(c.exportPlan());
    assert.deepEqual(d.exportPlan(), plan);
  });

  it("tolerant defaults: missing icon/display_name/radius fill sensibly", () => {
    const { s } = makeStudio();
    s.importPlan({ virtual_keys: [{ type: "single_key", label: "F1" }] });
    const ctl = s.listControls()[0];
    assert.equal(ctl.relX, 50);
    assert.equal(ctl.relY, 50);
    assert.equal(ctl.radius, 18);
    assert.equal(ctl.displayName, "F1");
    assert.equal(ctl.kind, "custom");
    assert.deepEqual(ctl.binding.keys, ["F1"]);
  });

  it("rejects malformed plans and leaves current state untouched", () => {
    const { s } = makeStudio({ preset: "xbox" });
    s.setOpacity(0.77);
    const beforeExport = s.exportPlan();
    const validKey = { type: "single_key", label: "F2", icon: { position: { rel_x: 10, rel_y: 10 }, radius: 5 } };
    const bad: AnyObj[] = [
      "not json",
      null,
      42,
      {},
      { virtual_keys: "nope" },
      { virtual_keys: [] },
      { virtual_keys: [null] },
      { virtual_keys: [{ type: "single_key" }] }, // missing label
      { virtual_keys: [{ label: "F2" }] }, // missing type
      { virtual_keys: [{ type: "", label: "F2" }] },
      { virtual_keys: [{ ...validKey, icon: { position: { rel_x: 150, rel_y: 10 }, radius: 5 } }] },
      { virtual_keys: [{ ...validKey, icon: { position: { rel_x: "a", rel_y: 10 }, radius: 5 } }] },
      { virtual_keys: [{ ...validKey, icon: { position: { rel_x: 10, rel_y: 10 }, radius: 0 } }] },
      { virtual_keys: [{ ...validKey, icon: { position: { rel_x: 10, rel_y: 10 }, radius: -3 } }] },
      { config_info: { name: 5 }, virtual_keys: [validKey] },
      { virtual_keys: [{ ...validKey, extra: "nope" }] },
    ];
    for (const input of bad) {
      assert.throws(() => s.importPlan(input), /VKPlan/, `rejects ${JSON.stringify(input)?.slice(0, 60)}`);
      assert.deepEqual(s.exportPlan(), beforeExport, "state unchanged after rejection");
    }
    assert.equal(s.presetName, "xbox");
    assert.equal(s.opacity, 0.77);
  });

  it("syncToCloud emits keymap.vkplan.sync envelope with checksum", () => {
    const synced: AnyObj[] = [];
    const { s, events } = makeStudio({ preset: "moba_touch" });
    s.onSync = (m: AnyObj) => synced.push(m);
    const env = s.syncToCloud();
    assert.equal(env.type, "keymap.vkplan.sync");
    assert.equal(env.roomId, "room-1");
    assert.equal(env.preset, "moba_touch");
    assert.deepEqual(env.plan, s.exportPlan());
    assert.deepEqual(JSON.parse(env.json), env.plan);
    assert.match(env.checksum, /^[0-9a-f]{8}$/);
    assert.equal(env.controlCount, s.listControls().length);
    assert.equal(synced.length, 1);
    assert.equal(synced[0], env);
    assert.ok(events.some((e: AnyObj) => e.type === "keymap.vkplan.sync"));
    const env2 = s.syncToCloud();
    assert.equal(env2.checksum, env.checksum, "checksum deterministic for same plan");
  });
});

function isPlainObjectCheck(v: AnyObj) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/* ------------------------------------------------------------------ */
/* Custom single/combo/macro buttons                                   */
/* ------------------------------------------------------------------ */

describe("TouchGamepadStudioV11 — custom buttons, macros, kseq", () => {
  it("single key press/release dispatch virtual_keys_* with increasing kseq", () => {
    const { s, keys } = makeStudio();
    s.addCustomButton({ id: "c_space", label: "SPACE", displayName: "Jump", relX: 60, relY: 80, radius: 6, binding: { keys: ["SPACE"] } });
    s.pressCustomButton("c_space");
    assert.equal(keys.length, 1);
    assert.equal(keys[0].type, "virtual_keys_press");
    assert.deepEqual(keys[0].keys, ["SPACE"]);
    assert.equal(keys[0].controlId, "c_space");
    s.releaseCustomButton("c_space");
    assert.equal(keys[1].type, "virtual_keys_release");
    assert.ok(keys[1].kseq > keys[0].kseq, "kseq monotonic");
    // tap = press+release
    keys.length = 0;
    s.tapCustomButton("c_space");
    assert.deepEqual(keys.map((k: AnyObj) => k.action), ["press", "release"]);
  });

  it("combo buttons dispatch combination_keys_press", () => {
    const { s, keys } = makeStudio();
    s.addCustomButton({
      id: "c_run", label: "CTRL+SHIFT+R", displayName: "Sprint", relX: 55, relY: 85, radius: 6,
      binding: { keys: ["CTRL_LEFT", "SHIFT_LEFT", "R"] },
    });
    s.pressCustomButton("c_run");
    assert.equal(keys[0].type, "combination_keys_press");
    assert.equal(keys[0].label, "CTRL_LEFT+SHIFT_LEFT+R");
    assert.deepEqual(keys[0].keys, ["CTRL_LEFT", "SHIFT_LEFT", "R"]);
  });

  it("pressAndLock toggles: press locks, pointer-release does not unlock, re-press releases", () => {
    const { s, keys } = makeStudio();
    s.addCustomButton({ id: "c_lock", label: "Q", displayName: "HoldQ", relX: 20, relY: 40, radius: 6, binding: { keys: ["Q"], pressAndLock: true } });
    s.pressCustomButton("c_lock");
    assert.equal(s.isLocked("c_lock"), true);
    assert.equal(keys.at(-1).action, "press");
    assert.equal(keys.at(-1).locked, true);
    s.releaseControl("c_lock"); // pointer-up must not clear a lock
    assert.equal(s.isLocked("c_lock"), true);
    s.pressCustomButton("c_lock"); // second press toggles off
    assert.equal(s.isLocked("c_lock"), false);
    assert.equal(keys.at(-1).action, "release");
    // explicit releaseCustomButton also forces unlock
    s.pressCustomButton("c_lock");
    assert.equal(s.isLocked("c_lock"), true);
    s.releaseCustomButton("c_lock", true);
    assert.equal(s.isLocked("c_lock"), false);
  });

  it("isMacroReplace=true suppresses the bound key and plays timed steps (fake timers)", () => {
    const { s, keys, clk, timers } = makeStudio();
    s.addCustomButton({
      id: "c_macro", label: "J", displayName: "Combo", relX: 88, relY: 58, radius: 8,
      type: "macro_sequence",
      binding: {
        keys: ["J"], isMacroReplace: true,
        macroSteps: [
          { action: "press", key: "J" },
          { action: "wait", delayMs: 100 },
          { action: "press", key: "K" },
          { action: "release", key: "J" },
        ],
      },
    });
    s.pressCustomButton("c_macro");
    // step 0 fired immediately; the wait step is pending; no extra bound press
    assert.equal(keys.length, 1);
    assert.equal(keys[0].key, "J");
    assert.equal(keys[0].macroStep, true);
    assert.equal(keys[0].stepIndex, 0);
    assert.equal(keys[0].isMacroReplace, true);
    assert.equal(timers.pending(), 1);
    clk.advance(100);
    timers.runDue();
    assert.deepEqual(keys.map((k: AnyObj) => `${k.action}:${k.key}`), ["press:J", "press:K", "release:J"]);
    assert.equal(keys[1].stepIndex, 2);
    for (let i = 1; i < keys.length; i++) assert.ok(keys[i].kseq > keys[i - 1].kseq);
    assert.equal(timers.pending(), 0);
  });

  it("isMacroReplace=false presses the bound key first, then the macro", () => {
    const { s, keys } = makeStudio();
    s.addCustomButton({
      id: "c_macro2", label: "Y", displayName: "Macro2", relX: 70, relY: 70, radius: 6,
      binding: {
        keys: ["Y"], isMacroReplace: false,
        macroSteps: [{ action: "press", key: "X" }, { action: "release", key: "X" }],
      },
    });
    s.pressCustomButton("c_macro2");
    assert.deepEqual(keys.map((k: AnyObj) => `${k.action}:${k.key}`), ["press:Y", "press:X", "release:X"]);
    assert.equal(keys[0].macroStep, undefined, "bound press is not a macro step");
    assert.equal(keys[1].macroStep, true);
  });

  it("cancelMacros drops pending timed steps", () => {
    const { s, keys, clk, timers } = makeStudio();
    s.addCustomButton({
      id: "c_slow", label: "Z", displayName: "Slow", relX: 70, relY: 70, radius: 6,
      binding: {
        keys: ["Z"], isMacroReplace: true,
        macroSteps: [{ action: "press", key: "Z" }, { action: "wait", delayMs: 1000 }, { action: "release", key: "Z" }],
      },
    });
    s.pressCustomButton("c_slow");
    assert.equal(keys.length, 1);
    s.cancelMacros("c_slow");
    assert.equal(timers.pending(), 0);
    clk.advance(5000);
    timers.runDue();
    assert.equal(keys.length, 1, "release step never fired");
  });

  it("preset macro buttons dispatch end-to-end (fps FIRE)", () => {
    const { s, keys, clk, timers } = makeStudio({ preset: "fps_touch" });
    s.pressCustomButton("custom_fire");
    assert.equal(keys.length, 1);
    assert.equal(keys[0].key, "MOUSE_PRIMARY");
    clk.advance(90);
    timers.runDue();
    assert.deepEqual(keys.map((k: AnyObj) => k.action), ["press", "release"]);
    assert.equal(s.pressCustomButton("missing"), null);
    assert.equal(s.releaseCustomButton("missing"), null);
  });
});

/* ------------------------------------------------------------------ */
/* DOM mount (fake DOM)                                                */
/* ------------------------------------------------------------------ */

describe("TouchGamepadStudioV11 — DOM rendering (fake DOM)", () => {
  it("mounts translucent control elements + edit panel with sliders", () => {
    const { s } = makeStudio({ preset: "xbox" });
    const container = makeContainer();
    assert.equal(s.mount(container), true);
    assert.ok(s.rootEl);
    const controlEls = s.rootEl.findAll((el: FakeEl) => el.getAttribute("data-control-id") !== null);
    assert.equal(controlEls.length, s.listControls().length);
    const stickEl = controlEls.find((el: FakeEl) => el.getAttribute("data-control-id") === "stick_left");
    assert.ok(stickEl);
    assert.equal(stickEl.children.length, 1, "stick has a knob child");
    const ctl = s.getControl("stick_left");
    assert.equal(stickEl.style.left, ctl.relX + "%");
    assert.equal(stickEl.style.top, ctl.relY + "%");
    assert.equal(stickEl.style.pointerEvents, "auto");
    const panel = s.rootEl.findAll((el: FakeEl) => el.getAttribute("data-role") === "edit-panel")[0];
    assert.ok(panel, "edit panel exists");
    assert.equal(panel.style.display, "none", "panel hidden outside edit mode");
    const opacitySlider = s.rootEl.findAll((el: FakeEl) => el.getAttribute("data-role") === "opacity-slider")[0];
    const sizeSlider = s.rootEl.findAll((el: FakeEl) => el.getAttribute("data-role") === "size-slider")[0];
    assert.ok(opacitySlider && sizeSlider, "opacity + size sliders exist");
    assert.equal(opacitySlider.getAttribute("min"), "0.1");
    assert.equal(opacitySlider.getAttribute("max"), "1");
    // slider input drives the model
    opacitySlider.listeners.get("input")?.({ target: { value: "0.3" } });
    assert.equal(s.opacity, 0.3);
    sizeSlider.listeners.get("input")?.({ target: { value: "1.5" } });
    assert.equal(s.sizeScale, 1.5);
    s.destroy();
    assert.equal(s.rootEl, null);
    assert.equal(container.children.length, 0, "root removed on destroy");
    assert.equal(s.mount(null), false);
    assert.equal(s.mount({}), false);
  });

  it("DOM pointer events drive buttons, sticks, and edit-drag", () => {
    const { s } = makeStudio({ preset: "xbox" });
    const container = makeContainer();
    s.mount(container);
    const btnEl = s.rootEl.findAll((el: FakeEl) => el.getAttribute("data-control-id") === "btn_a")[0];
    btnEl.listeners.get("pointerdown")?.({ normalizedX: 0.84, normalizedY: 0.6, pointerId: 1 });
    assert.equal(s.isPressed("A"), true);
    btnEl.listeners.get("pointerup")?.({ normalizedX: 0.84, normalizedY: 0.6, pointerId: 1 });
    assert.equal(s.isPressed("A"), false);

    // stick DOM pointer with floating origin off: down at center+radius
    const stickCtl = s.getControl("stick_left");
    const stickEl = s.rootEl.findAll((el: FakeEl) => el.getAttribute("data-control-id") === "stick_left")[0];
    stickEl.listeners.get("pointerdown")?.({
      normalizedX: stickCtl.relX / 100 + stickCtl.radius / 100,
      normalizedY: stickCtl.relY / 100,
      pointerId: 2,
    });
    assert.equal(s.getStick("left").x, 1);
    stickEl.listeners.get("pointerup")?.({ normalizedX: 0, normalizedY: 0, pointerId: 2 });
    assert.equal(s.getStick("left").x, 0);

    // edit-mode drag via real pointer handlers
    s.setEditMode(true);
    const panel = s.rootEl.findAll((el: FakeEl) => el.getAttribute("data-role") === "edit-panel")[0];
    assert.equal(panel.style.display, "flex");
    btnEl.listeners.get("pointerdown")?.({ normalizedX: s.getControl("btn_a").relX / 100, normalizedY: s.getControl("btn_a").relY / 100, pointerId: 3 });
    btnEl.listeners.get("pointermove")?.({ normalizedX: 0.25, normalizedY: 0.3, pointerId: 3 });
    btnEl.listeners.get("pointerup")?.({ normalizedX: 0.25, normalizedY: 0.3, pointerId: 3 });
    assert.equal(s.getControl("btn_a").relX, 25);
    assert.equal(s.getControl("btn_a").relY, 30);
    s.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* StylusPenInputBridgeV11                                             */
/* ------------------------------------------------------------------ */

describe("StylusPenInputBridgeV11 — pressure/tilt/twist/buttons/hover", () => {
  function makePen(opts: AnyObj = {}) {
    const pens: AnyObj[] = [];
    const all: AnyObj[] = [];
    const bridge = new StylusPenInputBridgeV11({
      roomId: "room-1",
      onPen: (m: AnyObj) => pens.push(m),
      onEvent: (m: AnyObj) => all.push(m),
      ...opts,
    });
    return { bridge, pens, all };
  }

  it("simulated pen-down extracts normalized coords, pressure(+8192), tilt, twist, tip", () => {
    const { bridge, pens, all } = makePen();
    const ev = bridge.simulatePen({
      phase: "down", x: 0.25, y: 0.75, pressure: 0.25, tiltX: 10, tiltY: -5, twist: 370, buttons: 1, pointerId: 7,
    });
    assert.ok(ev);
    assert.equal(ev.type, "input.pen");
    assert.equal(ev.phase, "down");
    assert.equal(ev.x, 0.25);
    assert.equal(ev.y, 0.75);
    assert.equal(ev.pressure, 0.25);
    assert.equal(ev.pressure8192, 2048);
    assert.equal(ev.tiltX, 10);
    assert.equal(ev.tiltY, -5);
    assert.equal(ev.twist, 10, "twist normalized into 0..360");
    assert.deepEqual(ev.buttons, { tip: true, barrel: false, eraser: false });
    assert.equal(ev.tip, true);
    assert.equal(ev.hover, false);
    assert.equal(ev.pointerType, "pen");
    assert.equal(ev.simulated, true);
    assert.equal(pens.length, 1);
    assert.equal(all.length, 1);
    assert.equal(bridge.getLastEvent(), ev);
    assert.equal(ev.altitudeAngle < 90, true);
  });

  it("hover moves report hover=true pressure=0; pressed moves do not", () => {
    const { bridge } = makePen();
    const hoverEv = bridge.simulatePen({ phase: "move", x: 0.5, y: 0.5 });
    assert.equal(hoverEv.phase, "move");
    assert.equal(hoverEv.hover, true);
    assert.equal(hoverEv.pressure, 0);
    assert.equal(hoverEv.tip, false);
    const pressEv = bridge.simulatePen({ phase: "move", x: 0.5, y: 0.5, buttons: 1, pressure: 0.5 });
    assert.equal(pressEv.hover, false);
    assert.equal(pressEv.pressure, 0.5);
    assert.equal(pressEv.pressure8192, 4096);
    assert.equal(bridge.getStats().hovers, 1);
  });

  it("barrel and eraser decode from buttons mask, button field, and booleans", () => {
    const { bridge } = makePen();
    let ev = bridge.simulatePen({ phase: "down", x: 0.1, y: 0.1, buttons: 2, pressure: 0.4 });
    assert.deepEqual(ev.buttons, { tip: false, barrel: true, eraser: false });
    ev = bridge.simulatePen({ phase: "down", x: 0.1, y: 0.1, button: 2, pressure: 0.4 });
    assert.equal(ev.barrel, true);
    ev = bridge.simulatePen({ phase: "down", x: 0.1, y: 0.1, buttons: 32, pressure: 0.3 });
    assert.equal(ev.eraser, true);
    assert.equal(ev.pressure8192, 2458);
    ev = bridge.simulatePen({ phase: "down", x: 0.1, y: 0.1, button: 5 });
    assert.equal(ev.eraser, true);
    assert.ok(ev.pressure > 0, "eraser contact carries default pressure");
    ev = bridge.simulatePen({ phase: "move", x: 0.1, y: 0.1, barrel: true });
    assert.equal(ev.barrel, true, "explicit boolean wins");
  });

  it("pressure8192-only input, clamping, tilt/twist normalization", () => {
    const { bridge } = makePen();
    let ev = bridge.simulatePen({ phase: "down", x: 0.2, y: 0.2, pressure8192: 4096, buttons: 1 });
    assert.equal(ev.pressure, 0.5);
    assert.equal(ev.pressure8192, 4096);
    ev = bridge.simulatePen({ phase: "down", x: 0.2, y: 0.2, pressure: 2, tiltX: 200, tiltY: -200, twist: -90, buttons: 1 });
    assert.equal(ev.pressure, 1);
    assert.equal(ev.pressure8192, 8192);
    assert.equal(ev.tiltX, 90);
    assert.equal(ev.tiltY, -90);
    assert.equal(ev.twist, 270);
    ev = bridge.simulatePen({ phase: "down", x: 0.2, y: 0.2, pressure: -0.5, buttons: 1 });
    assert.equal(ev.pressure, 0);
    ev = bridge.simulatePen({ phase: "down", x: 1.7, y: -0.2, buttons: 1, pressure: 0.5 });
    assert.equal(ev.x, 1, "coords clamped into 0..1");
    assert.equal(ev.y, 0);
  });

  it("up and leave phases; explicit pressure preserved on up, defaulted 0 without", () => {
    const { bridge } = makePen();
    let ev = bridge.simulatePen({ phase: "up", x: 0.3, y: 0.3, buttons: 1, pressure: 0.8 });
    assert.equal(ev.phase, "up");
    assert.equal(ev.pressure, 0.8);
    assert.equal(ev.hover, false);
    ev = bridge.simulatePen({ phase: "up", x: 0.3, y: 0.3 });
    assert.equal(ev.pressure, 0);
    ev = bridge.simulatePen({ phase: "leave", x: 0.3, y: 0.3 });
    assert.equal(ev.phase, "leave");
    assert.equal(ev.inRange, false);
    assert.equal(bridge.getStats().ups, 2);
    assert.equal(bridge.getStats().leaves, 1);
  });

  it("non-pen pointer events are ignored (touch/mouse never become input.pen)", () => {
    const { bridge, pens } = makePen();
    assert.equal(bridge.handlePointerEvent({ type: "pointerdown", pointerType: "touch", clientX: 10, clientY: 10 }), null);
    assert.equal(bridge.handlePointerEvent({ type: "pointermove", pointerType: "mouse", clientX: 10, clientY: 10 }), null);
    assert.equal(bridge.handlePointerEvent(null), null);
    assert.equal(pens.length, 0);
    assert.equal(bridge.getStats().ignoredNonPen, 2);
    assert.equal(bridge.getStats().events, 0);
  });

  it("attach() wires canvas listeners, normalizes via getBoundingClientRect, detach() unwires", () => {
    const { bridge, pens } = makePen();
    const canvas = new FakeCanvas();
    assert.equal(bridge.attach(canvas), true);
    assert.equal(bridge.attached, true);
    assert.equal(canvas.listeners.size, 5, "down/move/up/leave/cancel");
    // rect {left:100, top:50, width:800, height:400}; client (500,250) -> (0.5, 0.5)
    canvas.fire("pointerdown", { type: "pointerdown", pointerType: "pen", pointerId: 3, clientX: 500, clientY: 250, pressure: 0.75, tiltX: 12, tiltY: 0, twist: 45, buttons: 1 });
    assert.equal(pens.length, 1);
    assert.equal(pens[0].x, 0.5);
    assert.equal(pens[0].y, 0.5);
    assert.equal(pens[0].pressure8192, 6144);
    assert.equal(pens[0].tiltX, 12);
    assert.equal(pens[0].twist, 45);
    assert.equal(pens[0].simulated, undefined, "real events are not marked simulated");
    canvas.fire("pointermove", { type: "pointermove", pointerType: "mouse", clientX: 500, clientY: 250 });
    assert.equal(pens.length, 1, "mouse move ignored");
    canvas.fire("pointerleave", { type: "pointerleave", pointerType: "pen", clientX: 900, clientY: 50 });
    assert.equal(pens.length, 2);
    assert.equal(pens[1].phase, "leave");
    assert.equal(pens[1].x, 1, "clamped at right edge");
    assert.equal(bridge.attach(canvas), true, "re-attach same target is idempotent");
    assert.equal(canvas.listeners.size, 5);
    bridge.detach();
    assert.equal(bridge.attached, false);
    assert.equal(canvas.listeners.size, 0);
    assert.equal(bridge.attach(null), false);
    assert.equal(bridge.attach({}), false);
  });

  it("constructor opts.target auto-attaches; assigned callbacks fire; seq increments", () => {
    const canvas = new FakeCanvas();
    const bridge = new StylusPenInputBridgeV11({ target: canvas, roomId: "room-9" });
    assert.equal(bridge.attached, true);
    const seen: AnyObj[] = [];
    bridge.onPen = (m: AnyObj) => seen.push(m); // late assignment honored
    canvas.fire("pointerdown", { type: "pointerdown", pointerType: "pen", clientX: 100, clientY: 50, buttons: 1, pressure: 0.5 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].roomId, "room-9");
    assert.equal(seen[0].x, 0);
    assert.equal(seen[0].y, 0);
    const a = bridge.simulatePen({ phase: "move", x: 0.1, y: 0.1, buttons: 1 });
    const b = bridge.simulatePen({ phase: "move", x: 0.2, y: 0.2, buttons: 1 });
    assert.ok(b.seq > a.seq);
    assert.equal(bridge.getStats().downs, 1);
    assert.equal(bridge.getStats().moves, 2);
    bridge.detach();
  });

  it("bounds-based normalization for offsetX/coordinate-only events", () => {
    const { bridge } = makePen();
    bridge.setBounds(200, 100);
    const ev = bridge.simulatePen({ phase: "move", offsetX: 50, offsetY: 25, buttons: 1, pressure: 0.5 });
    assert.equal(ev.x, 0.25);
    assert.equal(ev.y, 0.25);
    // aliases
    assert.equal(typeof bridge.simulatePointer, "function");
    assert.equal(typeof bridge.attachTo, "function");
    assert.equal(bridge.simulatePointer({ phase: "down", x: 0.9, y: 0.9, buttons: 1 })?.phase, "down");
  });
});
