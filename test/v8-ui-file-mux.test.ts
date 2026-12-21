/**
 * v8 Remote File Manager + Terminal Mux UI tests
 * (apps/controller/v8-file-manager.js, apps/controller/v8-terminal-mux.js).
 *
 * Run via: node --test test/v8-ui-file-mux.test.ts
 *
 * Points:
 *  - Both modules load as classic <script> (window.YoYo*V8), as ES modules,
 *    and under a CommonJS-style `module` global — 0 JS errors.
 *  - RemoteFileManagerUI: dual-pane render, breadcrumb + `..` navigation,
 *    dir navigation + fs.list emission, sortable lists (dirs-first),
 *    New Folder / Rename / Delete emitting fs.mkdir/fs.rename/fs.remove,
 *    XSS-safe textContent rendering, transfer queue (add/update/pause/
 *    resume/cancel + progress bars), speed-limit selector
 *    (Unlimited/1/5/20 MB/s) and conflict-policy selector emitting
 *    file.transfer.config, fs.list.res / fs.op.res inbound handling.
 *  - TerminalMuxUI: tab bar (+ New Window, rename, close), split H/V
 *    panes with active-pane highlight, focus/close pane, scrollback append
 *    + search with <mark> highlight + match counts, read-only spectator
 *    suppression, snippet dropdown one-click execute, pty.layout.sync
 *    inbound handling — all emitting protocol-valid messages
 *    (cross-checked with packages/protocol validators).
 *  - Null-safe construction with no DOM (state-only mode).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Window } from "happy-dom";
import * as P from "../packages/protocol/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fileMgrSource = readFileSync(join(here, "..", "apps", "controller", "v8-file-manager.js"), "utf8");
const muxSource = readFileSync(join(here, "..", "apps", "controller", "v8-terminal-mux.js"), "utf8");

/** Fresh happy-dom Window with both modules eval'd as classic scripts. */
function createEnv(): any {
  const win = new Window();
  win.eval(fileMgrSource);
  win.eval(muxSource);
  return win;
}

function el(win: any, tag: string) {
  return win.document.createElement(tag);
}

function appendBody(win: any, ...nodes: any[]) {
  for (const n of nodes) win.document.body.appendChild(n);
}

function click(win: any, node: any) {
  node.dispatchEvent(new win.Event("click", { bubbles: true }));
}

// ---------------------------------------------------------------------------
// Module surface (classic script + ES module + CJS)
// ---------------------------------------------------------------------------

test("both modules expose their UI constructors via window globals", () => {
  const win = createEnv();
  assert.equal(typeof win.YoYoFileManagerV8.RemoteFileManagerUI, "function");
  assert.equal(typeof win.YoYoTerminalMuxV8.TerminalMuxUI, "function");
  assert.deepEqual(Array.from(win.YoYoFileManagerV8.CONFLICT_POLICIES), ["overwrite", "skip", "rename", "resume"]);
  assert.deepEqual(
    Array.from(win.YoYoFileManagerV8.SPEED_LIMITS).map((s: any) => s.label),
    ["Unlimited", "1 MB/s", "5 MB/s", "20 MB/s"],
  );
  assert.ok(win.YoYoTerminalMuxV8.DEFAULT_SNIPPETS.length >= 1);
});

test("both modules import cleanly as ES modules (UMD body, window-attached)", async () => {
  await import("../apps/controller/v8-file-manager.js");
  await import("../apps/controller/v8-terminal-mux.js");
  // UMD modules have no ESM exports; the factory attaches to globalThis.
  const g: any = globalThis as any;
  assert.equal(typeof g.YoYoFileManagerV8.RemoteFileManagerUI, "function");
  assert.equal(typeof g.YoYoTerminalMuxV8.TerminalMuxUI, "function");
});

test("both modules load under a CommonJS-style module global", () => {
  for (const [source, key, winKey] of [
    [fileMgrSource, "RemoteFileManagerUI", "YoYoFileManagerV8"],
    [muxSource, "TerminalMuxUI", "YoYoTerminalMuxV8"],
  ] as const) {
    const fakeWindow: any = {};
    const mod: any = { exports: {} };
    const fn = new Function("module", "window", "globalThis", source);
    fn(mod, fakeWindow, fakeWindow);
    assert.ok(mod.exports, `${key} sets module.exports`);
    assert.equal(typeof mod.exports[key], "function");
    assert.equal(typeof fakeWindow[winKey][key], "function");
  }
});

