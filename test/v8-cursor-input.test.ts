import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import * as P from "../packages/protocol/src/index.ts";
import {
  CursorShapeChannel,
  InputModeEngine,
  PressedStateGuard,
  GamepadRumbleRouter,
  computeCursorShapeId,
  cursorFormatToName,
  cursorFormatToWire,
  decodeCursorShapeBuffer,
  type CursorShapeInput,
  type EngineEvent,
} from "../packages/agent/src/v8-cursor-input.ts";

const ROOM = "room-v8-cursor";
const NO_MODS = { ctrl: false, shift: false, alt: false, meta: false };

function px(seed: number, w = 4, h = 3): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < out.length; i++) out[i] = (seed + i * 7) % 251;
  return out;
}

function kinds(events: EngineEvent[]): string[] {
  return events.map((e) => e.kind);
}

function mouseEvents(events: EngineEvent[]) {
  return events.filter((e) => e.kind.startsWith("mouse."));
}

// ---------------------------------------------------------------------------
// CursorShapeChannel
// ---------------------------------------------------------------------------

describe("CursorShapeChannel (FrameType.CURSOR_SHAPE = 11)", () => {
  it("emits a full CURSOR_SHAPE frame on first sight, tiny meta on repeat", () => {
    let clock = 1000;
    const ch = new CursorShapeChannel({ roomId: ROOM, now: () => clock });
    const shape: CursorShapeInput = { format: "rgba", width: 4, height: 3, hotX: 1, hotY: 2, pixels: px(9) };

    const first = ch.update(shape);
    assert.equal(first.cacheHit, false);
    assert.equal(first.changed, true);
    assert.ok(first.frame);
    assert.equal(P.decodeMediaFrame(first.frame!)!.type, P.FrameType.CURSOR_SHAPE);
    assert.equal(P.FrameType.CURSOR_SHAPE, 11);

    const dec = P.decodeCursorShapeFrame(P.decodeMediaFrame(first.frame!)!);
    assert.ok(dec);
    assert.equal(dec.shapeId, first.shapeId);
    assert.equal(dec.width, 4);
    assert.equal(dec.height, 3);
    assert.equal(dec.hotX, 1);
    assert.equal(dec.hotY, 2);
    assert.equal(dec.format, P.CursorFormat.RGBA);
    assert.deepEqual([...dec.data], [...px(9)]);

    // Meta reference must pass the frozen v8 validator.
    assert.equal(P.isCursorShapeMetaMsg(first.meta), true);
    assert.equal(first.meta.shapeId, first.shapeId);
    assert.equal(first.meta.format, "rgba");

    // Same shape again: still active -> cache hit, no change, no frame.
    clock = 2000;
    const again = ch.update(shape);
    assert.equal(again.cacheHit, true);
    assert.equal(again.changed, false);
    assert.equal(again.frame, null);
    assert.equal(again.shapeId, first.shapeId);

    const st = ch.stats();
    assert.equal(st.size, 1);
    assert.equal(st.hits, 1);
    assert.equal(st.misses, 1);
    assert.equal(st.framesEmitted, 1);
    assert.equal(st.activeShapeId, first.shapeId);
  });

  it("hashes content stably: rgba vs deflate-rgba of same pixels share shapeId", () => {
    const a: CursorShapeInput = { format: "rgba", width: 4, height: 3, hotX: 1, hotY: 2, pixels: px(9) };
    const b: CursorShapeInput = { format: "deflate-rgba", width: 4, height: 3, hotX: 1, hotY: 2, pixels: px(9) };
    const c: CursorShapeInput = { format: 0, width: 4, height: 3, hotX: 1, hotY: 2, pixels: px(9) };
    assert.equal(computeCursorShapeId(a), computeCursorShapeId(b));
    assert.equal(computeCursorShapeId(a), computeCursorShapeId(c));
    assert.equal(computeCursorShapeId(a), computeCursorShapeId({ ...a, pixels: px(9) }));

    const ch = new CursorShapeChannel({ roomId: ROOM });
    const r1 = ch.update(a);
    const r2 = ch.update(b);
    assert.equal(r2.shapeId, r1.shapeId);
    assert.equal(r2.cacheHit, true);
    assert.equal(r2.frame, null);

    // Different pixels / hotspot / dims hash differently.
    assert.notEqual(computeCursorShapeId(a), computeCursorShapeId({ ...a, pixels: px(10) }));
    assert.notEqual(computeCursorShapeId(a), computeCursorShapeId({ ...a, hotX: 2 }));
    assert.notEqual(computeCursorShapeId(a), computeCursorShapeId({ ...a, width: 8, pixels: px(9, 8, 3) }));
  });

  it("reactivates a cached shape with a meta-only reference after another shape", () => {
    const ch = new CursorShapeChannel({ roomId: ROOM });
    const arrow: CursorShapeInput = { format: "rgba", width: 4, height: 3, hotX: 1, hotY: 2, pixels: px(9) };
    const hand: CursorShapeInput = { format: "rgba", width: 4, height: 3, hotX: 2, hotY: 1, pixels: px(40) };

    const a1 = ch.update(arrow);
    const h = ch.update(hand);
    assert.equal(h.cacheHit, false);
    assert.equal(h.changed, true);
    assert.ok(h.frame);
    assert.notEqual(h.shapeId, a1.shapeId);

    // Arrow returns: cached -> changed=true but frame stays null (tiny ref).
    const a2 = ch.update(arrow);
    assert.equal(a2.cacheHit, true);
    assert.equal(a2.changed, true);
    assert.equal(a2.frame, null);
    assert.equal(a2.shapeId, a1.shapeId);
    assert.equal(a2.meta.shapeId, a1.shapeId);
    assert.equal(ch.activeShapeId, a1.shapeId);
    assert.equal(ch.stats().framesEmitted, 2);
    assert.ok(ch.peek(a1.shapeId));
  });

  it("deflates pixel shapes on the wire only when it shrinks them", () => {
    const ch = new CursorShapeChannel({ roomId: ROOM });
    const solid = new Uint8Array(32 * 32 * 4).fill(200);
    const r = ch.update({ format: "deflate-rgba", width: 32, height: 32, hotX: 0, hotY: 0, pixels: solid });
    assert.equal(r.wireFormat, P.CursorFormat.DEFLATE_RGBA);
    assert.equal(r.format, "deflate-rgba");
    assert.equal(r.meta.format, "deflate-rgba");
    assert.ok(r.frame);
    const dec = P.decodeCursorShapeFrame(P.decodeMediaFrame(r.frame!)!);
    assert.ok(dec);
    assert.equal(dec.format, 1);
    assert.deepEqual([...inflateRawSync(dec.data)], [...solid]);
    assert.ok(dec.data.length < solid.length);

    // Random-ish pixels: deflate request falls back to raw RGBA.
    const noisy = px(3, 16, 16);
    for (let i = 0; i < noisy.length; i++) noisy[i] = (i * 2654435761) >>> 24;
    const ch2 = new CursorShapeChannel({ roomId: ROOM });
    const r2 = ch2.update({ format: "deflate-rgba", width: 16, height: 16, hotX: 0, hotY: 0, pixels: noisy });
    // Either encoding is valid, but a raw fallback must decode exactly.
    const dec2 = P.decodeCursorShapeFrame(P.decodeMediaFrame(r2.frame!)!);
    assert.ok(dec2);
    const raw = dec2.format === 1 ? inflateRawSync(dec2.data) : dec2.data;
    assert.deepEqual([...raw], [...noisy]);
  });

  it("handles hidden/system shapes with no pixel bytes", () => {
    const ch = new CursorShapeChannel({ roomId: ROOM });
    const hidden = ch.update({ format: "hidden", width: 0, height: 0, hotX: 0, hotY: 0 });
    assert.ok(hidden.frame);
    const dh = P.decodeCursorShapeFrame(P.decodeMediaFrame(hidden.frame!)!);
    assert.ok(dh);
    assert.equal(dh.format, P.CursorFormat.HIDDEN);
    assert.equal(dh.data.length, 0);
    assert.equal(hidden.meta.format, "hidden");

    const sys = ch.update({ format: "system", width: 0, height: 0, hotX: 0, hotY: 0, systemCursorId: 9 });
    assert.ok(sys.frame);
    const ds = P.decodeCursorShapeFrame(P.decodeMediaFrame(sys.frame!)!);
    assert.ok(ds);
    assert.equal(ds.format, P.CursorFormat.SYSTEM);
    assert.equal(ds.systemCursorId, 9);
    assert.equal(ds.data.length, 0);
    assert.equal(sys.meta.systemCursorId, 9);
    assert.equal(P.isCursorShapeMetaMsg(sys.meta), true);

    // Hidden/system ids are stable and distinct from pixel shapes.
    const hidden2 = ch.update({ format: "hidden", width: 0, height: 0, hotX: 0, hotY: 0 });
    assert.equal(hidden2.shapeId, hidden.shapeId);
    assert.equal(hidden2.cacheHit, true);
    assert.notEqual(sys.shapeId, hidden.shapeId);
    assert.notEqual(
      computeCursorShapeId({ format: "system", width: 0, height: 0, hotX: 0, hotY: 0, systemCursorId: 1 }),
      computeCursorShapeId({ format: "system", width: 0, height: 0, hotX: 0, hotY: 0, systemCursorId: 2 }),
    );
  });

  it("evicts least-recently-used shapes and refreshes recency on hits", () => {
    const ch = new CursorShapeChannel({ roomId: ROOM, capacity: 2 });
    const s1: CursorShapeInput = { format: "rgba", width: 2, height: 2, hotX: 0, hotY: 0, pixels: px(1, 2, 2) };
    const s2: CursorShapeInput = { format: "rgba", width: 2, height: 2, hotX: 0, hotY: 0, pixels: px(50, 2, 2) };
    const s3: CursorShapeInput = { format: "rgba", width: 2, height: 2, hotX: 0, hotY: 0, pixels: px(90, 2, 2) };

    const r1 = ch.update(s1);
    const r2 = ch.update(s2);
    assert.equal(ch.size, 2);

    // Touch s1 (hit) -> s2 becomes LRU; inserting s3 evicts s2, not s1.
    assert.equal(ch.update(s1).cacheHit, true);
    const r3 = ch.update(s3);
    assert.equal(r3.cacheHit, false);
    assert.equal(ch.has(r1.shapeId), true);
    assert.equal(ch.has(r2.shapeId), false);
    assert.equal(ch.has(r3.shapeId), true);
    assert.equal(ch.stats().evictions, 1);

    // Evicted s2 is a miss again and emits a full frame.
    const r2b = ch.update(s2);
    assert.equal(r2b.cacheHit, false);
    assert.ok(r2b.frame);
    assert.equal(r2b.shapeId, r2.shapeId);
    assert.equal(ch.size, 2);
  });

  it("rejects malformed shapes without caching them, and maps format names", () => {
    const ch = new CursorShapeChannel({ roomId: ROOM });
    assert.throws(() => ch.update({ format: "rgba", width: 4, height: 3, hotX: 0, hotY: 0, pixels: new Uint8Array(3) }));
    assert.throws(() => ch.update({ format: "hidden", width: 0, height: 0, hotX: 0, hotY: 0, pixels: px(1) }));
    assert.throws(() => ch.update({ format: "rgba", width: 0, height: 3, hotX: 0, hotY: 0, pixels: new Uint8Array(0) }));
    assert.throws(() => ch.update({ format: "rgba", width: 4, height: 3, hotX: 70_000, hotY: 0, pixels: px(1) }));
    assert.throws(() => ch.update({ format: "system", width: 0, height: 0, hotX: 0, hotY: 0, systemCursorId: 300 }));
    assert.equal(ch.size, 0);
    assert.equal(ch.stats().framesEmitted, 0);

    assert.throws(() => new CursorShapeChannel({ roomId: "" }));
    assert.throws(() => new CursorShapeChannel({ roomId: ROOM, capacity: 0 }));

    assert.equal(cursorFormatToWire("rgba"), 0);
    assert.equal(cursorFormatToWire("deflate-rgba"), 1);
    assert.equal(cursorFormatToWire("hidden"), 2);
    assert.equal(cursorFormatToWire("system"), 3);
    assert.equal(cursorFormatToWire(3), 3);
    assert.throws(() => cursorFormatToWire(9));
    assert.equal(cursorFormatToName(0), "rgba");
    assert.equal(cursorFormatToName(1), "deflate-rgba");
    assert.equal(cursorFormatToName(2), "hidden");
    assert.equal(cursorFormatToName(3), "system");
    assert.throws(() => cursorFormatToName(7));

    // Buffer-level decode helper agrees with the frame codec.
    const good = ch.update({ format: "rgba", width: 4, height: 3, hotX: 1, hotY: 2, pixels: px(9) });
    const dec = decodeCursorShapeBuffer(good.frame!);
    assert.ok(dec);
    assert.equal(dec.shapeId, good.shapeId);
    assert.equal(decodeCursorShapeBuffer(new Uint8Array([1, 2, 3])), null);
  });

  it("clear() resets cache, active shape and counters", () => {
    const ch = new CursorShapeChannel({ roomId: ROOM });
    ch.update({ format: "rgba", width: 2, height: 2, hotX: 0, hotY: 0, pixels: px(1, 2, 2) });
    ch.clear();
    assert.equal(ch.size, 0);
    assert.equal(ch.activeShapeId, null);
    assert.deepEqual(ch.stats(), {
      capacity: 32, size: 0, hits: 0, misses: 0, evictions: 0, framesEmitted: 0, activeShapeId: null,
    });
  });
});

