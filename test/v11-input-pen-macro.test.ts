import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ANTI_STUCK,
  AntiStuckKeyGuard,
  DEFAULT_UNLOCK_CHORD,
  FpsRelativeMouseEngine,
  MacroComboEngine,
  MacroLimitError,
  MultiTouchDispatcher,
  StylusPenBridge,
  SystemHotkeyRouter,
  clampS16,
  clampSensitivity,
  hidUsageForKey,
  isModifierKey,
  normalizeChord,
  normalizeKeyName,
  normalizeMacroSteps,
  normalizeMultiTouchEvent,
  normalizePenEvent,
  normalizeVkPlan,
  normalizeVkPlans,
  splitS16Delta,
  validateVkPlan,
} from "../packages/agent/src/v11-input-pen-macro.ts";

// ---------------------------------------------------------------------------
// FpsRelativeMouseEngine
// ---------------------------------------------------------------------------

describe("FpsRelativeMouseEngine — sub-pixel residual & sensitivity", () => {
  it("never loses sub-pixel micro-aim: 0.4-count moves accumulate to integers", () => {
    const e = new FpsRelativeMouseEngine({ sensitivity: 1 });
    assert.deepEqual(e.push(0.4, 0), []);
    assert.deepEqual(e.push(0.4, 0), []);
    const third = e.push(0.4, 0);
    assert.equal(third.length, 1);
    assert.equal(third[0]!.dx, 1);
    assert.equal(third[0]!.reportId, 2);
    // Residual 0.2 survives; two more 0.4s cross the next integer.
    e.push(0.4, 0);
    const fifth = e.push(0.4, 0);
    assert.equal(fifth[0]!.dx, 1);
    assert.ok(Math.abs(e.peekResidual().x) < 0.001);
  });

  it("preserves negative micro-motion symmetrically (trunc toward zero)", () => {
    const e = new FpsRelativeMouseEngine();
    e.push(-0.6, -0.3);
    const r = e.push(-0.6, -0.3);
    assert.equal(r[0]!.dx, -1);
    assert.equal(r[0]!.dy, 0); // -0.6 total still sub-pixel on Y
    const r2 = e.push(0, -0.6);
    assert.equal(r2[0]!.dy, -1);
  });

  it("clamps sensitivity to 0.1..5.0 and scales linear deltas", () => {
    assert.equal(clampSensitivity(0.01), 0.1);
    assert.equal(clampSensitivity(99), 5);
    const e = new FpsRelativeMouseEngine({ sensitivity: 99 });
    assert.equal(e.sensitivity, 5);
    assert.equal(e.push(2, 0)[0]!.dx, 10);
    assert.equal(e.setSensitivity(0.01), 0.1);
    assert.throws(() => e.setSensitivity(Number.NaN), TypeError);
    assert.throws(() => e.push(Number.POSITIVE_INFINITY, 0), TypeError);
  });

  it("expo curve boosts large flicks while preserving direction", () => {
    const lin = new FpsRelativeMouseEngine({ curve: "linear" });
    const exp = new FpsRelativeMouseEngine({ curve: "expo" });
    const l = lin.push(30, 40)[0]!;
    const x = exp.push(30, 40)[0]!;
    // mag = 50 -> boost 1.5 -> (45, 60); ratio dy/dx preserved.
    assert.equal(x.dx, 45);
    assert.equal(x.dy, 60);
    assert.ok(x.dx > l.dx);
    assert.equal(x.dy / x.dx, l.dy / l.dx);
  });

  it("custom curve receives sensitivity-scaled deltas and owns the output", () => {
    const e = new FpsRelativeMouseEngine({
      sensitivity: 2,
      curve: "custom",
      customCurve: (dx, dy) => ({ dx: dx * 3, dy: dy * 3 }),
    });
    assert.equal(e.push(10, -5)[0]!.dx, 60); // 10*2*3
    assert.throws(() => new FpsRelativeMouseEngine({ curve: "custom" }), TypeError);
    assert.throws(() => e.setCurve("bogus" as never), RangeError);
  });

  it("exposes the zero-OS-acceleration bypass in state", () => {
    const e = new FpsRelativeMouseEngine();
    assert.equal(e.osAccelerationBypassed, true);
    assert.equal(e.stats().osAccelerationBypassed, true);
    const e2 = new FpsRelativeMouseEngine({ bypassOsAcceleration: false });
    assert.equal(e2.osAccelerationBypassed, false);
  });
});

describe("FpsRelativeMouseEngine — s16 clamp, splitting, wheel, aggregation", () => {
  it("clamps/splits deltas into ±32767 Report-2 chunks", () => {
    assert.equal(clampS16(40000), 32767);
    assert.equal(clampS16(-40000), -32767);
    assert.deepEqual(splitS16Delta(40000), [32767, 7233]);
    assert.deepEqual(splitS16Delta(-40000), [-32767, -7233]);
    assert.deepEqual(splitS16Delta(0), [0]);

    const e = new FpsRelativeMouseEngine();
    const reports = e.push(40000, -40000);
    assert.equal(reports.length, 2);
    assert.deepEqual(reports.map((r) => r.dx), [32767, 7233]);
    assert.deepEqual(reports.map((r) => r.dy), [-32767, -7233]);
    assert.equal(e.stats().emittedReports, 2);
  });

  it("accumulates fractional wheel ticks instead of dropping them", () => {
    const e = new FpsRelativeMouseEngine();
    assert.deepEqual(e.push(0, 0, { wheel: 0.4 }), []);
    assert.deepEqual(e.push(0, 0, { wheel: 0.4 }), []);
    const r = e.push(0, 0, { wheel: 0.4 });
    assert.equal(r.length, 1);
    assert.equal(r[0]!.wheel, 1);
    assert.equal(r[0]!.dx, 0);
  });

  it("aggregation coalesces a sub-ms burst into one scaled report", () => {
    const e = new FpsRelativeMouseEngine({ mouseMoveAggregation: true, aggregateWindowMs: 1 });
    assert.deepEqual(e.push(10, 0, { t: 100 }), []);
    assert.deepEqual(e.push(5, 0, { t: 100 }), []);
    assert.equal(e.hasPendingAggregation, true);
    const flushed = e.push(1, 0, { t: 101 }); // window elapsed -> flush incl. this sample
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]!.dx, 16);
    assert.equal(e.hasPendingAggregation, false);
  });

  it("aggregation + residual: slow micro-aim across flushes still lands", () => {
    const e = new FpsRelativeMouseEngine({ aggregation: true, aggregateWindowMs: 1, sensitivity: 0.5 });
    e.push(0.6, 0, { t: 0 });
    assert.deepEqual(e.flush(1), []); // 0.6*0.5 = 0.3 residual only
    e.push(0.6, 0, { t: 2 });
    const r = e.flush(3); // +0.3 -> 0.6, still sub-pixel... one more round:
    assert.deepEqual(r, []);
    e.push(1.4, 0, { t: 4 });
    const r2 = e.flush(5); // residual 0.6 + 0.7 = 1.3 -> 1 count
    assert.equal(r2[0]!.dx, 1);
  });

  it("explicit flush with nothing pending is a no-op", () => {
    const e = new FpsRelativeMouseEngine({ aggregation: true });
    assert.deepEqual(e.flush(), []);
  });
});

