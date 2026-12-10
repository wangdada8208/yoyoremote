/**
 * v8 UI keymap + pro-controls tests
 * (apps/controller/v8-keymap-studio.js, v8-pro-controls.js, v8-styles.css).
 *
 * Run via: node --test test/v8-ui-keymap-pro.test.ts
 *
 * Points:
 *  - KeymapStudioV2: 3 official presets, all 5 control types, rel_x/rel_y
 *    placement, Base64/JSON share-code roundtrip, joystick/macro/radial/
 *    scroll resolution, keymap.profile.sync emission.
 *  - ProControlsV8 sub-panels: 4 mouse modes + sensitivity, hardware cursor
 *    (system/RGBA/hidden + hotX/hotY), mic/audio mixer + AEC + VAD, process
 *    manager sort/search/kill-with-confirm, hotkey remapper persistence +
 *    conflicts, zero-trust TOTP/IP-allowlist/rekey/hash-chained audit.
 *  - CSS presence for every v8 panel area; zero JS errors on load.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Window } from "happy-dom";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const keymapPath = join(root, "apps", "controller", "v8-keymap-studio.js");
const proPath = join(root, "apps", "controller", "v8-pro-controls.js");
const cssPath = join(root, "apps", "controller", "v8-styles.css");
const keymapSource = readFileSync(keymapPath, "utf8");
const proSource = readFileSync(proPath, "utf8");
const cssSource = readFileSync(cssPath, "utf8");

function createEnv() {
  const win = new Window();
  const errors: unknown[] = [];
  const origError = (win as any).console?.error;
  if ((win as any).console) {
    (win as any).console.error = (...args: unknown[]) => errors.push(args);
  }
  // Modules declare everything plainly and keep `export` only at EOF, so the
  // sources eval cleanly as classic scripts; strip the two trailing export
  // statements for the happy-dom eval only (ES-module imports use the raw file).
  const stripExports = (src: string) =>
    src.replace(/^export \{[^}]*\};?\s*$/m, "").replace(/^export default .*;?\s*$/m, "");
  win.eval(stripExports(keymapSource));
  win.eval(stripExports(proSource));
  (win as any).__v8loadErrors = errors;
  if (origError) (win as any).console.error = origError;
  return win;
}

function makeStudio(win: InstanceType<typeof Window>, opts: Record<string, unknown> = {}) {
  const stage = win.document.createElement("div");
  win.document.body.append(stage);
  return new (win as any).YoYoKeymapStudioV8.KeymapStudioV2({
    doc: win.document,
    stageEl: stage,
    roomId: "room-v8-ui",
    ...(opts as any),
  });
}

function makePro(win: InstanceType<typeof Window>, opts: Record<string, unknown> = {}) {
  const host = win.document.createElement("div");
  win.document.body.append(host);
  return new (win as any).YoYoProControlsV8({
    doc: win.document,
    rootEl: host,
    roomId: "room-v8-ui",
    ...(opts as any),
  });
}

/* ------------------------------------------------------------------ */
/* Module surfaces + zero-error load                                   */
/* ------------------------------------------------------------------ */

test("v8 modules load under happy-dom with zero JS errors", () => {
  const win = createEnv();
  assert.equal((win as any).__v8loadErrors.length, 0);
  assert.ok((win as any).YoYoKeymapStudioV8, "window.YoYoKeymapStudioV8");
  assert.equal(typeof (win as any).YoYoKeymapStudioV8.KeymapStudioV2, "function");
  assert.ok((win as any).YoYoProControlsV8, "window.YoYoProControlsV8");
  assert.equal(typeof (win as any).YoYoProControlsV8, "function");
  for (const sub of ["MouseModeSwitcher", "HardwareCursorOverlay", "AudioMixer", "ProcessManager", "HotkeyRemapper", "SecurityPanel"]) {
    assert.equal(typeof (win as any).YoYoProControlsV8[sub], "function", `ProControlsV8.${sub}`);
  }
  win.close();
});

test("ES module exports resolve KeymapStudioV2 and ProControlsV8", async () => {
  const km = await import("../apps/controller/v8-keymap-studio.js");
  assert.equal(typeof (km as any).KeymapStudioV2, "function");
  assert.deepEqual((km as any).KEYMAP_CONTROL_TYPES, [
    "single_key", "direction_swipehold", "directional_mouse_scroll", "macro_sequence", "radial_wheel",
  ]);
  assert.equal((km as any).KEYMAP_SHARE_PREFIX, "YYK8:");
  const pro = await import("../apps/controller/v8-pro-controls.js");
  assert.equal(typeof (pro as any).ProControlsV8, "function");
  assert.deepEqual((pro as any).V8_MOUSE_MODES, ["pad_touch", "virtual_mouse", "simulate_mouse", "smart_mouse"]);
});

/* ------------------------------------------------------------------ */
/* KeymapStudioV2 — presets & control types                            */
/* ------------------------------------------------------------------ */

