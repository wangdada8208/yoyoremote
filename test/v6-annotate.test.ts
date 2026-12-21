import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "apps", "controller", "v6-annotate.js"), "utf8");

function loadModule() {
  const mod = { exports: {} as any };
  const fakeWin: Record<string, unknown> = {};
  const fn = new Function("module", "exports", "window", "globalThis", source);
  fn(mod, mod.exports, fakeWin, fakeWin);
  assert.ok(fakeWin.YoYoAnnotate, "window.YoYoAnnotate must be exposed");
  return mod.exports;
}

const YoYoAnnotate = loadModule();
const { COLORS, WIDTHS, COPY, AnnotationBoard } = YoYoAnnotate;

function makeMockCanvas(doc: any, width = 1000, height = 500) {
  const canvas = doc.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ops: Array<{ op: string; args: unknown[]; strokeStyle?: string; lineWidth?: number }> = [];
  const ctx = {
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    clearRect(...args: unknown[]) { ops.push({ op: "clearRect", args }); },
    save() { ops.push({ op: "save", args: [] }); },
    restore() { ops.push({ op: "restore", args: [] }); },
    beginPath() { ops.push({ op: "beginPath", args: [] }); },
    moveTo(...args: unknown[]) { ops.push({ op: "moveTo", args }); },
    lineTo(...args: unknown[]) { ops.push({ op: "lineTo", args }); },
    arc(...args: unknown[]) { ops.push({ op: "arc", args }); },
    fill() { ops.push({ op: "fill", args: [], strokeStyle: this.fillStyle }); },
    stroke() { ops.push({ op: "stroke", args: [], strokeStyle: this.strokeStyle, lineWidth: this.lineWidth }); },
  };
  canvas.getContext = () => ctx;
  return { canvas, ops, ctx };
}

function makeToolbar(doc: any) {
  const bar = doc.createElement("div");
  bar.innerHTML = `
    <button data-annotate-color="#ff4d4f"></button>
    <button data-annotate-color="#00c8ff"></button>
    <button data-annotate-width="2"></button>
    <button data-annotate-width="8"></button>
    <button data-annotate-mode="realtime"></button>
    <button data-annotate-mode="deferred"></button>
    <button id="btn-annotate-undo"></button>
    <button id="btn-annotate-clear"></button>
  `;
  doc.body.appendChild(bar);
  return bar;
}

test("exports exact UU colors, widths, and Chinese copy constants", () => {
  assert.deepEqual(COLORS, ["#ff4d4f", "#fadb14", "#52c41a", "#00c8ff", "#ffffff"]);
  assert.deepEqual(WIDTHS, [2, 4, 8]);
  assert.equal(COPY.enabled, "已开启批注功能，再次点击以退出");
  assert.equal(COPY.disabled, "已退出批注功能");
  assert.equal(COPY.modeRealtime, "批注：实时绘制（增量下发）");
  assert.equal(COPY.modeDeferred, "批注：延迟绘制（整笔下发）");
});

test("setEnabled toggles pointer-events, toolbar visibility, and emits exact UU copy", () => {
  const win = new Window();
  const doc = win.document;
  const { canvas } = makeMockCanvas(doc);
  const toolbar = makeToolbar(doc);
  doc.body.appendChild(canvas);

  const toggles: Array<{ on: boolean; copy: string }> = [];
  const modes: Array<{ enabled: boolean; mode: string }> = [];

  const board = new AnnotationBoard({
    doc,
    canvas,
    toolbar,
    hooks: {
      onToggle: (on: boolean, copy: string) => toggles.push({ on, copy }),
      sendMode: (m: { enabled: boolean; mode: string }) => modes.push(m),
    },
  });

  assert.equal(board.enabled, false);
  assert.equal(canvas.style.pointerEvents, "none");
  assert.equal(toolbar.classList.contains("hidden"), true);

  const onCopy = board.setEnabled(true);
  assert.equal(onCopy, "已开启批注功能，再次点击以退出");
  assert.equal(canvas.style.pointerEvents, "auto");
  assert.equal(toolbar.classList.contains("hidden"), false);

  const offCopy = board.setEnabled(false);
  assert.equal(offCopy, "已退出批注功能");
  assert.equal(canvas.style.pointerEvents, "none");

  assert.deepEqual(toggles, [
    { on: true, copy: "已开启批注功能，再次点击以退出" },
    { on: false, copy: "已退出批注功能" },
  ]);
  assert.deepEqual(modes, [
    { enabled: true, mode: "realtime" },
    { enabled: false, mode: "realtime" },
  ]);
  board.destroy();
  win.close();
});

test("realtime mode emits incremental sendStroke packets on appendPoint AND final done: true on endStroke", () => {
  const win = new Window();
  const doc = win.document;
  const { canvas } = makeMockCanvas(doc);
  const sent: any[] = [];

  const board = new AnnotationBoard({
    doc,
    canvas,
    hooks: { sendStroke: (pkt: any) => sent.push(pkt) },
  });
  board.setEnabled(true);
  board.setMode("realtime");
  board.setColor("#00c8ff");
  board.setWidth(8);

  const stroke = board.beginStroke(-0.2, 0.25); // clamped to 0, 0.25
  board.appendPoint(0.5, 0.5);
  board.appendPoint(1.4, 0.75); // clamped to 1, 0.75
  board.endStroke();

  assert.equal(sent.length, 4);
  assert.equal(sent[0].strokeId, stroke.strokeId);
  assert.equal(sent[0].done, false);
  assert.deepEqual(sent[0].points, [{ x: 0, y: 0.25 }]);
  assert.equal(sent[1].done, false);
  assert.deepEqual(sent[1].points, [{ x: 0.5, y: 0.5 }]);
  assert.equal(sent[2].done, false);
  assert.deepEqual(sent[2].points, [{ x: 1, y: 0.75 }]);
  assert.equal(sent[3].done, true);
  assert.equal(sent[3].color, "#00c8ff");
  assert.equal(sent[3].width, 8);
  board.destroy();
  win.close();
});

