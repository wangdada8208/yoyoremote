/**
 * Remote terminal session multiplexer (agent side) - v4.
 *
 * tmux/uuyc-mux-class persistent detachable PTY sessions: shells spawned via
 * `open()` survive controller disconnects (`detach` / `detachRoom`) and keep
 * accumulating output in a 64 KiB circular scrollback ring buffer. Any browser
 * room can later `attach()` and receive the full scrollback for replay, then
 * live output forwarding resumes.
 *
 * Wraps the low-level primitives in ./pty.ts (spawnShell/writePty/resizePty/
 * closePty), which remain untouched and 100% backward compatible.
 */

import { spawnShell, writePty, resizePty, closePty, type PtySession } from "./pty.ts";

/** Default circular scrollback capacity per session: 64 KiB. */
export const DEFAULT_SCROLLBACK_BYTES = 64 * 1024;

/**
 * Circular (ring) scrollback buffer.
 *
 * Keeps at most `maxBytes` of the most recent bytes appended, dropping the
 * oldest bytes cleanly when the cap is exceeded. `snapshot()` returns a
 * contiguous copy in chronological order (oldest -> newest).
 */
export class ScrollbackBuffer {
  private readonly buf: Buffer;
  private readonly cap: number;
  private write = 0; // next write position in the ring
  private len = 0; // number of valid bytes currently buffered

  constructor(maxBytes: number = DEFAULT_SCROLLBACK_BYTES) {
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new RangeError(`ScrollbackBuffer maxBytes must be a positive number, got ${maxBytes}`);
    }
    this.cap = Math.floor(maxBytes);
    this.buf = Buffer.alloc(this.cap);
  }

  /** Current number of buffered bytes (0..maxBytes). */
  get size(): number {
    return this.len;
  }

  /** Configured maximum capacity in bytes. */
  get maxBytes(): number {
    return this.cap;
  }

  /** Append bytes, evicting the oldest bytes when the cap is exceeded. */
  append(chunk: Buffer | Uint8Array): void {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (data.length === 0) return;
    if (data.length >= this.cap) {
      // Chunk alone fills (or overflows) the buffer: keep only its tail.
      data.copy(this.buf, 0, data.length - this.cap);
      this.write = 0;
      this.len = this.cap;
      return;
    }
    const head = Math.min(data.length, this.cap - this.write);
    data.copy(this.buf, this.write, 0, head);
    const rest = data.length - head;
    if (rest > 0) {
      data.copy(this.buf, 0, head, head + rest);
    }
    this.write = (this.write + data.length) % this.cap;
    this.len = Math.min(this.len + data.length, this.cap);
  }

  /** Contiguous copy of the buffered bytes, oldest first. */
  snapshot(): Buffer {
    const out = Buffer.allocUnsafe(this.len);
    if (this.len === 0) return out;
    const read = (this.write - this.len + this.cap) % this.cap; // oldest byte
    const firstPart = Math.min(this.len, this.cap - read);
    this.buf.copy(out, 0, read, read + firstPart);
    if (this.len > firstPart) {
      this.buf.copy(out, firstPart, 0, this.len - firstPart);
    }
    return out;
  }

  /** Drop all buffered bytes. */
  clear(): void {
    this.write = 0;
    this.len = 0;
  }
}

/** Public view of one multiplexed PTY session. */
export interface PtyMuxSessionInfo {
  ptyId: string;
  name: string;
  cols: number;
  rows: number;
  createdAt: number;
  lastActivityAt: number;
  detached: boolean;
  attachedRoomId: string | null;
  scrollbackBytes: number;
  alive: boolean;
}

interface PtyMuxSession {
  info: PtyMuxSessionInfo;
  session: PtySession;
  scrollback: ScrollbackBuffer;
}

export interface PtyMuxManagerOptions {
  /** Maximum concurrent sessions; open() throws when exceeded. Default 32. */
  maxSessions?: number;
  /** Scrollback capacity per session in bytes. Default 64 KiB. */
  maxScrollbackBytes?: number;
  /** Invoked with raw output chunks while the session is attached to a room. */
  onData?: (roomId: string, ptyId: string, chunk: Buffer) => void;
  /** Invoked when a managed child process exits. */
  onExit?: (roomId: string | null, ptyId: string) => void;
}

export interface PtyMuxOpenOptions {
  roomId: string;
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_MAX_SESSIONS = 32;

export class PtyMuxManager {
  private readonly sessions = new Map<string, PtyMuxSession>();
  private readonly maxSessions: number;
  private readonly maxScrollbackBytes: number;
  private readonly onData?: (roomId: string, ptyId: string, chunk: Buffer) => void;
  private readonly onExit?: (roomId: string | null, ptyId: string) => void;
  private idCounter = 0;
  private closed = false;

  constructor(opts: PtyMuxManagerOptions = {}) {
    this.maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxScrollbackBytes = opts.maxScrollbackBytes ?? DEFAULT_SCROLLBACK_BYTES;
    this.onData = opts.onData;
    this.onExit = opts.onExit;
  }