// ---------------------------------------------------------------------------
// RemoteFileManagerUI — construction helpers
// ---------------------------------------------------------------------------

function buildFileManager(win: any, opts: any = {}) {
  const container = el(win, "div");
  appendBody(win, container);
  const sent: any[] = [];
  const fm = new win.YoYoFileManagerV8.RemoteFileManagerUI({
    doc: win.document,
    containerEl: container,
    roomId: "room-v8-ui",
    localPath: "/home/user",
    remotePath: "/srv/data",
    localEntries: [
      { name: "notes.txt", path: "/home/user/notes.txt", isDir: false, size: 2048, mtime: 1700000000000 },
      { name: "docs", path: "/home/user/docs", isDir: true, size: 0, mtime: 1700000100000 },
    ],
    remoteEntries: [
      { name: "big.bin", path: "/srv/data/big.bin", isDir: false, size: 5000000, mtime: 1700000200000 },
      { name: "archive", path: "/srv/data/archive", isDir: true, size: 0, mtime: 1700000300000 },
    ],
    hooks: {},
    send: (m: any) => sent.push(m),
    ...opts,
  });
  return { fm, container, sent };
}

test("file manager renders dual panes, breadcrumbs, entries and selectors cleanly", () => {
  const win = createEnv();
  const { container } = buildFileManager(win);
  assert.ok(container.querySelector("[data-file-manager]"));
  assert.equal(container.querySelectorAll("[data-pane]").length >= 2, true);
  // breadcrumb segments for both panes
  assert.ok(container.querySelector('[data-breadcrumb="local"]'));
  assert.ok(container.querySelector('[data-breadcrumb="remote"]'));
  assert.match(container.textContent ?? "", /home/);
  assert.match(container.textContent ?? "", /srv/);
  // entries with size/mtime rendered, dirs first
  const remoteList = container.querySelector('[data-list="remote"]');
  assert.ok(remoteList);
  assert.match(remoteList.textContent ?? "", /archive/);
  assert.match(remoteList.textContent ?? "", /big\.bin/);
  assert.match(remoteList.textContent ?? "", /4\.8 MB/);
  const rows = remoteList.querySelectorAll("[data-is-dir]");
  assert.equal(rows[0].getAttribute("data-is-dir"), "1", "directories sort first");
  // `..` parent row present (path is not root)
  assert.ok(remoteList.querySelector('[data-action="parent"]'));
  // toolbar actions + selectors
  for (const label of ["New Folder", "Rename", "Delete"]) {
    assert.match(container.textContent ?? "", new RegExp(label));
  }
  const speedSel: any = container.querySelector("[data-speed-limit]");
  assert.ok(speedSel);
  assert.equal(speedSel.options.length, 4);
  assert.deepEqual(
    Array.from(speedSel.options).map((o: any) => o.textContent),
    ["Unlimited", "1 MB/s", "5 MB/s", "20 MB/s"],
  );
  const conflictSel: any = container.querySelector("[data-conflict-policy]");
  assert.ok(conflictSel);
  assert.deepEqual(
    Array.from(conflictSel.options).map((o: any) => o.value),
    ["overwrite", "skip", "rename", "resume"],
  );
  // transfer queue panel present and empty
  assert.ok(container.querySelector("[data-transfer-queue]"));
  assert.equal(container.querySelector("[data-transfer-count]")!.textContent, "0");
});

// ---------------------------------------------------------------------------
// RemoteFileManagerUI — navigation
// ---------------------------------------------------------------------------