// ---------------------------------------------------------------------------
// PressedStateGuard
// ---------------------------------------------------------------------------

function keyEvent(kind: "key.down" | "key.up", code: string, key: string, mods = NO_MODS): P.KeyEvent {
  return { kind, code, key, modifiers: mods };
}

describe("PressedStateGuard (stuck-key auto-release)", () => {
  it("releaseAll emits keyups in reverse press order (modifiers last)", () => {
    const g = new PressedStateGuard();
    g.noteKeyDown("c1", keyEvent("key.down", "ControlLeft", "Control", { ctrl: true, shift: false, alt: false, meta: false }));
    g.noteKeyDown("c1", keyEvent("key.down", "KeyA", "a", { ctrl: true, shift: false, alt: false, meta: false }));
    g.noteMouseDown("c1", 0, 100, 200);
    g.noteTouchDown("c1", 7, 10, 20);

    const evs = g.releaseAll("c1");
    assert.deepEqual(kinds(evs), ["key.up", "key.up", "mouse.up", "touch.cancel"]);
    assert.equal((evs[0] as P.KeyEvent).code, "KeyA"); // char first...
    assert.equal((evs[1] as P.KeyEvent).code, "ControlLeft"); // ...modifier last
    assert.equal((evs[1] as P.KeyEvent).modifiers.ctrl, true);
    const up = evs[2] as P.MouseButtonEvent;
    assert.equal(up.button, 0);
    assert.equal(up.x, 100);
    assert.equal(up.y, 200);
    const tc = evs[3] as { kind: "touch.cancel"; pointerId: number; x: number; y: number };
    assert.equal(tc.pointerId, 7);
    assert.equal(tc.x, 10);
    assert.equal(tc.y, 20);

    assert.deepEqual(g.snapshot("c1"), { keys: [], buttons: [], touches: [] });
    assert.equal(g.has("c1"), false);
    // Second release is a no-op.
    assert.deepEqual(g.releaseAll("c1"), []);
  });

  it("prevents stuck Ctrl/Alt/Shift on disconnect and focus loss, per client", () => {
    const g = new PressedStateGuard();
    const mods = { ctrl: true, shift: true, alt: true, meta: false };
    g.noteKeyDown("victim", keyEvent("key.down", "ShiftLeft", "Shift", mods));
    g.noteKeyDown("victim", keyEvent("key.down", "AltLeft", "Alt", mods));
    g.noteKeyDown("victim", keyEvent("key.down", "ControlLeft", "Control", mods));
    g.noteKeyDown("other", keyEvent("key.down", "KeyZ", "z"));

    const evs = g.handleDisconnect("victim");
    assert.deepEqual(evs.map((e) => (e as P.KeyEvent).code), ["ControlLeft", "AltLeft", "ShiftLeft"]);

    // Other client's held key is untouched.
    assert.equal(g.isKeyPressed("other", "KeyZ"), true);
    const evs2 = g.handleFocusLoss("other");
    assert.deepEqual(evs2.map((e) => (e as P.KeyEvent).code), ["KeyZ"]);
    assert.equal(g.clientCount, 0);
  });

  it("tracks InputEvents, normal ups clear state, drag positions follow moves", () => {
    const g = new PressedStateGuard();
    assert.equal(g.trackInputEvent("c", keyEvent("key.down", "KeyB", "b")), true);
    assert.equal(g.trackInputEvent("c", keyEvent("key.up", "KeyB", "b")), true);
    assert.equal(g.trackInputEvent("c", keyEvent("key.up", "KeyB", "b")), false);
    assert.equal(g.isKeyPressed("c", "KeyB"), false);

    g.trackInputEvent("c", { kind: "mouse.down", button: 2, x: 5, y: 6 });
    g.trackInputEvent("c", { kind: "mouse.move", x: 50, y: 60 });
    const evs = g.releaseAll("c");
    assert.equal(evs.length, 1);
    const up = evs[0] as P.MouseButtonEvent;
    assert.equal(up.button, 2);
    assert.equal(up.x, 50);
    assert.equal(up.y, 60);
    assert.equal(g.trackInputEvent("c", { kind: "mouse.wheel", deltaX: 0, deltaY: 1, x: 0, y: 0 }), false);
  });

  it("drops key presses past the per-client cap and validates options", () => {
    const g = new PressedStateGuard({ maxKeysPerClient: 2 });
    assert.equal(g.noteKeyDown("c", keyEvent("key.down", "KeyA", "a")), true);
    assert.equal(g.noteKeyDown("c", keyEvent("key.down", "KeyB", "b")), true);
    assert.equal(g.noteKeyDown("c", keyEvent("key.down", "KeyC", "c")), false);
    // Re-pressing a held key still succeeds (repeat / modifier refresh).
    assert.equal(g.noteKeyDown("c", keyEvent("key.down", "KeyA", "A")), true);
    assert.deepEqual(g.snapshot("c").keys, ["KeyA", "KeyB"]);
    assert.throws(() => new PressedStateGuard({ maxKeysPerClient: 0 }));
  });
});

