/**
 * Bidirectional clipboard sync (agent side).
 *
 * Tries system tools in order: wl-paste/wl-copy (Wayland), xclip, xsel.
 * Falls back to an in-memory buffer when none are available. SHA-256 hash of
 * the last text prevents echo loops (the controller sends back what we sent).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

export type ClipboardDirection = "controller→agent" | "agent→controller" | "to_agent" | "to_controller";

interface Tool {
  read: (args: string[]) => string | null;
  write: (text: string) => boolean;
}

function run(cmd: string, args: string[], input?: string): string | null {
  try {
    const r = spawnSync(cmd, args, {
      input: input,
      encoding: "utf8",
      stdio: input !== undefined ? ["pipe", "pipe", "ignore"] : ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    if (r.status === 0) return r.stdout ?? "";
  } catch {
    /* tool missing */
  }
  return null;
}

const WAYLAND: Tool = {
  read: () => run("wl-paste", ["--no-newline"]) ?? undefined as unknown as string | null,
  write: (text) => run("wl-copy", [], text) !== null,
};
const XCLIP: Tool = {
  read: () => run("xclip", ["-selection", "clipboard", "-out"]),
  write: (text) => run("xclip", ["-selection", "clipboard", "-in"], text) !== null,
};
const XSEL: Tool = {
  read: () => run("xsel", ["--clipboard", "--output"]),
  write: (text) => run("xsel", ["--clipboard", "--input"], text) !== null,
};

function detectTool(): Tool | null {
  for (const tool of [WAYLAND, XCLIP, XSEL]) {
    const probe = tool.read([]);
    if (probe !== null) return tool;
  }
  return null;
}

export class Clipboard {
  private memory = "";
  private lastHash = "";
  private tool: Tool | null = null;
  private probed = false;

  private ensureTool(): Tool | null {
    if (!this.probed) {
      this.tool = detectTool();
      this.probed = true;
    }
    return this.tool;
  }

  private hash(text: string): string {
    return createHash("sha256").update(text).digest("hex");
  }

  /** Read current clipboard text (null when empty/unavailable). */
  read(): string | null {
    const tool = this.ensureTool();
    if (tool) {
      const out = tool.read([]);
      if (out !== null) {
        this.memory = out;
        this.lastHash = this.hash(out);
        return out;
      }
    }
    return this.memory || null;
  }

  /** Write text to the clipboard (system tool + memory). Returns true on success. */
  write(text: string): boolean {
    this.memory = text;
    this.lastHash = this.hash(text);
    const tool = this.ensureTool();
    if (tool) return tool.write(text);
    return true; // memory-only fallback counts as success
  }

  /** True when `text` matches what we last pushed — the controller echoed it back. */
  isEcho(text: string): boolean {
    return this.hash(text) === this.lastHash;
  }

  /** Clear the echo guard (e.g. on a fresh session). */
  resetEcho(): void {
    this.lastHash = "";
  }
}
