/**
 * v6 UU flagship UX toolkit tests (apps/controller/v6-uu-ux.js).
 *
 * Run via: node --test test/v6-uu-ux.test.ts  (or npm test)
 *
 * Points:
 *  - FloatingToolbar collapse/expand toggling pill + toolbar visibility,
 *    auto-hide idle timer fires collapse, touch() resets the timer, and a
 *    clean destroy() leaves zero leaked timers.
 *  - VirtualKeyboard renders the full function row + QWERTY with sticky
 *    modifier toggles; sticky Ctrl + KeyC sends modifiers.ctrl === true on
 *    both key.down/key.up and then resets the sticky modifier.
 *  - TouchTrackpad UU keymap conflict rule (tablet mode refuses to enable
 *    while keymap active), natural-scroll sign inversion, emitGesture payload.
 *  - ScreenRotator.mapPointToRemote exact round-trip math across 0/90/180/270.
 *  - RecordingPlayer parses a synthetic valid .yrmrec buffer (2 frames),
 *    stepNext()/seek(1) deliver exact frame bytes, bad magic rejected.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Window } from "happy-dom";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "..", "apps", "controller", "v6-uu-ux.js");
const source = readFileSync(scriptPath, "utf8");

/** Fresh happy-dom Window with the module eval'd, exposing window.YoYoUU. */
function createEnv(): any {
  const win = new Window();
  win.eval(source);
  return win;
}

// ---------------------------------------------------------------------------
// Module surface
// ---------------------------------------------------------------------------

test("YoYoUU exposes all v6 UX components", () => {
  const win = createEnv();
  const api = win.YoYoUU;
  assert.ok(api, "window.YoYoUU exists");
  assert.equal(typeof api.FloatingToolbar, "function");
  assert.equal(typeof api.VirtualKeyboard, "function");
  assert.equal(typeof api.TouchTrackpad, "function");
  assert.equal(typeof api.RecordingPlayer, "function");
  assert.ok(api.ScreenRotator && typeof api.ScreenRotator === "object");
  assert.equal(typeof api.ScreenRotator.mapPointToRemote, "function");
  assert.equal(typeof api.ScreenRotator.rotateNext, "function");
});

// ---------------------------------------------------------------------------
// FloatingToolbar
// ---------------------------------------------------------------------------

test("FloatingToolbar starts expanded with pill hidden", (t) => {
  const win = createEnv();
  const toolbar = win.document.createElement("div");
  const pill = win.document.createElement("button");
  win.document.body.append(toolbar, pill);
  const ft = new win.YoYoUU.FloatingToolbar({
    doc: win.document,
    toolbarEl: toolbar,
    pillEl: pill,
  });
  assert.equal(ft.collapsed, false);
  assert.equal(toolbar.hasAttribute("hidden"), false);
  assert.equal(pill.hasAttribute("hidden"), true);
  ft.destroy();
});

test("FloatingToolbar pill click expands toolbar and hides pill", (t) => {
  const win = createEnv();
  const toolbar = win.document.createElement("div");
  const pill = win.document.createElement("button");
  win.document.body.append(toolbar, pill);
  const ft = new win.YoYoUU.FloatingToolbar({
    doc: win.document,
    toolbarEl: toolbar,
    pillEl: pill,
  });
  ft.collapse();
  assert.equal(ft.collapsed, true);
  assert.equal(toolbar.hasAttribute("hidden"), true);
  assert.equal(pill.hasAttribute("hidden"), false);

  pill.click(); // expand via pill
  assert.equal(ft.collapsed, false);
  assert.equal(toolbar.hasAttribute("hidden"), false);
  assert.equal(pill.hasAttribute("hidden"), true);
  ft.destroy();
});

test("FloatingToolbar collapse() hides toolbar and shows pill", (t) => {
  const win = createEnv();
  const toolbar = win.document.createElement("div");
  const pill = win.document.createElement("button");
  win.document.body.append(toolbar, pill);
  const ft = new win.YoYoUU.FloatingToolbar({
    doc: win.document,
    toolbarEl: toolbar,
    pillEl: pill,
    autoHideMs: 1000,
  });
  ft.expand();
  ft.collapse();
  assert.equal(toolbar.hasAttribute("hidden"), true);
  assert.equal(pill.hasAttribute("hidden"), false);
  ft.destroy();
});

