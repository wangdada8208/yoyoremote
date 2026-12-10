import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  PtyMuxV2, LineHistory, computeRects, formatString, mockBackend, MockBackendHandle,
  type LayoutNode,
} from "../packages/agent/src/v8-pty-mux.ts";

let mux: PtyMuxV2 | undefined;
afterEach(() => { mux?.closeAll(); mux = undefined; });
function mk(opts: ConstructorParameters<typeof PtyMuxV2>[0] = {}): PtyMuxV2 {
  mux = new PtyMuxV2({ backend: mockBackend, ...opts }); return mux;
}

// ── LineHistory (2000-line ring) ─────────────────────────────────────────────
test("LineHistory: caps at 2000 lines, drops oldest", () => {
  const h = new LineHistory(2000);
  for (let i = 0; i < 2500; i++) h.append(`line-${i}\n`);
  assert.equal(h.length, 2000);
  assert.equal(h.lineAt(0), "line-500");
  assert.equal(h.lineAt(1999), "line-2499");
});
test("LineHistory: partial lines, CRLF, capture range, search", () => {
  const h = new LineHistory(10);
  h.append("hello\r\nwor");
  assert.equal(h.length, 1);
  h.append("ld\nERROR here\nplain\n");
  assert.deepEqual(h.all(), ["hello", "world", "ERROR here", "plain"]);
  assert.deepEqual(h.capture(1, 2), ["world", "ERROR here"]);
  assert.deepEqual(h.capture(-5, 99), ["hello", "world", "ERROR here", "plain"]);
  assert.deepEqual(h.capture(3, 1), []);
  assert.deepEqual(h.search("ERROR"), [{ line: 2, text: "ERROR here" }]);
  assert.deepEqual(h.search(/err/i), [{ line: 2, text: "ERROR here" }]);
  assert.deepEqual(h.search("absent"), []);
  h.clear(); assert.equal(h.length, 0);
});
test("LineHistory: strips ANSI escapes", () => {
  const h = new LineHistory(10);
  h.append("\x1b[31mred\x1b[0m\n");
  assert.equal(h.lineAt(0), "red");
});

// ── Geometry ─────────────────────────────────────────────────────────────────
test("computeRects: horizontal split halves columns", () => {
  const tree: LayoutNode = { kind: "split", dir: "horizontal", ratio: 0.5, a: { kind: "leaf", paneId: "%1" }, b: { kind: "leaf", paneId: "%2" } };
  const r = computeRects(tree, 80, 24);
  assert.deepEqual(r.get("%1"), { paneId: "%1", x: 0, y: 0, cols: 40, rows: 24 });
  assert.deepEqual(r.get("%2"), { paneId: "%2", x: 40, y: 0, cols: 40, rows: 24 });
});
test("computeRects: vertical split + nested + ratio clamping", () => {
  const tree: LayoutNode = { kind: "split", dir: "vertical", ratio: 0.25, a: { kind: "leaf", paneId: "%1" }, b: { kind: "split", dir: "horizontal", ratio: 0.75, a: { kind: "leaf", paneId: "%2" }, b: { kind: "leaf", paneId: "%3" } } };
  const r = computeRects(tree, 100, 40);
  assert.equal(r.get("%1")!.rows, 10);
  assert.equal(r.get("%2")!.cols, 75); assert.equal(r.get("%3")!.x, 75); assert.equal(r.get("%3")!.cols, 25);
  const clamped = computeRects({ kind: "split", dir: "horizontal", ratio: 2, a: { kind: "leaf", paneId: "%1" }, b: { kind: "leaf", paneId: "%2" } }, 100, 10);
  assert.equal(clamped.get("%1")!.cols, 95);
});