test("KeymapStudioV2 exposes the 3 official presets with all bindings", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  assert.deepEqual([...studio.listPresets()], ["FPS Shooter", "MOBA Arena", "MMO Productivity"]);
  for (const name of ["FPS Shooter", "MOBA Arena", "MMO Productivity"]) {
    const preset = studio.getPreset(name);
    assert.ok(preset, `preset ${name}`);
    assert.ok(preset.bindings.length >= 7, `${name} has bindings`);
    const kinds = new Set(preset.bindings.map((b: any) => b.type));
    for (const kind of ["single_key", "direction_swipehold", "directional_mouse_scroll", "macro_sequence", "radial_wheel"]) {
      assert.ok(kinds.has(kind), `${name} includes ${kind}`);
    }
    for (const b of preset.bindings) {
      assert.ok(Number.isFinite(b.rel_x) && b.rel_x >= 0 && b.rel_x <= 100, `${name} rel_x in range`);
      assert.ok(Number.isFinite(b.rel_y) && b.rel_y >= 0 && b.rel_y <= 100, `${name} rel_y in range`);
    }
  }
  win.close();
});

test("applyPreset loads FPS Shooter and renders overlay keys", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  const applied = studio.applyPreset("FPS Shooter");
  assert.equal(applied, "FPS Shooter");
  assert.equal(studio.profileName, "FPS Shooter");
  assert.equal(studio.getProfile().name, "FPS Shooter");
  const keys = win.document.querySelectorAll(".v8-keymap-key");
  assert.ok(keys.length >= 7, "overlay renders preset keys");
  const types = new Set(Array.from(keys).map((el: any) => el.getAttribute("data-type")));
  assert.ok(types.has("direction_swipehold"));
  assert.ok(types.has("radial_wheel"));
  assert.ok(types.has("macro_sequence"));
  assert.ok(types.has("directional_mouse_scroll"));
  assert.ok(types.has("single_key"));
  win.close();
});

test("applyPreset accepts aliases and rejects unknown presets", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  assert.equal(studio.applyPreset("fps"), "FPS Shooter");
  assert.equal(studio.applyPreset("MOBA"), "MOBA Arena");
  assert.equal(studio.applyPreset("mmo productivity"), "MMO Productivity");
  assert.equal(studio.applyPreset("Nope Game"), null);
  win.close();
});

/* ------------------------------------------------------------------ */
/* KeymapStudioV2 — share codes, sync, placement                       */
/* ------------------------------------------------------------------ */

test("share code Base64 roundtrip preserves profile and placements", () => {
  const win = createEnv();
  const a = makeStudio(win);
  a.applyPreset("MOBA Arena");
  const code = a.exportShareCode();
  assert.ok(code.startsWith("YYK8:"), "share code has prefix");
  assert.ok(!code.includes("+") && !code.includes("/"), "share code is url-safe base64");

  const b = makeStudio(win);
  const res = b.importShareCode(code);
  assert.equal(res.ok, true);
  assert.equal(b.getProfile().name, "MOBA Arena");
  assert.equal(b.getBindings().length, a.getBindings().length);
  assert.deepEqual(
    b.getBindings().map((x: any) => [x.type, x.rel_x, x.rel_y]),
    a.getBindings().map((x: any) => [x.type, x.rel_x, x.rel_y]),
  );
  win.close();
});

test("share code JSON export/import roundtrip", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  studio.applyPreset("FPS Shooter");
  const json = studio.exportJSON();
  const parsed = JSON.parse(json);
  assert.equal(parsed.kind, "yoyo-keymap-profile");
  assert.ok(Array.isArray(parsed.bindings));

  const other = makeStudio(win);
  const res = other.importJSON(json);
  assert.equal(res.ok, true);
  assert.equal(other.getProfile().name, "FPS Shooter");
  assert.equal(other.getBindings().length, studio.getBindings().length);

  const bad = other.importJSON("{not json");
  assert.equal(bad.ok, false);
  const badCode = other.importShareCode("YYK8:%%%invalid%%%");
  assert.equal(badCode.ok, false);
  win.close();
});

test("sync emits a valid keymap.profile.sync message via hook and event", () => {
  const win = createEnv();
  const sent: any[] = [];
  const events: any[] = [];
  win.document.addEventListener("keymap.profile.sync", (ev: any) => events.push(ev.detail));
  const studio = makeStudio(win, { hooks: { send: (m: any) => sent.push(m) } });
  studio.applyPreset("MMO Productivity");
  const msg = studio.sync();
  assert.ok(msg);
  assert.equal(msg.v, 1);
  assert.equal(msg.type, "keymap.profile.sync");
  assert.equal(msg.roomId, "room-v8-ui");
  assert.equal(msg.name, "MMO Productivity");
  assert.ok(Array.isArray(msg.bindings) && msg.bindings.length >= 7);
  for (const b of msg.bindings) {
    assert.ok(typeof b.source === "string" && b.source.length > 0);
    assert.ok(msg && b.action && typeof b.action.kind === "string");
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "keymap.profile.sync");
  assert.equal(events.length, 1);
  win.close();
});