test("navigating into a directory and via `..` emits fs.list and updates the breadcrumb", () => {
  const win = createEnv();
  const { fm, container, sent } = buildFileManager(win);

  // Click the remote `archive` directory row.
  const remoteList = container.querySelector('[data-list="remote"]');
  const dirRow = Array.from(remoteList.querySelectorAll("[data-is-dir='1']"))[0] as any;
  click(win, dirRow);
  assert.equal(fm.getState().remote.path, "/srv/data/archive");
  assert.equal(container.querySelector('[data-pane="remote"]').getAttribute("data-path"), "/srv/data/archive");
  const listMsg = sent.find((m) => m.type === "fs.list");
  assert.ok(listMsg, "fs.list emitted on navigation");
  assert.equal(listMsg.path, "/srv/data/archive");
  assert.equal(listMsg.pane, "remote");
  assert.equal(P.isFsListReq(listMsg), true, "fs.list passes the protocol validator");

  // Breadcrumb segment `/srv` navigates back up.
  sent.length = 0;
  const crumb = container.querySelector('[data-breadcrumb="remote"] [data-crumb-path="/srv"]');
  assert.ok(crumb);
  click(win, crumb);
  assert.equal(fm.getState().remote.path, "/srv");

  // `..` row at /srv goes to root and disappears at root.
  const parentRow = container.querySelector('[data-list="remote"] [data-action="parent"]');
  assert.ok(parentRow);
  click(win, parentRow);
  assert.equal(fm.getState().remote.path, "/");
  assert.equal(container.querySelector('[data-list="remote"] [data-action="parent"]'), null);
});

test("sorting cycles name/size/mtime with directories always first", () => {
  const win = createEnv();
  const { fm, container } = buildFileManager(win);
  fm.setEntries("remote", "/srv/data", [
    { name: "b.txt", path: "/srv/data/b.txt", isDir: false, size: 100, mtime: 3 },
    { name: "a.txt", path: "/srv/data/a.txt", isDir: false, size: 900, mtime: 1 },
    { name: "sub", path: "/srv/data/sub", isDir: true, size: 0, mtime: 2 },
  ]);
  const firstRowName = () => {
    const rows = container.querySelectorAll('[data-list="remote"] [data-is-dir]');
    const first = rows[0] as any;
    return first.querySelector(".fm-name").textContent;
  };
  assert.equal(firstRowName(), "sub", "dirs first by default");

  // Sort by size ascending -> smallest file first (after dirs).
  fm.cycleSort("remote", "size");
  let names = Array.from(container.querySelectorAll('[data-list="remote"] .fm-name')).map((n: any) => n.textContent);
  assert.deepEqual(names, ["sub", "b.txt", "a.txt"]);

  // Toggle -> descending.
  fm.cycleSort("remote", "size");
  names = Array.from(container.querySelectorAll('[data-list="remote"] .fm-name')).map((n: any) => n.textContent);
  assert.deepEqual(names, ["sub", "a.txt", "b.txt"]);

  // Sort button click also works.
  const sizeBtn = container.querySelector('[data-sort="size"][data-pane="remote"]');
  click(win, sizeBtn);
  assert.equal(fm.getState().remote.sort.dir, 1);
});

test("fs.list.res feeds entries into the matching pane; fs.op.res triggers refresh", () => {
  const win = createEnv();
  const { fm, container, sent } = buildFileManager(win);
  const ok = fm.handleMessage({
    v: 1,
    type: "fs.list.res",
    roomId: "room-v8-ui",
    path: "/srv/data",
    pane: "remote",
    entries: [
      { name: "fresh.txt", path: "/srv/data/fresh.txt", isDir: false, size: 42, mtime: 1700000000000 },
    ],
    totalCount: 1,
  });
  assert.equal(ok, true);
  assert.match(container.querySelector('[data-list="remote"]').textContent ?? "", /fresh\.txt/);

  sent.length = 0;
  assert.equal(fm.handleMessage({ v: 1, type: "fs.op.res", roomId: "room-v8-ui", op: "mkdir", ok: true }), true);
  assert.ok(sent.some((m) => m.type === "fs.list"), "op success re-lists the active pane");
});

// ---------------------------------------------------------------------------
// RemoteFileManagerUI — CRUD actions
// ---------------------------------------------------------------------------