// ── Sessions / windows / splits ──────────────────────────────────────────────
test("createSession makes $/@/% hierarchy; splitPane geometry + active pane", () => {
  const m = mk();
  const { sessionId, windowId, paneId } = m.createSession({ name: "work", ownerId: "alice", cols: 80, rows: 24 });
  assert.match(sessionId, /^\$\d+$/); assert.match(windowId, /^@\d+$/); assert.match(paneId, /^%\d+$/);
  assert.equal(m.listSessions()[0].name, "work");
  const right = m.splitPane(windowId, { paneId, dir: "horizontal", ratio: 0.5 });
  const panes = m.listPanes(windowId);
  assert.equal(panes.length, 2);
  assert.equal(panes.find((p) => p.paneId === paneId)!.cols, 40);
  assert.equal(panes.find((p) => p.paneId === right)!.x, 40);
  assert.equal(panes.find((p) => p.paneId === right)!.active, true);
  // vertical split of the right pane
  const bottom = m.splitPane(windowId, { paneId: right, dir: "vertical", ratio: 0.5 });
  const p3 = m.listPanes(windowId).find((p) => p.paneId === bottom)!;
  assert.equal(p3.rows, 12); assert.equal(p3.y, 12);
  assert.equal(m.getLayout(windowId).kind, "split");
});
test("createWindow/select/rename/killWindow + killSession", () => {
  const m = mk();
  const { sessionId, windowId } = m.createSession({ ownerId: "alice" });
  const w2 = m.createWindow(sessionId, { name: "logs" });
  assert.equal(m.listWindows(sessionId).length, 2);
  assert.equal(m.renameWindow(w2.windowId, "server"), true);
  assert.equal(m.listWindows(sessionId).find((w) => w.windowId === w2.windowId)?.name, "server");
  assert.equal(m.selectWindow(sessionId, windowId), true);
  assert.equal(m.killWindow(w2.windowId), true);
  assert.equal(m.listWindows(sessionId).length, 1);
  assert.equal(m.renameSession(sessionId, "renamed"), true);
  assert.equal(m.listSessions()[0].name, "renamed");
  assert.equal(m.killSession(sessionId), true);
  assert.equal(m.listSessions().length, 0);
});
test("killPane collapses the split tree to the sibling", () => {
  const m = mk();
  const { windowId, paneId } = m.createSession({ ownerId: "a", cols: 80, rows: 24 });
  const r = m.splitPane(windowId, { paneId, dir: "horizontal" });
  assert.equal(m.killPane(r), true);
  const panes = m.listPanes(windowId);
  assert.equal(panes.length, 1); assert.equal(panes[0].cols, 80);
  assert.equal(m.killPane("%999"), false);
});
test("swapPanes exchanges positions; selectPane focuses", () => {
  const m = mk();
  const { windowId, paneId } = m.createSession({ ownerId: "a", cols: 100, rows: 24 });
  const r = m.splitPane(windowId, { paneId, dir: "horizontal", ratio: 0.25 });
  assert.equal(m.swapPanes(windowId, paneId, r), true);
  // After swap, paneId occupies the right (75-col) slot.
  assert.equal(m.listPanes(windowId).find((p) => p.paneId === paneId)!.x, 25);
  assert.equal(m.selectPane(windowId, paneId), true);
  assert.equal(m.listPanes(windowId).find((p) => p.paneId === paneId)!.active, true);
});
test("resizePane adjusts ratio with clamping; unknown pane fails", () => {
  const m = mk();
  const { windowId, paneId } = m.createSession({ ownerId: "a", cols: 80, rows: 24 });
  const r = m.splitPane(windowId, { paneId, dir: "horizontal", ratio: 0.5 });
  assert.equal(m.resizePane(r, { delta: 0.25 }), true);
  assert.equal(m.listPanes(windowId).find((p) => p.paneId === paneId)!.cols, 60);
  assert.equal(m.resizePane(r, { delta: 10 }), true);
  assert.equal(m.listPanes(windowId).find((p) => p.paneId === paneId)!.cols, 76); // clamped 0.95*80
  assert.equal(m.resizePane("%nope", { delta: 0.1 }), false);
});

// ── Resize propagation ───────────────────────────────────────────────────────
test("resizeWindow reflows all panes; backend handle resized", () => {
  const m = mk();
  const { windowId, paneId } = m.createSession({ ownerId: "a", cols: 80, rows: 24 });
  const r = m.splitPane(windowId, { paneId, dir: "horizontal" });
  assert.equal(m.resizeWindow(windowId, 120, 40), true);
  const panes = m.listPanes(windowId);
  assert.equal(panes.find((p) => p.paneId === paneId)!.cols, 60);
  assert.equal(panes.find((p) => p.paneId === r)!.rows, 40);
  assert.equal(m.paneRect(r)!.cols, 60);
  assert.equal(m.resizeWindow("@nope", 10, 10), false);
});
test("zoomPane makes the pane fullscreen for rendering", () => {
  const m = mk();
  const { windowId, paneId } = m.createSession({ ownerId: "a", cols: 80, rows: 24 });
  const r = m.splitPane(windowId, { paneId, dir: "horizontal" });
  assert.equal(m.zoomPane(windowId, r), true);
  assert.equal(m.paneRect(r)!.cols, 80);
  assert.equal(m.zoomPane(windowId, r), true); // toggle off
  assert.equal(m.paneRect(r)!.cols, 40);
});

