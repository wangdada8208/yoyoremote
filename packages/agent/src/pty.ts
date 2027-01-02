/**
 * Remote terminal PTY bridge (agent side).
 *
 * Spawns an interactive shell (`bash`, falling back to `sh`), preferring
 * `script -qefc` for a real PTY when available; otherwise plain pipes via
 * child_process.spawn. Handles pty.open / pty.data / pty.resize / pty.close.
 *
 * Protocol note (per the YRP v2 contract): pty.data payloads are base64 on
 * the wire; this module works with raw buffers and lets index.ts do the
 * base64 encode/decode.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";

export interface PtySession {
  ptyId: string;
  cols: number;
  rows: number;
  proc: ChildProcessWithoutNullStreams | null;
  /** raw child process for pipe mode */
  killed: boolean;
}

const HAS_SCRIPT = existsSync("/usr/bin/script") || existsSync("/bin/script");

export function spawnShell(cols = 80, rows = 24, cwd?: string): PtySession {
  const shell = process.env.SHELL || (existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");
  let proc: ChildProcessWithoutNullStreams | null = null;
  try {
    if (HAS_SCRIPT) {
      // script allocates a PTY; -q quiet, -e exit on child error, -f flush,
      // -c command. Output is a typescript-style stream but still usable.
      proc = spawn("script", ["-qefc", shell, "/dev/null"], {
        cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
        env: { ...process.env, TERM: "xterm-256color", COLUMNS: String(cols), LINES: String(rows) },
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    } else {
      proc = spawn(shell, ["-i"], {
        cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
        env: { ...process.env, TERM: "xterm-256color", COLUMNS: String(cols), LINES: String(rows) },
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    }
    proc?.on("error", () => {});
  } catch {
    proc = null;
  }
  return { ptyId: `pty-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, cols, rows, proc, killed: false };
}

export function writePty(session: PtySession, data: Buffer): void {
  if (session.proc?.stdin.writable) {
    try { session.proc.stdin.write(data); } catch {}
  }
}

export function resizePty(session: PtySession, cols: number, rows: number): void {
  session.cols = cols;
  session.rows = rows;
  // plain-pipe mode: no tty to resize; script mode ignores. Record for future.
}

export function closePty(session: PtySession): void {
  session.killed = true;
  try {
    session.proc?.kill("SIGTERM");
  } catch {
    /* already dead */
  }
}