test("New Folder / Rename / Delete emit protocol-valid fs.* messages", () => {
  const win = createEnv();
  const { fm, sent } = buildFileManager(win);
  fm.selectEntry("remote", "/srv/data/big.bin");

  const created = fm.createFolder("reports");
  assert.equal(created, "/srv/data/reports");
  const mkdir = sent.find((m) => m.type === "fs.mkdir");
  assert.ok(mkdir);
  assert.equal(P.isFsMkdir(mkdir), true);

  // Default folder name when none supplied.
  sent.length = 0;
  const created2 = fm.createFolder();
  assert.ok(created2, "creates a default-named folder");
  assert.ok(sent.some((m) => m.type === "fs.mkdir"));

  sent.length = 0;
  const renamedTo = fm.renameSelected("big-renamed.bin");
  assert.equal(renamedTo, "/srv/data/big-renamed.bin");
  const rename = sent.find((m) => m.type === "fs.rename");
  assert.ok(rename);
  assert.equal(rename.from, "/srv/data/big.bin");
  assert.equal(P.isFsRename(rename), true);

  sent.length = 0;
  const removed = fm.deleteSelected();
  assert.equal(removed, "/srv/data/big.bin");
  const remove = sent.find((m) => m.type === "fs.remove");
  assert.ok(remove);
  assert.equal(remove.recursive, false);
  assert.equal(P.isFsRemove(remove), true);

  // Deleting a directory is recursive.
  fm.selectEntry("remote", "/srv/data/archive");
  sent.length = 0;
  fm.deleteSelected();
  assert.equal(sent.find((m) => m.type === "fs.remove")?.recursive, true);
});

test("toolbar button clicks drive New Folder / Rename / Delete", () => {
  const win = createEnv();
  const { fm, container, sent } = buildFileManager(win);
  fm.selectEntry("remote", "/srv/data/big.bin");
  const byAction = (a: string) => container.querySelector(`[data-action="${a}"]`);

  click(win, byAction("new-folder"));
  assert.ok(sent.some((m) => m.type === "fs.mkdir"));

  sent.length = 0;
  click(win, byAction("rename"));
  const rename = sent.find((m) => m.type === "fs.rename");
  assert.ok(rename, "Rename button emits fs.rename");
  assert.match(rename.to, /big.*\.bin/);

  sent.length = 0;
  click(win, byAction("delete"));
  assert.ok(sent.some((m) => m.type === "fs.remove"));
});

test("file names render as literal text (XSS safe)", () => {
  const win = createEnv();
  const { fm, container } = buildFileManager(win);
  fm.setEntries("remote", "/srv/data", [
    { name: "<img src=x onerror=alert(1)>", path: "/srv/data/evil", isDir: false, size: 1, mtime: 1 },
  ]);
  assert.equal(container.querySelectorAll("img").length, 0);
  assert.match(container.querySelector('[data-list="remote"]').textContent ?? "", /<img src=x onerror=alert\(1\)>/);
});

// ---------------------------------------------------------------------------
// RemoteFileManagerUI — transfer queue, speed limit, conflict policy
// ---------------------------------------------------------------------------

test("transfer queue add/update/pause/resume/cancel renders progress and emits file.* messages", () => {
  const win = createEnv();
  const { fm, container, sent } = buildFileManager(win);

  const t = fm.addTransfer({
    transferId: "tx-1",
    name: "movie.mkv",
    direction: "download",
    size: 1000,
    transferred: 250,
    speedBps: 500000,
    state: "active",
    streams: 4,
  });
  assert.equal(t.transferId, "tx-1");
  assert.equal(container.querySelector("[data-transfer-count]")!.textContent, "1");
  const row = container.querySelector('[data-transfer-id="tx-1"]');
  assert.ok(row);
  assert.equal(row.getAttribute("data-progress"), "25");
  assert.match(row.textContent ?? "", /25%/);
  assert.match(row.textContent ?? "", /4 streams/);

  fm.updateTransfer("tx-1", { transferred: 500, speedBps: 1000000 });
  assert.equal(container.querySelector('[data-transfer-id="tx-1"]').getAttribute("data-progress"), "50");

  sent.length = 0;
  fm.pauseTransfer("tx-1");
  assert.equal(fm.getTransfers()[0].state, "paused");
  assert.equal(container.querySelector('[data-transfer-id="tx-1"]').getAttribute("data-state"), "paused");
  assert.deepEqual({ ...sent.at(-1) }, { v: 1, type: "file.pause", roomId: "room-v8-ui", transferId: "tx-1" });

  // Resume via the row button.
  sent.length = 0;
  const resumeBtn = container.querySelector('[data-transfer-action="resume"][data-transfer-id="tx-1"]');
  assert.ok(resumeBtn);
  click(win, resumeBtn);
  assert.equal(fm.getTransfers()[0].state, "active");
  assert.equal(sent.at(-1).type, "file.resume");

  // Pause again via button, then cancel via button.
  click(win, container.querySelector('[data-transfer-action="pause"][data-transfer-id="tx-1"]'));
  assert.equal(fm.getTransfers()[0].state, "paused");
  sent.length = 0;
  click(win, container.querySelector('[data-transfer-action="cancel"][data-transfer-id="tx-1"]'));
  assert.equal(fm.getTransfers()[0].state, "canceled");
  assert.equal(sent.at(-1).type, "file.cancel");

  // Guards: double pause/cancel are no-ops; removal works.
  assert.equal(fm.pauseTransfer("tx-1"), null);
  assert.equal(fm.removeTransfer("tx-1"), true);
  assert.equal(fm.getTransfers().length, 0);
  assert.equal(container.querySelector("[data-transfer-count]")!.textContent, "0");
});