describe("FpsRelativeMouseEngine — cursor arbitrator sync", () => {
  it("engage hides cursor + warps/clips; arbitrator updates report changes", () => {
    const e = new FpsRelativeMouseEngine();
    assert.equal(e.cursorVisible, true);
    const engaged = e.engagePointerLock();
    assert.equal(engaged.changed, true);
    assert.equal(e.locked, true);
    assert.equal(e.cursorVisible, false);
    assert.deepEqual(e.getCursorState(), {
      locked: true, visible: false, owner: "hidden", warpToCenter: true, clipToWindow: true,
    });

    const again = e.engagePointerLock();
    assert.equal(again.changed, false);

    const remoteShown = e.syncCursorArbitrator({ visible: true, owner: "remote" });
    assert.equal(remoteShown.changed, true);
    assert.equal(remoteShown.previous.visible, false);
    assert.equal(remoteShown.current.owner, "remote");

    const released = e.releasePointerLock();
    assert.equal(released.current.locked, false);
    assert.equal(released.current.visible, true);
    assert.equal(released.current.owner, "local");
    assert.equal(e.cursorArbitratorState.visible, true);
  });

  it("releasing the lock drops any pending aggregated burst", () => {
    const e = new FpsRelativeMouseEngine({ aggregation: true, aggregateWindowMs: 1000 });
    e.push(50, 0, { t: 0 });
    assert.equal(e.hasPendingAggregation, true);
    e.releasePointerLock();
    assert.equal(e.hasPendingAggregation, false);
    assert.deepEqual(e.flush(2000), []);
  });
});

// ---------------------------------------------------------------------------
// Key names / chords / HID usages
// ---------------------------------------------------------------------------

describe("key canonicalization & HID usages", () => {
  it("normalizes aliases to canonical names", () => {
    assert.equal(normalizeKeyName("control"), "CtrlLeft");
    assert.equal(normalizeKeyName("Escape"), "Escape");
    assert.equal(normalizeKeyName("esc"), "Escape");
    assert.equal(normalizeKeyName(" "), "Space");
    assert.equal(normalizeKeyName("a"), "A");
    assert.equal(normalizeKeyName("F12"), "F12");
    assert.equal(normalizeKeyName("enter"), "Enter");
    assert.equal(isModifierKey("CtrlLeft"), true);
    assert.equal(isModifierKey("Shift"), true);
    assert.equal(isModifierKey("A"), false);
  });

  it("parses chords from text and from key events", () => {
    const c = normalizeChord("Ctrl+Alt+Enter");
    assert.deepEqual(c.keys, ["CtrlLeft", "AltLeft", "Enter"]);
    assert.equal(c.primaryKey, "Enter");
    assert.deepEqual(c.modifiers, ["ctrl_left", "alt_left"]);
    const ev = normalizeChord({ key: "Tab", modifiers: { alt: true } });
    assert.deepEqual(ev.keys, ["AltLeft", "Tab"]);
    assert.throws(() => normalizeChord(""), TypeError);
    assert.throws(() => normalizeChord({}), TypeError);
  });

  it("maps letters/digits/functions to boot-protocol usages", () => {
    assert.equal(hidUsageForKey("A"), 0x04);
    assert.equal(hidUsageForKey("Z"), 0x1d);
    assert.equal(hidUsageForKey("1"), 0x1e);
    assert.equal(hidUsageForKey("0"), 0x27);
    assert.equal(hidUsageForKey("Enter"), 0x28);
    assert.equal(hidUsageForKey("Escape"), 0x29);
    assert.equal(hidUsageForKey("Space"), 0x2c);
    assert.equal(hidUsageForKey("F1"), 0x3a);
    assert.equal(hidUsageForKey("F12"), 0x45);
    assert.equal(hidUsageForKey("MOUSE_PRIMARY"), 0);
  });
});

// ---------------------------------------------------------------------------
// SystemHotkeyRouter
// ---------------------------------------------------------------------------