// ── Scrollback / capture / search via mux ────────────────────────────────────
test("capturePane + searchPane over injected output; 2000-line cap", () => {
  const m = mk();
  const { paneId } = m.createSession({ ownerId: "a" });
  m.injectOutput(paneId, "alpha\nbeta ERROR\ngamma\n");
  assert.deepEqual(m.capturePane(paneId), ["alpha", "beta ERROR", "gamma"]);
  assert.deepEqual(m.capturePane(paneId, 2, 2), ["gamma"]);
  assert.deepEqual(m.searchPane(paneId, "ERROR"), [{ line: 1, text: "beta ERROR" }]);
  assert.deepEqual(m.searchPane(paneId, /ga/ ), [{ line: 2, text: "gamma" }]);
  const m2 = mk({ historyLimit: 2000 });
  const s = m2.createSession({ ownerId: "a" });
  for (let i = 0; i < 2100; i++) m2.injectOutput(s.paneId, `n${i}\n`);
  assert.equal(m2.capturePane(s.paneId).length, 2000);
  assert.equal(m2.capturePane(s.paneId)[0], "n100");
  assert.equal(m2.clearHistory(s.paneId), true);
  assert.deepEqual(m2.capturePane(s.paneId), []);
  assert.throws(() => m.capturePane("%nope"), /pane not found/);
});
test("mock backend echoes input into scrollback + onData fan-out", () => {
  const seen: string[] = [];
  const m = mk({ onData: (_c, _p, chunk) => seen.push(chunk.toString()) });
  const { sessionId, paneId } = m.createSession({ ownerId: "a" });
  m.attachClient({ clientId: "c1", sessionId });
  assert.equal(m.writeToPane("c1", paneId, "echo hello-v8\n"), true);
  assert.ok(seen.some((s) => s.includes("hello-v8")));
  assert.ok(m.capturePane(paneId).some((l) => l.includes("hello-v8")));
});

// ── Multi-client / readOnly / owner ──────────────────────────────────────────
test("readOnly spectator cannot write; owner and writers can", () => {
  const m = mk();
  const { sessionId, paneId } = m.createSession({ ownerId: "alice" });
  m.attachClient({ clientId: "owner", sessionId, ownerId: "alice" });
  m.attachClient({ clientId: "spectator", sessionId, readOnly: true, ownerId: "bob" });
  m.attachClient({ clientId: "writer", sessionId, ownerId: "carol" });
  assert.equal(m.isOwner("owner", sessionId), true);
  assert.equal(m.isOwner("spectator", sessionId), false);
  assert.equal(m.canWrite("spectator", sessionId), false);
  assert.equal(m.canWrite("writer", sessionId), true);
  assert.equal(m.writeToPane("spectator", paneId, "echo hacked\n"), false);
  assert.equal(m.writeToPane("writer", paneId, "echo allowed\n"), true);
  assert.equal(m.writeToPane("ghost", paneId, "x"), false);
  assert.equal(m.listClients(sessionId).length, 3);
  assert.equal(m.listClients(sessionId).find((c) => c.clientId === "spectator")!.readOnly, true);
  assert.equal(m.detachClient("spectator"), true);
  assert.equal(m.detachClient("spectator"), false);
  // detached spectator can no longer write
  assert.equal(m.writeToPane("spectator", paneId, "echo x\n"), false);
});
test("syncPanes broadcasts one write to every pane in the window", () => {
  const handles: Array<{ written: string[] }> = [];
  const backend = (o: { cols: number; rows: number }) => {
    const h = new MockBackendHandle(o.cols, o.rows);
    const orig = h.write.bind(h);
    h.write = (d: Buffer | string) => { handles.push({ written: [d.toString()] }); orig(d); };
    return h;
  };
  const m = new PtyMuxV2({ backend: backend as never });
  mux = m;
  const { sessionId, windowId, paneId } = m.createSession({ ownerId: "a" });
  const r = m.splitPane(windowId, { paneId, dir: "horizontal" });
  m.attachClient({ clientId: "c1", sessionId });
  assert.equal(m.writeToPane("c1", paneId, "echo one\n"), true);
  assert.equal(handles.length, 1); // only focused pane
  assert.equal(m.setSyncPanes(windowId, true), true);
  assert.equal(m.writeToPane("c1", paneId, "echo both\n"), true);
  assert.equal(handles.length, 3); // both panes
  assert.ok(m.capturePane(paneId).some((l) => l.includes("both")));
  assert.ok(m.capturePane(r).some((l) => l.includes("both")));
});