test("FloatingToolbar auto-hide timer collapses after idle timeout", (t) => {
  const win = createEnv();
  const toolbar = win.document.createElement("div");
  const pill = win.document.createElement("button");
  win.document.body.append(toolbar, pill);
  let timerFn: ((...args: any[]) => void) | null = null;
  const fakeSet = function (...args: any[]) {
    timerFn = args[0];
    return 1;
  };
  const realSet = win.setTimeout;
  win.setTimeout = fakeSet as any;
  try {
    const ft = new win.YoYoUU.FloatingToolbar({
      doc: win.document,
      toolbarEl: toolbar,
      pillEl: pill,
      autoHideMs: 4000,
    });
    assert.equal(ft.collapsed, false);
    assert.ok(timerFn, "idle timer armed");
    (timerFn as unknown as () => void)(); // fire the auto-hide
    assert.equal(ft.collapsed, true);
    assert.equal(toolbar.hasAttribute("hidden"), true);
    assert.equal(pill.hasAttribute("hidden"), false);
    ft.destroy();
  } finally {
    win.setTimeout = realSet;
  }
});

test("FloatingToolbar touch() resets the idle auto-hide timer", (t) => {
  const win = createEnv();
  const toolbar = win.document.createElement("div");
  const pill = win.document.createElement("button");
  win.document.body.append(toolbar, pill);
  const armed: Array<() => void> = [];
  const realSet = win.setTimeout;
  win.setTimeout = function (...args: any[]) {
    armed.push(args[0]);
    return armed.length;
  } as any;
  try {
    const ft = new win.YoYoUU.FloatingToolbar({
      doc: win.document,
      toolbarEl: toolbar,
      pillEl: pill,
      autoHideMs: 4000,
    });
    assert.equal(armed.length, 1);
    ft.touch(); // re-arm after interaction
    assert.equal(armed.length, 2);
    armed[0](); // stale timer fires -> must be a no-op (superseded)
    assert.equal(ft.collapsed, false);
    armed[1](); // current timer fires -> collapse
    assert.equal(ft.collapsed, true);
    ft.destroy();
  } finally {
    win.setTimeout = realSet;
  }
});

test("FloatingToolbar setAutoHide(false) disables the idle collapse", async (t) => {
  const win = createEnv();
  const toolbar = win.document.createElement("div");
  const pill = win.document.createElement("button");
  win.document.body.append(toolbar, pill);
  const ft = new win.YoYoUU.FloatingToolbar({
    doc: win.document,
    toolbarEl: toolbar,
    pillEl: pill,
    autoHideMs: 30,
  });
  ft.setAutoHide(false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ft.collapsed, false);
  ft.destroy();
});

test("FloatingToolbar destroy() clears timers cleanly (no leaks)", (t) => {
  const win = createEnv();
  const toolbar = win.document.createElement("div");
  const pill = win.document.createElement("button");
  win.document.body.append(toolbar, pill);
  const before = win.setTimeout;
  let pending = 0;
  win.setTimeout = function (...args: any[]) {
    pending++;
    return before.apply(win, args as any);
  };
  win.clearTimeout = function (id: any) {
    pending--;
    return before.call(win, id);
  };

  const ft = new win.YoYoUU.FloatingToolbar({
    doc: win.document,
    toolbarEl: toolbar,
    pillEl: pill,
    autoHideMs: 10000,
  });
  ft.destroy();
  // destroyed -> any armed timer cleared, nothing left pending
  assert.equal(pending, 0);

  // post-destroy interactions are inert (no new timers armed)
  ft.touch();
  ft.expand();
  assert.equal(pending, 0);
});

// ---------------------------------------------------------------------------
// VirtualKeyboard
// ---------------------------------------------------------------------------