describe("SystemHotkeyRouter — passthrough, exceptions, unlock escape", () => {
  it("forwards system shortcuts as combination_keys when enabled (default)", () => {
    const r = new SystemHotkeyRouter();
    const d = r.route("Alt+Tab");
    assert.deepEqual(d.action, "forward");
    if (d.action === "forward") {
      assert.equal(d.kind, "combination_keys_press");
      assert.deepEqual(d.keys, ["AltLeft", "Tab"]);
    }
    const single = r.route("A");
    assert.equal(single.action, "forward");
    if (single.action === "forward") assert.equal(single.kind, "virtual_keys_press");
  });

  it("keeps system shortcuts local when passthrough is disabled", () => {
    const r = new SystemHotkeyRouter({ sendSystemShortcutsToControlled: false });
    const d = r.route("Alt+Tab");
    assert.deepEqual(
      { action: d.action, ...(d.action === "local" ? { reason: d.reason } : {}) },
      { action: "local", reason: "shortcut_disabled" },
    );
    // Non-system keys still forward.
    assert.equal(r.route("A").action, "forward");
    assert.equal(r.route("Win+L").action, "local"); // Win combos are system shortcuts
    r.setSendSystemShortcuts(true);
    assert.equal(r.route("Alt+Tab").action, "forward");
  });

  it("honors localExceptions even when passthrough is ON", () => {
    const r = new SystemHotkeyRouter({ localExceptions: ["F12", "Ctrl+Shift+Esc"] });
    const d = r.route("F12");
    assert.equal(d.action, "local");
    if (d.action === "local") assert.equal(d.reason, "local_exception");
    assert.equal(r.isLocalException("Ctrl+Shift+Escape"), true);
    r.removeLocalException("F12");
    assert.equal(r.route("F12").action, "forward");
    r.addLocalException("F12");
    assert.equal(r.route("F12").action, "local");
  });

  it("Ctrl+Alt+Enter is always the local unlock escape, never forwarded", () => {
    const r = new SystemHotkeyRouter({ localExceptions: [DEFAULT_UNLOCK_CHORD] });
    const d = r.route("Ctrl+Alt+Enter");
    assert.equal(d.action, "unlock");
    assert.equal(r.isUnlockChord({ key: "Enter", modifiers: { ctrl: true, alt: true } }), true);
    assert.equal(r.unlockChord, normalizeChord(DEFAULT_UNLOCK_CHORD).chord);
    // Even with passthrough off it stays the unlock action (not "local").
    const off = new SystemHotkeyRouter({ sendSystemShortcuts: false });
    assert.equal(off.route("Ctrl+Alt+Enter").action, "unlock");
  });

  it("Ctrl+Alt+Del routes to the system-action channel, never to keys", () => {
    const r = new SystemHotkeyRouter();
    const d = r.route("Ctrl+Alt+Delete");
    assert.equal(d.action, "system_action");
    if (d.action === "system_action") assert.equal(d.systemAction, "show_taskmgr");
  });

  it("accepts key-event objects with modifier booleans", () => {
    const r = new SystemHotkeyRouter({ sendSystemShortcutsToControlled: false });
    const d = r.route({ key: "Tab", modifiers: { alt: true } });
    assert.equal(d.action, "local");
  });
});

// ---------------------------------------------------------------------------
// AntiStuckKeyGuard — triad + 6KRO
// ---------------------------------------------------------------------------

describe("AntiStuckKeyGuard — exact pressed set & 6KRO rollover awareness", () => {
  it("tracks the exact pressed set; modifiers ride the boot bitmask", () => {
    let clock = 0;
    const g = new AntiStuckKeyGuard({ now: () => clock });
    g.press("Ctrl");
    g.press("A");
    g.press("a"); // auto-repeat: still one entry
    assert.equal(g.size, 2);
    assert.equal(g.isPressed("CtrlLeft"), true);
    assert.equal(g.pressedKeys().length, 2);
    let snap = g.snapshot();
    assert.deepEqual(snap.modifiers, ["CtrlLeft"]);
    assert.deepEqual(snap.keys, ["A"]);
    assert.equal(snap.hidReport.modifiers, 0x01); // LCtrl bit
    assert.deepEqual(snap.hidReport.usages, [hidUsageForKey("A")]);
    assert.equal(g.release("A"), true);
    assert.equal(g.release("A"), false);
    snap = g.snapshot();
    assert.deepEqual(snap.keys, []);
    assert.equal(snap.hidReport.modifiers, 0x01); // modifier survives key release
  });

  it("drops >6 non-modifier usages as overflow but never drops modifiers", () => {
    const g = new AntiStuckKeyGuard({ now: () => 0 });
    g.press("ShiftLeft");
    for (const k of ["A", "B", "C", "D", "E", "F", "G"]) g.press(k);
    const snap = g.snapshot();
    assert.equal(snap.hidReport.usages.length, 6);
    assert.deepEqual(snap.overflowKeys, ["G"]);
    assert.equal(snap.hidReport.modifiers, 0x02); // LShift bit preserved
    g.release("A");
    const snap2 = g.snapshot();
    assert.deepEqual(snap2.overflowKeys, []);
    assert.equal(snap2.hidReport.usages.length, 6); // G promoted into the freed slot
  });

  it("caps tracked keys and counts dropped presses", () => {
    const g = new AntiStuckKeyGuard({ maxTrackedKeys: 2, now: () => 0 });
    assert.equal(g.press("A"), true);
    assert.equal(g.press("B"), true);
    assert.equal(g.press("C"), false);
    assert.equal(g.droppedPresses, 1);
    assert.equal(g.size, 2);
  });
});