test("speed-limit selector updates state and emits file.transfer.config", () => {
  const win = createEnv();
  const { fm, container, sent } = buildFileManager(win);
  assert.equal(fm.getState().speedLimitBps, 0);

  // Programmatic set.
  fm.setSpeedLimit("5mb");
  assert.equal(fm.getState().speedLimitBps, 5000000);
  let cfg = sent.filter((m) => m.type === "file.transfer.config").at(-1);
  assert.ok(cfg);
  assert.equal(cfg.maxBytesPerSec, 5000000);
  assert.equal(P.isFileTransferConfigMsg(cfg), true, "config passes the protocol validator");

  // Invalid values ignored.
  const before = sent.length;
  fm.setSpeedLimit("nonsense");
  assert.equal(fm.getState().speedLimitBps, 5000000);
  assert.equal(sent.length, before);

  // Selector change event drives the same path.
  const sel: any = container.querySelector("[data-speed-limit]");
  sel.value = "1000000";
  sel.dispatchEvent(new win.Event("change", { bubbles: true }));
  assert.equal(fm.getState().speedLimitBps, 1000000);
  cfg = sent.filter((m) => m.type === "file.transfer.config").at(-1);
  assert.equal(cfg.maxBytesPerSec, 1000000);
});

test("conflict-policy selector updates state and emits file.transfer.config", () => {
  const win = createEnv();
  const { fm, container, sent } = buildFileManager(win);
  assert.equal(fm.getState().conflictPolicy, "overwrite");

  fm.setConflictPolicy("resume");
  assert.equal(fm.getState().conflictPolicy, "resume");
  const cfg = sent.filter((m) => m.type === "file.transfer.config").at(-1);
  assert.ok(cfg);
  assert.equal(cfg.conflictPolicy, "resume");
  assert.equal(P.isFileTransferConfigMsg(cfg), true);

  // Invalid policy ignored.
  const before = sent.length;
  fm.setConflictPolicy("merge");
  assert.equal(fm.getState().conflictPolicy, "resume");
  assert.equal(sent.length, before);

  // Selector change event.
  const sel: any = container.querySelector("[data-conflict-policy]");
  sel.value = "skip";
  sel.dispatchEvent(new win.Event("change", { bubbles: true }));
  assert.equal(fm.getState().conflictPolicy, "skip");
});

test("file manager degrades to state-only mode without a container and destroys cleanly", () => {
  const win = createEnv();
  const api = win.YoYoFileManagerV8;
  const bare = new api.RemoteFileManagerUI({});
  bare.setEntries("remote", "/x", [{ name: "a", path: "/x/a", isDir: false, size: 1 }]);
  assert.equal(bare.getState().remote.entries.length, 1);

  const { fm, container } = buildFileManager(win);
  fm.destroy();
  assert.equal(container.querySelector("[data-file-manager]"), null);
  assert.equal(container.children.length, 0);
});

// ---------------------------------------------------------------------------
// TerminalMuxUI — construction helpers
// ---------------------------------------------------------------------------

function buildMux(win: any, opts: any = {}) {
  const container = el(win, "div");
  appendBody(win, container);
  const sent: any[] = [];
  const mux = new win.YoYoTerminalMuxV8.TerminalMuxUI({
    doc: win.document,
    containerEl: container,
    roomId: "room-v8-ui",
    shell: "/bin/bash",
    send: (m: any) => sent.push(m),
    ...opts,
  });
  return { mux, container, sent };
}

