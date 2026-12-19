/**
 * Bidirectional clipboard sync (agent side).
 *
 * Cross-platform OS clipboard backends (no native C++ addons or third-party
 * compiled binaries; strict process timeouts, no shell interpolation):
 *  - Linux Wayland: `wl-paste` / `wl-copy`
 *  - Linux X11: `xclip`, `xsel`
 *  - Windows: `powershell` (`Get-Clipboard` / `Set-Clipboard` / WinForms image)
 *  - macOS: `pbpaste` / `pbcopy` (text) and `osascript` JXA `NSPasteboard` (images)
 *
 * Falls back to an in-memory buffer when no OS tool is available. SHA-256 hash
 * of the last text/image prevents echo loops.
 */

import { spawnSync as nodeSpawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync as nodeStatSync } from "node:fs";
import { delimiter as pathDelimiter, extname, join } from "node:path";

/** Largest image payload (bytes) accepted for clipboard sync. */
export const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;

/** Default strict timeout (ms) for OS clipboard helper processes. */
export const DEFAULT_CLIPBOARD_TIMEOUT_MS = 3000;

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

/** Spawn function signature compatible with `node:child_process.spawnSync`. */
export type ClipboardSpawnFn = (
  cmd: string,
  args: readonly string[],
  options?: SpawnSyncOptions,
) => SpawnSyncReturns<string | Buffer>;

/** Optional dependency injection hooks for deterministic cross-platform tests. */
export interface ClipboardOptions {
  platform?: NodeJS.Platform;
  spawnSync?: ClipboardSpawnFn;
  hasCommand?: (cmd: string) => boolean;
  timeoutMs?: number;
}

/** True when `mime` is on the image allowlist. */
export function isSupportedImageMime(mime: string): mime is ClipboardImageMime {
  return IMAGE_MIME_ALLOWLIST.has(mime as ClipboardImageMime);
}