describe("AntiStuckKeyGuard — the anti-stuck triad", () => {
  it("triad #1: focus-out releases everything in reverse press order", () => {
    const g = new AntiStuckKeyGuard({ now: () => 0 });
    g.press("Ctrl");
    g.press("Shift");
    g.press("A");
    const events = g.handleFocusLoss(42);
    assert.deepEqual(events.map((e) => e.key), ["A", "ShiftLeft", "CtrlLeft"]);
    assert.deepEqual(events.map((e) => e.kind), ["key_up", "modifier_up", "modifier_up"]);
    assert.ok(events.every((e) => e.reason === "focus_out" && e.t === 42));
    assert.equal(g.size, 0);
    const neutral = g.lastNeutral();
    assert.equal(neutral?.kind, "keyboard_neutral");
    assert.equal(neutral?.reason, "focus_out");
    assert.equal(neutral?.modifiersMask, 0x01 | 0x02);
    assert.equal(g.drainEvents().length, 1);
    assert.equal(g.drainEvents().length, 0); // drained
    assert.deepEqual(g.handleFocusLoss(43), []); // second focus-out: no-op
  });

  it("triad #2: heartbeat watchdog releases on stall, healthy ticks are no-ops", () => {
    const g = new AntiStuckKeyGuard({ heartbeatTimeoutMs: 1000, now: () => 0 });
    g.press("Alt");
    g.press("Tab");
    assert.equal(g.tick(500), null); // within timeout of construction heartbeat
    const hb = g.heartbeat(600);
    assert.equal(hb.kind, "kbd_heartbeat");
    assert.equal(hb.kseq, 1);
    assert.equal(hb.heldModifiers, 0x04);
    assert.equal(g.tick(1600), null); // exactly at the deadline: still healthy
    const fired = g.tick(1601);
    assert.ok(fired);
    assert.deepEqual(fired.releases.map((e) => e.key), ["Tab", "AltLeft"]);
    assert.equal(fired.neutral.reason, "heartbeat_timeout");
    assert.equal(g.size, 0);
    assert.equal(g.tick(99999), null); // nothing held: watchdog stays quiet
  });

  it("watchdog also guards keys pressed before any heartbeat arrives", () => {
    const g = new AntiStuckKeyGuard({ heartbeatTimeoutMs: 100, now: () => 0 });
    g.press("B", 1000); // baseline = first press (construction beat was at 0, refreshed below)
    g.heartbeat(1000);
    assert.equal(g.tick(1100), null);
    assert.ok(g.tick(1101));
    assert.equal(g.size, 0);
  });

  it("triad #3: disconnect releases all and seals the guard until reset", () => {
    const g = new AntiStuckKeyGuard({ now: () => 0 });
    g.press("Ctrl");
    g.press("C");
    const events = g.handleDisconnect(7);
    assert.deepEqual(events.map((e) => e.key), ["C", "CtrlLeft"]);
    assert.ok(events.every((e) => e.reason === "disconnect"));
    assert.equal(g.closed, true);
    assert.equal(g.press("A"), false); // sealed
    assert.equal(g.size, 0);
    g.reset(100);
    assert.equal(g.closed, false);
    assert.equal(g.press("A"), true);
  });

  it("constants match the evidence defaults", () => {
    assert.equal(ANTI_STUCK.heartbeatTimeoutMs, 1000);
    assert.equal(ANTI_STUCK.heartbeatIntervalMs, 250);
    assert.equal(ANTI_STUCK.splitOverflow, "drop_extras");
  });
});

// ---------------------------------------------------------------------------
// StylusPenBridge
// ---------------------------------------------------------------------------

describe("StylusPenBridge — normalization & validation", () => {
  it("normalizes 0..1 coordinates to 0..32767 and derives pressure8192", () => {
    const ev = normalizePenEvent(
      { x: 0.5, y: 0.25, pressure: 0.5, phase: "contact" },
      { coordinateSpace: "normalized" },
    );
    assert.equal(ev.kind, "pen_event");
    assert.equal(ev.x, 16384);
    assert.equal(ev.y, 8192);
    assert.equal(ev.xNorm, 0.5);
    assert.equal(ev.pressure01, 0.5);
    assert.equal(ev.pressure8192, 4096);
    assert.equal(ev.pressureRaw, 4096);
    assert.equal(ev.buttons.tip, true);
    assert.equal(ev.tiltX, 0);
    assert.equal(ev.azimuth, null);
  });

  it("accepts absolute 0..32767 coordinates and device-native pressure", () => {
    const ev = normalizePenEvent({ x: 16384, y: 0, pressureRaw: 1024, deviceMaxPressure: 2048, tiltX: -30, tiltY: 45, phase: "contact" });
    assert.equal(ev.x, 16384);
    assert.equal(ev.pressure01, 0.5);
    assert.equal(ev.pressure8192, 4096);
    assert.equal(ev.pressureRaw, 1024);
    assert.equal(ev.tiltX, -30);
    assert.equal(ev.tiltY, 45);
    const ev2 = normalizePenEvent({ x: 0, y: 32767, pressure8192: 2048, phase: "contact" }, { coordinateSpace: "absolute32767" });
    assert.equal(ev2.pressure01, 0.25);
    assert.equal(ev2.yNorm, 1);
  });

  it("rejects out-of-range pressure/tilt/twist and inconsistent pressure fields", () => {
    assert.throws(() => normalizePenEvent({ x: 0, y: 0, pressure: 1.5 }), RangeError);
    assert.throws(() => normalizePenEvent({ x: 0, y: 0, pressure8192: 9000 }), RangeError);
    assert.throws(() => normalizePenEvent({ x: 0, y: 0, pressureRaw: 9000 }), RangeError);
    assert.throws(() => normalizePenEvent({ x: 0, y: 0, tiltX: 91 }), RangeError);
    assert.throws(() => normalizePenEvent({ x: 0, y: 0, tiltY: -91 }), RangeError);
    assert.throws(() => normalizePenEvent({ x: 0, y: 0, twist: 400 }), RangeError);
    assert.throws(() => normalizePenEvent({ x: -1, y: 0 }, { coordinateSpace: "normalized" }), RangeError);
    assert.throws(() => normalizePenEvent({ x: 40000, y: 0 }, { coordinateSpace: "absolute32767" }), RangeError);
    assert.throws(
      () => normalizePenEvent({ x: 0, y: 0, pressure: 0.5, pressure8192: 1000, phase: "contact" }),
      /inconsistent pressure/,
    );
    assert.throws(() => normalizePenEvent({ x: 0, y: 0, deviceMaxPressure: 3000 }), RangeError);
    assert.throws(() => normalizePenEvent({ x: 0, y: 0, phase: "hover", buttons: { tip: true } }), RangeError);
  });

  it("wraps twist/azimuth 360 to 0 and derives hover vs contact phases", () => {
    assert.equal(normalizePenEvent({ x: 0.1, y: 0.1, twist: 360 }).twist, 0);
    assert.equal(normalizePenEvent({ x: 0.1, y: 0.1, azimuth: 359.9 }).azimuth, 359.9);
    const hover = normalizePenEvent({ x: 0.1, y: 0.1 });
    assert.equal(hover.phase, "hover");
    assert.equal(hover.buttons.tip, false);
    assert.equal(hover.inRange, true);
    const contact = normalizePenEvent({ x: 0.1, y: 0.1, pressure: 0.2 });
    assert.equal(contact.phase, "contact");
    assert.equal(contact.buttons.tip, true);
    const up = normalizePenEvent({ x: 0.1, y: 0.1, inRange: false });
    assert.equal(up.phase, "up");
    assert.equal(up.buttons.tip, false);
  });
});