test("interactive placement: moveBinding clamps rel_x/rel_y to 0..100 percent", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  const added = studio.addBinding({
    type: "single_key", label: "Jump", key: "Space", rel_x: 50, rel_y: 50,
  });
  assert.equal(added.rel_x, 50);
  const clamped = studio.moveBinding(added.id, 140, -25);
  assert.equal(clamped.rel_x, 100);
  assert.equal(clamped.rel_y, 0);
  const el = win.document.querySelector(`[data-binding-id="${added.id}"]`);
  assert.ok(el, "overlay element exists");
  assert.equal((el as HTMLElement).style.left, "100%");
  assert.equal((el as HTMLElement).style.top, "0%");
  win.close();
});

test("addBinding normalizes all 5 control types with typed extras", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  const single = studio.addBinding({ type: "single_key", label: "Fire", key: "MouseLeft", rel_x: 88, rel_y: 70 });
  assert.equal(single.action.kind, "single_key");
  assert.equal(single.action.key, "MouseLeft");

  const stick = studio.addBinding({ type: "direction_swipehold", label: "Move", rel_x: 15, rel_y: 70 });
  assert.deepEqual([...stick.action.keys], ["KeyW", "KeyA", "KeyS", "KeyD"]);
  assert.equal(stick.extra.directions.up, "KeyW");

  const scroll = studio.addBinding({ type: "directional_mouse_scroll", label: "Zoom", rel_x: 60, rel_y: 20, delta: 5, sensitivity: 80 });
  assert.equal(scroll.action.delta, 5);
  assert.equal(scroll.action.sensitivity, 80);

  const macro = studio.addBinding({
    type: "macro_sequence", label: "Combo", rel_x: 30, rel_y: 20,
    steps: [
      { action: "key_press", key: "KeyQ", delayMs: 0 },
      { action: "delay", delayMs: 200 },
      { action: "key_press", key: "KeyW", delayMs: 50 },
    ],
  });
  assert.equal(macro.action.steps.length, 3);
  assert.equal(studio.macroTotalDelayMs(macro.id), 250);

  const radial = studio.addBinding({
    type: "radial_wheel", label: "Abilities", rel_x: 80, rel_y: 30, wheelSegments: 4,
    segments: [
      { label: "Q", key: "KeyQ" }, { label: "W", key: "KeyW" },
      { label: "E", key: "KeyE" }, { label: "R", key: "KeyR" },
    ],
  });
  assert.equal(radial.action.wheelSegments, 4);
  assert.equal(radial.action.segments.length, 4);
  assert.deepEqual([...radial.action.keys], ["KeyQ", "KeyW", "KeyE", "KeyR"]);

  assert.equal(studio.getBindings().length, 5);
  assert.equal(studio.bindingsByType("macro_sequence").length, 1);
  win.close();
});

/* ------------------------------------------------------------------ */
/* KeymapStudioV2 — joystick / macro / radial / scroll resolution      */
/* ------------------------------------------------------------------ */

test("virtual joystick resolves WASD directions with deadzone", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  const stick = studio.addBinding({ type: "direction_swipehold", label: "Move", rel_x: 15, rel_y: 70 });

  const up = studio.resolveJoystick(stick.id, 0, -1);
  assert.equal(up.vertical, "up");
  assert.equal(up.key, "KeyW");
  const down = studio.resolveJoystick(stick.id, 0, 1);
  assert.equal(down.key, "KeyS");
  const left = studio.resolveJoystick(stick.id, -1, 0);
  assert.equal(left.horizontal, "left");
  assert.equal(left.key, "KeyA");
  const right = studio.resolveJoystick(stick.id, 1, 0);
  assert.equal(right.key, "KeyD");
  const idle = studio.resolveJoystick(stick.id, 0.05, 0.05);
  assert.equal(idle.key, null);
  assert.equal(idle.magnitude < 0.15, true);
  const diag = studio.resolveJoystick(stick.id, -0.9, -0.9);
  assert.ok(diag.magnitude <= 1);
  assert.ok(diag.keys.length >= 1);
  win.close();
});

test("macro_sequence executes timed steps in order via hooks", () => {
  const win = createEnv();
  const stepped: any[] = [];
  const studio = makeStudio(win, { hooks: { onMacroStep: (s: any) => stepped.push(s) } });
  const macro = studio.addBinding({
    type: "macro_sequence", label: "Burst", rel_x: 50, rel_y: 50,
    steps: [
      { action: "key_press", key: "Digit1", delayMs: 0 },
      { action: "delay", delayMs: 120 },
      { action: "key_press", key: "Digit2", delayMs: 0 },
    ],
  });
  const payload = studio.pressBinding(macro.id);
  assert.equal(payload.type, "macro_sequence");
  assert.equal(payload.steps.length, 3);
  assert.equal(payload.totalDelayMs, 120);
  assert.deepEqual(stepped.map((s: any) => s.action), ["key_press", "delay", "key_press"]);
  assert.equal(stepped[2].key, "Digit2");
  win.close();
});

