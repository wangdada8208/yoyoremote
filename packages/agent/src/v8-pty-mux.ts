/**
 * YoYoRemote v8 tmux/psmux-grade multiplexer — clean-room reimplementation.
 * Session -> Window[] -> Binary Split-Pane LayoutTree (h|v ratios, auto rects),
 * 2000-line scrollback, multi-client readOnly spectators, named paste buffers,
 * tmux format evaluator, pluggable backend, command-snippet registry.
 */
import { spawn, type ChildProcessWithoutNullStreams, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { EventEmitter } from "node:events";

// ── Pluggable process backend ────────────────────────────────────────────────
export interface MuxProcessHandle {
  pid: number; cols: number; rows: number;
  write(data: Buffer | string): void;
  resize(cols: number, rows: number): void;
  kill(): void; alive: boolean;
  onData(cb: (c: Buffer) => void): void; onExit(cb: (code: number | null) => void): void;
}

/** In-memory deterministic backend: echo + canned builtins, no real process. */
export class MockBackendHandle implements MuxProcessHandle {
  pid: number; cols: number; rows: number; alive = true;
  written: string[] = [];
  private dataCbs: Array<(c: Buffer) => void> = [];
  private exitCbs: Array<(code: number | null) => void> = [];
  private lineBuf = "";
  constructor(cols: number, rows: number) {
    this.cols = cols; this.rows = rows;
    this.pid = 100000 + Math.floor(Math.random() * 900000) + Math.floor(rows);
  }
  onData(cb: (c: Buffer) => void): void { this.dataCbs.push(cb); }
  onExit(cb: (code: number | null) => void): void { this.exitCbs.push(cb); }
  emit(text: string): void { if (this.alive) for (const cb of this.dataCbs) cb(Buffer.from(text)); }
  write(data: Buffer | string): void {
    if (!this.alive) return;
    const s = data.toString(); this.written.push(s);
    // Emulate an echo-ish shell: echo back input lines verbatim (minus \r).
    this.lineBuf += s.replace(/\r(?!\n)/g, "");
    let nl: number;
    while ((nl = this.lineBuf.indexOf("\n")) >= 0) {
      const line = this.lineBuf.slice(0, nl); this.lineBuf = this.lineBuf.slice(nl + 1);
      if (line.startsWith("echo ")) this.emit(line.slice(5) + "\r\n");
      else if (line.trim()) this.emit(line + "\r\n");
    }
  }
  resize(cols: number, rows: number): void { this.cols = cols; this.rows = rows; }
  kill(): void { if (!this.alive) return; this.alive = false; for (const cb of this.exitCbs) cb(0); }
}

/** Real backend: child_process sh/bash (pipe mode; honest resize recorded). */
export class RealBackendHandle implements MuxProcessHandle {
  pid = 0; cols: number; rows: number; alive = true;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private dataCbs: Array<(c: Buffer) => void> = [];
  private exitCbs: Array<(code: number | null) => void> = [];
  constructor(cols: number, rows: number, cwd?: string, shell?: string) {
    this.cols = cols; this.rows = rows;
    const sh = shell && existsSync(shell) ? shell
      : (process.env.SHELL || (existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh"));
    try {
      const useScript = existsSync("/usr/bin/script") || existsSync("/bin/script");
      this.proc = (useScript
        ? spawn("script", ["-qefc", sh, "/dev/null"], { cwd: cwd && existsSync(cwd) ? cwd : process.cwd(), env: { ...process.env, TERM: "xterm-256color", COLUMNS: String(cols), LINES: String(rows) }, stdio: ["pipe", "pipe", "pipe"] })
        : spawn(sh, ["-i"], { cwd: cwd && existsSync(cwd) ? cwd : process.cwd(), env: { ...process.env, TERM: "xterm-256color", COLUMNS: String(cols), LINES: String(rows) }, stdio: ["pipe", "pipe", "pipe"] })) as ChildProcessWithoutNullStreams;
      this.pid = this.proc.pid ?? 0;
      this.proc.stdout.on("data", (c: Buffer) => { if (this.alive) for (const cb of this.dataCbs) cb(c); });
      this.proc.stderr.on("data", (c: Buffer) => { if (this.alive) for (const cb of this.dataCbs) cb(c); });
      this.proc.on("exit", (code) => { this.alive = false; for (const cb of this.exitCbs) cb(code); });
      this.proc.on("error", () => { this.alive = false; for (const cb of this.exitCbs) cb(1); });
    } catch { this.alive = false; }
  }
  onData(cb: (c: Buffer) => void): void { this.dataCbs.push(cb); }
  onExit(cb: (code: number | null) => void): void { this.exitCbs.push(cb); }
  write(data: Buffer | string): void { try { this.proc?.stdin.write(Buffer.isBuffer(data) ? data : Buffer.from(data)); } catch { /* gone */ } }
  resize(cols: number, rows: number): void { this.cols = cols; this.rows = rows; /* pipe mode: no tty */ }
  kill(): void { try { this.proc?.kill("SIGTERM"); } catch { /* gone */ } this.alive = false; }
}

/** Backend factory: spawn a handle for a pane. */
export type MuxBackend = (opts: { cols: number; rows: number; cwd?: string; shell?: string }) => MuxProcessHandle;
export const mockBackend: MuxBackend = (o) => new MockBackendHandle(o.cols, o.rows);
export const realBackend: MuxBackend = (o) => new RealBackendHandle(o.cols, o.rows, o.cwd, o.shell);

// ── Layout tree ──────────────────────────────────────────────────────────────
export type SplitDirection = "horizontal" | "vertical";
export type LayoutNode =
  | { kind: "leaf"; paneId: string }
  | { kind: "split"; dir: SplitDirection; ratio: number; a: LayoutNode; b: LayoutNode };
export interface PaneRect { paneId: string; x: number; y: number; cols: number; rows: number }
export interface MuxPaneInfo {
  paneId: string; windowId: string; index: number; cols: number; rows: number;
  x: number; y: number; active: boolean; dead: boolean; scrollbackLines: number; cwd: string;
}
export interface MuxClientInfo { clientId: string; sessionId: string; readOnly: boolean }

/** Compute rects: horizontal splits columns side-by-side, vertical stacks rows. */
export function computeRects(root: LayoutNode, cols: number, rows: number): Map<string, PaneRect> {
  const out = new Map<string, PaneRect>();
  const walk = (n: LayoutNode, x: number, y: number, w: number, h: number): void => {
    if (n.kind === "leaf") { out.set(n.paneId, { paneId: n.paneId, x, y, cols: w, rows: h }); return; }
    const r = Math.min(0.95, Math.max(0.05, n.ratio));
    if (n.dir === "horizontal") {
      const aw = Math.max(1, Math.floor(w * r));
      walk(n.a, x, y, aw, h); walk(n.b, x + aw, y, w - aw, h);
    } else {
      const ah = Math.max(1, Math.floor(h * r));
      walk(n.a, x, y, w, ah); walk(n.b, x, y + ah, w, h - ah);
    }
  };
  walk(root, 0, 0, Math.max(1, cols), Math.max(1, rows));
  return out;
}
/** Deep-clone a layout tree (plain data). */
export function cloneLayout(n: LayoutNode): LayoutNode {
  return n.kind === "leaf" ? { kind: "leaf", paneId: n.paneId }
    : { kind: "split", dir: n.dir, ratio: n.ratio, a: cloneLayout(n.a), b: cloneLayout(n.b) };
}
function leafIds(n: LayoutNode, acc: string[] = []): string[] {
  if (n.kind === "leaf") acc.push(n.paneId); else { leafIds(n.a, acc); leafIds(n.b, acc); } return acc;
}
function replaceLeaf(n: LayoutNode, paneId: string, dir: SplitDirection, ratio: number, newId: string): LayoutNode {
  if (n.kind === "leaf") return n.paneId === paneId
    ? { kind: "split", dir, ratio, a: { kind: "leaf", paneId }, b: { kind: "leaf", paneId: newId } } : n;
  n.a = replaceLeaf(n.a, paneId, dir, ratio, newId); n.b = replaceLeaf(n.b, paneId, dir, ratio, newId); return n;
}
function removeLeaf(n: LayoutNode, paneId: string): LayoutNode | null {
  if (n.kind === "leaf") return n.paneId === paneId ? null : n;
  // If a child split collapses to a leaf, promote the sibling.
  const ra = removeLeaf(n.a, paneId), rb = removeLeaf(n.b, paneId);
  if (n.kind === "split") {
    if (ra === null) return rb;
    if (rb === null) return ra;
    return { ...n, a: ra, b: rb };
  }
  return n;
}
function findSplitPath(n: LayoutNode, paneId: string, path: LayoutNode[] = []): LayoutNode[] | null {
  if (n.kind === "leaf") return n.paneId === paneId ? path : null;
  return findSplitPath(n.a, paneId, [...path, n]) ?? findSplitPath(n.b, paneId, [...path, n]);
}

// ── 2000-line scrollback (line ring buffer) ──────────────────────────────────
export class LineHistory {
  private lines: string[] = [];
  private partial = "";
  private limit: number;
  constructor(limit = 2000) { if (limit < 0) throw new RangeError("limit must be >= 0"); this.limit = limit; }
  get length(): number { return this.lines.length; }
  get limitLines(): number { return this.limit; }
  append(chunk: Buffer | string): void {
    const text = (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    const parts = (this.partial + text).split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    for (const p of parts) this.pushLine(p.replace(/\r$/, ""));
  }
  private pushLine(line: string): void {
    this.lines.push(line);
    if (this.limit > 0) while (this.lines.length > this.limit) this.lines.shift();
  }
  /** Flush any partial (unterminated) line as a completed line. */
  flushPartial(): void { if (this.partial) { this.pushLine(this.partial); this.partial = ""; } }
  lineAt(i: number): string { return this.lines[i] ?? ""; }
  all(): string[] { return [...this.lines]; }
  /** Lines in [startLine, endLine] inclusive, 0-based from oldest; clamped. */
  capture(startLine?: number, endLine?: number): string[] {
    const s = Math.max(0, startLine ?? 0);
    const e = Math.min(this.lines.length - 1, endLine ?? this.lines.length - 1);
    if (e < s) return [];
    return this.lines.slice(s, e + 1);
  }
  search(query: string | RegExp): Array<{ line: number; text: string }> {
    const re = query instanceof RegExp ? query : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const hits: Array<{ line: number; text: string }> = [];
    this.lines.forEach((text, line) => { if (re.test(text)) hits.push({ line, text }); });
    return hits;
  }
  clear(): void { this.lines = []; this.partial = ""; }
}

// ── Command snippet registry ─────────────────────────────────────────────────
export interface CommandSnippet { id: string; name: string; body: string; tags?: string[]; description?: string }
export class SnippetRegistry {
  private map = new Map<string, CommandSnippet>();
  private counter = 0;
  constructor() {
    const seeds: Array<[string, string, string[]]> = [
      ["git-status", "git status --short", ["git"]],
      ["git-log", "git log --oneline -20", ["git"]],
      ["docker-ps", "docker ps --format 'table {{.Names}}\\t{{.Status}}'", ["docker"]],
      ["disk-usage", "df -h {{path}}", ["sys"]],
      ["list-files", "ls -la {{path}}", ["sys"]],
    ];
    for (const [name, body, tags] of seeds) this.add({ name, body, tags });
  }
  add(s: { id?: string; name: string; body: string; tags?: string[]; description?: string }): CommandSnippet {
    const id = s.id ?? `snippet-${++this.counter}`;
    const snip: CommandSnippet = { id, name: s.name, body: s.body, tags: s.tags, description: s.description };
    this.map.set(id, snip); return { ...snip };
  }
  get(idOrName: string): CommandSnippet | undefined {
    const byId = this.map.get(idOrName); if (byId) return { ...byId };
    for (const v of this.map.values()) if (v.name === idOrName) return { ...v };
    return undefined;
  }
  list(): CommandSnippet[] { return [...this.map.values()].map((v) => ({ ...v })); }
  remove(id: string): boolean { return this.map.delete(id); }
  /** Expand {{key}} placeholders; missing keys stay literal `{{key}}`. */
  expand(idOrName: string, vars: Record<string, string | number> = {}): string | null {
    const snip = this.get(idOrName); if (!snip) return null;
    return snip.body.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
  }
}

// ── Format-string evaluator (tmux `#{…}` subset) ────────────────────────────
export interface FormatContext {
  session_name?: string; session_id?: string; window_index?: number; window_name?: string;
  pane_id?: string; pane_width?: number; pane_height?: number; pane_active?: boolean | number;
  client_readonly?: boolean | number; [key: string]: unknown;
}
/** Expand `#{key}` tokens; unknown keys become empty string (tmux behaviour). */
export function formatString(tpl: string, ctx: FormatContext): string {
  return tpl.replace(/#\{([^}]+)\}/g, (_m, key: string) => {
    const v = ctx[key.trim()];
    if (v === undefined || v === null) return "";
    if (typeof v === "boolean") return v ? "1" : "0";
    return String(v);
  });
}

// ── Multiplexer ──────────────────────────────────────────────────────────────
export interface MuxClient { clientId: string; sessionId: string; readOnly: boolean; ownerId: string }
interface PaneInternal {
  paneId: string; windowId: string; index: number; cwd: string;
  handle: MuxProcessHandle; history: LineHistory; dead: boolean; rectCols: number; rectRows: number;
}
interface WindowInternal {
  windowId: string; sessionId: string; index: number; name: string;
  layout: LayoutNode; activePaneId: string; zoomedPaneId: string | null;
  cols: number; rows: number; syncPanes: boolean;
}
interface SessionInternal {
  sessionId: string; name: string; ownerId: string; createdAt: number;
  windows: Map<string, WindowInternal>; activeWindowId: string;
}
export interface PtyMuxV2Options {
  backend?: MuxBackend; historyLimit?: number; onData?: (clientId: string, paneId: string, chunk: Buffer) => void;
  onExit?: (paneId: string, code: number | null) => void; defaultCols?: number; defaultRows?: number;
}
export const DEFAULT_HISTORY_LIMIT = 2000;

export class PtyMuxV2 extends EventEmitter {
  private sessions = new Map<string, SessionInternal>();
  private panes = new Map<string, PaneInternal>();
  private paneWindow = new Map<string, string>();
  private clients = new Map<string, MuxClient>();
  private buffers = new Map<string, string>();
  private sessionSeq = 0; private windowSeq = 0; private paneSeq = 0;
  private backend: MuxBackend; private historyLimit: number;
  private onData?: PtyMuxV2Options["onData"]; private onExit?: PtyMuxV2Options["onExit"];
  private defaultCols: number; private defaultRows: number;
  readonly snippets = new SnippetRegistry();

  constructor(opts: PtyMuxV2Options = {}) {
    super();
    this.backend = opts.backend ?? mockBackend;
    this.historyLimit = opts.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    this.onData = opts.onData; this.onExit = opts.onExit;
    this.defaultCols = opts.defaultCols ?? 80; this.defaultRows = opts.defaultRows ?? 24;
  }

  // sessions / windows
  createSession(opts: { name?: string; ownerId: string; cols?: number; rows?: number; cwd?: string; shell?: string }): { sessionId: string; windowId: string; paneId: string } {
    const sessionId = `$${++this.sessionSeq}`;
    const name = opts.name ?? `s${this.sessionSeq}`;
    const cols = Math.max(1, Math.floor(opts.cols ?? this.defaultCols));
    const rows = Math.max(1, Math.floor(opts.rows ?? this.defaultRows));
    const sess: SessionInternal = { sessionId, name, ownerId: opts.ownerId, createdAt: Date.now(), windows: new Map(), activeWindowId: "" };
    const windowId = `@${++this.windowSeq}`;
    const paneId = `%${++this.paneSeq}`;
    const win: WindowInternal = { windowId, sessionId, index: 0, name: "main", layout: { kind: "leaf", paneId }, activePaneId: paneId, zoomedPaneId: null, cols, rows, syncPanes: false };
    sess.windows.set(windowId, win); sess.activeWindowId = windowId;
    this.sessions.set(sessionId, sess);
    this.spawnPane(sess, win, paneId, opts.cwd ?? process.cwd(), opts.shell, cols, rows);
    this.reflow(win);
    return { sessionId, windowId, paneId };
  }
  private spawnPane(sess: SessionInternal, win: WindowInternal, paneId: string, cwd: string, shell?: string, cols = 80, rows = 24): void {
    const handle = this.backend({ cols, rows, cwd, shell });
    const pane: PaneInternal = { paneId, windowId: win.windowId, index: this.panes.size, cwd, handle, history: new LineHistory(this.historyLimit), dead: false, rectCols: cols, rectRows: rows };
    handle.onData((c) => {
      pane.history.append(c);
      for (const cl of this.clients.values()) if (cl.sessionId === sess.sessionId && this.onData) this.onData(cl.clientId, paneId, c);
    });
    handle.onExit((code) => { pane.dead = true; this.onExit?.(paneId, code); this.emit("paneExit", paneId, code); });
    this.panes.set(paneId, pane); this.paneWindow.set(paneId, win.windowId);
  }
  listSessions(): Array<{ sessionId: string; name: string; ownerId: string; windows: number; clientCount: number }> {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId, name: s.name, ownerId: s.ownerId, windows: s.windows.size,
      clientCount: [...this.clients.values()].filter((c) => c.sessionId === s.sessionId).length,
    }));
  }
  getSession(id: string): SessionInternal | undefined { return this.sessions.get(id); }
  renameSession(sessionId: string, name: string): boolean {
    const s = this.sessions.get(sessionId); if (!s) return false; s.name = name; return true;
  }
  killSession(sessionId: string): boolean {
    const s = this.sessions.get(sessionId); if (!s) return false;
    for (const win of s.windows.values()) for (const pid of leafIds(win.layout)) this.killPane(pid);
    for (const [cid, cl] of [...this.clients]) if (cl.sessionId === sessionId) this.clients.delete(cid);
    this.sessions.delete(sessionId); return true;
  }
  createWindow(sessionId: string, opts: { name?: string; cols?: number; rows?: number; cwd?: string; shell?: string } = {}): { windowId: string; paneId: string } {
    const sess = this.requireSession(sessionId);
    const windowId = `@${++this.windowSeq}`; const paneId = `%${++this.paneSeq}`;
    const base = [...sess.windows.values()][0];
    const cols = opts.cols ?? base?.cols ?? this.defaultCols; const rows = opts.rows ?? base?.rows ?? this.defaultRows;
    const win: WindowInternal = { windowId, sessionId, index: sess.windows.size, name: opts.name ?? `win${sess.windows.size}`, layout: { kind: "leaf", paneId }, activePaneId: paneId, zoomedPaneId: null, cols, rows, syncPanes: false };
    sess.windows.set(windowId, win); sess.activeWindowId = windowId;
    this.spawnPane(sess, win, paneId, opts.cwd ?? process.cwd(), opts.shell, cols, rows);
    this.reflow(win);
    return { windowId, paneId };
  }
  listWindows(sessionId: string): Array<{ windowId: string; index: number; name: string; paneCount: number; active: boolean }> {
    const s = this.requireSession(sessionId);
    return [...s.windows.values()].sort((a, b) => a.index - b.index).map((w) => ({
      windowId: w.windowId, index: w.index, name: w.name, paneCount: leafIds(w.layout).length, active: s.activeWindowId === w.windowId,
    }));
  }
  getWindow(windowId: string): WindowInternal | undefined { return this.findWindow(windowId); }
  selectWindow(sessionId: string, windowId: string): boolean {
    const s = this.sessions.get(sessionId); if (!s?.windows.has(windowId)) return false; s.activeWindowId = windowId; return true;
  }
  renameWindow(windowId: string, name: string): boolean {
    const w = this.findWindow(windowId); if (!w) return false; w.name = name; return true;
  }
  killWindow(windowId: string): boolean {
    const found = this.findWindowWithSession(windowId); if (!found) return false;
    const [sess, win] = found;
    for (const pid of leafIds(win.layout)) this.killPane(pid);
    sess.windows.delete(windowId);
    if (sess.activeWindowId === windowId) sess.activeWindowId = [...sess.windows.keys()][0] ?? "";
    return true;
  }

  // panes / splits
  splitPane(windowId: string, opts: { paneId: string; dir: SplitDirection; ratio?: number; cwd?: string; shell?: string }): string {
    const found = this.findWindowWithSession(windowId); if (!found) throw new Error(`window not found: ${windowId}`);
    const [sess, win] = found;
    if (!this.panes.has(opts.paneId)) throw new Error(`pane not found: ${opts.paneId}`);
    const ratio = Math.min(0.95, Math.max(0.05, opts.ratio ?? 0.5));
    const newId = `%${++this.paneSeq}`;
    win.layout = replaceLeaf(win.layout, opts.paneId, opts.dir, ratio, newId);
    const src = this.panes.get(opts.paneId)!;
    this.spawnPane(sess, win, newId, opts.cwd ?? src.cwd, opts.shell, src.rectCols, src.rectRows);
    win.activePaneId = newId;
    this.reflow(win);
    return newId;
  }
  killPane(paneId: string): boolean {
    const pane = this.panes.get(paneId); if (!pane) return false;
    const win = this.findWindow(pane.windowId);
    try { pane.handle.kill(); } catch { /* gone */ }
    this.panes.delete(paneId); this.paneWindow.delete(paneId);
    if (win) {
      const rest = removeLeaf(win.layout, paneId);
      if (rest && leafIds(rest).length > 0) {
        win.layout = rest;
        if (!leafIds(rest).includes(win.activePaneId)) win.activePaneId = leafIds(rest)[0];
        if (win.zoomedPaneId === paneId) win.zoomedPaneId = null;
        this.reflow(win);
      } else { win.layout = { kind: "leaf", paneId }; }
    }
    return true;
  }
  selectPane(windowId: string, paneId: string): boolean {
    const w = this.findWindow(windowId); if (!w || !leafIds(w.layout).includes(paneId)) return false;
    w.activePaneId = paneId; return true;
  }
  swapPanes(windowId: string, aId: string, bId: string): boolean {
    const w = this.findWindow(windowId); if (!w) return false;
    const ids = leafIds(w.layout); if (!ids.includes(aId) || !ids.includes(bId)) return false;
    const swap = (n: LayoutNode): LayoutNode => n.kind === "leaf"
      ? { kind: "leaf", paneId: n.paneId === aId ? bId : n.paneId === bId ? aId : n.paneId }
      : { kind: "split", dir: n.dir, ratio: n.ratio, a: swap(n.a), b: swap(n.b) };
    w.layout = swap(w.layout);
    for (const id of [aId, bId]) { const p = this.panes.get(id); if (p) p.windowId = windowId; }
    this.reflow(w); return true;
  }
  resizePane(paneId: string, opts: { dir?: SplitDirection; delta?: number; ratio?: number }): boolean {
    const pane = this.panes.get(paneId); if (!pane) return false;
    const win = this.findWindow(pane.windowId); if (!win) return false;
    const path = findSplitPath(win.layout, paneId);
    if (!path || path.length === 0) return false;
    const parent = path[path.length - 1];
    if (parent.kind !== "split") return false;
    if (opts.ratio !== undefined) parent.ratio = Math.min(0.95, Math.max(0.05, opts.ratio));
    else if (opts.delta !== undefined) parent.ratio = Math.min(0.95, Math.max(0.05, parent.ratio + opts.delta));
    else return false;
    this.reflow(win); return true;
  }
  resizeWindow(windowId: string, cols: number, rows: number): boolean {
    const w = this.findWindow(windowId); if (!w) return false;
    w.cols = Math.max(1, Math.floor(cols)); w.rows = Math.max(1, Math.floor(rows));
    this.reflow(w); return true;
  }
  zoomPane(windowId: string, paneId?: string): boolean {
    const w = this.findWindow(windowId); if (!w) return false;
    const target = paneId ?? w.activePaneId;
    w.zoomedPaneId = w.zoomedPaneId === target ? null : target;
    this.reflow(w); return true;
  }
  listPanes(windowId: string): MuxPaneInfo[] {
    const w = this.requireWindow(windowId);
    const rects = computeRects(w.layout, w.cols, w.rows);
    return leafIds(w.layout).map((pid, i) => {
      const p = this.panes.get(pid); const r = rects.get(pid)!;
      return { paneId: pid, windowId, index: i, cols: r?.cols ?? 0, rows: r?.rows ?? 0, x: r?.x ?? 0, y: r?.y ?? 0, active: w.activePaneId === pid, dead: p?.dead ?? true, scrollbackLines: p?.history.length ?? 0, cwd: p?.cwd ?? "" };
    });
  }
  getLayout(windowId: string): LayoutNode { return cloneLayout(this.requireWindow(windowId).layout); }
  paneRect(paneId: string): PaneRect | undefined { const p = this.panes.get(paneId); if (!p) return undefined; return { paneId, x: 0, y: 0, cols: p.rectCols, rows: p.rectRows }; }
  private reflow(win: WindowInternal): void {
    const rects = computeRects(win.layout, win.cols, win.rows);
    for (const [pid, r] of rects) {
      const p = this.panes.get(pid); if (!p) continue;
      const eff = win.zoomedPaneId === pid ? { cols: win.cols, rows: win.rows } : r;
      p.rectCols = eff.cols; p.rectRows = eff.rows;
      try { p.handle.resize(eff.cols, eff.rows); } catch { /* gone */ }
    }
  }
  setSyncPanes(windowId: string, enabled: boolean): boolean {
    const w = this.findWindow(windowId); if (!w) return false; w.syncPanes = enabled; return true;
  }

  // history / capture / search
  capturePane(paneId: string, startLine?: number, endLine?: number): string[] {
    return this.requirePane(paneId).history.capture(startLine, endLine);
  }
  searchPane(paneId: string, query: string | RegExp): Array<{ line: number; text: string }> {
    return this.requirePane(paneId).history.search(query);
  }
  clearHistory(paneId: string): boolean {
    const p = this.panes.get(paneId); if (!p) return false; p.history.clear(); return true;
  }
  injectOutput(paneId: string, chunk: Buffer | string): void { this.requirePane(paneId).history.append(chunk); }

  // clients
  attachClient(opts: { clientId: string; sessionId: string; readOnly?: boolean; ownerId?: string }): MuxClient {
    const sess = this.requireSession(opts.sessionId);
    const client: MuxClient = { clientId: opts.clientId, sessionId: opts.sessionId, readOnly: opts.readOnly ?? false, ownerId: opts.ownerId ?? sess.ownerId };
    this.clients.set(opts.clientId, client); return { ...client };
  }
  detachClient(clientId: string): boolean { return this.clients.delete(clientId); }
  listClients(sessionId?: string): MuxClientInfo[] {
    return [...this.clients.values()].filter((c) => !sessionId || c.sessionId === sessionId)
      .map((c) => ({ clientId: c.clientId, sessionId: c.sessionId, readOnly: c.readOnly }));
  }
  canWrite(clientId: string, sessionId: string): boolean {
    const cl = this.clients.get(clientId); const sess = this.sessions.get(sessionId);
    if (!cl || !sess || cl.sessionId !== sessionId) return false;
    return cl.ownerId === sess.ownerId || !cl.readOnly;
  }
  isOwner(clientId: string, sessionId: string): boolean {
    const cl = this.clients.get(clientId); const sess = this.sessions.get(sessionId);
    return !!cl && !!sess && cl.ownerId === sess.ownerId;
  }
  writeToPane(clientId: string, paneId: string, data: Buffer | string): boolean {
    const pane = this.panes.get(paneId); if (!pane || pane.dead) return false;
    const win = this.findWindow(pane.windowId); if (!win) return false;
    if (!this.canWrite(clientId, win.sessionId)) return false;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (win.syncPanes) {
      for (const pid of leafIds(win.layout)) { const p = this.panes.get(pid); if (p && !p.dead) { try { p.handle.write(buf); } catch { /* gone */ } } }
    } else { try { pane.handle.write(buf); } catch { return false; } }
    return true;
  }
  writePane(paneId: string, data: Buffer | string): boolean {
    const p = this.panes.get(paneId); if (!p || p.dead) return false;
    try { p.handle.write(Buffer.isBuffer(data) ? data : Buffer.from(data)); } catch { return false; } return true;
  }

  // named paste buffers
  setBuffer(name: string, content: string): void {
    if (!name) throw new Error("buffer name must be non-empty");
    this.buffers.set(name, content);
  }
  getBuffer(name: string): string | undefined { return this.buffers.get(name); }
  listBuffers(): string[] { return [...this.buffers.keys()]; }
  deleteBuffer(name: string): boolean { return this.buffers.delete(name); }
  pasteBuffer(clientId: string, paneId: string, bufferName: string): boolean {
    const content = this.buffers.get(bufferName); if (content === undefined) return false;
    return this.writeToPane(clientId, paneId, content);
  }

  // format context
  formatContext(sessionId: string, paneId: string, clientId?: string, extra: Partial<FormatContext> = {}): FormatContext {
    const sess = this.sessions.get(sessionId);
    const pane = this.panes.get(paneId);
    const win = pane ? this.findWindow(pane.windowId) : undefined;
    const cl = clientId ? this.clients.get(clientId) : undefined;
    return {
      session_name: sess?.name ?? "", session_id: sessionId,
      window_index: win?.index ?? 0, window_name: win?.name ?? "",
      pane_id: paneId, pane_width: pane?.rectCols ?? 0, pane_height: pane?.rectRows ?? 0,
      pane_active: win ? (win.activePaneId === paneId ? 1 : 0) : 0,
      client_readonly: cl ? (cl.readOnly ? 1 : 0) : 0,
      ...extra,
    };
  }
  format(sessionId: string, paneId: string, tpl: string, clientId?: string, extra?: Partial<FormatContext>): string {
    return formatString(tpl, this.formatContext(sessionId, paneId, clientId, extra));
  }

  closeAll(): void {
    for (const p of [...this.panes.values()]) { try { p.handle.kill(); } catch { /* gone */ } }
    this.panes.clear(); this.paneWindow.clear(); this.sessions.clear(); this.clients.clear(); this.buffers.clear();
  }

  // helpers
  private requireSession(id: string): SessionInternal { const s = this.sessions.get(id); if (!s) throw new Error(`session not found: ${id}`); return s; }
  private requirePane(id: string): PaneInternal { const p = this.panes.get(id); if (!p) throw new Error(`pane not found: ${id}`); return p; }
  private requireWindow(id: string): WindowInternal { const w = this.findWindow(id); if (!w) throw new Error(`window not found: ${id}`); return w; }
  private findWindow(id: string): WindowInternal | undefined {
    for (const s of this.sessions.values()) { const w = s.windows.get(id); if (w) return w; } return undefined;
  }
  private findWindowWithSession(id: string): [SessionInternal, WindowInternal] | undefined {
    for (const s of this.sessions.values()) { const w = s.windows.get(id); if (w) return [s, w]; } return undefined;
  }
}
export default PtyMuxV2;