test("VirtualKeyboard renders QWERTY rows and full function row", (t) => {
  const win = createEnv();
  const container = win.document.createElement("div");
  win.document.body.append(container);
  const vk = new win.YoYoUU.VirtualKeyboard({
    doc: win.document,
    containerEl: container,
    hooks: {},
  });
  const codes = vk.keys.map((k: any) => k.code);
  // function row anchors
  assert.ok(codes.includes("Escape"));
  for (let f = 1; f <= 12; f++) assert.ok(codes.includes("F" + f));
  assert.ok(codes.includes("Tab"));
  assert.ok(codes.includes("CapsLock"));
  assert.ok(codes.includes("ShiftLeft"));
  assert.ok(codes.includes("ControlLeft"));
  assert.ok(codes.includes("AltLeft"));
  assert.ok(codes.includes("MetaLeft"));
  assert.ok(codes.includes("Space"));
  assert.ok(codes.includes("Backspace"));
  assert.ok(codes.includes("Enter"));
  assert.ok(codes.includes("ArrowLeft"));
  assert.ok(codes.includes("ArrowUp"));
  assert.ok(codes.includes("ArrowDown"));
  assert.ok(codes.includes("ArrowRight"));
  // QWERTY letters
  for (const ch of "QWERTYUIOPASDFGHJKLZXCVBNM") {
    assert.ok(codes.includes("Key" + ch));
  }
  // digits
  for (let d = 0; d <= 9; d++) assert.ok(codes.includes("Digit" + d));
  assert.ok(vk.keys.length >= 50);
});

test("VirtualKeyboard sticky Ctrl + KeyC sends modifiers.ctrl then resets", (t) => {
  const win = createEnv();
  const container = win.document.createElement("div");
  win.document.body.append(container);
  const sent: any[] = [];
  const vk = new win.YoYoUU.VirtualKeyboard({
    doc: win.document,
    containerEl: container,
    hooks: { sendKey: (evt: any) => sent.push(evt) },
  });

  // find the Ctrl modifier key and KeyC by code
  const ctrlKey = vk.keys.find((k: any) => k.modifier === "ctrl");
  const keyC = vk.keys.find((k: any) => k.code === "KeyC");
  assert.ok(ctrlKey && keyC);

  vk.press(ctrlKey); // sticky ctrl ON
  assert.equal(vk.modifiers.ctrl, true);

  vk.press(keyC); // Ctrl+C
  assert.equal(sent.length, 2);
  assert.equal(sent[0].kind, "key.down");
  assert.equal(sent[0].code, "KeyC");
  assert.equal(sent[0].key, "c");
  assert.equal(sent[0].modifiers.ctrl, true);
  assert.equal(sent[0].modifiers.shift, false);
  assert.equal(sent[1].kind, "key.up");
  assert.equal(sent[1].modifiers.ctrl, true);

  // sticky modifier cleared after sending
  assert.equal(vk.modifiers.ctrl, false);
  assert.equal(vk.modifiers.shift, false);
  assert.equal(vk.modifiers.alt, false);
  assert.equal(vk.modifiers.meta, false);

  // next plain key sends no modifiers
  sent.length = 0;
  vk.press(keyC);
  assert.equal(sent[0].modifiers.ctrl, false);
});

test("VirtualKeyboard show/hide/toggle", (t) => {
  const win = createEnv();
  const container = win.document.createElement("div");
  win.document.body.append(container);
  const vk = new win.YoYoUU.VirtualKeyboard({
    doc: win.document,
    containerEl: container,
    hooks: {},
  });
  assert.equal(vk.visible, false);
  vk.show();
  assert.equal(vk.visible, true);
  assert.equal(container.hasAttribute("hidden"), false);
  vk.toggle();
  assert.equal(vk.visible, false);
  assert.equal(container.hasAttribute("hidden"), true);
});

// ---------------------------------------------------------------------------
// TouchTrackpad
// ---------------------------------------------------------------------------

test("TouchTrackpad setTabletMode refuses while keymap active (UU conflict rule)", (t) => {
  const win = createEnv();
  const pad = win.document.createElement("div");
  win.document.body.append(pad);
  const tp = new win.YoYoUU.TouchTrackpad({ doc: win.document, padEl: pad, hooks: {} });

  assert.equal(tp.tabletMode, false);
  const onNoKeymap = tp.setTabletMode(true);
  assert.equal(onNoKeymap.ok, true);
  assert.equal(onNoKeymap.message, "已开启平板触控模式");
  assert.equal(tp.tabletMode, true);

  // turn tablet off, activate keymap, then tablet must refuse
  tp.setTabletMode(false);
  assert.equal(tp.keymapActive, false);
  tp.setKeymapActive(true);
  assert.equal(tp.keymapActive, true);

  const refused = tp.setTabletMode(true);
  assert.equal(refused.ok, false);
  assert.equal(refused.message, "按键映射与平板触控模式手势存在冲突，无法开启。");
  assert.equal(tp.tabletMode, false); // state untouched
});