test("deferred mode emits ZERO packets during appendPoint and exactly ONE complete stroke packet on endStroke", () => {
  const win = new Window();
  const doc = win.document;
  const { canvas } = makeMockCanvas(doc);
  const sent: any[] = [];

  const board = new AnnotationBoard({
    doc,
    canvas,
    hooks: { sendStroke: (pkt: any) => sent.push(pkt) },
  });
  board.setEnabled(true);
  const modeCopy = board.setMode("deferred");
  assert.equal(modeCopy, "批注：延迟绘制（整笔下发）");

  const stroke = board.beginStroke(0.1, 0.2);
  board.appendPoint(0.3, 0.4);
  board.appendPoint(0.6, 0.8);
  assert.equal(sent.length, 0, "deferred mode must emit zero packets before endStroke");

  board.endStroke();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].strokeId, stroke.strokeId);
  assert.equal(sent[0].done, true);
  assert.equal(sent[0].mode, "deferred");
  assert.deepEqual(sent[0].points, [
    { x: 0.1, y: 0.2 },
    { x: 0.3, y: 0.4 },
    { x: 0.6, y: 0.8 },
  ]);
  board.destroy();
  win.close();
});

test("applyRemoteStroke merges incremental chunks by strokeId and draws onto 2D context", () => {
  const win = new Window();
  const doc = win.document;
  const { canvas, ops } = makeMockCanvas(doc, 1000, 500);

  const board = new AnnotationBoard({ doc, canvas });
  board.applyRemoteStroke({
    strokeId: "peer-stroke-1",
    color: "#52c41a",
    width: 4,
    points: [{ x: 0.1, y: 0.2 }],
    done: false,
  });
  board.applyRemoteStroke({
    strokeId: "peer-stroke-1",
    color: "#52c41a",
    width: 4,
    points: [{ x: 0.5, y: 0.6 }, { x: 0.9, y: 0.8 }],
    done: true,
  });

  assert.equal(board.strokes.length, 1);
  assert.equal(board.strokes[0].points.length, 3);
  const moveOps = ops.filter((o) => o.op === "moveTo");
  const lineOps = ops.filter((o) => o.op === "lineTo");
  const strokeOps = ops.filter((o) => o.op === "stroke");
  assert.ok(moveOps.some((o) => o.args[0] === 100 && o.args[1] === 100));
  assert.ok(lineOps.some((o) => o.args[0] === 500 && o.args[1] === 300));
  assert.ok(lineOps.some((o) => o.args[0] === 900 && o.args[1] === 400));
  assert.ok(strokeOps.some((o) => o.strokeStyle === "#52c41a" && o.lineWidth === 4));
  board.destroy();
  win.close();
});

test("undo removes last local stroke with sendClear({strokeId}) and clearAll emits sendClear({})", () => {
  const win = new Window();
  const doc = win.document;
  const { canvas } = makeMockCanvas(doc);
  const toolbar = makeToolbar(doc);
  const clears: any[] = [];

  const board = new AnnotationBoard({
    doc,
    canvas,
    toolbar,
    hooks: { sendClear: (msg: any) => clears.push(msg) },
  });
  board.setEnabled(true);
  const s1 = board.beginStroke(0.1, 0.1);
  board.endStroke();
  const s2 = board.beginStroke(0.2, 0.2);
  board.endStroke();
  board.applyRemoteStroke({ strokeId: "remote-1", color: "#fff", width: 2, points: [{ x: 0.3, y: 0.3 }] });

  // Toolbar click triggers color/width/mode/undo/clear bindings too
  (toolbar.querySelector('[data-annotate-color="#00c8ff"]') as HTMLElement).click();
  assert.equal(board.color, "#00c8ff");
  (toolbar.querySelector('[data-annotate-width="8"]') as HTMLElement).click();
  assert.equal(board.width, 8);
  (toolbar.querySelector('[data-annotate-mode="deferred"]') as HTMLElement).click();
  assert.equal(board.mode, "deferred");

  const undone = board.undo();
  assert.equal(undone.strokeId, s2.strokeId);
  assert.equal(board.strokes.length, 2); // s1 + remote-1 remain
  assert.deepEqual(clears[0], { strokeId: s2.strokeId });

  board.clearAll(true);
  assert.equal(board.strokes.length, 0);
  assert.deepEqual(clears[1], {});

  // clearAll(false) does not emit
  board.beginStroke(0.5, 0.5);
  board.endStroke();
  board.clearAll(false);
  assert.equal(clears.length, 2);
  assert.equal(s1.strokeId.length > 0, true);
  board.destroy();
  win.close();
});

test("null-safe construction when canvas and toolbar are absent", () => {
  const board = new AnnotationBoard({});
  assert.equal(board.setEnabled(true), COPY.enabled);
  assert.equal(board.setMode("deferred"), COPY.modeDeferred);
  board.beginStroke(0.2, 0.3);
  board.appendPoint(0.4, 0.5);
  board.endStroke();
  assert.equal(board.strokes.length, 1);
  board.undo();
  assert.equal(board.strokes.length, 0);
  board.clearAll(true);
  board.destroy();
});