/** SHA-256 hex digest of arbitrary bytes. */
export function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(Buffer.from(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

interface CommandRuntime {
  platform: NodeJS.Platform;
  spawnSync: ClipboardSpawnFn;
  hasCommand: (cmd: string) => boolean;
  timeoutMs: number;
}

interface BackendAdapter {
  readonly id: "wayland" | "xclip" | "xsel" | "win32" | "darwin";
  readText: () => string | null;
  writeText: (text: string) => boolean;
  readImage: () => ClipboardImage | null;
  writeImage: (mime: ClipboardImageMime, data: Buffer) => boolean;
}

function runText(rt: CommandRuntime, cmd: string, args: string[], input?: string): string | null {
  try {
    const r = rt.spawnSync(cmd, args, {
      input,
      encoding: "utf8",
      stdio: input !== undefined ? ["pipe", "pipe", "ignore"] : ["ignore", "pipe", "ignore"],
      timeout: rt.timeoutMs,
      shell: false,
      windowsHide: true,
    });
    if (r.status === 0) return typeof r.stdout === "string" ? r.stdout : (r.stdout?.toString("utf8") ?? "");
  } catch {
    /* tool missing or timed out */
  }
  return null;
}

/** Like `runText` but returns raw stdout bytes (null on failure/missing tool). */
function runBuffer(rt: CommandRuntime, cmd: string, args: string[], input?: Buffer | string): Buffer | null {
  try {
    const r = rt.spawnSync(cmd, args, {
      input,
      encoding: "buffer",
      stdio: input !== undefined ? ["pipe", "pipe", "ignore"] : ["ignore", "pipe", "ignore"],
      timeout: rt.timeoutMs,
      shell: false,
      windowsHide: true,
    });
    if (r.status === 0) {
      if (Buffer.isBuffer(r.stdout)) return Buffer.from(r.stdout);
      if (typeof r.stdout === "string") return Buffer.from(r.stdout, "utf8");
      return Buffer.alloc(0);
    }
  } catch {
    /* tool missing or timed out */
  }
  return null;
}

function runStatus(rt: CommandRuntime, cmd: string, args: string[], input?: Buffer | string): boolean {
  try {
    const r = rt.spawnSync(cmd, args, {
      input,
      stdio: input !== undefined ? ["pipe", "ignore", "ignore"] : ["ignore", "ignore", "ignore"],
      timeout: rt.timeoutMs,
      shell: false,
      windowsHide: true,
    });
    return r.status === 0;
  } catch {
    /* tool missing or timed out */
  }
  return false;
}

export interface HasCommandOptions {
  pathEnv?: string;
  delimiter?: string;
  platform?: NodeJS.Platform;
  pathext?: string;
  isFile?: (fullPath: string) => boolean;
}

/**
 * True when `cmd` exists on PATH (checked without a shell, using
 * `path.delimiter` for cross-platform `:` / `;` PATH splitting).
 */
export function hasCommand(cmd: string, opts: HasCommandOptions = {}): boolean {
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? "";
  const delim = opts.delimiter ?? pathDelimiter;
  const plat = opts.platform ?? process.platform;
  const checkFile =
    opts.isFile ??
    ((p: string) => {
      try {
        return nodeStatSync(p).isFile();
      } catch {
        return false;
      }
    });

  const candidates = [cmd];
  if (plat === "win32" && !extname(cmd)) {
    const exts = (opts.pathext ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
      .split(";")
      .map((e) => e.trim())
      .filter((e) => e.length > 0);
    for (const ext of exts) {
      candidates.push(cmd + ext.toLowerCase());
      if (ext.toUpperCase() !== ext.toLowerCase()) candidates.push(cmd + ext.toUpperCase());
    }
  }

  return pathEnv
    .split(delim)
    .filter((dir) => dir.length > 0)
    .some((dir) => candidates.some((name) => checkFile(join(dir, name))));
}

function makeValidatedImage(mime: ClipboardImageMime, bytes: Buffer | null): ClipboardImage | null {
  if (!bytes || bytes.length === 0 || bytes.length > MAX_CLIPBOARD_IMAGE_BYTES) return null;
  return { mime, data: bytes, sha256: sha256Hex(bytes) };
}

// -- Linux backends (Wayland, X11 xclip, X11 xsel) --------------------------

function createWaylandBackend(rt: CommandRuntime): BackendAdapter {
  return {
    id: "wayland",
    readText: () => runText(rt, "wl-paste", ["--no-newline"]),
    writeText: (text) => runStatus(rt, "wl-copy", [], text),
    readImage: () => {
      const targets = runText(rt, "wl-paste", ["--list-types"]);
      if (targets === null) return null;
      const mimeMatch = targets.match(/image\/(png|jpeg|webp)/);
      if (!mimeMatch) return null;
      const mime = `image/${mimeMatch[1]}` as ClipboardImageMime;
      const bytes = runBuffer(rt, "wl-paste", ["--no-newline", "--type", mime]);
      return makeValidatedImage(mime, bytes);
    },
    writeImage: (mime, data) => {
      if (!rt.hasCommand("wl-copy")) return false;
      return runStatus(rt, "wl-copy", ["--type", mime], data);
    },
  };
}

function createXclipBackend(rt: CommandRuntime): BackendAdapter {
  return {
    id: "xclip",
    readText: () => runText(rt, "xclip", ["-selection", "clipboard", "-out"]),
    writeText: (text) => runStatus(rt, "xclip", ["-selection", "clipboard", "-in"], text),
    readImage: () => {
      const targets = runText(rt, "xclip", ["-selection", "clipboard", "-t", "TARGETS", "-out"]);
      if (targets === null) return null;
      const mimeMatch = targets.match(/image\/(png|jpeg|webp)/);
      if (!mimeMatch) return null;
      const mime = `image/${mimeMatch[1]}` as ClipboardImageMime;
      const bytes = runBuffer(rt, "xclip", ["-selection", "clipboard", "-t", mime, "-o"]);
      return makeValidatedImage(mime, bytes);
    },
    writeImage: (mime, data) => {
      if (!rt.hasCommand("xclip")) return false;
      return runStatus(rt, "xclip", ["-selection", "clipboard", "-t", mime, "-i"], data);
    },
  };
}

function createXselBackend(rt: CommandRuntime): BackendAdapter {
  return {
    id: "xsel",
    readText: () => runText(rt, "xsel", ["--clipboard", "--output"]),
    writeText: (text) => runStatus(rt, "xsel", ["--clipboard", "--input"], text),
    readImage: () => null,
    writeImage: () => false,
  };
}

// -- Windows backend (powershell, no shell interpolation) -------------------

const PS_READ_TEXT_SCRIPT =
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw";
const PS_WRITE_TEXT_SCRIPT =
  "[Console]::InputEncoding=[System.Text.Encoding]::UTF8; $t=[Console]::In.ReadToEnd(); Set-Clipboard -Value $t";
const PS_READ_IMAGE_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms;",
  "Add-Type -AssemblyName System.Drawing;",
  "$img=[System.Windows.Forms.Clipboard]::GetImage();",
  "if ($img -ne $null) {",
  "  $ms=New-Object System.IO.MemoryStream;",
  "  $img.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png);",
  "  [Convert]::ToBase64String($ms.ToArray());",
  "  $ms.Dispose(); $img.Dispose();",
  "}",
].join(" ");
const PS_WRITE_IMAGE_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms;",
  "Add-Type -AssemblyName System.Drawing;",
  "$b64=[Console]::In.ReadToEnd().Trim();",
  "if ($b64.Length -gt 0) {",
  "  $bytes=[Convert]::FromBase64String($b64);",
  "  $ms=New-Object System.IO.MemoryStream(,$bytes);",
  "  $img=[System.Drawing.Image]::FromStream($ms);",
  "  [System.Windows.Forms.Clipboard]::SetImage($img);",
  "  $img.Dispose(); $ms.Dispose();",
  "}",
].join(" ");

function createWindowsBackend(rt: CommandRuntime): BackendAdapter {
  const psArgs = (script: string) => ["-NoProfile", "-NonInteractive", "-Command", script];
  return {
    id: "win32",
    readText: () => runText(rt, "powershell", psArgs(PS_READ_TEXT_SCRIPT)),
    writeText: (text) => runStatus(rt, "powershell", psArgs(PS_WRITE_TEXT_SCRIPT), text),
    readImage: () => {
      const b64 = runText(rt, "powershell", psArgs(PS_READ_IMAGE_SCRIPT));
      if (!b64) return null;
      const trimmed = b64.trim();
      if (!trimmed) return null;
      const bytes = Buffer.from(trimmed, "base64");
      return makeValidatedImage("image/png", bytes);
    },
    writeImage: (_mime, data) => {
      if (!rt.hasCommand("powershell")) return false;
      return runStatus(rt, "powershell", psArgs(PS_WRITE_IMAGE_SCRIPT), data.toString("base64"));
    },
  };
}

// -- macOS backend (pbpaste/pbcopy + osascript JXA NSPasteboard) ------------

const MACOS_READ_IMAGE_JXA = [
  'ObjC.import("AppKit");',
  "var pb = $.NSPasteboard.generalPasteboard;",
  'var types = [["public.png", "image/png"], ["public.jpeg", "image/jpeg"], ["org.webmproject.webp", "image/webp"]];',
  "var out = '';",
  "for (var i = 0; i < types.length; i++) {",
  "  var d = pb.dataForType(types[i][0]);",
  "  if (d && !d.isNil() && d.length > 0) {",
  "    out = types[i][1] + '\\n' + ObjC.unwrap(d.base64EncodedStringWithOptions(0));",
  "    break;",
  "  }",
  "}",
  "out;",
].join(" ");

function macosWriteImageJxa(uti: string): string {
  // UTI is strictly selected from an internal allowlist constant (never user input).
  return [
    'ObjC.import("AppKit");',
    'ObjC.import("Foundation");',
    "var stdin = $.NSFileHandle.fileHandleWithStandardInput;",
    "var raw = stdin.readDataToEndOfFile;",
    "var b64 = $.NSString.alloc.initWithDataEncoding(raw, $.NSUTF8StringEncoding).stringByTrimmingCharactersInSet($.NSCharacterSet.whitespaceAndNewlineCharacterSet);",
    "var data = $.NSData.alloc.initWithBase64EncodedStringOptions(b64, 0);",
    "if (!data || data.isNil()) { throw new Error('invalid base64'); }",
    "var pb = $.NSPasteboard.generalPasteboard;",
    "pb.clearContents;",
    `pb.setDataForType(data, "${uti}");`,
  ].join(" ");
}

const MACOS_UTI_BY_MIME: Readonly<Record<ClipboardImageMime, string>> = {
  "image/png": "public.png",
  "image/jpeg": "public.jpeg",
  "image/webp": "org.webmproject.webp",
};

function createMacosBackend(rt: CommandRuntime): BackendAdapter {
  return {
    id: "darwin",
    readText: () => runText(rt, "pbpaste", []),
    writeText: (text) => runStatus(rt, "pbcopy", [], text),
    readImage: () => {
      if (!rt.hasCommand("osascript")) return null;
      const out = runText(rt, "osascript", ["-l", "JavaScript", "-e", MACOS_READ_IMAGE_JXA]);
      if (!out) return null;
      const trimmed = out.trim();
      if (!trimmed) return null;
      const nl = trimmed.indexOf("\n");
      if (nl <= 0) return null;
      const mime = trimmed.slice(0, nl).trim();
      const b64 = trimmed.slice(nl + 1).trim();
      if (!isSupportedImageMime(mime) || !b64) return null;
      const bytes = Buffer.from(b64, "base64");
      return makeValidatedImage(mime, bytes);
    },
    writeImage: (mime, data) => {
      if (!rt.hasCommand("osascript")) return false;
      const uti = MACOS_UTI_BY_MIME[mime];
      if (!uti) return false;
      return runStatus(rt, "osascript", ["-l", "JavaScript", "-e", macosWriteImageJxa(uti)], data.toString("base64"));
    },
  };
}

function detectBackend(rt: CommandRuntime): BackendAdapter | null {
  if (rt.platform === "win32") {
    if (!rt.hasCommand("powershell")) return null;
    const win = createWindowsBackend(rt);
    if (win.readText() !== null) return win;
    return null;
  }
  if (rt.platform === "darwin") {
    if (!rt.hasCommand("pbpaste") || !rt.hasCommand("pbcopy")) return null;
    const mac = createMacosBackend(rt);
    if (mac.readText() !== null) return mac;
    return null;
  }
  // Linux / BSD: Wayland -> X11 xclip -> X11 xsel
  const linuxTools: Array<[string, () => BackendAdapter]> = [
    ["wl-paste", () => createWaylandBackend(rt)],
    ["xclip", () => createXclipBackend(rt)],
    ["xsel", () => createXselBackend(rt)],
  ];
  for (const [cmd, factory] of linuxTools) {
    if (!rt.hasCommand(cmd)) continue;
    const backend = factory();
    if (backend.readText() !== null) return backend;
  }
  return null;
}

/** Best-effort push of raw bytes to the system clipboard as an image target. */
function writeSystemImage(rt: CommandRuntime, backend: BackendAdapter | null, mime: ClipboardImageMime, data: Buffer): boolean {
  if (backend && backend.writeImage(mime, data)) return true;
  if (rt.platform === "win32") {
    return createWindowsBackend(rt).writeImage(mime, data);
  }
  if (rt.platform === "darwin") {
    return createMacosBackend(rt).writeImage(mime, data);
  }
  if (createWaylandBackend(rt).writeImage(mime, data)) return true;
  if (createXclipBackend(rt).writeImage(mime, data)) return true;
  return false;
}

export class Clipboard {
  private memory = "";
  private lastHash = "";
  private backend: BackendAdapter | null = null;
  private probed = false;
  private imageMemory: ClipboardImage | null = null;
  private lastImageHash = "";
  private readonly rt: CommandRuntime;

  constructor(opts: ClipboardOptions = {}) {
    const platform = opts.platform ?? process.platform;
    this.rt = {
      platform,
      spawnSync: opts.spawnSync ?? (nodeSpawnSync as unknown as ClipboardSpawnFn),
      hasCommand: opts.hasCommand ?? ((cmd) => hasCommand(cmd, { platform })),
      timeoutMs: opts.timeoutMs ?? DEFAULT_CLIPBOARD_TIMEOUT_MS,
    };
  }

  private ensureBackend(): BackendAdapter | null {
    if (!this.probed) {
      this.backend = detectBackend(this.rt);
      this.probed = true;
    }
    return this.backend;
  }

  private hash(text: string): string {
    return createHash("sha256").update(text).digest("hex");
  }

  /** Read current clipboard text (null when empty/unavailable). */
  read(): string | null {
    const backend = this.ensureBackend();
    if (backend) {
      const out = backend.readText();
      if (out !== null) {
        this.memory = out;
        this.lastHash = this.hash(out);
        return out;
      }
    }
    return this.memory || null;
  }

  /** Alias for `read()`. */
  readText(): string | null {
    return this.read();
  }

  /** Write text to the clipboard (system tool + memory). Returns true on success. */
  write(text: string): boolean {
    this.memory = text;
    this.lastHash = this.hash(text);
    const backend = this.ensureBackend();
    if (backend) return backend.writeText(text);
    return true; // memory-only fallback counts as success
  }

  /** Alias for `write(text)`. */
  writeText(text: string): boolean {
    return this.write(text);
  }

  /** True when `text` matches what we last pushed — the controller echoed it back. */
  isEcho(text: string): boolean {
    return this.hash(text) === this.lastHash;
  }

  /**
   * Write an image to the clipboard. Validates the mime allowlist and the
   * 10 MiB cap, records the SHA-256 echo hash, stores the bytes in memory
   * and best-effort pushes them to the system clipboard (Wayland/X11/Windows/macOS).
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
   * the OS clipboard targets where detectable.
   */
  readImage(): ClipboardImage | null {
    const backend = this.ensureBackend();
    if (backend) {
      const img = backend.readImage();
      if (img) {
        this.imageMemory = img;
        this.lastImageHash = img.sha256;
        return this.imageMemory;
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
    writeSystemImage(this.rt, this.ensureBackend(), mime, data);
  }

  /** Clear the echo guard for BOTH text and image (e.g. on a fresh session). */
  resetEcho(): void {
    this.lastHash = "";
    this.lastImageHash = "";
  }
}
