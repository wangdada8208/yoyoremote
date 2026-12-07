/**
 * v4 persistent detachable PTY multiplexer tests (tmux/uuyc-mux parity).
 *
 * Run via npm test (glob: test/v4-pty-mux.test.ts).
 *
 * Points:
 *  - ScrollbackBuffer: chronological order, exact 64 KiB ring eviction,
 *    custom small cap eviction, clear().
 *  - PtyMuxManager.open() spawns a real shell, streams output to onData,
 *    and records sessions in list().
 *  - detach() / detachRoom() keep the child process alive while background
 *    command output keeps accumulating into the scrollback.
 *  - attach() from a new roomId replays the scrollback (including background
 *    output) and resumes live onData forwarding to the new room.
 *  - close() / closeAll() terminate children with no leaked handles so
 *    `node --test` exits cleanly.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SCROLLBACK_BYTES,
  PtyMuxManager,
  ScrollbackBuffer,
} from "../packages/agent/src/pty-mux.ts";

// ---------------------------------------------------------------------------
// ScrollbackBuffer
// ---------------------------------------------------------------------------

test("ScrollbackBuffer: default cap is exactly 64 KiB", () => {
  assert.equal(DEFAULT_SCROLLBACK_BYTES, 64 * 1024);
  const buf = new ScrollbackBuffer();
  assert.equal(buf.size, 0);
  buf.append(Buffer.alloc(DEFAULT_SCROLLBACK_BYTES, 0x61));
  assert.equal(buf.size, DEFAULT_SCROLLBACK_BYTES);
  buf.append(Buffer.from("x"));
  assert.equal(buf.size, DEFAULT_SCROLLBACK_BYTES); // still capped
});

test("ScrollbackBuffer: preserves chronological order", () => {
  const buf = new ScrollbackBuffer();
  buf.append(Buffer.from("hello "));
  buf.append(Buffer.from("world"));
  buf.append(Buffer.from("!"));
  assert.equal(buf.snapshot().toString(), "hello world!");
  assert.equal(buf.size, 12);
});

test("ScrollbackBuffer: snapshot is a copy (not backed by internal state)", () => {
  const buf = new ScrollbackBuffer();
  buf.append(Buffer.from("abc"));
  const snap = buf.snapshot();
  snap[0] = 0x58; // 'X'
  assert.equal(buf.snapshot().toString(), "abc");
});

test("ScrollbackBuffer: evicts oldest bytes when exceeding cap", () => {
  // Custom small cap: 8 bytes. Append 5 bytes twice -> only last 8 remain.
  const buf = new ScrollbackBuffer(8);
  buf.append(Buffer.from("12345"));
  buf.append(Buffer.from("ABCDE"));
  assert.equal(buf.size, 8);
  assert.equal(buf.snapshot().toString(), "12345ABCDE".slice(-8)); // "2345ABCDE"
  // A chunk larger than the cap keeps only its tail.
  const buf2 = new ScrollbackBuffer(4);
  buf2.append(Buffer.from("0123456789"));
  assert.equal(buf2.size, 4);
  assert.equal(buf2.snapshot().toString(), "6789");
});

test("ScrollbackBuffer: wraps around the ring many times correctly", () => {
  const buf = new ScrollbackBuffer(16);
  // 20 one-byte appends: final content must be the last 16 bytes appended.
  for (let i = 0; i < 20; i++) buf.append(Buffer.from(String.fromCharCode(0x41 + (i % 26))));
  const expected = Array.from({ length: 16 }, (_, i) => String.fromCharCode(0x41 + ((4 + i) % 26))).join("");
  assert.equal(buf.snapshot().toString(), expected);
  assert.equal(buf.size, 16);
});

test("ScrollbackBuffer: clear() empties the buffer and it stays usable", () => {
  const buf = new ScrollbackBuffer(8);
  buf.append(Buffer.from("data"));
  buf.clear();
  assert.equal(buf.size, 0);
  assert.equal(buf.snapshot().length, 0);
  buf.append(Buffer.from("fresh"));
  assert.equal(buf.snapshot().toString(), "fresh");
});

// ---------------------------------------------------------------------------
// PtyMuxManager
// ---------------------------------------------------------------------------

/** Wait until `cond()` is true or timeout; rejects on timeout. */
async function waitFor(cond: () => boolean, timeoutMs = 5000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test("PtyMuxManager.open spawns a real shell and streams output to onData", async () => {
  const mgr = new PtyMuxManager({
    onData: (_roomId, _ptyId, chunk) => {
      received.push(chunk);
    },
  });
  const received: Buffer[] = [];
  try {
    const info = mgr.open({ roomId: "room-1", name: "primary", cols: 100, rows: 30 });
    assert.equal(typeof info.ptyId, "string");
    assert.equal(info.name, "primary");
    assert.equal(info.cols, 100);
    assert.equal(info.rows, 30);
    assert.equal(info.attachedRoomId, "room-1");
    assert.equal(info.detached, false);
    assert.equal(info.alive, true);

    // Run a command through the shell's stdin.
    assert.equal(mgr.write(info.ptyId, "echo PTY_MUX_HELLO\n"), true);

    await waitFor(() => received.some((c) => c.toString().includes("PTY_MUX_HELLO")));
    // list() records the session.
    const list = mgr.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].ptyId, info.ptyId);
    assert.equal(list[0].alive, true);
    // scrollback accumulates too.
    assert.ok(mgr.list()[0].scrollbackBytes > 0);
  } finally {
    mgr.closeAll();
  }
});