// ---------------------------------------------------------------------------
// InputModeEngine — pad_touch
// ---------------------------------------------------------------------------

describe("InputModeEngine pad_touch (direct absolute tap/drag/pinch)", () => {
  function padEngine(): InputModeEngine {
    return new InputModeEngine({
      mode: "pad_touch",
      viewport: { x: 0, y: 0, width: 1000, height: 500 },
      remote: { width: 2000, height: 1000 },
    });
  }

  it("maps viewport points 1:1 through normalization to remote pixels", () => {
    const e = padEngine();
    assert.equal(e.activeKind, "absolute");
    const down = e.pointerDown({ pointerId: 1, x: 500, y: 250, timeMs: 0 });
    assert.deepEqual(kinds(down), ["mouse.down"]);
    assert.deepEqual([(down[0] as P.MouseButtonEvent).x, (down[0] as P.MouseButtonEvent).y], [1000, 500]);

    const move = e.pointerMove({ pointerId: 1, x: 250, y: 125, timeMs: 10 });
    assert.deepEqual(kinds(move), ["mouse.move"]);
    assert.deepEqual([(move[0] as P.MouseMoveEvent).x, (move[0] as P.MouseMoveEvent).y], [500, 250]);

    const up = e.pointerUp({ pointerId: 1, x: 250, y: 125, timeMs: 20 });
    assert.deepEqual(kinds(up), ["mouse.up"]);
    assert.deepEqual(e.cursor, { x: 500, y: 250 });
  });

  it("clamps out-of-viewport points and accepts normalized coordinates", () => {
    const e = padEngine();
    const n = e.normalizePoint({ x: -50, y: 9999 });
    assert.equal(n.nx, 0);
    assert.equal(n.ny, 1);
    assert.equal(n.x, 0);
    assert.equal(n.y, 999);

    const down = e.pointerDown({ pointerId: 1, nx: 0.25, ny: 0.75, timeMs: 0 });
    assert.deepEqual([(down[0] as P.MouseButtonEvent).x, (down[0] as P.MouseButtonEvent).y], [500, 750]);
    e.pointerUp({ pointerId: 1, nx: 0.25, ny: 0.75, timeMs: 5 });
    assert.throws(() => e.normalizePoint({}));
  });

  it("turns a second simultaneous pointer into pinch zoom, without stray clicks", () => {
    const e = padEngine();
    e.pointerDown({ pointerId: 1, nx: 0.4, ny: 0.5, timeMs: 0 });
    const second = e.pointerDown({ pointerId: 2, nx: 0.6, ny: 0.5, timeMs: 10 });
    assert.deepEqual(second, []); // no second mouse.down while pinching

    // Widen the gap 0.2 -> 0.3 of width: scale 1.5 about the midpoint.
    const mv = e.pointerMove({ pointerId: 2, nx: 0.7, ny: 0.5, timeMs: 20 });
    assert.equal(mv.length, 1);
    assert.equal(mv[0]!.kind, "touch.pinch");
    const pinch = mv[0] as Extract<EngineEvent, { kind: "touch.pinch" }>;
    assert.ok(Math.abs(pinch.scale - 1.5) < 1e-9, `scale=${pinch.scale}`);
    assert.ok(Math.abs(pinch.nx - 0.55) < 1e-9);

    // Lifting the pinch finger emits nothing; the primary releases normally.
    assert.deepEqual(e.pointerUp({ pointerId: 2, nx: 0.7, ny: 0.5, timeMs: 30 }), []);
    assert.deepEqual(kinds(e.pointerUp({ pointerId: 1, nx: 0.4, ny: 0.5, timeMs: 40 })), ["mouse.up"]);

    // Explicit pinch gesture validates its scale.
    const ex = e.pinch({ nx: 0.5, ny: 0.5, scale: 2 });
    assert.equal(ex[0]!.kind, "touch.pinch");
    assert.throws(() => e.pinch({ scale: 0 }));
    assert.throws(() => e.pinch({ scale: -1 }));
  });
});