// ── Paste buffers ────────────────────────────────────────────────────────────
test("named paste buffers: set/get/list/delete + paste respects readOnly", () => {
  const m = mk();
  const { sessionId, paneId } = m.createSession({ ownerId: "alice" });
  m.attachClient({ clientId: "owner", sessionId });
  m.attachClient({ clientId: "spec", sessionId, readOnly: true, ownerId: "bob" });
  m.setBuffer("greeting", "echo from-buffer\n");
  m.setBuffer("second", "ls -la\n");
  assert.equal(m.getBuffer("greeting"), "echo from-buffer\n");
  assert.deepEqual(m.listBuffers().sort(), ["greeting", "second"]);
  assert.equal(m.pasteBuffer("spec", paneId, "greeting"), false);
  assert.equal(m.pasteBuffer("owner", paneId, "greeting"), true);
  assert.ok(m.capturePane(paneId).some((l) => l.includes("from-buffer")));
  assert.equal(m.pasteBuffer("owner", paneId, "missing"), false);
  assert.equal(m.deleteBuffer("greeting"), true);
  assert.equal(m.deleteBuffer("greeting"), false);
  assert.equal(m.getBuffer("greeting"), undefined);
  assert.throws(() => m.setBuffer("", "x"));
});

// ── Format evaluator ─────────────────────────────────────────────────────────
test("formatString expands all tmux keys; unknown keys empty; booleans 1/0", () => {
  const ctx = { session_name: "work", session_id: "$1", window_index: 0, window_name: "main", pane_id: "%3", pane_width: 40, pane_height: 24, pane_active: 1, client_readonly: true };
  assert.equal(
    formatString("[#{session_name}] #{session_id}:#{window_index} #{window_name} #{pane_id} #{pane_width}x#{pane_height} active=#{pane_active} ro=#{client_readonly} unknown=#{nope}!", ctx),
    "[work] $1:0 main %3 40x24 active=1 ro=1 unknown=!",
  );
  assert.equal(formatString("no vars", ctx), "no vars");
  assert.equal(formatString("#{pane_active}", { pane_active: false }), "0");
});
test("mux.format builds context from real session/pane/client state", () => {
  const m = mk();
  const { sessionId, windowId, paneId } = m.createSession({ name: "dev", ownerId: "alice", cols: 80, rows: 24 });
  const r = m.splitPane(windowId, { paneId, dir: "horizontal" });
  m.attachClient({ clientId: "spec", sessionId, readOnly: true, ownerId: "bob" });
  // paneId is now inactive (split activates the new pane)
  assert.equal(m.format(sessionId, r, "#{session_name}:#{pane_id} #{pane_width}x#{pane_height} a=#{pane_active}"), `dev:${r} 40x24 a=1`);
  assert.equal(m.format(sessionId, paneId, "#{pane_active}"), "0");
  assert.equal(m.format(sessionId, paneId, "#{client_readonly}", "spec"), "1");
  assert.equal(m.format(sessionId, paneId, "#{window_name}/#{window_index}"), "main/0");
});

// ── Snippets ─────────────────────────────────────────────────────────────────
test("snippet registry: seeds, CRUD, parameterized expansion", () => {
  const m = mk();
  const reg = m.snippets;
  assert.ok(reg.list().length >= 3);
  assert.equal(reg.get("git-status")?.body, "git status --short");
  const added = reg.add({ name: "deploy", body: "./deploy.sh {{env}} --path {{path}}", tags: ["ci"] });
  assert.ok(added.id);
  assert.equal(reg.expand("deploy", { env: "prod", path: "/srv/app" }), "./deploy.sh prod --path /srv/app");
  assert.equal(reg.expand(added.id, { env: "prod" }), "./deploy.sh prod --path {{path}}"); // missing stays literal
  assert.equal(reg.expand("nope"), null);
  assert.equal(reg.remove(added.id), true);
  assert.equal(reg.get("deploy"), undefined);
  const disk = reg.expand("disk-usage", { path: "/" });
  assert.equal(disk, "df -h /");
});
test("snippet expansion defaults: built-in disk-usage placeholder", () => {
  const m = mk();
  assert.equal(m.snippets.expand("disk-usage", {}), "df -h {{path}}");
});