test("terminal mux renders a tab bar, split controls, search, snippets and one pane cleanly", () => {
  const win = createEnv();
  const { mux, container, sent } = buildMux(win);
  assert.ok(container.querySelector("[data-terminal-mux]"));
  // Initial window emits pty.window.new (protocol-valid).
  const newMsg = sent.find((m) => m.type === "pty.window.new");
  assert.ok(newMsg);
  assert.equal(P.isPtyWindowNewMsg(newMsg), true);

  const st = mux.getState();
  assert.equal(st.windows.length, 1);
  assert.equal(st.windows[0].panes.length, 1);

  // Tab bar: one tab + rename/close + "+ New Window".
  assert.match(container.textContent ?? "", /\+ New Window/);
  assert.equal(container.querySelectorAll("[data-tab]").length, 1);
  assert.ok(container.querySelector("[data-action='rename-window']"));
  assert.ok(container.querySelector("[data-action='close-window']"));

  // Split controls + pane container with an active pane.
  assert.match(container.textContent ?? "", /Split H/);
  assert.match(container.textContent ?? "", /Split V/);
  const paneEl = container.querySelector("[data-pane]");
  assert.ok(paneEl);
  assert.equal(paneEl.getAttribute("data-active"), "1");
  assert.ok(container.querySelector("[data-pane-body]"));

  // Search bar + snippet dropdown + (hidden) spectator badge.
  assert.ok(container.querySelector("[data-search-input]"));
  const snippetSel: any = container.querySelector("[data-snippet-select]");
  assert.ok(snippetSel);
  assert.ok(snippetSel.options.length >= 2, "placeholder + at least one snippet");
  const badge = container.querySelector("[data-readonly-badge]");
  assert.ok(badge);
  assert.equal(badge.hasAttribute("hidden"), true, "badge hidden when writable");
});

// ---------------------------------------------------------------------------
// TerminalMuxUI — windows & panes
// ---------------------------------------------------------------------------

test("creating, selecting, renaming and closing windows emits pty.window.* messages", () => {
  const win = createEnv();
  const { mux, container, sent } = buildMux(win);

  // "+ New Window" button.
  sent.length = 0;
  click(win, container.querySelector("[data-action='new-window']"));
  assert.equal(mux.getState().windows.length, 2);
  const newMsg = sent.find((m) => m.type === "pty.window.new");
  assert.ok(newMsg);
  assert.equal(P.isPtyWindowNewMsg(newMsg), true);
  assert.equal(container.querySelectorAll("[data-tab]").length, 2);
  const activeId = mux.getState().activeWindowId;
  assert.equal(container.querySelector(`[data-tab="${activeId}"]`).getAttribute("data-active"), "1");

  // Rename programmatically.
  sent.length = 0;
  mux.renameWindow(activeId, "build");
  assert.equal(mux.getState().windows[1].name, "build");
  assert.match(container.textContent ?? "", /build/);
  const renameMsg = sent.find((m) => m.type === "pty.window.rename");
  assert.ok(renameMsg);
  assert.equal(renameMsg.name, "build");

  // Select the first window by clicking its tab label.
  const firstId = mux.getState().windows[0].windowId;
  click(win, container.querySelector(`[data-tab-label="${firstId}"]`));
  assert.equal(mux.getState().activeWindowId, firstId);

  // Close the renamed window via its tab close button.
  sent.length = 0;
  click(win, container.querySelector(`[data-action='close-window'][data-window-id="${activeId}"]`));
  assert.equal(mux.getState().windows.length, 1);
  const closeMsg = sent.find((m) => m.type === "pty.window.close");
  assert.ok(closeMsg);
  assert.equal(P.isPtyWindowCloseMsg(closeMsg), true);
  assert.equal(mux.getState().activeWindowId, firstId, "active window falls back sensibly");
});