// ---------------------------------------------------------------------------
// InputModeEngine — virtual_mouse
// ---------------------------------------------------------------------------

describe("InputModeEngine virtual_mouse (relative trackpad, sensitivity + acceleration)", () => {
  function virtEngine(extra: object = {}): InputModeEngine {
    return new InputModeEngine({
      mode: "virtual_mouse",
      viewport: { x: 0, y: 0, width: 1000, height: 1000 },
      remote: { width: 1000, height: 1000 },
      ...extra,
    });
  }

  it("applies sensitivity linearly at low speeds (precision zone)", () => {
    const e = virtEngine({ sensitivity: 2 });
    e.pointerDown({ pointerId: 1, x: 0, y: 0, timeMs: 0 });
    const mv = e.pointerMove({ pointerId: 1, x: 10, y: 0, timeMs: 10 });
    assert.equal(mv[0]!.kind, "mouse.relative");
    const rel = mv[0] as Extract<EngineEvent, { kind: "mouse.relative" }>;
    // 10 viewport px: speed 10 -> factor 1 + 2/40 = 1.05; 10 * 2 * 1.05 = 21.
    assert.equal(rel.dx, 21);
    assert.equal(rel.dy, 0);
    e.pointerUp({ pointerId: 1, timeMs: 20 });
  });

  it("accelerates fast flicks more than slow moves and caps the curve", () => {
    const slow = virtEngine({ sensitivity: 1 });
    slow.pointerDown({ pointerId: 1, x: 500, y: 500, timeMs: 0 });
    const s = slow.pointerMove({ pointerId: 1, x: 505, y: 500, timeMs: 10 })[0] as Extract<EngineEvent, { kind: "mouse.relative" }>;
    assert.equal(s.dx, 5); // <= 8 px: no acceleration

    const fast = virtEngine({ sensitivity: 1 });
    fast.pointerDown({ pointerId: 1, x: 0, y: 500, timeMs: 0 });
    const f = fast.pointerMove({ pointerId: 1, x: 200, y: 500, timeMs: 10 })[0] as Extract<EngineEvent, { kind: "mouse.relative" }>;
    // factor = min(1 + 192/40, 3) = 3 -> 600 (clamped cursor: starts 500, room 499) then edge clamp.
    assert.equal(f.dx, 499);
    assert.equal(fast.cursor.x, 999);

    const huge = virtEngine({ sensitivity: 1 });
    huge.pointerDown({ pointerId: 1, x: 0, y: 500, timeMs: 0 });
    const h = huge.pointerMove({ pointerId: 1, x: 1000, y: 500, timeMs: 10 })[0] as Extract<EngineEvent, { kind: "mouse.relative" }>;
    assert.equal(h.dx, 499); // curve capped at 3x, then surface edge
  });

  it("accumulates sub-pixel deltas instead of dropping them", () => {
    const e = virtEngine({ sensitivity: 0.5, acceleration: false });
    e.pointerDown({ pointerId: 1, x: 100, y: 100, timeMs: 0 });
    // 1 viewport px * 0.5 = 0.5 remote px per move: nothing, then 1.
    assert.deepEqual(e.pointerMove({ pointerId: 1, x: 101, y: 100, timeMs: 10 }), []);
    const second = e.pointerMove({ pointerId: 1, x: 102, y: 100, timeMs: 20 });
    assert.equal(second.length, 1);
    assert.equal((second[0] as Extract<EngineEvent, { kind: "mouse.relative" }>).dx, 1);
  });

  it("clamps sensitivity to the v8 0.1..5 range and honours explicit movement deltas", () => {
    const e = virtEngine();
    assert.equal(e.setSensitivity(99), 5);
    assert.equal(e.setSensitivity(0.01), 0.1);
    assert.equal(e.setSensitivity(2), 2);
    assert.throws(() => e.setSensitivity(Number.NaN));

    const locked = virtEngine({ sensitivity: 1, acceleration: false });
    locked.pointerDown({ pointerId: 1, x: 0, y: 0, timeMs: 0 });
    const mv = locked.pointerMove({ pointerId: 1, movementX: 30, movementY: -5, timeMs: 10 });
    const rel = mv[0] as Extract<EngineEvent, { kind: "mouse.relative" }>;
    assert.equal(rel.dx, 30);
    assert.equal(rel.dy, -5);
  });
});