test("radial wheel resolves segments by angle with wrap-around", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  const radial = studio.addBinding({
    type: "radial_wheel", label: "Wheel", rel_x: 50, rel_y: 50, wheelSegments: 4,
    segments: [
      { label: "North", key: "KeyW" }, { label: "East", key: "KeyD" },
      { label: "South", key: "KeyS" }, { label: "West", key: "KeyA" },
    ],
  });
  assert.equal(studio.resolveRadialSegment(radial.id, 10).label, "North");
  assert.equal(studio.resolveRadialSegment(radial.id, 100).label, "East");
  assert.equal(studio.resolveRadialSegment(radial.id, 190).label, "South");
  assert.equal(studio.resolveRadialSegment(radial.id, 280).label, "West");
  assert.equal(studio.resolveRadialSegment(radial.id, 370).label, "North", "wraps past 360");
  assert.equal(studio.resolveRadialSegment(radial.id, -80).label, "West", "negative wraps");
  const payload = studio.pressBinding(radial.id, { angleDeg: 100 });
  assert.equal(payload.key, "KeyD");
  win.close();
});

test("directional_mouse_scroll scales tick delta by sensitivity", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  const scroll = studio.addBinding({
    type: "directional_mouse_scroll", label: "Zoom", rel_x: 50, rel_y: 50, delta: 3, sensitivity: 100,
  });
  assert.equal(studio.computeWheelDelta(scroll.id, 1), 6);
  assert.equal(studio.computeWheelDelta(scroll.id, -2), -12);
  const payload = studio.pressBinding(scroll.id, { ticks: 2 });
  assert.equal(payload.delta, 12);
  assert.equal(payload.sensitivity, 100);
  win.close();
});

test("KeymapStudioV2 destroy clears the stage", () => {
  const win = createEnv();
  const studio = makeStudio(win);
  studio.applyPreset("FPS Shooter");
  assert.ok(win.document.querySelectorAll(".v8-keymap-key").length > 0);
  studio.destroy();
  assert.equal(win.document.querySelectorAll(".v8-keymap-key").length, 0);
  win.close();
});

/* ------------------------------------------------------------------ */
/* ProControlsV8 — mouse modes + hardware cursor                       */
/* ------------------------------------------------------------------ */

test("ProControlsV8 exposes all six sub-panels on one facade", () => {
  const win = createEnv();
  const pro = makePro(win);
  for (const key of ["mouseModes", "hardwareCursor", "audioMixer", "processManager", "hotkeyRemapper", "securityPanel"]) {
    assert.ok(pro[key], `pro.${key}`);
  }
  win.close();
});

test("MouseModeSwitcher cycles all 4 modes and emits input.mouse_mode", () => {
  const win = createEnv();
  const sent: any[] = [];
  const pro = makePro(win, { hooks: { send: (m: any) => sent.push(m) } });
  for (const mode of ["pad_touch", "virtual_mouse", "simulate_mouse", "smart_mouse"]) {
    assert.equal(pro.mouseModes.setMode(mode), true);
    assert.equal(pro.mouseModes.getMode(), mode);
    assert.equal(pro.getMouseMode(), mode);
    const last = sent[sent.length - 1];
    assert.equal(last.type, "input.mouse_mode");
    assert.equal(last.mode, mode);
    assert.equal(last.v, 1);
  }
  assert.equal(sent.length, 4);
  assert.equal(pro.mouseModes.setMode("bogus_mode"), false);
  const active = win.document.querySelector('.v8-mode-btn[data-mode="smart_mouse"]');
  assert.ok(active && active.classList.contains("is-active"));
  win.close();
});

test("MouseModeSwitcher sensitivity slider clamps 0.1..5 and re-emits", () => {
  const win = createEnv();
  const sent: any[] = [];
  const pro = makePro(win, { hooks: { send: (m: any) => sent.push(m) } });
  assert.equal(pro.mouseModes.setSensitivity(2.5), 2.5);
  assert.equal(sent[sent.length - 1].sensitivity, 2.5);
  assert.equal(pro.mouseModes.setSensitivity(99), 5);
  assert.equal(pro.mouseModes.setSensitivity(0), 0.1);
  assert.equal(pro.mouseModes.setSensitivity(1.5, true), 1.5);
  const slider = win.document.querySelector("[data-sensitivity]") as HTMLInputElement;
  assert.ok(slider);
  slider.value = "3";
  slider.dispatchEvent(new win.Event("input", { bubbles: true }));
  assert.equal(pro.mouseModes.sensitivity, 3);
  win.close();
});