describe("StylusPenBridge — stroke lifecycle", () => {
  it("runs hover -> contact -> contact -> clean release-on-leave", () => {
    const bridge = new StylusPenBridge({ now: () => 1000 });
    const h = bridge.handle({ x: 0.2, y: 0.2 });
    assert.equal(h.transition, "idle->hover");
    assert.equal(h.stroke.samples, 1);

    const c1 = bridge.handle({ x: 0.2, y: 0.2, pressure: 0.5 });
    assert.equal(c1.transition, "hover->contact");
    assert.equal(c1.stroke.contactEntries, 1);

    const c2 = bridge.handle({ x: 0.3, y: 0.2, pressure: 0.8, tiltX: 20, buttons: { tip: true, barrel: true, eraser: false } });
    assert.equal(c2.transition, "contact->contact");
    assert.equal(c2.stroke.peakPressure01, 0.8);
    assert.equal(c2.stroke.peakPressure8192, 6554);
    assert.equal(c2.stroke.sawBarrel, true);
    assert.equal(c2.stroke.samples, 3);

    const left = bridge.handleLeave(1);
    assert.ok(left);
    assert.equal(left.synthesizedRelease, true);
    assert.equal(left.event.phase, "up");
    assert.equal(left.event.pressure01, 0);
    assert.equal(left.event.pressure8192, 0);
    assert.equal(left.event.buttons.tip, false);
    assert.equal(left.event.inRange, false);
    assert.equal(left.transition, "contact->idle");
    assert.equal(bridge.getActiveStroke(1), null);

    const done = bridge.completedStrokes();
    assert.equal(done.length, 1);
    assert.equal(done[0]!.peakPressure01, 0.8);
    assert.equal(bridge.handleLeave(1), null); // already gone
  });

  it("tracks eraser strokes and multiple pointers independently", () => {
    const bridge = new StylusPenBridge();
    bridge.handle({ pointerId: 1, x: 0.1, y: 0.1, pressure: 0.4, buttons: { tip: true, barrel: false, eraser: true } });
    bridge.handle({ pointerId: 2, x: 0.9, y: 0.9 }); // hover on a second pen
    assert.equal(bridge.activeStrokes().length, 2);
    assert.equal(bridge.getActiveStroke(1)?.sawEraser, true);
    assert.equal(bridge.getActiveStroke(2)?.state, "hover");
    const up = bridge.handle({ pointerId: 1, x: 0.1, y: 0.1, phase: "up" });
    assert.equal(up.transition, "contact->idle");
    assert.equal(up.synthesizedRelease, false);
    assert.equal(bridge.activeStrokes().length, 1);
    assert.equal(bridge.completedStrokes().length, 1);
  });

  it("explicit up completes the stroke; next contact starts a fresh one", () => {
    const bridge = new StylusPenBridge();
    bridge.handle({ x: 0.5, y: 0.5, pressure: 0.3 });
    bridge.handle({ x: 0.5, y: 0.5, phase: "up" });
    assert.equal(bridge.completedStrokes().length, 1);
    const again = bridge.handle({ x: 0.5, y: 0.5, pressure: 0.9 });
    assert.equal(again.transition, "idle->contact");
    assert.equal(again.stroke.samples, 1);
    assert.equal(again.stroke.contactEntries, 1);
  });
});

// ---------------------------------------------------------------------------
// MacroComboEngine
// ---------------------------------------------------------------------------

describe("MacroComboEngine — step vocabularies & validation", () => {
  it("normalizes the down/up/delayMs vocabulary", () => {
    const steps = normalizeMacroSteps([
      { action: "down", key: "w" },
      { delayMs: 40 },
      { action: "up", key: "W" },
    ]);
    assert.deepEqual(steps.map((s) => s.action), ["key_down", "delay", "key_up"]);
    assert.equal(steps[0]!.key, "W");
    assert.equal(steps[1]!.delayMs, 40);
  });

  it("normalizes the §6.6 action vocabulary incl. combos and mouse", () => {
    const steps = normalizeMacroSteps([
      { action: "key_down", key: "Ctrl" },
      { action: "combo_press", keys: ["Alt", "Tab"] },
      { action: "combo_release", keys: "Alt+Tab" },
      { action: "mouse_click", button: "right" },
      { action: "wheel", deltaY: -3 },
      "Space",
    ]);
    assert.deepEqual(steps.map((s) => s.action), [
      "key_down", "combo_press", "combo_release", "mouse_click", "wheel", "key_tap",
    ]);
    assert.deepEqual(steps[1]!.keys, ["AltLeft", "Tab"]);
    assert.equal(steps[3]!.button, "right");
    assert.equal(steps[4]!.deltaY, -3);
    assert.equal(steps[5]!.key, "Space");
  });

  it("rejects malformed steps loudly", () => {
    assert.throws(() => normalizeMacroSteps([]), TypeError);
    assert.throws(() => normalizeMacroSteps("nope" as never), TypeError);
    assert.throws(() => normalizeMacroSteps([{ action: "explode", key: "A" }]), TypeError);
    assert.throws(() => normalizeMacroSteps([{ action: "key_down" }]), TypeError);
    assert.throws(() => normalizeMacroSteps([{ action: "delay", delayMs: -1 }]), RangeError);
    assert.throws(() => normalizeMacroSteps([{ action: "delay" }]), TypeError);
    assert.throws(() => normalizeMacroSteps([{ action: "key_tap", key: "A", repeats: 0 }]), RangeError);
    assert.throws(() => normalizeMacroSteps([{ action: "mouse_click", button: "thumb" }]), RangeError);
  });

  it("bounds nesting depth, step count, repeats and delays (no infinite loops)", () => {
    const engine = new MacroComboEngine({ maxDepth: 2, maxSteps: 4, maxExpandedSteps: 5 });
    assert.throws(
      () => engine.expand([{ action: "macro", steps: [{ action: "macro", steps: [{ action: "macro", steps: [{ action: "key_tap", key: "A" }] }] }] }]),
      MacroLimitError,
    );
    assert.throws(
      () => engine.expand([{ action: "macro", steps: ["A", "B", "C", "D", "E"] }]),
      MacroLimitError,
    );
    assert.throws(
      () => engine.schedule([{ action: "key_tap", key: "A", repeats: 10 }]),
      MacroLimitError,
    );
    const deep = new MacroComboEngine({ maxDelayMs: 100 });
    assert.throws(() => deep.expand([{ action: "delay", delayMs: 101 }]), MacroLimitError);
  });
});