// ---------------------------------------------------------------------------
// InputModeEngine — simulate_mouse
// ---------------------------------------------------------------------------

describe("InputModeEngine simulate_mouse (touch-emulated cursor, hold = right-click)", () => {
  function simEngine(extra: object = {}): InputModeEngine {
    return new InputModeEngine({
      mode: "simulate_mouse",
      viewport: { x: 0, y: 0, width: 1000, height: 1000 },
      remote: { width: 1000, height: 1000 },
      ...extra,
    });
  }

  it("moves a visible absolute cursor with relative drags", () => {
    const e = simEngine();
    assert.deepEqual(e.cursor, { x: 500, y: 500 });
    assert.equal(e.activeKind, "emulated");
    assert.deepEqual(e.pointerDown({ pointerId: 1, x: 500, y: 500, timeMs: 0 }), []);
    // A small 5,-5 drag only moves the cursor (7px < drag threshold, no commit yet).
    const mv = e.pointerMove({ pointerId: 1, x: 505, y: 495, timeMs: 10 });
    assert.deepEqual(kinds(mv), ["mouse.move"]);
    assert.deepEqual([(mv[0] as P.MouseMoveEvent).x, (mv[0] as P.MouseMoveEvent).y], [505, 495]);
  });

  it("quick tap clicks, long hold right-clicks, drag commits a left press", () => {
    const e = simEngine({ holdForRightClickMs: 500 });
    // Tap: down at t=0, up at t=80 with no motion -> left click.
    e.pointerDown({ pointerId: 1, x: 500, y: 500, timeMs: 0 });
    const tap = e.pointerUp({ pointerId: 1, x: 500, y: 500, timeMs: 80 });
    assert.deepEqual(kinds(tap), ["mouse.down", "mouse.up"]);
    assert.equal((tap[0] as P.MouseButtonEvent).button, 0);

    // Hold: 600 ms still -> right click.
    e.pointerDown({ pointerId: 1, x: 500, y: 500, timeMs: 1000 });
    const hold = e.pointerUp({ pointerId: 1, x: 500, y: 500, timeMs: 1600 });
    assert.deepEqual(kinds(hold), ["mouse.down", "mouse.up"]);
    assert.equal((hold[0] as P.MouseButtonEvent).button, 2);

    // Drag: move past threshold commits left down, up releases it.
    e.pointerDown({ pointerId: 1, x: 500, y: 500, timeMs: 2000 });
    const drag = e.pointerMove({ pointerId: 1, x: 560, y: 500, timeMs: 2100 });
    assert.deepEqual(kinds(drag), ["mouse.down", "mouse.move"]);
    assert.equal((drag[0] as P.MouseButtonEvent).button, 0);
    const rel = e.pointerUp({ pointerId: 1, x: 560, y: 500, timeMs: 2200 });
    assert.deepEqual(kinds(rel), ["mouse.up"]);

    // Cancel mid-drag releases the committed button; cancel of a tap does not click.
    e.pointerDown({ pointerId: 1, x: 560, y: 500, timeMs: 3000 });
    e.pointerMove({ pointerId: 1, x: 620, y: 500, timeMs: 3100 });
    assert.deepEqual(kinds(e.pointerCancel({ pointerId: 1, timeMs: 3200 })), ["mouse.up"]);
    e.pointerDown({ pointerId: 1, x: 620, y: 500, timeMs: 4000 });
    assert.deepEqual(e.pointerCancel({ pointerId: 1, timeMs: 4100 }), []);
  });
});

