/**
 * Bidirectional clipboard sync (agent side).
 *
 * Tries system tools in order: wl-paste/wl-copy (Wayland), xclip, xsel.
 * Falls back to an in-memory buffer when none are available. SHA-256 hash of
 * the last text prevents echo loops (the controller sends back what we sent).
 *
 * v5: adds binary image clipboard sync (`image/png`, `image/jpeg`,
 * `image/webp`) with its own SHA-256 echo dedup, a 10 MiB size cap, and a
 * headless in-memory fallback (image bytes are still kept when no system
 * tool is available, mirroring the text fallback).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";

export type ClipboardDirection = "controller→agent" | "agent→controller" | "to_agent" | "to_controller";

/** Largest image payload (bytes) accepted for clipboard sync. */
export const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;

/** MIME types allowed for binary image clipboard sync. */
export type ClipboardImageMime = "image/png" | "image/jpeg" | "image/webp";

const IMAGE_MIME_ALLOWLIST: ReadonlySet<string> = new Set<ClipboardImageMime>([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

/** A validated clipboard image: mime + raw bytes + SHA-256 hex digest. */
export interface ClipboardImage {
  mime: ClipboardImageMime;
  data: Buffer;
  sha256: string;
}

/** Result of `Clipboard.writeImage`. */
export interface ClipboardImageWriteResult {
  ok: boolean;
  sha256?: string;
  error?: string;
}

/** True when `mime` is on the image allowlist. */
export function isSupportedImageMime(mime: string): mime is ClipboardImageMime {
  return IMAGE_MIME_ALLOWLIST.has(mime as ClipboardImageMime);
}

/** SHA-256 hex digest of arbitrary bytes. */
export function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(Buffer.from(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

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

/** Like `run` but returns raw stdout bytes (null on failure/missing tool). */
function runBuffer(cmd: string, args: string[]): Buffer | null {
  try {
    const r = spawnSync(cmd, args, {
      encoding: "buffer",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    if (r.status === 0) return Buffer.from(r.stdout ?? Buffer.alloc(0));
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

/** True when `cmd` exists on PATH (checked without a shell). */
function hasCommand(cmd: string): boolean {
  const pathEnv = process.env.PATH ?? "";
  return pathEnv.split(":").some((dir) => {
    try {
      return statSync(join(dir, cmd)).isFile();
    } catch {
      return false;
    }
  });
}

function detectTool(): Tool | null {
  const tools: Array<[string, Tool]> = [["wl-paste", WAYLAND], ["xclip", XCLIP], ["xsel", XSEL]];
  for (const [cmd, tool] of tools) {
    if (!hasCommand(cmd)) continue;
    const probe = tool.read([]);
    if (probe !== null) return tool;
  }
  return null;
}

/** Best-effort push of raw bytes to the system clipboard as an image target. */
function writeSystemImage(mime: ClipboardImageMime, data: Buffer): boolean {
  // Wayland first: wl-copy --type <mime> reading bytes from stdin.
  if (hasCommand("wl-copy")) {
    try {
      const r = spawnSync("wl-copy", ["--type", mime], {
        input: data,
        stdio: ["pipe", "ignore", "ignore"],
        timeout: 2000,
      });
      if (r.status === 0) return true;
    } catch {
      /* fall through */
    }
  }
  // X11: xclip -selection clipboard -t <mime> -i reading from stdin.
  if (hasCommand("xclip")) {
    try {
      const r = spawnSync("xclip", ["-selection", "clipboard", "-t", mime, "-i"], {
        input: data,
        stdio: ["pipe", "ignore", "ignore"],
        timeout: 2000,
      });
      if (r.status === 0) return true;
    } catch {
      /* fall through */
    }
  }
  return false;
}

export class Clipboard {
  private memory = "";
  private lastHash = "";
  private tool: Tool | null = null;
  private probed = false;
  private imageMemory: ClipboardImage | null = null;
  private lastImageHash = "";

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

  /**
   * Write an image to the clipboard. Validates the mime allowlist and the
   * 10 MiB cap, records the SHA-256 echo hash, stores the bytes in memory
   * and best-effort pushes them to the system clipboard (`wl-copy` / `xclip`).
   * Memory always wins, so `readImage()` works even headless.
   */
  writeImage(mime: ClipboardImage["mime"], data: Buffer | Uint8Array): ClipboardImageWriteResult {
    if (!isSupportedImageMime(mime)) {
      return { ok: false, error: `unsupported image mime: ${String(mime)}` };
    }
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (buf.length === 0) {
      return { ok: false, error: "empty image payload" };
    }
    if (buf.length > MAX_CLIPBOARD_IMAGE_BYTES) {
      return {
        ok: false,
        error: `image too large: ${buf.length} bytes exceeds limit of ${MAX_CLIPBOARD_IMAGE_BYTES} bytes`,
      };
    }
    const sha256 = sha256Hex(buf);
    this.imageMemory = { mime, data: buf, sha256 };
    this.lastImageHash = sha256;
    this.pushSystemImage(mime, buf); // best-effort; memory already updated
    return { ok: true, sha256 };
  }

  /**
   * Read the last stored/read image. In headless mode this is the in-memory
   * fallback (guaranteed); when a system tool is available it refreshes from
   * the clipboard targets where detectable.
   */
  readImage(): ClipboardImage | null {
    const tool = this.ensureTool();
    if (tool) {
      // xclip: pull clipboard image bytes when an image target is present.
      if (tool === XCLIP || tool === WAYLAND) {
        const targetArgs =
          tool === WAYLAND
            ? ["--no-newline"]
            : ["-selection", "clipboard", "-t", "targetsa", "-out"];
        const targets = run(tool === WAYLAND ? "wl-paste" : "xclip", targetArgs);
        if (targets !== null && /image\/(png|jpeg|webp)/.test(targets)) {
          const mimeMatch = targets.match(/image\/(png|jpeg|webp)/);
          const mime = (mimeMatch ? `image/${mimeMatch[1]}` : "image/png") as ClipboardImage["mime"];
          const bytes = runBuffer(
            tool === WAYLAND ? "wl-paste" : "xclip",
            tool === WAYLAND
              ? ["--no-newline", "--type", mime]
              : ["-selection", "clipboard", "-t", mime, "-o"],
          );
          if (bytes !== null && bytes.length > 0) {
            this.imageMemory = { mime, data: bytes, sha256: sha256Hex(bytes) };
            this.lastImageHash = this.imageMemory.sha256;
            return this.imageMemory;
          }
        }
      }
    }
    return this.imageMemory;
  }

  /** True when `data` matches the last written/synced image — echo guard. */
  isImageEcho(data: Buffer | Uint8Array): boolean {
    return this.lastImageHash !== "" && sha256Hex(data) === this.lastImageHash;
  }

  private pushSystemImage(mime: ClipboardImageMime, data: Buffer): void {
    // Best-effort: memory is already updated, failures here are non-fatal.
    writeSystemImage(mime, data);
  }

  /** Clear the echo guard for BOTH text and image (e.g. on a fresh session). */
  resetEcho(): void {
    this.lastHash = "";
    this.lastImageHash = "";
  }
}