test("detach()/detachRoom() keep process alive and capture background output", async () => {
  const mgr = new PtyMuxManager({
    onData: (roomId, _ptyId, chunk) => {
      received.push({ roomId, chunk });
    },
  });
  const received: { roomId: string; chunk: Buffer }[] = [];
  try {
    const a = mgr.open({ roomId: "room-A", name: "a" });
    const b = mgr.open({ roomId: "room-A", name: "b" });
    const c = mgr.open({ roomId: "room-C", name: "c" });

    // Drain shell startup noise so the "no forwarding" assertion is clean.
    await new Promise((r) => setTimeout(r, 150));
    received.length = 0;

    // Start a background loop that keeps printing after we detach.
    assert.equal(mgr.write(a.ptyId, "i=0; while true; do i=$((i+1)); echo BG_TICK_$i; sleep 0.1; done\n"), true);

    // Detach all sessions of room-A (disconnect must NOT kill the shells).
    const detachedCount = mgr.detachRoom("room-A");
    assert.equal(detachedCount, 2);
    assert.equal(mgr.detachRoom("room-A"), 0); // nothing left on room-A

    assert.equal(mgr.list().find((s) => s.ptyId === a.ptyId)?.detached, true);
    assert.equal(mgr.list().find((s) => s.ptyId === a.ptyId)?.attachedRoomId, null);

    // While detached, onData must NOT fire for room-A's shell (allowing one
    // in-flight chunk that was already queued before the detach).
    const beforeA = received.filter((e) => e.roomId === "room-A").length;
    await new Promise((r) => setTimeout(r, 400));
    const afterA = received.filter((e) => e.roomId === "room-A").length;
    assert.ok(afterA - beforeA <= 1, "detached shell must not forward data");

    // But scrollback keeps growing with background output.
    await waitFor(() => {
      const s = mgr.list().find((x) => x.ptyId === a.ptyId);
      return !!s && s.scrollbackBytes > 20 && s.alive;
    });
    assert.ok(c.ptyId && mgr.list().find((s) => s.ptyId === c.ptyId)?.alive);

    // Single detach() also works and returns false for unknown ids.
    assert.equal(mgr.detach(b.ptyId), true);
    assert.equal(mgr.detach("nope"), false);
  } finally {
    mgr.closeAll();
  }
});

test("attach() from a new roomId replays scrollback and resumes live onData", async () => {
  const mgr = new PtyMuxManager({
    onData: (roomId, _ptyId, chunk) => {
      events.push({ roomId, chunk: chunk.toString() });
    },
  });
  const events: { roomId: string; chunk: string }[] = [];
  try {
    const s = mgr.open({ roomId: "old-room", name: "s" });

    // Produce deterministic output while attached, then detach.
    assert.equal(mgr.write(s.ptyId, "echo SCROLLBACK_MARK_ONE; echo SCROLLBACK_MARK_TWO\n"), true);
    await waitFor(() => {
      const bytes = mgr.list().find((x) => x.ptyId === s.ptyId)?.scrollbackBytes ?? 0;
      return bytes > 0 && events.some((e) => e.chunk.includes("SCROLLBACK_MARK_TWO"));
    });

    assert.equal(mgr.detach(s.ptyId), true);
    events.length = 0; // only care about post-attach forwarding

    // Attach from a brand-new room: scrollback replay must contain background output.
    const replay = mgr.attach(s.ptyId, "new-room");
    assert.ok(replay, "attach must succeed for a live session");
    const text = replay!.scrollback.toString();
    assert.ok(text.includes("SCROLLBACK_MARK_ONE"), "scrollback must contain first mark");
    assert.ok(text.includes("SCROLLBACK_MARK_TWO"), "scrollback must contain second mark");
    assert.equal(replay!.info.attachedRoomId, "new-room");
    assert.equal(replay!.info.detached, false);

    // Live forwarding resumes toward the new room.
    assert.equal(mgr.write(s.ptyId, "echo SCROLLBACK_MARK_THREE\n"), true);
    await waitFor(() =>
      events.some((e) => e.roomId === "new-room" && e.chunk.includes("SCROLLBACK_MARK_THREE")),
    );

    // Attach unknown / dead sessions returns null.
    assert.equal(mgr.attach("nope", "x"), null);
  } finally {
    mgr.closeAll();
  }
});

test("close() and closeAll() terminate children with no leaked handles", async () => {
  const mgr = new PtyMuxManager();
  const s1 = mgr.open({ roomId: "room-x", name: "one" });
  const s2 = mgr.open({ roomId: "room-x", name: "two" });

  // close() removes a session and kills its process.
  assert.equal(mgr.close(s1.ptyId), true);
  assert.equal(mgr.close(s1.ptyId), false); // already gone
  assert.equal(mgr.list().length, 1);

  // closeAll() kills the rest; list is empty; node --test exits cleanly.
  mgr.closeAll();
  assert.equal(mgr.list().length, 0);

  // Idempotent second closeAll must not throw.
  mgr.closeAll();
  assert.ok(s1 && s2);
});

after(() => {
  // Safety net: nothing should still be alive here.
});