// ---------------------------------------------------------------------------
// InputModeEngine — smart_mouse
// ---------------------------------------------------------------------------

describe("InputModeEngine smart_mouse (desktop absolute <-> FPS relative auto-switch)", () => {
  function smartEngine(extra: object = {}): InputModeEngine {
    return new InputModeEngine({
      mode: "smart_mouse",
      viewport: { x: 0, y: 0, width: 1000, height: 1000 },
      remote: { width: 1000, height: 1000 },
      ...extra,
    });
  }

  it("desktop: tap-vs-drag disambiguation with absolute moves", () => {
    const e = smartEngine();
    assert.equal(e.activeKind, "absolute");
    assert.equal(e.smartRelative, false);
    assert.deepEqual(e.pointerDown({ pointerId: 1, x: 200, y: 200, timeMs: 0 }), []);
    const mv = e.pointerMove({ pointerId: 1, x: 220, y: 200, timeMs: 10 });
    assert.deepEqual(kinds(mv), ["mouse.down", "mouse.move"]); // drag committed
    assert.deepEqual(kinds(e.pointerUp({ pointerId: 1, x: 220, y: 200, timeMs: 20 })), ["mouse.up"]);

    // Small-move tap still clicks on release.
    e.pointerDown({ pointerId: 1, x: 300, y: 300, timeMs: 100 });
    e.pointerMove({ pointerId: 1, x: 303, y: 300, timeMs: 110 });
    const tap = e.pointerUp({ pointerId: 1, x: 303, y: 300, timeMs: 150 });
    assert.deepEqual(kinds(tap), ["mouse.down", "mouse.up"]);
    assert.equal((tap[0] as P.MouseButtonEvent).button, 0);

    // Long-press on desktop = right click.
    e.pointerDown({ pointerId: 1, x: 300, y: 300, timeMs: 1000 });
    const hold = e.pointerUp({ pointerId: 1, x: 300, y: 300, timeMs: 1700 });
    assert.equal((hold[0] as P.MouseButtonEvent).button, 2);
  });

  it("smooths absolute motion when smoothingAlpha < 1", () => {
    const e = smartEngine({ smoothingAlpha: 0.5 });
    e.pointerMove({ pointerId: 1, nx: 0.4, ny: 0.5, timeMs: 0 }); // seen point, smooth parked at 0.4
    const mv = e.pointerMove({ pointerId: 1, nx: 0.6, ny: 0.5, timeMs: 10 });
    const mm = mv.find((x) => x.kind === "mouse.move") as P.MouseMoveEvent;
    // 0.4 + (0.6 - 0.4) * 0.5 = 0.5 -> 500 remote px.
    assert.equal(mm.x, 500);
  });

  it("pointer-lock / FPS app switches to relative even in smart_mouse", () => {
    const e = smartEngine({ acceleration: false });
    e.setPointerLocked(true);
    assert.equal(e.smartRelative, true);
    assert.equal(e.activeKind, "relative");
    const down = e.pointerDown({ pointerId: 1, button: 0, timeMs: 0 });
    assert.deepEqual(kinds(down), ["mouse.down"]);
    const mv = e.pointerMove({ pointerId: 1, movementX: 40, movementY: 10, timeMs: 10 });
    assert.equal(mv[0]!.kind, "mouse.relative");
    assert.deepEqual(kinds(e.pointerUp({ pointerId: 1, timeMs: 20 })), ["mouse.up"]);

    e.setPointerLocked(false);
    assert.equal(e.activeKind, "absolute");
    e.setAppKind("fps");
    assert.equal(e.smartRelative, true);
    assert.equal(e.activeKind, "relative");
    e.setAppKind("desktop");
    assert.equal(e.activeKind, "absolute");

    // Lock only affects smart_mouse: virtual_mouse stays relative either way.
    const v = new InputModeEngine({ mode: "virtual_mouse" });
    v.setPointerLocked(false);
    assert.equal(v.activeKind, "relative");
  });
});