test("HardwareCursorOverlay applies system cursor with exact hotspot offsets", () => {
  const win = createEnv();
  const pro = makePro(win);
  const cursor = pro.hardwareCursor;
  const applied = cursor.applyShape({
    shapeId: 42, format: "system", systemCursorId: 1, width: 0, height: 0, hotX: 4, hotY: 6,
  });
  assert.equal(applied.format, "system");
  assert.equal(applied.hotX, 4);
  assert.equal(applied.hotY, 6);
  const el = win.document.querySelector("[data-v8-hardware-cursor]") as HTMLElement;
  assert.ok(el);
  assert.equal(el.getAttribute("data-hot-x"), "4");
  assert.equal(el.getAttribute("data-hot-y"), "6");
  assert.equal(el.getAttribute("data-system-cursor"), "crosshair");
  assert.equal(el.style.marginLeft, "-4px");
  assert.equal(el.style.marginTop, "-6px");
  assert.equal(el.style.display, "block");
  assert.equal(cursor.isVisible(), true);
  win.close();
});

test("HardwareCursorOverlay renders RGBA pixels and hides on hidden format", () => {
  const win = createEnv();
  const pro = makePro(win);
  const cursor = pro.hardwareCursor;
  const pixels = new Uint8Array([
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 255, 255, 255, 0, 255,
  ]);
  cursor.applyShape({ shapeId: 7, format: "rgba", width: 2, height: 2, hotX: 1, hotY: 1, pixels });
  let el = win.document.querySelector("[data-v8-hardware-cursor]") as HTMLElement;
  assert.equal(el.getAttribute("data-format"), "rgba");
  assert.equal(el.style.display, "block");
  const canvas = win.document.querySelector("[data-cursor-canvas]") as HTMLCanvasElement;
  assert.ok(canvas);
  assert.equal(canvas.width, 2);
  assert.equal(canvas.height, 2);

  cursor.applyShape({ shapeId: 8, format: "hidden", width: 0, height: 0, hotX: 0, hotY: 0 });
  el = win.document.querySelector("[data-v8-hardware-cursor]") as HTMLElement;
  assert.equal(el.style.display, "none");
  assert.equal(cursor.isVisible(), false);

  cursor.setPosition(120, 80);
  assert.deepEqual(cursor.x === 120 && cursor.y === 80 ? { x: cursor.x, y: cursor.y } : null, { x: 120, y: 80 });
  assert.equal(el.style.left, "120px");
  assert.equal(el.style.top, "80px");
  win.close();
});

/* ------------------------------------------------------------------ */
/* ProControlsV8 — audio mixer                                         */
/* ------------------------------------------------------------------ */

test("AudioMixer mic toggle, volumes, AEC and VAD indicator", () => {
  const win = createEnv();
  const sent: any[] = [];
  const pro = makePro(win, { hooks: { send: (m: any) => sent.push(m) } });
  const mixer = pro.audioMixer;

  const on = mixer.setMicEnabled(true);
  assert.equal(on.micEnabled, true);
  assert.equal(sent[sent.length - 1].type, "audio.mic.state");
  assert.equal(sent[sent.length - 1].enabled, true);

  mixer.setMasterGain(1.6);
  assert.equal(mixer.masterGain, 1.6);
  let last = sent[sent.length - 1];
  assert.equal(last.type, "audio.mixer.set");
  assert.equal(last.masterGain, 1.6);

  mixer.setMicGain(0.5);
  assert.equal(mixer.micGain, 0.5);
  assert.equal(sent[sent.length - 1].micGain, 0.5);

  mixer.setMasterGain(99);
  assert.equal(mixer.masterGain, 2, "master gain clamps to 2");

  mixer.setAecEnabled(false);
  assert.equal(mixer.aecEnabled, false);
  assert.equal(sent[sent.length - 1].aecEnabled, false);
  const aecBtn = win.document.querySelector("[data-aec-toggle]") as HTMLElement;
  assert.equal(aecBtn.textContent, "AEC: Off");

  assert.equal(mixer.setVadLevel(0.9), true);
  assert.equal(mixer.vadActive, true);
  const vad = win.document.querySelector("[data-vad-indicator]") as HTMLElement;
  assert.ok(vad.classList.contains("is-active"));
  assert.equal(mixer.setVadLevel(0.1), false);
  assert.equal(mixer.vadActive, false);

  mixer.toggleMic();
  assert.equal(mixer.micEnabled, false);
  assert.equal(sent[sent.length - 1].enabled, false);

  const masterSlider = win.document.querySelector("[data-master-volume]") as HTMLInputElement;
  masterSlider.value = "0.25";
  masterSlider.dispatchEvent(new win.Event("input", { bubbles: true }));
  assert.equal(mixer.masterGain, 0.25);
  win.close();
});

/* ------------------------------------------------------------------ */
/* ProControlsV8 — process manager                                     */
/* ------------------------------------------------------------------ */

function sampleProcesses() {
  return [
    { pid: 101, name: "code", cpuPct: 12.4, memMb: 850, user: "dev" },
    { pid: 202, name: "chrome", cpuPct: 68.1, memMb: 1400, user: "dev" },
    { pid: 303, name: "sshd", cpuPct: 0.2, memMb: 18, user: "root" },
    { pid: 404, name: "ffmpeg", cpuPct: 33.9, memMb: 420, user: "dev" },
  ];
}