test("split H/V creates focused panes, emits pty.pane.split + layout sync, and re-renders", () => {
  const win = createEnv();
  const { mux, container, sent } = buildMux(win);
  const wide = mux.getState().windows[0].panes[0];
  assert.equal(wide.cols, 80);
  assert.equal(wide.rows, 24);

  sent.length = 0;
  click(win, container.querySelector("[data-action='split-h']"));
  let st = mux.getState();
  assert.equal(st.windows[0].panes.length, 2);
  assert.equal(st.windows[0].layoutDirection, "horizontal");
  assert.equal(st.activePaneId, st.windows[0].panes[1].paneId, "new pane takes focus");
  const splitH = sent.find((m) => m.type === "pty.pane.split");
  assert.ok(splitH);
  assert.equal(splitH.direction, "horizontal");
  assert.equal(P.isPtyPaneSplitMsg(splitH), true);
  const layout = sent.filter((m) => m.type === "pty.layout.sync").at(-1);
  assert.ok(layout);
  assert.equal(P.isPtyLayoutSyncMsg(layout), true);
  // Source pane shrank; geometry stays positive.
  assert.ok(st.windows[0].panes[0].cols < 80);
  assert.ok(st.windows[0].panes[1].cols >= 1);
  // Exactly one pane highlighted active.
  const actives = Array.from(container.querySelectorAll("[data-pane]")).filter(
    (n: any) => n.getAttribute("data-active") === "1",
  );
  assert.equal(actives.length, 1);

  sent.length = 0;
  click(win, container.querySelector("[data-action='split-v']"));
  st = mux.getState();
  assert.equal(st.windows[0].panes.length, 3);
  assert.equal(st.windows[0].layoutDirection, "vertical");
  const splitV = sent.filter((m) => m.type === "pty.pane.split").at(-1);
  assert.equal(splitV.direction, "vertical");
  assert.equal(P.isPtyPaneSplitMsg(splitV), true);
});

test("focusing and closing panes emits pty.pane.focus / pty.pane.close and moves focus", () => {
  const win = createEnv();
  const { mux, container, sent } = buildMux(win);
  const p2 = mux.splitPane("horizontal");
  const p1 = mux.getState().windows[0].panes[0].paneId;
  assert.ok(p2);

  // Click the first pane body to focus it.
  sent.length = 0;
  click(win, container.querySelector(`[data-pane-body="${p1}"]`));
  assert.equal(mux.getState().activePaneId, p1);
  const focusMsg = sent.find((m) => m.type === "pty.pane.focus");
  assert.ok(focusMsg);
  assert.equal(P.isPtyPaneFocusMsg(focusMsg), true);

  // Close the focused pane via its Close pane button.
  sent.length = 0;
  click(win, container.querySelector(`[data-action='close-pane'][data-pane-id="${p1}"]`));
  const st = mux.getState();
  assert.equal(st.windows[0].panes.length, 1);
  assert.equal(st.activePaneId, p2, "focus moves to the remaining pane");
  const closeMsg = sent.find((m) => m.type === "pty.pane.close");
  assert.ok(closeMsg);
  assert.equal(closeMsg.paneId, p1);
  assert.equal(P.isPtyPaneCloseMsg(closeMsg), true);

  // The last pane cannot be closed directly.
  assert.equal(mux.closePane(st.windows[0].windowId, p2), false);
  assert.equal(mux.getState().windows[0].panes.length, 1);
});

test("capture emits a protocol-valid pty.capture for the focused pane", () => {
  const win = createEnv();
  const { mux, container, sent } = buildMux(win);
  sent.length = 0;
  click(win, container.querySelector("[data-action='capture']"));
  const cap = sent.find((m) => m.type === "pty.capture");
  assert.ok(cap);
  assert.equal(P.isPtyCaptureMsg(cap), true);
  assert.equal(cap.paneId, mux.getState().activePaneId);
});

// ---------------------------------------------------------------------------
// TerminalMuxUI — scrollback, search, read-only, snippets
// ---------------------------------------------------------------------------

test("scrollback appends render lines and drive search highlighting + match counts", () => {
  const win = createEnv();
  const { mux, container } = buildMux(win);
  const winId = mux.getState().windows[0].windowId;
  const paneId = mux.getState().activePaneId;
  mux.appendOutput(winId, paneId, "hello world\nsecond HELLO line\nplain tail");
  assert.match(container.querySelector("[data-pane-body]")!.textContent ?? "", /hello world/);

  // Drive search through the input element.
  const input: any = container.querySelector("[data-search-input]");
  input.value = "hello";
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
  assert.equal(mux.getState().search.matchCount, 2);
  assert.match(container.querySelector("[data-search-count]")!.textContent ?? "", /1\/2/);
  // Case-insensitive <mark> highlight, text stays literal.
  const marks = container.querySelectorAll("mark.mux-search-hit");
  assert.equal(marks.length, 2);
  assert.equal(marks[0].textContent, "hello");
  assert.equal(marks[1].textContent, "HELLO");

  // Cycling matches wraps around.
  assert.equal(mux.nextMatch(), 1);
  assert.equal(mux.nextMatch(), 0);
  assert.equal(mux.prevMatch(), 1);

  // Clearing the query removes highlights.
  mux.setSearchQuery("");
  assert.equal(container.querySelectorAll("mark.mux-search-hit").length, 0);
  assert.equal(container.querySelector("[data-search-count]")!.textContent, "");
});

