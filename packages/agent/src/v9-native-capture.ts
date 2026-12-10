/**
 * v9 Cross-Platform Native Desktop Capture Engine.
 *
 * Clean-room implementation of the capture layer spec'd in
 * `.re/evidence/v9/05-os-driver-abstraction.md` §3.1/§4.1: probe first
 * (never trial-and-error spawn storms), pick the highest-priority
 * zero-copy backend, fall back to synthetic everywhere.
 *
 * Selection order (first *available* wins):
 *   linux:   pipewire (Wayland, gst-launch) > x11grab > kmsgrab > synthetic
 *   windows: ddagrab (DXGI helper) > gdigrab (ffmpeg) > synthetic
 *   macos:   screencapturekit (helper, TCC-gated) > avfoundation > synthetic
 *   env:     YOYO_CAPTURE=<backend|alias|auto> forces a backend when available.
 *
 * No native addons, no shell strings: every command is an argv array built
 * by {@link buildCaptureCommand}; every probe goes through an injectable
 * runner so tests are deterministic on any host OS.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { SyntheticCapture } from "./capture.ts";
import type { CaptureAdapter, RemoteState } from "./capture.ts";
import type { HostDriverStatusMsg, HostDriverEntry } from "../../protocol/src/v9-types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CapturePlatform = "linux" | "windows" | "macos" | "unknown";

export type CaptureBackendKind =
  | "pipewire"
  | "x11grab"
  | "kmsgrab"
  | "ddagrab"
  | "gdigrab"
  | "screencapturekit"
  | "avfoundation"
  | "synthetic";

/** Historical/evidence aliases accepted anywhere a backend is named. */
export type CaptureBackendAlias =
  | "x11"
  | "wayland"
  | "wayland-pipewire"
  | "dxgi"
  | "sck"
  | "screen.capturekit"
  | "screen-capturekit"
  | "auto";

export interface ProbeResult {
  ok: boolean;
  status?: number | null;
  stdout?: string;
  stderr?: string;
}

/** Injectable probe runner: (cmd, args) -> result/boolean/stdout string. */
export type ProbeRunner = (
  cmd: string,
  args: readonly string[],
) => ProbeResult | boolean | string;

export type CaptureSessionKind = "x11" | "wayland" | "console" | "headless" | "unknown";
export type CapturePermission = "granted" | "denied" | "unknown" | "not_required";

export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureBackendInfo {
  kind: CaptureBackendKind;
  name: CaptureBackendKind;
  platform: CapturePlatform;
  available: boolean;
  /** Higher wins. pipewire/ddagrab/screencapturekit = 30, mid tier = 20, kmsgrab = 10, synthetic = 0. */
  priority: number;
  zeroCopy: boolean;
  tool: string;
  detail: string;
  reason?: string;
}

export interface CaptureDetectionReport {
  platform: CapturePlatform;
  rawPlatform: string;
  sessionKind: CaptureSessionKind;
  backends: CaptureBackendInfo[];
  availableBackends: CaptureBackendKind[];
  available: CaptureBackendKind[];
  /** Selected backend (highest priority available, or forced via YOYO_CAPTURE). */
  selected: CaptureBackendKind;
  selectedBackend: CaptureBackendKind;
  primary: CaptureBackendKind;
  syntheticFallback: boolean;
  scaleFactor: number;
  hdrCapable: boolean;
  hdr: boolean;
  warnings: string[];
}

export interface DetectCaptureOptions {
  platform?: string;
  env?: Record<string, string | undefined>;
  run?: ProbeRunner;
  probeRunner?: ProbeRunner;
  exists?: (path: string) => boolean;
  ffmpegPath?: string;
  gstLaunchPath?: string;
  dxgiHelperPath?: string;
  screencapturekitHelperPath?: string;
  helperPath?: string;
  driDevice?: string;
  /** Explicit backend / alias / "auto"; defaults to env YOYO_CAPTURE, then auto. */
  preferred?: string;
  /** macOS TCC Screen Recording state; "denied" makes SCK + avfoundation unavailable. */
  screenRecording?: CapturePermission;
  scaleFactor?: number;
  hdrCapable?: boolean;
  hdr?: boolean;
}

export interface BuildCaptureOptions {
  width?: number;
  height?: number;
  fps?: number;
  display?: string;
  /** Display offset (x11grab `+x,y`, gdigrab `-offset_x/y`, helper `--offset-*`). */
  displayOffset?: { x: number; y: number };
  offsetX?: number;
  offsetY?: number;
  crop?: Partial<CaptureRect> & { width: number; height: number };
  cropRect?: Partial<CaptureRect> & { width: number; height: number };
  /** Full-frame size before crop (needed to derive videocrop right/bottom on PipeWire). */
  fullWidth?: number;
  fullHeight?: number;
  cursor?: boolean;
  pixelFormat?: string;
  pixFmt?: string;
  ffmpegPath?: string;
  gstLaunchPath?: string;
  helperPath?: string;
  dxgiHelperPath?: string;
  screencapturekitHelperPath?: string;
  /** PipeWire node/path for pipewiresrc. Default "0". */
  nodeId?: string;
  path?: string;
  /** DRM device for kmsgrab. Default "/dev/dri/card0". */
  driDevice?: string;
  device?: string;
  connectorId?: number;
  planeId?: number;
  /** avfoundation / helper display index. Default 1 (avfoundation) / 0 (helpers). */
  deviceIndex?: number;
  displayIndex?: number;
  outputIdx?: number;
  hdrCapable?: boolean;
  hdr?: boolean;
  scaleFactor?: number;
}

export interface CaptureCommand {
  backend: CaptureBackendKind;
  kind: CaptureBackendKind;
  name: CaptureBackendKind;
  platform: CapturePlatform;
  tool: string;
  cmd: string;
  command: string;
  args: string[];
  shell: false;
  width: number;
  height: number;
  fps: number;
  pixelFormat: string;
  pixFmt: string;
  cursor: boolean;
  zeroCopy: boolean;
  scaleFactor: number;
  hdrCapable: boolean;
  description: string;
  crop?: CaptureRect;
  displayOffset?: { x: number; y: number };
}