test("ProcessManager sorts by CPU desc and MEM desc, filters by search", () => {
  const win = createEnv();
  const pro = makePro(win);
  const pm = pro.processManager;
  pm.setProcesses(sampleProcesses());
  assert.deepEqual([...pm.getVisibleProcesses().map((p: any) => p.pid)], [202, 404, 101, 303], "CPU desc default");

  pm.setSort("memMb");
  assert.deepEqual([...pm.getVisibleProcesses().map((p: any) => p.pid)], [202, 101, 404, 303], "MEM desc");

  pm.setSort("cpuPct");
  pm.setFilter("chrom");
  assert.deepEqual([...pm.getVisibleProcesses().map((p: any) => p.pid)], [202]);
  pm.setFilter("404");
  assert.deepEqual([...pm.getVisibleProcesses().map((p: any) => p.pid)], [404]);
  pm.setFilter("");
  assert.equal(pm.getVisibleProcesses().length, 4);

  const rows = win.document.querySelectorAll(".v8-proc-row");
  assert.equal(rows.length, 4);
  assert.ok(win.document.querySelector('[data-kill-pid="202"]'), "kill buttons rendered");
  win.close();
});

test("ProcessManager Kill requires confirmation and emits proc.kill", () => {
  const win = createEnv();
  const sent: any[] = [];
  let confirmCalls = 0;
  const pro = makePro(win, {
    confirmKill: true,
    confirm: () => { confirmCalls += 1; return false; },
    hooks: { send: (m: any) => sent.push(m) },
  });
  const pm = pro.processManager;
  pm.setProcesses(sampleProcesses());

  const cancelled = pm.killProcess(202);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(confirmCalls, 1);
  assert.equal(sent.filter((m: any) => m.type === "proc.kill").length, 0);
  assert.equal(pm.processes.length, 4, "cancelled kill keeps process");

  const okPro = makePro(win, { confirmKill: false, hooks: { send: (m: any) => sent.push(m) } });
  okPro.processManager.setProcesses(sampleProcesses());
  const killed = okPro.processManager.killProcess(303, { signal: "KILL", force: true });
  assert.equal(killed.ok, true);
  assert.equal(killed.message.type, "proc.kill");
  assert.equal(killed.message.pid, 303);
  assert.equal(killed.message.signal, "KILL");
  assert.equal(killed.message.force, true);
  assert.equal(okPro.processManager.processes.length, 3);
  assert.equal(sent.filter((m: any) => m.type === "proc.kill").length, 1);
  win.close();
});

test("ProcessManager refresh emits proc.list.req", () => {
  const win = createEnv();
  const sent: any[] = [];
  const pro = makePro(win, { hooks: { send: (m: any) => sent.push(m) } });
  const msg = pro.processManager.refresh();
  assert.equal(msg.type, "proc.list.req");
  assert.equal(msg.roomId, "room-v8-ui");
  assert.equal(sent[0].type, "proc.list.req");
  win.close();
});

/* ------------------------------------------------------------------ */
/* ProControlsV8 — hotkey remapper                                     */
/* ------------------------------------------------------------------ */

test("HotkeyRemapper defaults, rebind, conflict detection, persistence", () => {
  const win = createEnv();
  const storage = (win as any).localStorage;
  assert.ok(storage, "happy-dom provides localStorage");
  const pro = makePro(win);
  const remapper = pro.hotkeyRemapper;
  assert.equal(remapper.getBinding("toggleMini"), "Alt+Shift+M");
  assert.equal(remapper.getBinding("fullscreen"), "F11");

  const res = remapper.rebind("toggleMini", "Alt+KeyM");
  assert.equal(res.ok, true);
  assert.equal(res.combo, "Alt+KeyM");
  assert.equal(remapper.getBinding("toggleMini"), "Alt+KeyM");

  const persisted = JSON.parse(storage.getItem("yoyo.v8.hotkeys"));
  assert.equal(persisted.bindings.toggleMini, "Alt+KeyM");

  const conflict = remapper.rebind("zoomIn", "Alt+KeyM");
  assert.equal(conflict.ok, true);
  assert.equal(conflict.conflict, "toggleMini");
  assert.equal(remapper.hasConflict("Alt+KeyM", "zoomIn"), true);
  assert.equal(remapper.findConflict("Alt+KeyM", "toggleMini"), "zoomIn");

  const conflictRow = win.document.querySelector('[data-action="zoomIn"]') as HTMLElement;
  assert.ok(conflictRow.classList.contains("has-conflict"));

  const pro2 = makePro(win);
  assert.equal(pro2.hotkeyRemapper.getBinding("toggleMini"), "Alt+KeyM", "rebind survives reload");
  assert.equal(pro2.hotkeyRemapper.getBinding("zoomIn"), "Alt+KeyM");

  remapper.resetToDefaults();
  assert.equal(remapper.getBinding("toggleMini"), "Alt+Shift+M");
  assert.equal(remapper.hasConflict("Alt+Shift+M", "toggleMini"), false);
  assert.equal(remapper.findConflict("Ctrl+KeyZ"), null);
  win.close();
});

