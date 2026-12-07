import test from "node:test";
import assert from "node:assert/strict";
import { AbrController } from "../packages/agent/src/abr.ts";
import { SyntheticInput } from "../packages/agent/src/input.ts";
import { SyntheticCapture } from "../packages/agent/src/capture.ts";
import { TileDiffEncoder } from "../packages/agent/src/encoder.ts";

test("AbrController.feed returns true when congestion triggers degrade", () => {
  const abr = new AbrController();
  const initialFps = abr.current.fps;
  assert.equal(abr.feed({ rttMs: 400, lossRate: 0.1 }), false);
  const changed = abr.feed({ rttMs: 400, lossRate: 0.1 });
  assert.equal(changed, true);
  assert.ok(abr.current.fps < initialFps, `expected fps < ${initialFps}, got ${abr.current.fps}`);
});

test("AbrController.feed returns true when sustained healthy samples trigger upgrade", () => {
  const abr = new AbrController();
  abr.reset(8, 1);
  let upgraded = false;
  for (let i = 0; i < 6; i++) {
    if (abr.feed({ rttMs: 20, decodeMs: 2, lossRate: 0 }, 0)) upgraded = true;
  }
  assert.equal(upgraded, true);
  assert.ok(abr.current.fps > 8);
});

test("SyntheticInput handles typing, Backspace, Enter, window focus, and view_only gate", () => {
  const inp = new SyntheticInput();
  const mods = { ctrl: false, shift: false, alt: false, meta: false };
  inp.apply({ kind: "key.down", code: "KeyA", key: "a", modifiers: mods });
  inp.apply({ kind: "key.down", code: "KeyB", key: "b", modifiers: mods });
  assert.equal(inp.state().typed, "ab");
  inp.apply({ kind: "key.down", code: "Backspace", key: "Backspace", modifiers: mods });
  assert.equal(inp.state().typed, "a");
  inp.apply({ kind: "key.down", code: "Enter", key: "Enter", modifiers: mods });
  assert.equal(inp.state().typed, "");

  // Click window 2 (SETTINGS at x:180..640, y:320..620)
  inp.apply({ kind: "mouse.down", button: 0, x: 300, y: 400 });
  assert.equal(inp.state().activeWindow, 2);

  // Strict view_only blocks all input
  inp.setViewOnly(true);
  assert.equal(inp.apply({ kind: "key.down", code: "KeyX", key: "x", modifiers: mods }), false);
  assert.equal(inp.state().typed, "");
});

test("SyntheticCapture + TileDiffEncoder achieves >95% compression on live desktop frames", () => {
  const cap = new SyntheticCapture();
  const enc = new TileDiffEncoder();
  const first = cap.grab();
  enc.encodeFrame({ rgba: first, width: cap.width, height: cap.height, seq: 0, timestampMs: 0, roomId: "r", codec: "tile", deflate: true });
  let raw = 0;
  let wire = 0;
  for (let i = 1; i <= 10; i++) {
    const f = cap.grab();
    raw += f.byteLength;
    wire += enc.encodeFrame({ rgba: f, width: cap.width, height: cap.height, seq: i, timestampMs: i * 16, roomId: "r", codec: "tile", deflate: true }).buf.byteLength;
  }
  const reduction = 1 - wire / raw;
  assert.ok(reduction > 0.95, `expected >95% reduction, got ${(reduction * 100).toFixed(2)}%`);
});