// ---------------------------------------------------------------------------
// InputModeEngine — shared behaviours (scroll, mode msgs, guard integration)
// ---------------------------------------------------------------------------

describe("InputModeEngine shared behaviours", () => {
  it("inverts wheel direction under natural scroll", () => {
    const e = new InputModeEngine({ mode: "pad_touch" });
    const plain = e.wheel({ deltaX: 3, deltaY: -120, nx: 0.5, ny: 0.5 });
    assert.deepEqual(
      [(plain[0] as P.MouseWheelEvent).deltaX, (plain[0] as P.MouseWheelEvent).deltaY],
      [3, -120],
    );
    e.setNaturalScroll(true);
    const natural = e.wheel({ deltaX: 3, deltaY: -120, nx: 0.5, ny: 0.5 });
    assert.deepEqual(
      [(natural[0] as P.MouseWheelEvent).deltaX, (natural[0] as P.MouseWheelEvent).deltaY],
      [-3, 120],
    );
    assert.deepEqual(e.wheel({ deltaX: 0, deltaY: 0 }), []);
    assert.throws(() => e.wheel({ deltaY: Number.NaN }));
  });

  it("round-trips the v8 input.mouse_mode message and rejects invalid ones", () => {
    const e = new InputModeEngine({ mode: "pad_touch" });
    const msg = e.modeMessage(ROOM);
    assert.equal(P.isInputMouseModeMsg(msg), true);
    assert.equal(msg.mode, "pad_touch");

    e.applyMouseModeMsg({ v: 1, type: "input.mouse_mode", roomId: ROOM, mode: "virtual_mouse", sensitivity: 2.5, lock: true });
    assert.equal(e.mode, "virtual_mouse");
    assert.equal(e.sensitivity, 2.5);
    assert.equal(e.pointerLocked, true);

    assert.throws(() => e.applyMouseModeMsg({ v: 1, type: "input.mouse_mode", roomId: ROOM, mode: "absolute" } as never));
    assert.throws(() => e.modeMessage(""));
    assert.throws(() => new InputModeEngine({ viewport: { width: 0 } }));
    assert.throws(() => new InputModeEngine({ smoothingAlpha: 0 }));
  });

  it("mode switch, disconnect and focus loss release held inputs via the guard", () => {
    const guard = new PressedStateGuard();
    const e = new InputModeEngine({
      mode: "pad_touch",
      viewport: { width: 1000, height: 1000 },
      remote: { width: 1000, height: 1000 },
      guard,
      clientId: "client-9",
    });

    e.keyDown(keyEvent("key.down", "ControlLeft", "Control", { ctrl: true, shift: false, alt: false, meta: false }));
    e.pointerDown({ pointerId: 1, x: 100, y: 100, timeMs: 0 }); // mouse.down noted by guard
    assert.equal(guard.isKeyPressed("client-9", "ControlLeft"), true);
    assert.deepEqual(guard.snapshot("client-9").buttons, [0]);

    // Switching modes mid-press must not strand Ctrl or the button.
    const releases = e.setMode("virtual_mouse");
    assert.deepEqual(kinds(releases), ["key.up", "mouse.up"]);
    assert.equal(e.mode, "virtual_mouse");
    assert.deepEqual(guard.snapshot("client-9"), { keys: [], buttons: [], touches: [] });

    // Disconnect path: hold a key + virtual button, then disconnect.
    e.keyDown(keyEvent("key.down", "ShiftLeft", "Shift", { ctrl: false, shift: true, alt: false, meta: false }));
    e.pointerDown({ pointerId: 1, x: 0, y: 0, timeMs: 100 });
    const onDc = e.handleDisconnect();
    assert.deepEqual(kinds(onDc), ["key.up", "mouse.up"]);
    assert.equal((onDc[0] as P.KeyEvent).code, "ShiftLeft");

    // Focus loss path after a fresh hold.
    e.keyDown(keyEvent("key.down", "AltLeft", "Alt", { ctrl: false, shift: false, alt: true, meta: false }));
    const onBlur = e.handleFocusLoss();
    assert.deepEqual(kinds(onBlur), ["key.up"]);
    assert.deepEqual(guard.snapshot("client-9"), { keys: [], buttons: [], touches: [] });
  });

  it("legacy v6 switches map onto v8 modes", () => {
    const e = new InputModeEngine({ mode: "virtual_mouse" });
    e.applyLegacyInputMode({ smartMouse: true, naturalScroll: true });
    assert.equal(e.mode, "smart_mouse");
    assert.equal(e.naturalScroll, true);
    e.applyLegacyInputMode({ tabletMode: true });
    assert.equal(e.mode, "pad_touch");
    assert.deepEqual(e.applyLegacyInputMode({}), []);
    assert.equal(String(mouseEvents(e.wheel({ deltaY: 10 }))[0]!.kind), "mouse.wheel");
  });

  it("keyDown/keyUp pass through with kind checks", () => {
    const e = new InputModeEngine();
    const dn = keyEvent("key.down", "KeyA", "a");
    assert.deepEqual(e.keyDown(dn), [dn]);
    assert.throws(() => e.keyDown(keyEvent("key.up", "KeyA", "a")));
    assert.throws(() => e.keyUp(dn));
  });
});