describe("MacroComboEngine — scheduling & timed execution", () => {
  it("schedule() timestamps events by cumulative delays with monotonic kseq", () => {
    const engine = new MacroComboEngine();
    const { events, durationMs } = engine.schedule([
      { action: "down", key: "A" },
      { action: "delay", delayMs: 30 },
      { action: "tap", key: "B" },
      { action: "up", key: "A" },
    ]);
    assert.equal(durationMs, 30);
    assert.deepEqual(events.map((e) => e.kseq), [1, 2, 3, 4]);
    assert.deepEqual(events.map((e) => e.atMs), [0, 30, 30, 30]);
    assert.deepEqual(events.map((e) => e.key), ["A", "B", "B", "A"]);
    assert.equal(events[0]!.kind, "virtual_keys_press");
    assert.equal(events[3]!.kind, "virtual_keys_release");
  });

  it("schedule() honors isMacroReplace by leading with the trigger key-up", () => {
    const engine = new MacroComboEngine();
    const { events } = engine.schedule(
      { steps: [{ action: "key_tap", key: "A" }], isMacroReplace: true },
      { triggerKey: "X" },
    );
    assert.equal(events[0]!.action, "key_up");
    assert.equal(events[0]!.key, "X");
    assert.equal(events.length, 3);
  });

  it("run() awaits injected sleeps for delay steps", async () => {
    const sleeps: number[] = [];
    const engine = new MacroComboEngine({
      sleep: async (ms) => { sleeps.push(ms); },
      now: () => 5000,
    });
    const result = await engine.run([
      { action: "key_tap", key: "A" },
      { action: "delay", delayMs: 25 },
      { action: "key_tap", key: "B" },
    ]);
    assert.deepEqual(sleeps, [25]);
    assert.equal(result.aborted, false);
    assert.equal(result.stepsExecuted, 3);
    assert.deepEqual(result.events.map((e) => e.key), ["A", "A", "B", "B"]);
    assert.ok(result.events.every((e) => e.atMs === 5000));
  });

  it("run() with isMacroReplace releases a held trigger before firing", async () => {
    const engine = new MacroComboEngine({ sleep: async () => {}, now: () => 0 });
    await engine.run([{ action: "key_down", key: "X" }]);
    assert.deepEqual(engine.getHeldKeys(), ["X"]);
    const result = await engine.run(
      { steps: [{ action: "key_tap", key: "A" }], isMacroReplace: true },
      { triggerKey: "X" },
    );
    assert.equal(result.replacedTrigger, true);
    assert.equal(result.events[0]!.action, "key_up");
    assert.equal(result.events[0]!.key, "X");
    assert.deepEqual(engine.getHeldKeys(), []);
  });

  it("turbo steps repeat on their interval through the sleeper", async () => {
    const sleeps: number[] = [];
    const engine = new MacroComboEngine({ sleep: async (ms) => { sleeps.push(ms); }, now: () => 0 });
    const result = await engine.run([
      { action: "key_tap", key: "A", repeats: 3, turboMs: 10 },
      { action: "key_down", key: "B" },
    ]);
    assert.deepEqual(sleeps, [10, 10]);
    assert.deepEqual(engine.getHeldKeys(), ["B"]);
    assert.equal(result.events.filter((e) => e.key === "A" && e.kind === "virtual_keys_press").length, 3);
    // Blur releases the still-held B.
    const released = engine.handleBlur();
    assert.deepEqual(released.map((e) => e.key), ["B"]);
    assert.deepEqual(engine.getHeldKeys(), []);
  });
});

describe("MacroComboEngine — abort, cancel-on-blur, press-and-lock", () => {
  it("abort() mid-delay stops the macro and releases held keys", async () => {
    const engine = new MacroComboEngine({
      sleep: async () => { engine.abort("user-cancel"); },
      now: () => 0,
    });
    const result = await engine.run([
      { action: "key_down", key: "A" },
      { action: "delay", delayMs: 50 },
      { action: "key_tap", key: "B" },
    ]);
    assert.equal(result.aborted, true);
    assert.equal(result.abortReason, "user-cancel");
    assert.deepEqual(result.events.map((e) => `${e.action}:${e.key}`), ["key_down:A", "key_up:A"]);
    assert.deepEqual(engine.getHeldKeys(), []);
  });

  it("AbortSignal stops execution at the next step boundary", async () => {
    const ac = new AbortController();
    const engine = new MacroComboEngine({
      sleep: async () => { ac.abort(); },
      now: () => 0,
    });
    const result = await engine.run(
      [{ action: "delay", delayMs: 5 }, { action: "key_tap", key: "A" }],
      { signal: ac.signal },
    );
    assert.equal(result.aborted, true);
    assert.equal(result.events.length, 0);
  });

  it("cancel-on-blur during a delay emits the held-key release immediately", async () => {
    const engine = new MacroComboEngine({
      sleep: async () => { engine.handleBlur(); },
      now: () => 0,
    });
    const result = await engine.run([
      { action: "key_down", key: "C" },
      { action: "delay", delayMs: 50 },
      { action: "key_tap", key: "D" },
    ]);
    assert.equal(result.aborted, true);
    assert.equal(result.abortReason, "blur");
    assert.deepEqual(result.events.map((e) => e.key), ["C"]); // only the down made it into run's list
    const drained = engine.drainEvents();
    assert.ok(drained.some((e) => e.action === "key_up" && e.key === "C"));
    assert.deepEqual(engine.getHeldKeys(), []);
  });

  it("turboTap repeats until stopped, hard-capped by maxRepeats", async () => {
    let sleepCount = 0;
    let handleStop: (() => void) | null = null;
    const engine = new MacroComboEngine({
      sleep: async () => {
        sleepCount++;
        if (sleepCount === 3) handleStop?.();
      },
      now: () => 0,
    });
    const handle = engine.turboTap("A", { intervalMs: 10 });
    handleStop = handle.stop;
    const events = await handle.promise;
    assert.equal(events.filter((e) => e.kind === "virtual_keys_press").length, 3);
    assert.equal(sleepCount, 3);

    const capped = new MacroComboEngine({ sleep: async () => {}, now: () => 0 });
    const cappedEvents = await capped.turboTap("B", { intervalMs: 0, maxRepeats: 4 }).promise;
    assert.equal(cappedEvents.filter((e) => e.kind === "virtual_keys_press").length, 4);
    assert.throws(() => capped.turboTap("B", { maxRepeats: 999999 }), MacroLimitError);
  });

  it("pressAndLock toggles a latched key down and back up", async () => {
    const engine = new MacroComboEngine({ sleep: async () => {}, now: () => 0 });
    const on = engine.togglePressAndLock("Shift");
    assert.equal(on.locked, true);
    assert.equal(engine.isLocked("ShiftLeft"), true);
    assert.deepEqual(engine.getHeldKeys(), ["ShiftLeft"]);
    const off = engine.togglePressAndLock("Shift");
    assert.equal(off.locked, false);
    assert.deepEqual(engine.getHeldKeys(), []);
    assert.equal(off.events[0]!.action, "key_up");
  });
});