test("read-only spectator mode shows the badge and suppresses input + snippets", () => {
  const win = createEnv();
  const { mux, container, sent } = buildMux(win, { readOnly: true });
  const badge = container.querySelector("[data-readonly-badge]");
  assert.equal(badge.hasAttribute("hidden"), false);
  assert.match(badge.textContent ?? "", /Read-only/);

  sent.length = 0;
  assert.equal(mux.sendInput("ls\n"), false);
  assert.equal(mux.runSnippetByIndex(0), false);
  assert.equal(sent.filter((m) => m.type === "pty.data").length, 0);

  // Toggling back to writable re-enables input.
  mux.setReadOnly(false);
  assert.equal(container.querySelector("[data-readonly-badge]").hasAttribute("hidden"), true);
  assert.equal(mux.sendInput("id\n"), true);
  assert.equal(sent.filter((m) => m.type === "pty.data").length, 1);
});

test("snippet dropdown executes the chosen snippet into the focused pane", () => {
  const win = createEnv();
  const { mux, container, sent } = buildMux(win, {
    snippets: [
      { name: "Show date", body: "date" },
      { name: "List", body: "ls -la" },
    ],
  });

  // Programmatic run appends output + emits pty.data with a trailing newline.
  sent.length = 0;
  assert.equal(mux.runSnippet({ name: "Show date", body: "date" }), true);
  const data = sent.filter((m) => m.type === "pty.data").at(-1);
  assert.ok(data);
  assert.equal(data.data, "date\n");
  assert.equal(data.paneId, mux.getState().activePaneId);

  // Dropdown change runs the selected snippet.
  sent.length = 0;
  const sel: any = container.querySelector("[data-snippet-select]");
  sel.value = "1";
  sel.dispatchEvent(new win.Event("change", { bubbles: true }));
  const data2 = sent.filter((m) => m.type === "pty.data").at(-1);
  assert.ok(data2);
  assert.equal(data2.data, "ls -la\n");

  // Out-of-range index is a safe no-op.
  assert.equal(mux.runSnippetByIndex(99), false);
});

test("pty.layout.sync inbound rebuilds windows/panes; pty.data inbound appends scrollback", () => {
  const win = createEnv();
  const { mux, container } = buildMux(win);
  const ok = mux.handleMessage({
    v: 1,
    type: "pty.layout.sync",
    roomId: "room-v8-ui",
    windows: [
      {
        windowId: "w-remote",
        focusedPaneId: "p-remote-2",
        panes: [
          { paneId: "p-remote-1", cols: 100, rows: 30 },
          { paneId: "p-remote-2", cols: 100, rows: 30 },
        ],
      },
    ],
  });
  assert.equal(ok, true);
  const st = mux.getState();
  assert.equal(st.activeWindowId, "w-remote");
  assert.equal(st.windows[0].panes.length, 2);
  assert.equal(st.activePaneId, "p-remote-2");
  assert.ok(container.querySelector("[data-pane-body='p-remote-2']"));

  assert.equal(
    mux.handleMessage({ v: 1, type: "pty.data", roomId: "room-v8-ui", windowId: "w-remote", paneId: "p-remote-2", data: "from agent\n" }),
    true,
  );
  assert.match(container.querySelector("[data-pane-body='p-remote-2']")!.textContent ?? "", /from agent/);
});

test("terminal mux degrades to state-only mode without a container and destroys cleanly", () => {
  const win = createEnv();
  const api = win.YoYoTerminalMuxV8;
  const bare = new api.TerminalMuxUI({});
  assert.equal(bare.getState().windows.length, 1);
  bare.splitPane("vertical");
  assert.equal(bare.getState().windows[0].panes.length, 2);

  const { mux, container } = buildMux(win);
  mux.destroy();
  assert.equal(container.querySelector("[data-terminal-mux]"), null);
  assert.equal(container.children.length, 0);
});