// ---------------------------------------------------------------------------
// GamepadRumbleRouter
// ---------------------------------------------------------------------------

describe("GamepadRumbleRouter (gamepad.rumble, slots 0..3)", () => {
  it("builds validator-clean messages with magnitudes/duration clamped", () => {
    const r = new GamepadRumbleRouter({ roomId: ROOM, minIntervalMs: 0 });
    const m = r.build({ padIndex: 1, strongMagnitude: 1.7, weakMagnitude: -0.5, durationMs: 99_999, startDelayMs: 9_999 }, 0);
    assert.ok(m);
    assert.equal(P.isGamepadRumbleMsg(m), true);
    assert.equal(m.type, "gamepad.rumble");
    assert.equal(m.padIndex, 1);
    assert.equal(m.strongMagnitude, 1);
    assert.equal(m.weakMagnitude, 0);
    assert.equal(m.durationMs, 10_000);
    assert.equal(m.startDelayMs, 5_000);

    const neg = r.build({ padIndex: 0, strongMagnitude: 0.5, durationMs: -25 }, 0);
    assert.ok(neg);
    assert.equal(neg.durationMs, 0);
    assert.equal(neg.weakMagnitude, 0);

    // Custom ceiling below the protocol maximum.
    const capped = new GamepadRumbleRouter({ roomId: ROOM, minIntervalMs: 0, maxDurationMs: 250 });
    const c = capped.build({ padIndex: 3, strongMagnitude: 0.2, durationMs: 5000 }, 0);
    assert.equal(c!.durationMs, 250);
    assert.equal(c!.padIndex, 3);
  });

  it("rate-limits per slot independently and counts throttled builds", () => {
    const r = new GamepadRumbleRouter({ roomId: ROOM, minIntervalMs: 50 });
    const first = r.build({ padIndex: 0, strongMagnitude: 0.8, durationMs: 100 }, 1000);
    assert.ok(first);
    assert.equal(r.build({ padIndex: 0, strongMagnitude: 0.8, durationMs: 100 }, 1020), null); // 20ms < 50ms
    assert.equal(r.build({ padIndex: 0, strongMagnitude: 0.8, durationMs: 100 }, 1049), null);
    // Different slot is not throttled.
    assert.ok(r.build({ padIndex: 2, strongMagnitude: 0.8, durationMs: 100 }, 1020));
    // Exactly at the interval boundary it passes.
    assert.ok(r.build({ padIndex: 0, strongMagnitude: 0.8, durationMs: 100 }, 1050));
    assert.deepEqual(r.stats(), { emitted: 3, throttled: 2 });

    assert.equal(r.lastEmitted(0)!.durationMs, 100);
    assert.equal(r.lastEmitted(1), null);
    r.reset();
    assert.deepEqual(r.stats(), { emitted: 0, throttled: 0 });
    assert.ok(r.build({ padIndex: 0, strongMagnitude: 0.1, durationMs: 10 }, 1001)); // reset cleared throttle
  });

  it("stop/stopAll silence pads immediately, bypassing the throttle", () => {
    const r = new GamepadRumbleRouter({ roomId: ROOM, minIntervalMs: 50 });
    assert.ok(r.build({ padIndex: 1, strongMagnitude: 1, weakMagnitude: 1, durationMs: 5000 }, 0));
    const stop = r.stop(1, 10); // inside the throttle window, still emitted
    assert.equal(P.isGamepadRumbleMsg(stop), true);
    assert.equal(stop.strongMagnitude, 0);
    assert.equal(stop.weakMagnitude, 0);
    assert.equal(stop.durationMs, 0);

    const all = r.stopAll(20);
    assert.equal(all.length, 4);
    assert.deepEqual(all.map((m) => m.padIndex), [0, 1, 2, 3]);
    assert.ok(all.every((m) => m.durationMs === 0));
  });

  it("validates slot range, finite numbers and room resolution", () => {
    const r = new GamepadRumbleRouter({ roomId: ROOM, minIntervalMs: 0 });
    assert.throws(() => r.build({ padIndex: 4, durationMs: 10 }, 0));
    assert.throws(() => r.build({ padIndex: -1, durationMs: 10 }, 0));
    assert.throws(() => r.build({ padIndex: 1.5, durationMs: 10 }, 0));
    assert.throws(() => r.build({ padIndex: 0, strongMagnitude: Number.NaN, durationMs: 10 }, 0));
    assert.throws(() => r.build({ padIndex: 0, durationMs: Number.POSITIVE_INFINITY }, 0));
    assert.throws(() => r.lastEmitted(9));

    // Room may come from the request when the router has none...
    const anon = new GamepadRumbleRouter({ minIntervalMs: 0 });
    const m = anon.build({ padIndex: 0, roomId: ROOM, strongMagnitude: 0.3, durationMs: 50 }, 0);
    assert.equal(m!.roomId, ROOM);
    // ...but stop() needs a router room (it takes no request).
    assert.throws(() => anon.stop(0, 0));
    assert.throws(() => anon.build({ padIndex: 0, durationMs: 50 }, 0));
    assert.throws(() => new GamepadRumbleRouter({ minIntervalMs: -1 }));
    assert.throws(() => new GamepadRumbleRouter({ maxDurationMs: -1 }));
  });
});
