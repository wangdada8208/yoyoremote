/**
 * v7 interactive .yrmrec ReplayModalController tests
 * (apps/controller/v7-replay-ui.js).
 *
 * Run via: node --test test/v7-replay-ui.test.ts
 *
 * Points:
 *  - Synthetic valid 3-frame .yrmrec buffer ("YREC" 20-byte header + 3 frame
 *    records) loaded via loadBuffer() using BOTH the real
 *    window.YoYoUU.RecordingPlayer from apps/controller/v6-uu-ux.js AND the
 *    standalone built-in FallbackPlayer when no player is supplied.
 *  - Scrubber max updates to frameCount-1, min=0.
 *  - stepNext() advances player index and scrubber value.
 *  - setSpeed(2) marks the matching speed pill active, others inactive.
 *  - close() pauses playback and hides the modal (hidden=true).
 *  - expectedSha256 match sets "SHA-256 已验证 ✓", mismatch sets
 *    "SHA-256 不匹配 ✗".
 *  - Corrupted buffer returns { ok: false, error } and shows an error message
 *    in the metadata bar without throwing.
 *  - Null-safe construction when modalEl is absent (no crash on load/play).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Window } from "happy-dom";

const here = dirname(fileURLToPath(import.meta.url));
const uiPath = join(here, "..", "apps", "controller", "v7-replay-ui.js");
const uxPath = join(here, "..", "apps", "controller", "v6-uu-ux.js");
const uiSource = readFileSync(uiPath, "utf8");
const uxSource = readFileSync(uxPath, "utf8");

/** Fresh happy-dom Window with v6-uu-ux + v7-replay-ui eval'd in order. */
function createEnv(): any {
  const win = new Window();
  win.eval(uxSource);
  win.eval(uiSource);
  return win;
}

/** Synthetic valid .yrmrec buffer: 20-byte header + N frame records. */
function buildYrmrec(frames: Array<{ offsetMs: number; bytes: Uint8Array }>): Uint8Array {
  const total = 20 + frames.reduce((n, f) => n + 8 + f.bytes.length, 0);
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  buf[0] = 0x59; buf[1] = 0x52; buf[2] = 0x45; buf[3] = 0x43; // "YREC"
  view.setUint16(4, 1); // version
  view.setUint16(6, 0); // flags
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

const threeFrames = () => [
  { offsetMs: 0, bytes: new Uint8Array([1, 2, 3, 4]) },
  { offsetMs: 150, bytes: new Uint8Array([5, 6, 7]) },
  { offsetMs: 320, bytes: new Uint8Array([8, 9]) },
];

/** Build a controller over a modal skeleton appended to document.body. */
function makeModal(win: any): any {
  win.document.body.innerHTML = `
    <div id="modal" hidden>
      <div id="replay-meta"></div>
      <input id="replay-scrubber" type="range" min="0" max="0" value="0" />
      <button id="btn-replay-play">play</button>
      <button id="btn-replay-pause">pause</button>
      <button id="btn-replay-step">step</button>
      <button id="btn-replay-close">close</button>
      <button data-replay-speed="0.5">0.5x</button>
      <button data-replay-speed="1">1x</button>
      <button data-replay-speed="2">2x</button>
      <span id="replay-sha-badge"></span>
    </div>`;
  return win.document.getElementById("modal");
}

// ---------------------------------------------------------------------------
// Construction + rendering
// ---------------------------------------------------------------------------

test("controller renders controls and exposes them by id", () => {
  const win = createEnv();
  assert.ok(win.YoYoReplayUI, "window.YoYoReplayUI exists");
  assert.equal(typeof win.YoYoReplayUI.ReplayModalController, "function");
  const modalEl = makeModal(win);
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    hooks: {},
  });
  assert.ok(ctl, "controller constructed");
  assert.ok(ctl.player, "built-in fallback player auto-instantiated");
  assert.equal(typeof ctl.player.load, "function");
  assert.equal(typeof ctl.player.play, "function");
  assert.equal(typeof ctl.player.stepNext, "function");
  ctl.destroy();
});

test("controller is null-safe when modalEl is omitted", () => {
  const win = createEnv();
  const ctl = new win.YoYoReplayUI.ReplayModalController({ doc: win.document });
  assert.ok(ctl);
  // No crash opening/closing without a modal element.
  ctl.open();
  ctl.close();
  // Loading still works (returns metadata) without DOM.
  const buf = buildFrameBuffer(3);
  const res = ctl.loadBuffer(buf);
  assert.equal(res.ok, true);
  assert.equal(res.frameCount, 3);
  ctl.destroy();
});

// ---------------------------------------------------------------------------
// loadBuffer with real RecordingPlayer (v6-uu-ux.js)
// ---------------------------------------------------------------------------

function buildFrameBuffer(count: number): Uint8Array {
  return buildYrmrec(
    Array.from({ length: count }, (_, i) => ({
      offsetMs: i * 100,
      bytes: new Uint8Array([i + 1, i + 2]),
    }))
  );
}

test("loadBuffer parses 3-frame buffer via real RecordingPlayer and updates scrubber", () => {
  const win = createEnv();
  assert.ok(win.YoYoUU && win.YoYoUU.RecordingPlayer, "v6 RecordingPlayer loaded");
  const modalEl = makeModal(win);
  const player = new win.YoYoUU.RecordingPlayer({});
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    player,
    hooks: {},
  });
  const res = ctl.loadBuffer(buildFrameBuffer(3));
  assert.equal(res.ok, true);
  assert.equal(res.frameCount, 3);
  assert.equal(res.durationMs, 200);

  const scrubber = modalEl.querySelector("#replay-scrubber");
  assert.ok(scrubber);
  assert.equal(scrubber.getAttribute("min"), "0");
  assert.equal(scrubber.getAttribute("max"), "2");

  const meta = modalEl.querySelector("#replay-meta");
  assert.ok(meta.textContent && meta.textContent.includes("帧数 3"));

  ctl.destroy();
});