test("HotkeyRemapper captures keydown events into combos (Esc cancels)", () => {
  const win = createEnv();
  const pro = makePro(win);
  const remapper = pro.hotkeyRemapper;
  remapper.beginCapture("exitRemote");
  const viaHandler = remapper.handleKeyEvent({
    code: "KeyQ", key: "q", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false,
  });
  assert.equal(viaHandler.ok, true);
  assert.equal(viaHandler.combo, "Ctrl+KeyQ");
  assert.equal(remapper.getBinding("exitRemote"), "Ctrl+KeyQ");

  remapper.beginCapture("fullscreen");
  const cancelled = remapper.handleKeyEvent({ code: "Escape", key: "Escape" });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(remapper.getBinding("fullscreen"), "F11", "Esc leaves binding untouched");
  win.close();
});

/* ------------------------------------------------------------------ */
/* ProControlsV8 — zero-trust security panel                           */
/* ------------------------------------------------------------------ */

test("SecurityPanel TOTP setup/verify roundtrip with replay-window codes", () => {
  const win = createEnv();
  const pro = makePro(win);
  const sec = pro.securityPanel;
  assert.equal(sec.getTotpState().enabled, false);

  const setup = sec.setupTotp();
  assert.ok(setup.secret.length >= 16);
  assert.ok(setup.otpauthUrl.startsWith("otpauth://totp/"));
  assert.equal(sec.getTotpState().hasSecret, true);

  const counter = Math.floor(Date.now() / 30000);
  const code = sec.computeTotpCode(setup.secret, counter);
  assert.match(code, /^\d{6}$/);
  const verified = sec.verifyTotp(code);
  assert.equal(verified.ok, true);
  assert.equal(sec.getTotpState().enabled, true);
  assert.equal(sec.getTotpState().verified, true);

  const bad = sec.verifyTotp("000000");
  assert.equal(bad.ok, false);

  const prevCode = sec.computeTotpCode(setup.secret, counter - 1);
  assert.equal(sec.verifyTotp(prevCode).ok, true, "±1 step window accepted");
  win.close();
});

test("SecurityPanel IP allowlist manager validates CIDRs and matches", () => {
  const win = createEnv();
  const pro = makePro(win);
  const sec = pro.securityPanel;

  assert.equal(sec.addIpAllowlist("192.168.1.0/24").ok, true);
  assert.equal(sec.addIpAllowlist("10.0.0.5").ok, true);
  assert.equal(sec.addIpAllowlist("999.1.1.1/24").ok, false);
  assert.equal(sec.addIpAllowlist("not-an-ip").ok, false);
  assert.equal(sec.addIpAllowlist("").ok, false);
  assert.deepEqual([...sec.getIpAllowlist()], ["192.168.1.0/24", "10.0.0.5"]);

  assert.equal(sec.isIpAllowed("192.168.1.55"), true);
  assert.equal(sec.isIpAllowed("192.168.2.55"), false);
  assert.equal(sec.isIpAllowed("10.0.0.5"), true);
  assert.equal(sec.isIpAllowed("10.0.0.6"), false);

  const items = win.document.querySelectorAll("[data-ip-entry]");
  assert.equal(items.length, 2);

  assert.equal(sec.removeIpAllowlist("10.0.0.5").ok, true);
  assert.deepEqual([...sec.getIpAllowlist()], ["192.168.1.0/24"]);
  win.close();
});

test("SecurityPanel E2EE epoch rekey increments epoch and emits e2ee.rekey", () => {
  const win = createEnv();
  const sent: any[] = [];
  const pro = makePro(win, { hooks: { send: (m: any) => sent.push(m) } });
  const sec = pro.securityPanel;
  const before = sec.getEpoch();
  const msg = sec.triggerRekey();
  assert.ok(msg);
  assert.equal(msg.type, "e2ee.rekey");
  assert.equal(msg.v, 1);
  assert.equal(msg.epoch, before + 1);
  assert.equal(sec.getEpoch(), before + 1);
  assert.match(msg.saltHex, /^[0-9a-fA-F]{32}$/);
  assert.ok(msg.hkdfInfo.length > 0);
  assert.equal(sent.filter((m: any) => m.type === "e2ee.rekey").length, 1);
  const epochEl = win.document.querySelector("[data-epoch]") as HTMLElement;
  assert.equal(epochEl.getAttribute("data-epoch"), String(before + 1));
  win.close();
});