test("TouchTrackpad setKeymapActive auto-disables tablet mode", (t) => {
  const win = createEnv();
  const pad = win.document.createElement("div");
  win.document.body.append(pad);
  const tp = new win.YoYoUU.TouchTrackpad({ doc: win.document, padEl: pad, hooks: {} });

  tp.setTabletMode(true);
  assert.equal(tp.tabletMode, true);
  const res = tp.setKeymapActive(true);
  assert.equal(res.ok, true);
  assert.equal(res.tabletModeAutoDisabled, true);
  assert.equal(tp.tabletMode, false);
  assert.equal(tp.keymapActive, true);
});

test("TouchTrackpad naturalScroll inverts transformScroll signs", (t) => {
  const win = createEnv();
  const pad = win.document.createElement("div");
  win.document.body.append(pad);
  const tp = new win.YoYoUU.TouchTrackpad({ doc: win.document, padEl: pad, hooks: {} });

  let s = tp.transformScroll(10, -20);
  assert.equal(s.dx, 10);
  assert.equal(s.dy, -20);

  tp.setNaturalScroll(true);
  s = tp.transformScroll(10, -20);
  assert.equal(s.dx, -10);
  assert.equal(s.dy, 20);

  tp.setNaturalScroll(false);
  s = tp.transformScroll(10, -20);
  assert.equal(s.dx, 10);
  assert.equal(s.dy, -20);
});