// ---------------------------------------------------------------------------
// MultiTouchDispatcher
// ---------------------------------------------------------------------------

describe("MultiTouchDispatcher — validation & contact tracking", () => {
  it("normalizes points (0..1 -> 0..32767) and maps phase aliases", () => {
    const ev = normalizeMultiTouchEvent({
      points: [
        { id: 1, x: 0.5, y: 0.25, phase: "down", pressure: 0.7 },
        { id: 2, x: 0.9, y: 0.8, phase: "move", pressure: 1 },
      ],
    }, { coordinateSpace: "normalized" });
    assert.equal(ev.kind, "touch_event");
    assert.equal(ev.points[1]!.phase, "move");
    assert.equal(ev.points[0]!.x, 16384);
    assert.equal(ev.points[0]!.phase, "start");
    assert.equal(ev.points[0]!.pressure, 0.7);
    void ev;
  });

  it("rejects malformed multi-touch payloads", () => {
    assert.throws(() => normalizeMultiTouchEvent({ points: [] }), TypeError);
    assert.throws(() => normalizeMultiTouchEvent({}), TypeError);
    assert.throws(
      () => normalizeMultiTouchEvent({ points: [{ id: 1, x: 0.1, y: 0.1, phase: "start" }, { id: 1, x: 0.2, y: 0.2, phase: "start" }] }),
      /duplicate contact id/,
    );
    assert.throws(
      () => normalizeMultiTouchEvent({ points: [{ id: -1, x: 0.1, y: 0.1, phase: "start" }] }),
      RangeError,
    );
    assert.throws(
      () => normalizeMultiTouchEvent({ points: [{ id: 1, x: 0.1, y: 0.1, phase: "hover" }] }),
      RangeError,
    );
    assert.throws(
      () => normalizeMultiTouchEvent({ points: [{ id: 1, x: 0.1, y: 0.1, phase: "start", pressure: 1.5 }] }),
      RangeError,
    );
    assert.throws(
      () => normalizeMultiTouchEvent({ points: [{ id: 1, x: 2, y: 0.1, phase: "start" }] }, { coordinateSpace: "normalized" }),
      RangeError,
    );
  });

  it("tracks start/move/end cleanly with centroid + pinch summaries", () => {
    const d = new MultiTouchDispatcher();
    const r1 = d.dispatch({ points: [{ id: 1, x: 0.1, y: 0.1, phase: "start" }] });
    assert.equal(r1.activeCount, 1);
    assert.deepEqual(r1.centroid, { nx: 0.1, ny: 0.1 });
    assert.equal(r1.pinch, null);
    assert.equal(r1.event.points[0]!.pressure, 1); // active-touch default

    const r2 = d.dispatch({ points: [{ id: 2, x: 0.3, y: 0.1, phase: "start" }] });
    assert.equal(r2.activeCount, 2);
    assert.ok(Math.abs(r2.centroid!.nx - 0.2) < 1e-9);
    assert.ok(Math.abs(r2.pinch!.distance - 0.2) < 1e-9);
    assert.equal(r2.pinch!.scale, null); // first two-contact frame

    const r3 = d.dispatch({ points: [{ id: 2, x: 0.5, y: 0.1, phase: "move" }] });
    assert.ok(Math.abs(r3.pinch!.scale! - 2) < 1e-9); // spread doubled

    const r4 = d.dispatch({ points: [{ id: 1, x: 0.1, y: 0.1, phase: "end" }] });
    assert.equal(r4.activeCount, 1);
    assert.deepEqual(d.activeIds(), [2]);
    assert.equal(r4.pinch, null);

    const r5 = d.dispatch({ points: [{ id: 2, x: 0.5, y: 0.1, phase: "cancel" }] });
    assert.equal(r5.activeCount, 0);
    assert.equal(r5.centroid, null);
  });

  it("enforces the contact lifecycle (no double-start, no ghost move/end)", () => {
    const d = new MultiTouchDispatcher();
    d.dispatch({ points: [{ id: 1, x: 0.1, y: 0.1, phase: "start" }] });
    assert.throws(() => d.dispatch({ points: [{ id: 1, x: 0.2, y: 0.1, phase: "start" }] }), /already-active/);
    assert.throws(() => d.dispatch({ points: [{ id: 9, x: 0.2, y: 0.1, phase: "move" }] }), /unknown contact/);
    assert.throws(() => d.dispatch({ points: [{ id: 9, x: 0.2, y: 0.1, phase: "end" }] }), /unknown contact/);
    // Failed dispatches leave state untouched.
    assert.deepEqual(d.activeIds(), [1]);
  });

  it("caps simultaneous contacts and releaseAll cancels the survivors", () => {
    const d = new MultiTouchDispatcher({ maxContacts: 1 });
    d.dispatch({ points: [{ id: 1, x: 0.1, y: 0.1, phase: "down" }] });
    assert.throws(() => d.dispatch({ points: [{ id: 2, x: 0.2, y: 0.1, phase: "start" }] }), RangeError);
    const cancels = d.releaseAll();
    assert.deepEqual(cancels.map((c) => [c.id, c.phase]), [[1, "cancel"]]);
    assert.equal(d.activeCount, 0);
    assert.deepEqual(d.releaseAll(), []);
  });
});