test("SecurityPanel hash-chained audit log verifies and exports JSON/CSV", () => {
  const win = createEnv();
  const pro = makePro(win);
  const sec = pro.securityPanel;
  sec.logAudit("auth.login", { ip: "203.0.113.7" }, "alice");
  sec.logAudit("session.rekey", { epoch: 3 }, "alice");
  sec.setupTotp();

  const log = sec.getAuditLog();
  assert.ok(log.length >= 3);
  for (let i = 0; i < log.length; i++) {
    assert.equal(log[i].seq, i + 1);
    assert.ok(log[i].hash.length >= 32);
    if (i > 0) assert.equal(log[i].prevHash, log[i - 1].hash, "each entry chains to previous hash");
  }
  assert.deepEqual({ ...sec.verifyAuditChain() }, { ok: true, count: log.length, headHash: log[log.length - 1].hash });

  const json = sec.exportAuditJSON();
  const parsed = JSON.parse(json);
  assert.ok(Array.isArray(parsed.events));
  assert.equal(parsed.events.length, log.length);
  assert.equal(parsed.headHash, sec.auditHead());

  const csv = sec.exportAuditCSV();
  const lines = csv.split("\n");
  assert.equal(lines[0], "seq,id,at,kind,actor,deviceId,prevHash,hash,detail");
  assert.ok(lines.length >= 4);
  assert.ok(lines[1].includes("auth.login") || lines.some((l: string) => l.includes("auth.login")));

  const rows = win.document.querySelectorAll("[data-audit-seq]");
  assert.equal(rows.length, log.length);
  win.close();
});

test("SecurityPanel audit chain detects tampering", () => {
  const win = createEnv();
  const pro = makePro(win);
  const sec = pro.securityPanel;
  sec.logAudit("test.event", { v: 1 });
  (sec.auditLog[sec.auditLog.length - 1] as any).kind = "tampered.event";
  const verdict = sec.verifyAuditChain();
  assert.equal(verdict.ok, false);
  win.close();
});

/* ------------------------------------------------------------------ */
/* Stylesheet                                                          */
/* ------------------------------------------------------------------ */

test("v8-styles.css exists and covers every v8 panel area", () => {
  assert.ok(existsSync(cssPath));
  const required = [
    // dual-pane file manager / split terminal mux / fleet wall
    ".v8-file-manager", ".v8-file-pane", ".v8-terminal-mux", ".v8-terminal-grid",
    ".v8-fleet-wall", ".v8-fleet-grid", ".v8-fleet-tile",
    // remoteapp dock / guest assist modal
    ".v8-remoteapp-dock", ".v8-guest-assist", ".v8-guest-assist-modal",
    // keymap studio overlay
    ".v8-keymap-studio", ".v8-keymap-stage", ".v8-keymap-key", ".v8-keymap-toolbar",
    // pro controls sub-panels
    ".v8-pro-controls", ".v8-mode-btn", ".v8-hardware-cursor",
    ".v8-audio-mixer", ".v8-audio-vad", ".v8-process-manager", ".v8-proc-table",
    ".v8-hotkey-remapper", ".v8-hotkey-row", ".v8-security-panel", ".v8-audit-row",
    ".v8-totp-status",
    // watermark / PiP frame
    ".v8-watermark", ".v8-pip-frame",
  ];
  for (const sel of required) {
    assert.ok(cssSource.includes(sel), `CSS contains ${sel}`);
  }
  assert.ok(cssSource.includes("@media (max-width: 768px)"), "mobile PWA breakpoint");
  assert.ok(cssSource.includes("backdrop-filter"), "glassmorphism blur");
  assert.ok(cssSource.includes("prefers-reduced-motion"), "reduced-motion support");
  assert.ok(cssSource.includes("safe-area-inset"), "notch safe-area handling");
});

test("full v8 stack builds DOM for every panel with zero JS errors", () => {
  const win = createEnv();
  const errors: unknown[] = [];
  const orig = (win as any).console?.error;
  if ((win as any).console) (win as any).console.error = (...a: unknown[]) => errors.push(a);
  try {
    const studio = makeStudio(win);
    studio.applyPreset("FPS Shooter");
    studio.sync();
    const pro = makePro(win);
    pro.setMouseMode("pad_touch");
    pro.applyCursorShape({ shapeId: 1, format: "system", systemCursorId: 0, width: 0, height: 0, hotX: 2, hotY: 2 });
    pro.securityPanel.setupTotp();
    pro.securityPanel.addIpAllowlist("203.0.113.0/24");
    pro.securityPanel.triggerRekey();
    pro.processManager.setProcesses(sampleProcesses());
    assert.ok(win.document.querySelector("[data-v8-keymap-studio]"));
    assert.ok(win.document.querySelector("[data-v8-pro-controls]"));
    assert.ok(win.document.querySelector("[data-v8-mouse-modes]"));
    assert.ok(win.document.querySelector("[data-v8-audio-mixer]"));
    assert.ok(win.document.querySelector("[data-v8-process-manager]"));
    assert.ok(win.document.querySelector("[data-v8-hotkey-remapper]"));
    assert.ok(win.document.querySelector("[data-v8-security-panel]"));
    assert.equal(errors.length, 0);
  } finally {
    if (orig) (win as any).console.error = orig;
  }
  win.close();
});