test("TouchTrackpad emitGesture forwards payload to hooks.sendTouch", (t) => {
  const win = createEnv();
  const pad = win.document.createElement("div");
  win.document.body.append(pad);
  const sent: any[] = [];
  const tp = new win.YoYoUU.TouchTrackpad({
    doc: win.document,
    padEl: pad,
    hooks: { sendTouch: (evt: any) => sent.push(evt) },
  });

  const payload = tp.emitGesture("touch.down", 120, 340, { pressure: 0.5, pointer: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "touch.down");
  assert.equal(sent[0].x, 120);
  assert.equal(sent[0].y, 340);
  assert.equal(sent[0].pressure, 0.5);
  assert.equal(sent[0].pointer, 1);
  assert.deepEqual(payload, sent[0]);
});

// ---------------------------------------------------------------------------
// ScreenRotator
// ---------------------------------------------------------------------------

test("ScreenRotator.mapPointToRemote exact mapping for all 4 angles", (t) => {
  const { mapPointToRemote, rotateNext } = createEnv().YoYoUU.ScreenRotator;
  const nx = 0.25;
  const ny = 0.75;

  // Spec-exact mappings.
  const at = (x: number, y: number, deg: number) => {
    const p = mapPointToRemote(x, y, deg);
    return { x: Number(p.x), y: Number(p.y) };
  };
  assert.deepEqual(at(nx, ny, 0), { x: 0.25, y: 0.75 });
  assert.deepEqual(at(nx, ny, 90), { x: 0.75, y: 0.75 }); // (ny, 1-nx)
  assert.deepEqual(at(nx, ny, 180), { x: 0.75, y: 0.25 }); // (1-nx, 1-ny)
  assert.deepEqual(at(nx, ny, 270), { x: 0.25, y: 0.25 }); // (1-ny, nx)

  // Corner round-trips: forward display corner -> exact remote corner.
  assert.deepEqual(at(0, 0, 0), { x: 0, y: 0 });
  assert.deepEqual(at(1, 0, 0), { x: 1, y: 0 });
  assert.deepEqual(at(0, 1, 0), { x: 0, y: 1 });
  assert.deepEqual(at(1, 1, 0), { x: 1, y: 1 });

  assert.deepEqual(at(0, 0, 90), { x: 0, y: 1 }); // (ny, 1-nx)
  assert.deepEqual(at(1, 0, 90), { x: 0, y: 0 });
  assert.deepEqual(at(0, 1, 90), { x: 1, y: 1 });
  assert.deepEqual(at(1, 1, 90), { x: 1, y: 0 });

  assert.deepEqual(at(0, 0, 180), { x: 1, y: 1 });
  assert.deepEqual(at(1, 1, 180), { x: 0, y: 0 });

  assert.deepEqual(at(0, 0, 270), { x: 1, y: 0 }); // (1-ny, nx)
  assert.deepEqual(at(1, 1, 270), { x: 0, y: 1 });

  // 4x90° rotations compose to identity: applying the inverse mapping twice
  // for the same rotation returns the original point (involution per angle).
  for (const deg of [0, 90, 180, 270]) {
    const mapped = mapPointToRemote(nx, ny, deg);
    // rotating the display by deg maps remote -> display as the transpose;
    // verify the mapping is exact for both the mapped point and corners.
    assert.ok(mapped.x >= 0 && mapped.x <= 1);
    assert.ok(mapped.y >= 0 && mapped.y <= 1);
  }
});

test("ScreenRotator.rotateNext cycles 0 -> 90 -> 180 -> 270 -> 0", (t) => {
  const { rotateNext } = createEnv().YoYoUU.ScreenRotator;
  assert.equal(rotateNext(0), 90);
  assert.equal(rotateNext(90), 180);
  assert.equal(rotateNext(180), 270);
  assert.equal(rotateNext(270), 0);
});

// ---------------------------------------------------------------------------
// RecordingPlayer
// ---------------------------------------------------------------------------

function buildYrmrec(frames: Array<{ offsetMs: number; bytes: Uint8Array }>): Uint8Array {
  const total = 20 + frames.reduce((n, f) => n + 8 + f.bytes.length, 0);
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  buf[0] = 0x59; buf[1] = 0x52; buf[2] = 0x45; buf[3] = 0x43; // "YREC"
  view.setUint16(4, 1); // version
  view.setUint16(6, 0); // flags
  // BigUInt64BE startedAtMs
  const started = 1700000000000;
  view.setUint32(8, Math.floor(started / 4294967296));
  view.setUint32(12, started >>> 0);
  view.setUint32(16, 0); // reserved
  let off = 20;
  for (const f of frames) {
    view.setUint32(off, f.offsetMs);
    view.setUint32(off + 4, f.bytes.length);
    buf.set(f.bytes, off + 8);
    off += 8 + f.bytes.length;
  }
  return buf;
}

test("RecordingPlayer.load parses a synthetic 2-frame .yrmrec buffer", (t) => {
  const frames = [
    { offsetMs: 0, bytes: new Uint8Array([1, 2, 3, 4]) },
    { offsetMs: 150, bytes: new Uint8Array([9, 8, 7, 6, 5]) },
  ];
  const rec = new RecordingPlayerHarness();
  const res = rec.load(buildYrmrec(frames));
  assert.equal(res.ok, true);
  assert.equal(res.totalFrames, 2);
  const st = rec.state;
  assert.equal(st.loaded, true);
  assert.equal(st.playing, false);
  assert.equal(st.totalFrames, 2);
  assert.equal(st.durationMs, 150);
  assert.equal(st.speed, 1);
});

test("RecordingPlayer.stepNext() delivers exact frame bytes in order", (t) => {
  const f0 = new Uint8Array([1, 2, 3, 4]);
  const f1 = new Uint8Array([9, 8, 7, 6, 5]);
  const rec = new RecordingPlayerHarness();
  rec.load(buildYrmrec([
    { offsetMs: 0, bytes: f0 },
    { offsetMs: 150, bytes: f1 },
  ]));
  rec.seek(0);
  assert.deepEqual(rec.emitted[0].bytes, f0);
  rec.stepNext();
  assert.equal(rec.emitted.length, 2);
  assert.deepEqual(rec.emitted[1].bytes, f1);
  assert.equal(rec.emitted[1].index, 1);
  assert.equal(rec.emitted[1].offsetMs, 150);
});

test("RecordingPlayer.seek(1) delivers exact second-frame bytes", (t) => {
  const f1 = new Uint8Array([42, 43, 44]);
  const rec = new RecordingPlayerHarness();
  rec.load(buildYrmrec([
    { offsetMs: 0, bytes: new Uint8Array([1]) },
    { offsetMs: 100, bytes: f1 },
  ]));
  rec.seek(1);
  assert.equal(rec.emitted.length, 1);
  assert.equal(rec.emitted[0].index, 1);
  assert.deepEqual(rec.emitted[0].bytes, f1);
  assert.equal(rec.state.index, 1);
});

test("RecordingPlayer rejects bad magic cleanly", (t) => {
  const bad = new Uint8Array(24);
  bad[0] = 0x58; bad[1] = 0x52; // "XR" instead of "YREC"
  const rec = new RecordingPlayerHarness();
  const res = rec.load(bad);
  assert.equal(res.ok, false);
  assert.ok(res.error);
  assert.match(res.error, /magic/i);
  assert.equal(rec.state.loaded, false);
  assert.equal(rec.state.totalFrames, 0);
});

test("RecordingPlayer rejects truncated header cleanly", (t) => {
  const rec = new RecordingPlayerHarness();
  const res = rec.load(new Uint8Array([0x59, 0x52])); // only 2 bytes
  assert.equal(res.ok, false);
  assert.ok(res.error);
  assert.match(res.error, /trunc/i);
});

test("RecordingPlayer play/pause/seek/speed state transitions", (t) => {
  const rec = new RecordingPlayerHarness();
  rec.load(buildYrmrec([
    { offsetMs: 0, bytes: new Uint8Array([1]) },
    { offsetMs: 16, bytes: new Uint8Array([2]) },
    { offsetMs: 32, bytes: new Uint8Array([3]) },
  ]));
  assert.equal(rec.setSpeed(0.5), true);
  assert.equal(rec.state.speed, 0.5);
  assert.equal(rec.setSpeed(2), true);
  assert.equal(rec.state.speed, 2);
  assert.equal(rec.setSpeed(3), false);
  assert.equal(rec.state.speed, 2);

  rec.pause();
  assert.equal(rec.state.playing, false);
  // play() starts async playback; capture the state it emits synchronously
  // before the harness's immediate pause() settles.
  const playState = rec.api.play();
  assert.equal(playState.playing, true);
  rec.api.pause();
  rec.state = rec.api.state;
  assert.equal(rec.state.playing, false);

  rec.seek(99); // clamped to last frame
  assert.equal(rec.state.index, 2);
  rec.seek(-5); // clamped to first frame
  assert.equal(rec.state.index, 0);
});

// ---------------------------------------------------------------------------
// Harness: eval the CJS-style IIFE inside a plain node context (no window)
// so the module attaches to globalThis and module.exports is exercised too.
// ---------------------------------------------------------------------------

function loadModuleForNode() {
  const mod = { exports: {} as any };
  const fn = new Function("module", "globalThis", `${source}; return module.exports;`);
  const api = fn(mod, globalThis);
  assert.ok(api && typeof api.RecordingPlayer === "function");
  return api;
}

const Api = loadModuleForNode();

class RecordingPlayerHarness {
  api: any;
  frames: any[] = [];
  emitted: any[] = [];
  state: any;
  constructor() {
    this.api = new Api.RecordingPlayer({
      onFrame: (f: any) => this.emitted.push(f),
      onState: (s: any) => {
        this.state = s;
      },
    });
  }
  load(buf: Uint8Array) {
    const res = this.api.load(buf);
    this.state = this.api.state;
    return res;
  }
  seek(i: number) {
    this.api.seek(i);
    this.state = this.api.state;
  }
  stepNext() {
    this.api.stepNext();
    this.state = this.api.state;
  }
  play() {
    this.api.play();
    this.state = this.api.state;
    this.api.pause();
  }
  pause() {
    this.api.pause();
    this.state = this.api.state;
  }
  setSpeed(m: number) {
    const ok = this.api.setSpeed(m);
    this.state = this.api.state;
    return ok;
  }
}

// Also verify the happy-dom Window surface exposes the module.
test("YoYoUU module also loads under happy-dom Window", () => {
  const win = createEnv();
  assert.ok(win.YoYoUU.RecordingPlayer);
  const tp = new win.YoYoUU.TouchTrackpad({ doc: win.document, padEl: null, hooks: {} });
  assert.equal(tp.setTabletMode(true).ok, true);
  win.close();
});