test("loadBuffer via fallback player (no player supplied) works standalone", () => {
  const win = createEnv();
  const modalEl = makeModal(win);
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    hooks: {},
  });
  const res = ctl.loadBuffer(buildFrameBuffer(3));
  assert.equal(res.ok, true);
  assert.equal(res.frameCount, 3);
  const scrubber = modalEl.querySelector("#replay-scrubber");
  assert.equal(scrubber.getAttribute("max"), "2");
  ctl.destroy();
});

// ---------------------------------------------------------------------------
// Transport behaviors
// ---------------------------------------------------------------------------

test("stepNext() advances index and scrubber value", () => {
  const win = createEnv();
  const modalEl = makeModal(win);
  const player = new win.YoYoUU.RecordingPlayer({});
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    player,
    hooks: {},
  });
  ctl.loadBuffer(buildFrameBuffer(3));
  const scrubber = modalEl.querySelector("#replay-scrubber");
  ctl.stepNext();
  assert.equal(ctl.player.state.index, 1);
  assert.equal(scrubber.value, "1");
  ctl.stepNext();
  assert.equal(ctl.player.state.index, 2);
  assert.equal(scrubber.value, "2");
  ctl.destroy();
});

test("setSpeed(2) marks the 2x speed pill active", () => {
  const win = createEnv();
  const modalEl = makeModal(win);
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    hooks: {},
  });
  ctl.loadBuffer(buildFrameBuffer(3));
  const pill1 = modalEl.querySelector('[data-replay-speed="1"]');
  const pill2 = modalEl.querySelector('[data-replay-speed="2"]');
  assert.ok(pill1 && pill2);
  assert.equal(pill1.getAttribute("data-active"), "true"); // default 1x
  ctl.setSpeed(2);
  assert.equal(pill2.getAttribute("data-active"), "true");
  assert.equal(pill1.hasAttribute("data-active"), false);
  ctl.destroy();
});

test("close() pauses playback and hides the modal", () => {
  const win = createEnv();
  const modalEl = makeModal(win);
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    hooks: {},
  });
  ctl.loadBuffer(buildFrameBuffer(3));
  ctl.open();
  assert.equal(modalEl.hasAttribute("hidden"), false);
  ctl.play();
  assert.equal(ctl.player.state.playing, true);
  ctl.close();
  assert.equal(modalEl.hasAttribute("hidden"), true);
  assert.equal(ctl.player.state.playing, false);
  ctl.destroy();
});

// ---------------------------------------------------------------------------
// SHA-256 verification
// ---------------------------------------------------------------------------

test("expectedSha256 match shows verified badge", () => {
  const win = createEnv();
  const modalEl = makeModal(win);
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    hooks: {
      computeSha256: (bytes: Uint8Array) => "deadbeef" + bytes.length.toString(16),
    },
  });
  const buf = buildFrameBuffer(3);
  const res = ctl.loadBuffer(buf, "deadbeef" + buf.length.toString(16));
  assert.equal(res.ok, true);
  assert.equal(res.sha256Ok, true);
  const badge = modalEl.querySelector("#replay-sha-badge");
  assert.ok(badge);
  assert.equal(badge.textContent, "SHA-256 已验证 ✓");
  ctl.destroy();
});

test("expectedSha256 mismatch shows failure badge", () => {
  const win = createEnv();
  const modalEl = makeModal(win);
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    hooks: {
      computeSha256: () => "aaaa",
    },
  });
  const res = ctl.loadBuffer(buildFrameBuffer(3), "bbbb");
  assert.equal(res.ok, true);
  assert.equal(res.sha256Ok, false);
  const badge = modalEl.querySelector("#replay-sha-badge");
  assert.equal(badge.textContent, "SHA-256 不匹配 ✗");
  ctl.destroy();
});

// ---------------------------------------------------------------------------
// Corruption handling
// ---------------------------------------------------------------------------

test("corrupted buffer returns { ok: false, error } without throwing", () => {
  const win = createEnv();
  const modalEl = makeModal(win);
  const ctl = new win.YoYoReplayUI.ReplayModalController({
    doc: win.document,
    modalEl,
    hooks: {},
  });
  const bad = new Uint8Array(24);
  bad[0] = 0x58; bad[1] = 0x52; // "XR" not "YREC"
  let res: any;
  assert.doesNotThrow(() => {
    res = ctl.loadBuffer(bad);
  });
  assert.equal(res.ok, false);
  assert.ok(res.error);
  const meta = modalEl.querySelector("#replay-meta");
  assert.ok(meta.textContent && meta.textContent.includes("加载失败"));
  ctl.destroy();
});

// ---------------------------------------------------------------------------
// Fallback player standalone path (built-in parser)
// ---------------------------------------------------------------------------

test("fallback player parses corrupted buffer with ok:false", () => {
  const win = createEnv();
  const ctl = new win.YoYoReplayUI.ReplayModalController({ doc: win.document });
  const bad = new Uint8Array([1, 2, 3]); // too short for header
  const res = ctl.loadBuffer(bad);
  assert.equal(res.ok, false);
  assert.ok(res.error);
  ctl.destroy();
});