  /** Spawn a new persistent shell session attached to `roomId`. */
  open(opts: PtyMuxOpenOptions): PtyMuxSessionInfo {
    if (this.closed) throw new Error("PtyMuxManager is closed");
    if (this.sessions.size >= this.maxSessions) {
      throw new Error(`PtyMuxManager session limit reached (${this.maxSessions})`);
    }
    const cols = Math.max(1, Math.floor(opts.cols ?? DEFAULT_COLS));
    const rows = Math.max(1, Math.floor(opts.rows ?? DEFAULT_ROWS));
    const session = spawnShell(cols, rows, opts.cwd);
    if (!session.proc) {
      throw new Error("Failed to spawn shell process");
    }
    const ptyId = `mux-${++this.idCounter}-${Math.random().toString(36).slice(2, 8)}`;
    session.ptyId = ptyId;
    const scrollback = new ScrollbackBuffer(this.maxScrollbackBytes);
    const info: PtyMuxSessionInfo = {
      ptyId,
      name: opts.name ?? `shell-${this.idCounter}`,
      cols,
      rows,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      detached: false,
      attachedRoomId: opts.roomId,
      scrollbackBytes: 0,
      alive: true,
    };
    const entry: PtyMuxSession = { info, session, scrollback };
    this.sessions.set(ptyId, entry);

    const handle = (chunk: Buffer): void => {
      // Scrollback ALWAYS accumulates, attached or detached.
      scrollback.append(chunk);
      entry.info.scrollbackBytes = scrollback.size;
      entry.info.lastActivityAt = Date.now();
      const roomId = entry.info.attachedRoomId;
      if (roomId !== null && this.onData) {
        this.onData(roomId, ptyId, chunk);
      }
    };
    session.proc.stdout.on("data", handle);
    session.proc.stderr.on("data", handle);
    session.proc.on("exit", () => {
      entry.info.alive = false;
      if (this.onExit) this.onExit(entry.info.attachedRoomId, ptyId);
    });
    return this.snapshot(info);
  }

  /** Detach a single session (keeps the child process alive!). */
  detach(ptyId: string): boolean {
    const entry = this.sessions.get(ptyId);
    if (!entry || !entry.info.alive) return false;
    entry.info.detached = true;
    entry.info.attachedRoomId = null;
    return true;
  }

  /** Detach every session attached to `roomId`; returns the count detached. */
  detachRoom(roomId: string): number {
    let count = 0;
    for (const entry of this.sessions.values()) {
      if (entry.info.attachedRoomId === roomId) {
        entry.info.detached = true;
        entry.info.attachedRoomId = null;
        count++;
      }
    }
    return count;
  }

  /** Reattach a live session to `roomId`, returning scrollback for replay. */
  attach(ptyId: string, roomId: string): { info: PtyMuxSessionInfo; scrollback: Buffer } | null {
    const entry = this.sessions.get(ptyId);
    if (!entry || !entry.info.alive) return null;
    entry.info.detached = false;
    entry.info.attachedRoomId = roomId;
    return { info: this.snapshot(entry.info), scrollback: entry.scrollback.snapshot() };
  }

  /** List all live sessions (public info snapshots). */
  list(): PtyMuxSessionInfo[] {
    return [...this.sessions.values()].map((e) => this.snapshot(e.info));
  }

  /** Write input to a session's shell. Returns false for unknown ptyId. */
  write(ptyId: string, data: Buffer | string): boolean {
    const entry = this.sessions.get(ptyId);
    if (!entry) return false;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (entry.session.proc?.stdin.writable) {
      writePty(entry.session, buf);
      return true;
    }
    return false;
  }

  /** Resize a session's shell. Returns false for unknown ptyId. */
  resize(ptyId: string, cols: number, rows: number): boolean {
    const entry = this.sessions.get(ptyId);
    if (!entry) return false;
    const c = Math.max(1, Math.floor(cols));
    const r = Math.max(1, Math.floor(rows));
    resizePty(entry.session, c, r);
    entry.info.cols = c;
    entry.info.rows = r;
    return true;
  }

  /** Kill a session's process and remove it. Returns false for unknown ptyId. */
  close(ptyId: string): boolean {
    const entry = this.sessions.get(ptyId);
    if (!entry) return false;
    this.remove(entry);
    return true;
  }

  /** Kill all sessions cleanly (agent shutdown). */
  closeAll(): void {
    this.closed = true;
    for (const entry of [...this.sessions.values()]) {
      this.remove(entry);
    }
    this.sessions.clear();
  }

  private remove(entry: PtyMuxSession): void {
    const { info, session, scrollback } = entry;
    scrollback.clear();
    try {
      session.proc?.stdout.removeAllListeners("data");
      session.proc?.stderr.removeAllListeners("data");
    } catch {
      /* stream already gone */
    }
    info.alive = false;
    closePty(session);
    this.sessions.delete(info.ptyId);
  }

  private snapshot(info: PtyMuxSessionInfo): PtyMuxSessionInfo {
    return { ...info };
  }
}