export interface CaptureFrame {
  seq: number;
  data: Uint8Array;
  width: number;
  height: number;
  timestampMs: number;
  captureMs: number;
  scaleFactor: number;
  hdrCapable: boolean;
}

export interface CaptureFrameInput {
  data: Uint8Array;
  seq?: number;
  width?: number;
  height?: number;
  timestampMs?: number;
  captureMs?: number;
  scaleFactor?: number;
  hdrCapable?: boolean;
}

export interface CaptureRingOptions {
  capacity?: number;
  width?: number;
  height?: number;
  scaleFactor?: number;
  hdrCapable?: boolean;
  hdr?: boolean;
}

export interface CaptureRingStats {
  capacity: number;
  size: number;
  bufferedFrames: number;
  pushedFrames: number;
  totalPushed: number;
  takenFrames: number;
  consumedFrames: number;
  droppedFrames: number;
  lastSeq: number;
  captureMs: number;
  lastCaptureMs: number;
  avgCaptureMs: number;
  maxCaptureMs: number;
  totalCaptureMs: number;
  estimatedFps: number;
  scaleFactor: number;
  dpiScaleFactor: number;
  hdrCapable: boolean;
  width: number;
  height: number;
}

// ---------------------------------------------------------------------------
// Backend metadata + alias normalization
// ---------------------------------------------------------------------------

const BACKEND_META: Record<
  CaptureBackendKind,
  { platform: CapturePlatform; priority: number; zeroCopy: boolean; tool: string }
> = {
  pipewire: { platform: "linux", priority: 30, zeroCopy: true, tool: "gst-launch-1.0" },
  x11grab: { platform: "linux", priority: 20, zeroCopy: false, tool: "ffmpeg" },
  kmsgrab: { platform: "linux", priority: 10, zeroCopy: true, tool: "ffmpeg" },
  ddagrab: { platform: "windows", priority: 30, zeroCopy: true, tool: "yoyo-dxgi-helper.exe" },
  gdigrab: { platform: "windows", priority: 20, zeroCopy: false, tool: "ffmpeg" },
  screencapturekit: { platform: "macos", priority: 30, zeroCopy: true, tool: "yoyo-screencapturekit-helper" },
  avfoundation: { platform: "macos", priority: 20, zeroCopy: false, tool: "ffmpeg" },
  synthetic: { platform: "unknown", priority: 0, zeroCopy: false, tool: "synthetic" },
};

const ALIASES: Record<string, CaptureBackendKind | "auto"> = {
  pipewire: "pipewire",
  wayland: "pipewire",
  "wayland-pipewire": "pipewire",
  x11grab: "x11grab",
  x11: "x11grab",
  kmsgrab: "kmsgrab",
  ddagrab: "ddagrab",
  dxgi: "ddagrab",
  gdigrab: "gdigrab",
  screencapturekit: "screencapturekit",
  "screen.capturekit": "screencapturekit",
  "screen-capturekit": "screencapturekit",
  sck: "screencapturekit",
  avfoundation: "avfoundation",
  synthetic: "synthetic",
  auto: "auto",
};

export function normalizeCapturePlatform(raw: string | undefined): CapturePlatform {
  switch ((raw ?? "").toLowerCase()) {
    case "linux":
      return "linux";
    case "win32":
    case "windows":
      return "windows";
    case "darwin":
    case "macos":
    case "mac":
      return "macos";
    default:
      return "unknown";
  }
}

/** Normalize any accepted backend spelling; returns null for unknown spellings. */
export function normalizeCaptureBackend(
  input: string | undefined | null,
): CaptureBackendKind | "auto" | null {
  if (!input) return null;
  return ALIASES[input.trim().toLowerCase()] ?? null;
}

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

function defaultProbeRunner(cmd: string, args: readonly string[]): ProbeResult {
  try {
    const r = spawnSync(cmd, [...args], {
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 1024 * 1024,
      shell: false,
    });
    return {
      ok: r.status === 0,
      status: r.status ?? null,
      stdout: typeof r.stdout === "string" ? r.stdout : "",
      stderr: typeof r.stderr === "string" ? r.stderr : "",
    };
  } catch {
    return { ok: false, status: null, stdout: "", stderr: "" };
  }
}