// ---------------------------------------------------------------------------
// VKPlan
// ---------------------------------------------------------------------------

const SHIPPED_PLAN = [{
  config_info: { name: "默认方案", source: "" },
  virtual_keys: [
    {
      type: "direction_swipehold", label: "W+A+S+D", display_name: "wasd", description: "",
      icon: { position: { layout: "global", rel_x: 20.42, rel_y: 72.33 }, radius: 70, visibility: true },
    },
    {
      type: "single_key", label: "MOUSE_PRIMARY", display_name: "左键", description: "",
      icon: { position: { layout: "global", rel_x: 77.61, rel_y: 75.42 }, radius: 18, visibility: true },
      extra: { press_can_be_dragged: true, press_and_lock: false },
    },
    {
      type: "directional_mouse_scroll", label: "", display_name: "", description: "",
      icon: { position: { layout: "global", rel_x: 11, rel_y: 45 }, radius: 18, visibility: true },
      extra: { sensitivity: 50 },
    },
    {
      type: "macro_sequence", label: "COMBO1", display_name: "连招", description: "",
      icon: { position: { layout: "global", rel_x: 50, rel_y: 90 }, radius: 22, visibility: true },
      extra: {
        is_macro_replace: true,
        macro: [
          { action: "down", key: "W" },
          { delayMs: 40 },
          { action: "tap", key: "SPACE" },
          { action: "up", key: "W" },
        ],
      },
    },
  ],
}];

describe("VKPlan — shipped Android asset shape", () => {
  it("normalizes the snake_case asset (array and single-plan forms)", () => {
    const plans = normalizeVkPlans(SHIPPED_PLAN);
    assert.equal(plans.length, 1);
    const plan = plans[0]!;
    assert.equal(plan.name, "默认方案");
    assert.equal(plan.source, "");
    assert.equal(plan.virtualKeys.length, 4);

    const wasd = plan.virtualKeys[0]!;
    assert.equal(wasd.type, "direction_swipehold");
    assert.equal(wasd.label, "W+A+S+D");
    assert.equal(wasd.icon.position.relX, 20.42);
    assert.equal(wasd.icon.position.relY, 72.33);
    assert.equal(wasd.icon.radius, 70);

    assert.equal(plan.virtualKeys[1]!.extra?.pressCanBeDragged, true);
    assert.equal(plan.virtualKeys[1]!.extra?.pressAndLock, false);
    assert.equal(plan.virtualKeys[2]!.extra?.sensitivity, 50);
    assert.equal(plan.virtualKeys[2]!.label, ""); // scroll stick ships empty

    const macro = plan.virtualKeys[3]!;
    assert.equal(macro.type, "macro_sequence");
    assert.equal(macro.extra?.isMacroReplace, true);
    assert.deepEqual(macro.extra?.macro?.map((s) => s.action), ["key_down", "delay", "key_tap", "key_up"]);
    assert.equal(macro.extra?.macro?.[1]!.delayMs, 40);

    const single = normalizeVkPlan(SHIPPED_PLAN);
    assert.equal(single.name, "默认方案");
    assert.equal(validateVkPlan(plan).virtualKeys.length, 4); // camel round-trip
  });

  it("accepts the camelCase v11 shape with platform/version", () => {
    const plan = normalizeVkPlan({
      name: "FPS", source: "local", platform: "win", version: 3,
      virtualKeys: [{
        type: "combined_key", label: "CTRL+ALT+T", displayName: "终端",
        icon: { position: { layout: "global", relX: 10, relY: 10 }, radius: 18, visibility: false },
        extra: { combo: ["Ctrl", "Alt", "T"], turboMs: 80 },
      }],
    });
    assert.equal(plan.platform, "win");
    assert.equal(plan.version, 3);
    assert.equal(plan.virtualKeys[0]!.type, "combo"); // combined_key alias
    assert.deepEqual(plan.virtualKeys[0]!.extra?.combo?.map((c) => c.label), ["CtrlLeft", "AltLeft", "T"]);
    assert.equal(plan.virtualKeys[0]!.extra?.turboMs, 80);
    assert.equal(plan.virtualKeys[0]!.icon.visibility, false);
  });

  it("rejects malformed plans with field paths", () => {
    assert.throws(() => normalizeVkPlan({ virtualKeys: [] }), /name/);
    assert.throws(() => normalizeVkPlan({ name: "x" }), /virtual_keys/);
    assert.throws(() => normalizeVkPlan([{ name: "a", virtualKeys: [] }, { name: "b", virtualKeys: [] }]), TypeError);
    assert.throws(
      () => normalizeVkPlan({ name: "x", virtualKeys: [{ type: "bogus", label: "A", displayName: "a", icon: { position: { relX: 1, relY: 1 }, radius: 18, visibility: true } }] }),
      /type is unknown/,
    );
    assert.throws(
      () => normalizeVkPlan({ name: "x", virtualKeys: [{ type: "single_key", label: "A", displayName: "a", icon: { position: { rel_x: 101, rel_y: 1 }, radius: 18, visibility: true } }] }),
      /rel_x/,
    );
    assert.throws(
      () => normalizeVkPlan({ name: "x", virtualKeys: [{ type: "single_key", label: "A", displayName: "a", icon: { position: { rel_x: 1, rel_y: 1 }, radius: 0, visibility: true } }] }),
      /radius/,
    );
    assert.throws(
      () => normalizeVkPlan({ name: "x", platform: "amiga", virtualKeys: [] }),
      RangeError,
    );
    assert.throws(
      () => normalizeVkPlan({
        name: "x",
        virtualKeys: [{
          type: "macro_sequence", label: "M", displayName: "m",
          icon: { position: { relX: 1, relY: 1 }, radius: 18, visibility: true },
          extra: { macro: [{ action: "explode" }] },
        }],
      }),
      /extra\.macro/,
    );
  });
});