function defaultExists(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function parseScaleFactor(env: Record<string, string | undefined>, override?: number): number {
  const candidates: Array<string | number | undefined> = [
    override,
    env.YOYO_DISPLAY_SCALE,
    env.QT_SCALE_FACTOR,
    env.GDK_SCALE,
  ];
  for (const c of candidates) {
    if (c === undefined || c === "") continue;
    const n = typeof c === "number" ? c : Number.parseFloat(String(c));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 1;
}

function parseHdr(env: Record<string, string | undefined>, ...overrides: Array<boolean | undefined>): boolean {
  for (const o of overrides) if (o !== undefined) return o;
  const raw = (env.YOYO_HDR_CAPABLE ?? env.YOYO_HDR ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function linuxSessionKind(env: Record<string, string | undefined>): CaptureSessionKind {
  const type = (env.XDG_SESSION_TYPE ?? "").trim().toLowerCase();
  if (type === "wayland" || env.WAYLAND_DISPLAY) return "wayland";
  if (type === "x11" || env.DISPLAY) return "x11";
  return "headless";
}

/**
 * Probe every capture backend for the target platform and select the
 * highest-priority available one. `synthetic` is always available.
 * Inject `run`/`exists`/`env`/`platform` for deterministic cross-platform tests.
 */
export function detectCaptureBackends(opts: DetectCaptureOptions = {}): CaptureDetectionReport {
  const env = opts.env ?? (process.env as Record<string, string | undefined>);
  const rawPlatform = opts.platform ?? process.platform;
  const platform = normalizeCapturePlatform(rawPlatform);
  const runFn: ProbeRunner = opts.run ?? opts.probeRunner ?? defaultProbeRunner;
  const existsFn = opts.exists ?? defaultExists;

  const ffmpegPath = opts.ffmpegPath ?? env.FFMPEG_PATH ?? "ffmpeg";
  const gstLaunchPath = opts.gstLaunchPath ?? env.GST_LAUNCH_PATH ?? "gst-launch-1.0";
  const dxgiHelper =
    opts.dxgiHelperPath ?? opts.helperPath ?? env.YOYO_DXGI_HELPER ?? "yoyo-dxgi-helper.exe";
  const sckHelper =
    opts.screencapturekitHelperPath ??
    opts.helperPath ??
    env.YOYO_SCK_HELPER ??
    "yoyo-screencapturekit-helper";
  const driDevice = opts.driDevice ?? "/dev/dri/card0";

  // Memoized probe calls (one detect == at most one spawn per unique argv).
  const cache = new Map<string, ProbeResult>();
  const probe = (cmd: string, args: readonly string[]): ProbeResult => {
    const key = `${cmd} ${args.join(" ")}`;
    const hit = cache.get(key);
    if (hit) return hit;
    let out: ProbeResult;
    try {
      const r = runFn(cmd, args);
      out =
        typeof r === "boolean"
          ? { ok: r }
          : typeof r === "string"
            ? { ok: true, stdout: r }
            : { ok: !!r?.ok, status: r?.status ?? null, stdout: r?.stdout ?? "", stderr: r?.stderr ?? "" };
    } catch {
      out = { ok: false, status: null };
    }
    cache.set(key, out);
    return out;
  };
  const probeExists = (p: string): boolean => {
    try {
      return !!existsFn(p);
    } catch {
      return false;
    }
  };

  const warnings: string[] = [];
  const backends: CaptureBackendInfo[] = [];
  const sessionKind: CaptureSessionKind =
    platform === "linux"
      ? linuxSessionKind(env)
      : platform === "unknown"
        ? "unknown"
        : /console/i.test(env.SESSIONNAME ?? "")
          ? "console"
          : "unknown";

  const info = (
    kind: CaptureBackendKind,
    available: boolean,
    detail: string,
    reason?: string,
  ): CaptureBackendInfo => {
    const meta = BACKEND_META[kind];
    const entry: CaptureBackendInfo = {
      kind,
      name: kind,
      platform: platform === "unknown" ? meta.platform : platform,
      available,
      priority: meta.priority,
      zeroCopy: meta.zeroCopy,
      tool: meta.tool,
      detail,
      ...(reason ? { reason } : {}),
    };
    backends.push(entry);
    return entry;
  };

  // ffmpeg device list is shared by x11grab/kmsgrab/gdigrab/avfoundation probes.
  let ffmpegDevices: string | null = null;
  let ffmpegOk = false;
  const probeFfmpeg = (): string => {
    if (ffmpegDevices !== null) return ffmpegDevices;
    const r = probe(ffmpegPath, ["-hide_banner", "-devices"]);
    ffmpegOk = r.ok;
    ffmpegDevices = r.stdout ?? "";
    return ffmpegDevices;
  };
  const hasDevice = (name: string): boolean =>
    new RegExp(`\\b${name}\\b`).test(probeFfmpeg());

  if (platform === "linux") {
    const wayland = sessionKind === "wayland";
    const gstOk = probe(gstLaunchPath, ["--version"]).ok;
    const pwOk = probe("pw-cli", ["info", "0"]).ok;
    const pipewireOk = wayland && gstOk && pwOk;
    info(
      "pipewire",
      pipewireOk,
      pipewireOk
        ? `PipeWire/Wayland via ${gstLaunchPath} pipewiresrc (portal stream)`
        : !wayland
          ? "no Wayland session (WAYLAND_DISPLAY/XDG_SESSION_TYPE unset)"
          : !gstOk
            ? `${gstLaunchPath} not available`
            : "pw-cli info 0 failed (no PipeWire daemon)",
      pipewireOk ? undefined : "Portal/PipeWire unavailable; using next backend or synthetic.",
    );

    const display = env.DISPLAY ?? "";
    const x11Ok = !!display && hasDevice("x11grab");
    info(
      "x11grab",
      x11Ok,
      x11Ok
        ? `ffmpeg x11grab on DISPLAY=${display}`
        : !display
          ? "DISPLAY unset (headless or Wayland-only session)"
          : "ffmpeg built without x11grab device",
      x11Ok ? undefined : "Install ffmpeg with x11grab or set YOYO_CAPTURE=synthetic.",
    );

    const kmsOk = hasDevice("kmsgrab") && probeExists(driDevice);
    info(
      "kmsgrab",
      kmsOk,
      kmsOk
        ? `ffmpeg kmsgrab on ${driDevice} (DMA-BUF frames)`
        : !hasDevice("kmsgrab")
          ? "ffmpeg built without kmsgrab device"
          : `${driDevice} not accessible (needs CAP_SYS_ADMIN / dri group)`,
      kmsOk ? undefined : "DRM/KMS capture unavailable; needs ffmpeg kmsgrab + readable DRM device.",
    );
    if (sessionKind === "headless") {
      warnings.push("headless Linux session: no DISPLAY/WAYLAND_DISPLAY; real grabbers need a session.");
    }
  } else if (platform === "windows") {
    const helperOk = probeExists(dxgiHelper) || probe(dxgiHelper, ["--probe"]).ok;
    info(
      "ddagrab",
      helperOk,
      helperOk
        ? `DXGI Desktop Duplication helper ${dxgiHelper} (zero-copy BGRA frames)`
        : `DXGI helper ${dxgiHelper} not present/probe failed`,
      helperOk ? undefined : "Install ffmpeg; or wait for DXGI helper.",
    );
    const gdiOk = hasDevice("gdigrab");
    info(
      "gdigrab",
      gdiOk,
      gdiOk ? "ffmpeg gdigrab on desktop" : "ffmpeg built without gdigrab device",
      gdiOk ? undefined : "Install ffmpeg with gdigrab; or wait for DXGI helper.",
    );
  } else if (platform === "macos") {
    const denied = opts.screenRecording === "denied";
    const helperOk = !denied && (probeExists(sckHelper) || probe(sckHelper, ["--probe"]).ok);
    info(
      "screencapturekit",
      helperOk,
      denied
        ? "TCC Screen Recording denied"
        : helperOk
          ? `ScreenCaptureKit helper ${sckHelper} (SCStream, IOSurface-backed)`
          : `ScreenCaptureKit helper ${sckHelper} not present/probe failed`,
      denied
        ? "Grant Screen Recording: System Settings › Privacy & Security › Screen & System Audio Recording › YoYoRemote."
        : "Bundled signed Swift SCStream helper required (v9.1).",
    );
    const avOk = !denied && hasDevice("avfoundation");
    info(
      "avfoundation",
      avOk,
      denied
        ? "TCC Screen Recording denied"
        : avOk
          ? "ffmpeg avfoundation capture (TCC-gated)"
          : "ffmpeg built without avfoundation device",
      denied
        ? "Grant Screen Recording: System Settings › Privacy & Security › Screen & System Audio Recording › YoYoRemote."
        : "Install ffmpeg with avfoundation and grant Screen Recording.",
    );
    if (denied) warnings.push("macOS Screen Recording denied: capture falls back to synthetic.");
  }

  info("synthetic", true, "in-process synthetic desktop (headless/CI fallback)");

  const availableReal = backends
    .filter((b) => b.available && b.kind !== "synthetic")
    .sort((a, b) => b.priority - a.priority);

  const scaleFactor = parseScaleFactor(env, opts.scaleFactor);
  const hdrCapable = parseHdr(env, opts.hdrCapable ?? opts.hdr);

  const preferredRaw = opts.preferred ?? env.YOYO_CAPTURE ?? "auto";
  const preferred = normalizeCaptureBackend(preferredRaw);
  let selected: CaptureBackendKind;
  if (preferred === null) {
    warnings.push(`unknown YOYO_CAPTURE value "${preferredRaw}"; using auto selection.`);
    selected = availableReal[0]?.kind ?? "synthetic";
  } else if (preferred === "auto") {
    selected = availableReal[0]?.kind ?? "synthetic";
  } else if (preferred === "synthetic") {
    selected = "synthetic";
  } else {
    const forced = backends.find((b) => b.kind === preferred);
    if (forced?.available) {
      selected = preferred;
    } else {
      selected = "synthetic";
      warnings.push(
        forced
          ? `YOYO_CAPTURE=${preferredRaw} requested but backend unavailable (${forced.detail}); synthetic fallback.`
          : `YOYO_CAPTURE=${preferredRaw} is not a capture backend on ${platform}; synthetic fallback.`,
      );
    }
  }
  if (selected === "synthetic" && availableReal.length === 0) {
    warnings.push("no real capture backend available on this host; synthetic fallback engaged.");
  }

  const available = backends.filter((b) => b.available).map((b) => b.kind);
  return {
    platform,
    rawPlatform,
    sessionKind,
    backends,
    availableBackends: available,
    available,
    selected,
    selectedBackend: selected,
    primary: selected,
    syntheticFallback: selected === "synthetic",
    scaleFactor,
    hdrCapable,
    hdr: hdrCapable,
    warnings,
  };
}

/** Evidence-spec compat: pick just the kind for a platform/env/probe set. */
export function selectNativeCaptureKind(
  platform: string,
  env: Record<string, string | undefined>,
  opts: Omit<DetectCaptureOptions, "platform" | "env"> = {},
): CaptureBackendKind {
  return detectCaptureBackends({ ...opts, platform, env }).selected;
}

// ---------------------------------------------------------------------------
// Command construction
// ---------------------------------------------------------------------------

function assertPositiveInt(v: number, name: string): void {
  if (!Number.isInteger(v) || v <= 0 || v > 16384) {
    throw new RangeError(`${name} must be an integer in 1..16384, got ${v}`);
  }
}

function readCrop(opts: BuildCaptureOptions): CaptureRect | undefined {
  const c = opts.crop ?? opts.cropRect;
  if (!c) return undefined;
  const width = Math.round(c.width);
  const height = Math.round(c.height);
  const x = Math.round(c.x ?? 0);
  const y = Math.round(c.y ?? 0);
  assertPositiveInt(width, "crop.width");
  assertPositiveInt(height, "crop.height");
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
    throw new RangeError(`crop origin must be >= 0, got x=${c.x} y=${c.y}`);
  }
  return { x, y, width, height };
}

function readOffset(opts: BuildCaptureOptions): { x: number; y: number } | undefined {
  if (opts.displayOffset) {
    const x = Math.round(opts.displayOffset.x);
    const y = Math.round(opts.displayOffset.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new RangeError(`displayOffset must be >= 0, got ${x},${y}`);
    }
    return { x, y };
  }
  if (opts.offsetX !== undefined || opts.offsetY !== undefined) {
    const x = Math.round(opts.offsetX ?? 0);
    const y = Math.round(opts.offsetY ?? 0);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new RangeError(`offset must be >= 0, got ${x},${y}`);
    }
    return { x, y };
  }
  return undefined;
}

const GST_FORMATS: Record<string, string> = {
  rgba: "RGBA",
  bgra: "BGRA",
  argb: "ARGB",
  abgr: "ABGR",
  rgbx: "RGBx",
  bgrx: "BGRx",
  xrgb: "xRGB",
  xbgr: "xBGR",
  nv12: "NV12",
  i420: "I420",
  yuy2: "YUY2",
};

/**
 * Build the exact low-latency capture argv for a backend. Pure function:
 * no spawning, no probing. Accepts canonical kinds and evidence aliases
 * (`x11`, `dxgi`, `sck`, `wayland`, …). Throws on unknown backend or
 * invalid geometry/fps.
 */
export function buildCaptureCommand(
  backend: CaptureBackendKind | CaptureBackendAlias | string,
  opts: BuildCaptureOptions = {},
): CaptureCommand {
  const normalized = normalizeCaptureBackend(backend);
  if (!normalized || normalized === "auto") {
    throw new RangeError(
      `unknown capture backend "${backend}"; expected one of ${Object.keys(BACKEND_META).join(", ")} (or an alias)`,
    );
  }
  const kind = normalized;
  const meta = BACKEND_META[kind];

  const fullWidth = opts.width ?? opts.fullWidth ?? 1280;
  const fullHeight = opts.height ?? opts.fullHeight ?? 720;
  assertPositiveInt(fullWidth, "width");
  assertPositiveInt(fullHeight, "height");
  const fps = opts.fps ?? 30;
  if (!Number.isInteger(fps) || fps < 1 || fps > 240) {
    throw new RangeError(`fps must be an integer in 1..240, got ${fps}`);
  }
  const crop = readCrop(opts);
  const offset = readOffset(opts);
  const cursor = opts.cursor ?? false;
  const pixelFormat = (opts.pixelFormat ?? opts.pixFmt ?? "rgba").trim().toLowerCase();
  if (!pixelFormat) throw new RangeError("pixelFormat must be non-empty");
  const width = crop ? crop.width : fullWidth;
  const height = crop ? crop.height : fullHeight;
  const scaleFactor = opts.scaleFactor ?? 1;
  const hdrCapable = opts.hdrCapable ?? opts.hdr ?? false;
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    throw new RangeError(`scaleFactor must be > 0, got ${scaleFactor}`);
  }

  const ffmpegPath = opts.ffmpegPath ?? "ffmpeg";
  const gstPath = opts.gstLaunchPath ?? "gst-launch-1.0";
  const vfParts: string[] = [];
  if (crop) vfParts.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`);

  let tool = meta.tool;
  let cmd: string;
  let args: string[] = [];
  let description = "";

  switch (kind) {
    case "x11grab": {
      tool = ffmpegPath;
      cmd = ffmpegPath;
      let display = opts.display ?? ":0";
      if (offset && (offset.x > 0 || offset.y > 0) && !display.includes("+")) {
        display = `${display}+${offset.x},${offset.y}`;
      }
      const vf = [...vfParts, `format=${pixelFormat}`].join(",");
      args = [
        "-hide_banner", "-loglevel", "error",
        "-fflags", "nobuffer",
        "-f", "x11grab",
        "-framerate", String(fps),
        "-draw_mouse", cursor ? "1" : "0",
        "-video_size", `${fullWidth}x${fullHeight}`,
        "-i", display,
        "-vf", vf,
        "-f", "rawvideo", "-pix_fmt", pixelFormat, "pipe:1",
      ];
      description = `ffmpeg x11grab ${display} ${fullWidth}x${fullHeight}@${fps} cursor=${cursor} ${pixelFormat} -> pipe:1`;
      break;
    }
    case "kmsgrab": {
      tool = ffmpegPath;
      cmd = ffmpegPath;
      const device = opts.driDevice ?? opts.device ?? "/dev/dri/card0";
      const vf = [`hwdownload,format=${pixelFormat}`, ...vfParts].join(",");
      args = ["-hide_banner", "-loglevel", "error", "-fflags", "nobuffer", "-device", device, "-f", "kmsgrab"];
      if (opts.connectorId !== undefined) args.push("-connector_id", String(opts.connectorId));
      if (opts.planeId !== undefined) args.push("-plane_id", String(opts.planeId));
      args.push("-framerate", String(fps), "-i", "-", "-vf", vf, "-f", "rawvideo", "-pix_fmt", pixelFormat, "pipe:1");
      description = `ffmpeg kmsgrab ${device}@${fps} hwdownload ${pixelFormat} -> pipe:1 (cursor composited by kernel plane, not capturable)`;
      break;
    }
    case "pipewire": {
      tool = gstPath;
      cmd = gstPath;
      const node = opts.nodeId ?? opts.path ?? "0";
      const gstFmt = GST_FORMATS[pixelFormat] ?? pixelFormat.toUpperCase();
      args = ["-q", `pipewiresrc path=${node} do-timestamp=true`];
      if (cursor) args.push("show-cursor=true");
      // videocrop: left/top from crop origin or display offset; right/bottom
      // derived when the full frame size is known.
      const cropLeft = crop ? crop.x : offset ? offset.x : 0;
      const cropTop = crop ? crop.y : offset ? offset.y : 0;
      const cropRight = crop && opts.fullWidth ? Math.max(0, opts.fullWidth - crop.x - crop.width) : 0;
      const cropBottom = crop && opts.fullHeight ? Math.max(0, opts.fullHeight - crop.y - crop.height) : 0;
      if (cropLeft > 0 || cropTop > 0 || cropRight > 0 || cropBottom > 0) {
        args.push("!", `videocrop left=${cropLeft} top=${cropTop} right=${cropRight} bottom=${cropBottom}`);
      }
      args.push(
        "!",
        "videoconvert",
        "!",
        "videoscale",
        "!",
        `video/x-raw,format=${gstFmt},width=${width},height=${height},framerate=${fps}/1`,
        "!",
        "fdsink fd=1",
      );
      description = `gst-launch pipewiresrc path=${node} ${width}x${height}@${fps} ${gstFmt} -> fd=1`;
      break;
    }
    case "gdigrab": {
      tool = ffmpegPath;
      cmd = ffmpegPath;
      const display = opts.display ?? "desktop";
      const vf = [...vfParts, `format=${pixelFormat}`].join(",");
      args = [
        "-hide_banner", "-loglevel", "error",
        "-fflags", "nobuffer",
        "-f", "gdigrab",
        "-framerate", String(fps),
        "-draw_mouse", cursor ? "1" : "0",
        "-video_size", `${fullWidth}x${fullHeight}`,
      ];
      if (offset) args.push("-offset_x", String(offset.x), "-offset_y", String(offset.y));
      args.push("-i", display, "-vf", vf, "-f", "rawvideo", "-pix_fmt", pixelFormat, "pipe:1");
      description = `ffmpeg gdigrab ${display} ${fullWidth}x${fullHeight}@${fps} cursor=${cursor} ${pixelFormat} -> pipe:1`;
      break;
    }
    case "ddagrab": {
      const helper = opts.dxgiHelperPath ?? opts.helperPath ?? "yoyo-dxgi-helper.exe";
      tool = helper;
      cmd = helper;
      args = [
        "--fps", String(fps),
        "--width", String(fullWidth),
        "--height", String(fullHeight),
        "--format", pixelFormat,
        `--cursor=${cursor}`,
      ];
      if (opts.displayIndex !== undefined) args.push("--display", String(opts.displayIndex));
      if (opts.outputIdx !== undefined) args.push("--output-idx", String(opts.outputIdx));
      if (offset) args.push("--offset-x", String(offset.x), "--offset-y", String(offset.y));
      if (crop) args.push("--crop", `${crop.x},${crop.y},${crop.width},${crop.height}`);
      args.push("--stdout");
      description = `DXGI Desktop Duplication helper ${helper} ${fullWidth}x${fullHeight}@${fps} cursor=${cursor} ${pixelFormat} -> stdout`;
      break;
    }
    case "screencapturekit": {
      const helper = opts.screencapturekitHelperPath ?? opts.helperPath ?? "yoyo-screencapturekit-helper";
      tool = helper;
      cmd = helper;
      const display = opts.display ?? (opts.displayIndex !== undefined ? String(opts.displayIndex) : undefined);
      args = [
        "--fps", String(fps),
        "--width", String(fullWidth),
        "--height", String(fullHeight),
        "--format", pixelFormat,
        `--cursor=${cursor}`,
        "--captures-audio=false",
      ];
      if (display !== undefined) args.push("--display", display);
      if (offset) args.push("--offset-x", String(offset.x), "--offset-y", String(offset.y));
      if (crop) args.push("--crop", `${crop.x},${crop.y},${crop.width},${crop.height}`);
      args.push("--stdout");
      description = `ScreenCaptureKit helper ${helper} ${fullWidth}x${fullHeight}@${fps} cursor=${cursor} ${pixelFormat} -> stdout`;
      break;
    }
    case "avfoundation": {
      tool = ffmpegPath;
      cmd = ffmpegPath;
      const deviceIndex = opts.deviceIndex ?? 1;
      const vf = [...vfParts, `format=${pixelFormat}`].join(",");
      args = [
        "-hide_banner", "-loglevel", "error",
        "-fflags", "nobuffer",
        "-f", "avfoundation",
        "-framerate", String(fps),
        "-video_size", `${fullWidth}x${fullHeight}`,
        "-capture_cursor", cursor ? "1" : "0",
        "-i", `${deviceIndex}:none`,
        "-vf", vf,
        "-f", "rawvideo", "-pix_fmt", pixelFormat, "pipe:1",
      ];
      description = `ffmpeg avfoundation ${deviceIndex}:none ${fullWidth}x${fullHeight}@${fps} cursor=${cursor} ${pixelFormat} -> pipe:1`;
      break;
    }
    case "synthetic": {
      tool = "synthetic";
      cmd = "synthetic";
      args = ["--width", String(width), "--height", String(height), "--fps", String(fps)];
      description = `synthetic in-process frames ${width}x${height}@${fps} ${pixelFormat} (no child process)`;
      break;
    }
  }

  return {
    backend: kind,
    kind,
    name: kind,
    platform: meta.platform === "unknown" ? "unknown" : meta.platform,
    tool,
    cmd,
    command: cmd,
    args,
    shell: false,
    width,
    height,
    fps,
    pixelFormat,
    pixFmt: pixelFormat,
    cursor: kind === "kmsgrab" ? false : cursor,
    zeroCopy: meta.zeroCopy,
    scaleFactor,
    hdrCapable,
    description,
    ...(crop ? { crop } : {}),
    ...(offset ? { displayOffset: offset } : {}),
  };
}

// ---------------------------------------------------------------------------
// AdaptiveCaptureRing: bounded latest-frame-wins ring
// ---------------------------------------------------------------------------

/**
 * Bounded double/triple-buffered frame ring. Push never blocks and never
 * retains more than `capacity` frames: when full, the oldest unread frame
 * is dropped (counted in `droppedFrames`) so capture can never stall the
 * encoder under backpressure. `takeLatest()` returns the newest frame and
 * drops every intermediate frame it supersedes.
 *
 * Frames are stored zero-copy (the caller's Uint8Array is retained by
 * reference); producers must not mutate a buffer after pushing it.
 */
export class AdaptiveCaptureRing {
  readonly capacity: number;
  width: number;
  height: number;
  scaleFactor: number;
  hdrCapable: boolean;

  private queue: CaptureFrame[] = [];
  private seqCounter = 0;
  private pushed = 0;
  private taken = 0;
  private dropped = 0;
  private totalCaptureMs = 0;
  private maxCaptureMs = 0;
  private lastCaptureMs = 0;
  private lastTimestampMs = 0;
  private estimatedFps = 0;

  constructor(opts: CaptureRingOptions = {}) {
    const capacity = opts.capacity ?? 3;
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 16) {
      throw new RangeError(`ring capacity must be an integer in 1..16, got ${capacity}`);
    }
    this.capacity = capacity;
    this.width = opts.width ?? 1280;
    this.height = opts.height ?? 720;
    assertPositiveInt(this.width, "width");
    assertPositiveInt(this.height, "height");
    this.scaleFactor = opts.scaleFactor ?? 1;
    if (!Number.isFinite(this.scaleFactor) || this.scaleFactor <= 0) {
      throw new RangeError(`scaleFactor must be > 0, got ${this.scaleFactor}`);
    }
    this.hdrCapable = opts.hdrCapable ?? opts.hdr ?? false;
  }

  get size(): number {
    return this.queue.length;
  }

  /**
   * Push a frame. Accepts a raw RGBA buffer or a frame object.
   * Returns the stored frame, or null only if... (never null: full rings
   * evict the oldest unread frame instead of rejecting the newest).
   */
  push(
    frame: Uint8Array | CaptureFrameInput,
    meta: { captureMs?: number; timestampMs?: number; seq?: number } = {},
  ): CaptureFrame {
    const input: CaptureFrameInput = frame instanceof Uint8Array ? { data: frame, ...meta } : frame;
    const seq = input.seq ?? meta.seq ?? ++this.seqCounter;
    if (seq > this.seqCounter) this.seqCounter = seq;
    const timestampMs = input.timestampMs ?? Date.now();
    const captureMs = Math.max(0, input.captureMs ?? meta.captureMs ?? 0);

    if (this.lastTimestampMs > 0 && timestampMs > this.lastTimestampMs) {
      const inst = 1000 / (timestampMs - this.lastTimestampMs);
      this.estimatedFps = this.estimatedFps > 0 ? this.estimatedFps * 0.5 + inst * 0.5 : inst;
    }
    this.lastTimestampMs = timestampMs;

    const stored: CaptureFrame = {
      seq,
      data: input.data,
      width: input.width ?? this.width,
      height: input.height ?? this.height,
      timestampMs,
      captureMs,
      scaleFactor: input.scaleFactor ?? this.scaleFactor,
      hdrCapable: input.hdrCapable ?? this.hdrCapable,
    };

    while (this.queue.length >= this.capacity) {
      this.queue.shift();
      this.dropped++;
    }
    this.queue.push(stored);
    this.pushed++;
    this.lastCaptureMs = captureMs;
    this.totalCaptureMs += captureMs;
    if (captureMs > this.maxCaptureMs) this.maxCaptureMs = captureMs;
    return stored;
  }

  /** Alias used by capture-loop callers. */
  ingest(frame: Uint8Array | CaptureFrameInput, meta?: { captureMs?: number; timestampMs?: number; seq?: number }): CaptureFrame {
    return this.push(frame, meta);
  }

  /** Newest buffered frame without consuming it (undefined when empty). */
  peekLatest(): CaptureFrame | undefined {
    return this.queue[this.queue.length - 1];
  }

  /** Newest frame's pixels without consuming (undefined when empty). */
  peek(): Uint8Array | undefined {
    return this.peekLatest()?.data;
  }

  /**
   * Consume the newest frame. Intermediate frames superseded by it are
   * counted as dropped (latest-frame-wins under backpressure).
   */
  takeLatest(): CaptureFrame | undefined {
    const latest = this.queue.pop();
    if (!latest) return undefined;
    if (this.queue.length > 0) {
      this.dropped += this.queue.length;
      this.queue = [];
    }
    this.taken++;
    return latest;
  }

  /** Alias for takeLatest(). */
  take(): CaptureFrame | undefined {
    return this.takeLatest();
  }

  /** Alias for takeLatest(). */
  poll(): CaptureFrame | undefined {
    return this.takeLatest();
  }

  clear(): void {
    this.queue = [];
  }

  /** Drop all buffered frames (e.g. after a resolution change) and retarget dims. */
  resize(width: number, height: number): void {
    assertPositiveInt(width, "width");
    assertPositiveInt(height, "height");
    this.width = width;
    this.height = height;
    this.queue = [];
  }

  setScaleFactor(scaleFactor: number): void {
    if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
      throw new RangeError(`scaleFactor must be > 0, got ${scaleFactor}`);
    }
    this.scaleFactor = scaleFactor;
  }

  setHdrCapable(hdrCapable: boolean): void {
    this.hdrCapable = !!hdrCapable;
  }

  stats(): CaptureRingStats {
    const avgCaptureMs = this.pushed > 0 ? this.totalCaptureMs / this.pushed : 0;
    return {
      capacity: this.capacity,
      size: this.queue.length,
      bufferedFrames: this.queue.length,
      pushedFrames: this.pushed,
      totalPushed: this.pushed,
      takenFrames: this.taken,
      consumedFrames: this.taken,
      droppedFrames: this.dropped,
      lastSeq: this.seqCounter,
      captureMs: this.lastCaptureMs,
      lastCaptureMs: this.lastCaptureMs,
      avgCaptureMs,
      maxCaptureMs: this.maxCaptureMs,
      totalCaptureMs: this.totalCaptureMs,
      estimatedFps: this.estimatedFps,
      scaleFactor: this.scaleFactor,
      dpiScaleFactor: this.scaleFactor,
      hdrCapable: this.hdrCapable,
      width: this.width,
      height: this.height,
    };
  }

  /** Snapshot of buffered frames, oldest first. */
  snapshot(): CaptureFrame[] {
    return [...this.queue];
  }

  [Symbol.iterator](): Iterator<CaptureFrame> {
    return [...this.queue][Symbol.iterator]();
  }
}

// ---------------------------------------------------------------------------
// NativeCaptureManager facade (+ CaptureAdapter bridge)
// ---------------------------------------------------------------------------

export interface NativeCaptureManagerOptions extends DetectCaptureOptions, BuildCaptureOptions {
  deviceId?: string;
  ringCapacity?: number;
  width?: number;
  height?: number;
  fps?: number;
  inputBackend?: string;
  audioBackend?: string;
  displayBackend?: string;
  drivers?: HostDriverEntry[];
  onStatus?: (msg: HostDriverStatusMsg) => void;
}

export type HostDriverStatusListener = (msg: HostDriverStatusMsg) => void;

export class NativeCaptureManager {
  readonly deviceId: string;
  report: CaptureDetectionReport | null = null;
  command: CaptureCommand | null = null;
  readonly ring: AdaptiveCaptureRing;
  closed = false;

  private readonly opts: NativeCaptureManagerOptions;
  private readonly listeners = new Set<HostDriverStatusListener>();

  constructor(opts: NativeCaptureManagerOptions = {}) {
    this.opts = opts;
    this.deviceId = opts.deviceId ?? "yoyoremote-host";
    this.ring = new AdaptiveCaptureRing({
      capacity: opts.ringCapacity ?? 3,
      width: opts.width ?? 1280,
      height: opts.height ?? 720,
      scaleFactor: opts.scaleFactor ?? 1,
      hdrCapable: opts.hdrCapable ?? opts.hdr ?? false,
    });
    if (opts.onStatus) this.listeners.add(opts.onStatus);
  }

  get backend(): CaptureBackendKind {
    return this.report?.selected ?? "synthetic";
  }

  get platform(): CapturePlatform {
    return this.report?.platform ?? normalizeCapturePlatform(this.opts.platform ?? process.platform);
  }

  /** (Re)probe backends, rebuild the capture command, resize the ring. */
  detect(): CaptureDetectionReport {
    this.report = detectCaptureBackends(this.opts);
    const buildOpts: BuildCaptureOptions = { ...this.opts };
    delete (buildOpts as Partial<DetectCaptureOptions>).preferred;
    // Detection may have learned DPI/HDR the build opts did not state.
    if (buildOpts.scaleFactor === undefined) buildOpts.scaleFactor = this.report.scaleFactor;
    if (buildOpts.hdrCapable === undefined && buildOpts.hdr === undefined) {
      buildOpts.hdrCapable = this.report.hdrCapable;
    }
    this.command = buildCaptureCommand(this.report.selected, buildOpts);
    this.ring.setScaleFactor(this.report.scaleFactor);
    this.ring.setHdrCapable(this.report.hdrCapable);
    if (this.command.width !== this.ring.width || this.command.height !== this.ring.height) {
      this.ring.resize(this.command.width, this.command.height);
    }
    this.closed = false;
    return this.report;
  }

  /** Detect (if needed) and emit host.driver.status. Returns the message. */
  start(): HostDriverStatusMsg {
    if (!this.report) this.detect();
    return this.emitStatus();
  }

  /** Push a captured frame into the ring (capture-thread callback). */
  ingest(
    frame: Uint8Array | CaptureFrameInput,
    meta?: { captureMs?: number; timestampMs?: number; seq?: number },
  ): CaptureFrame {
    return this.ring.push(frame, meta);
  }

  /** Alias for ingest(). */
  pushFrame(
    frame: Uint8Array | CaptureFrameInput,
    meta?: { captureMs?: number; timestampMs?: number; seq?: number },
  ): CaptureFrame {
    return this.ring.push(frame, meta);
  }

  /** Latest frame pixels (consumes from the ring), or null when none buffered. */
  grabFrame(): Uint8Array | null {
    return this.ring.takeLatest()?.data ?? null;
  }

  on(type: "host.driver.status", listener: HostDriverStatusListener): () => void {
    if (type !== "host.driver.status") throw new RangeError(`unsupported manager event "${String(type)}"`);
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Build the host.driver.status message, notify listeners, return it. */
  emitStatus(): HostDriverStatusMsg {
    const report = this.report ?? this.detect();
    const entries: HostDriverEntry[] = report.backends.map((b) => {
      const detail = b.reason ? `${b.reason} (${b.detail})` : b.detail;
      return {
        name: b.kind,
        kind: "capture",
        available: b.available,
        detail: `[tool=${b.tool} priority=${b.priority} zeroCopy=${b.zeroCopy} scale=${report.scaleFactor} hdr=${report.hdrCapable}] ${detail}`,
      };
    });
    const msg: HostDriverStatusMsg = {
      v: 1,
      type: "host.driver.status",
      deviceId: this.deviceId,
      platform: report.platform,
      captureBackend: report.selected,
      inputBackend: this.opts.inputBackend ?? "synthetic",
      audioBackend: this.opts.audioBackend ?? "synthetic",
      displayBackend: this.opts.displayBackend ?? "synthetic",
      drivers: [...entries, ...(this.opts.drivers ?? [])],
    };
    for (const fn of this.listeners) {
      try {
        fn(msg);
      } catch {
        /* listener faults must never break capture */
      }
    }
    return msg;
  }

  /** Alias for emitStatus(). */
  status(): HostDriverStatusMsg {
    return this.emitStatus();
  }

  /** Alias for emitStatus(). */
  driverStatus(): HostDriverStatusMsg {
    return this.emitStatus();
  }

  setScaleFactor(scaleFactor: number): void {
    this.ring.setScaleFactor(scaleFactor);
    if (this.report) this.report.scaleFactor = scaleFactor;
    if (this.command) this.command.scaleFactor = scaleFactor;
    this.emitStatus();
  }

  setHdrCapable(hdrCapable: boolean): void {
    this.ring.setHdrCapable(hdrCapable);
    if (this.report) {
      this.report.hdrCapable = hdrCapable;
      this.report.hdr = hdrCapable;
    }
    if (this.command) this.command.hdrCapable = hdrCapable;
    this.emitStatus();
  }

  stats(): CaptureRingStats & { backend: CaptureBackendKind; platform: CapturePlatform; syntheticFallback: boolean } {
    return {
      ...this.ring.stats(),
      backend: this.backend,
      platform: this.platform,
      syntheticFallback: this.report?.syntheticFallback ?? true,
    };
  }

  close(): void {
    this.closed = true;
    this.ring.clear();
  }

  stop(): void {
    this.close();
  }
}

export function createNativeCaptureManager(opts: NativeCaptureManagerOptions = {}): NativeCaptureManager {
  return new NativeCaptureManager(opts);
}

export interface NativeCaptureCreation {
  manager: NativeCaptureManager;
  report: CaptureDetectionReport;
  command: CaptureCommand;
  ring: AdaptiveCaptureRing;
}

/** One-shot facade: detect + build command + emit an initial status. */
export function createNativeCapture(opts: NativeCaptureManagerOptions = {}): NativeCaptureCreation {
  const manager = new NativeCaptureManager(opts);
  const report = manager.detect();
  manager.emitStatus();
  return { manager, report, command: manager.command as CaptureCommand, ring: manager.ring };
}

/**
 * CaptureAdapter bridge over NativeCaptureManager. With a real backend,
 * grab() returns the newest ring frame and throws the same warmup error
 * shape as X11Capture until the first frame lands. With synthetic
 * fallback, grab() renders the interactive SyntheticCapture desktop
 * (through the ring, so drop/stats accounting still applies).
 */
export class NativeCaptureAdapter implements CaptureAdapter {
  readonly width: number;
  readonly height: number;
  readonly kind: CaptureBackendKind;
  readonly manager: NativeCaptureManager;
  private readonly synthetic: SyntheticCapture | null;

  constructor(opts: NativeCaptureManagerOptions = {}) {
    this.manager = new NativeCaptureManager(opts);
    const report = this.manager.detect();
    this.kind = report.selected;
    this.width = this.manager.command?.width ?? opts.width ?? 1280;
    this.height = this.manager.command?.height ?? opts.height ?? 720;
    this.synthetic = this.kind === "synthetic" ? new SyntheticCapture() : null;
    this.manager.emitStatus();
  }

  grab(): Uint8Array {
    const frame = this.manager.ring.takeLatest();
    if (frame) return frame.data;
    if (this.synthetic) {
      const data = this.synthetic.grab();
      this.manager.ring.push(data);
      return this.manager.ring.takeLatest()?.data ?? data;
    }
    throw new Error(`native capture warmup (backend=${this.kind} display=${this.manager.command?.description ?? ""})`);
  }

  setState(s: RemoteState): void {
    this.synthetic?.setState(s);
  }

  close(): void {
    this.synthetic?.close();
    this.manager.close();
  }
}
