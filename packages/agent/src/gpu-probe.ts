/**
 * Cross-platform host GPU adapter name probe (Linux, Windows, macOS).
 *
 * Called once at agent startup with a short timeout and cached so session
 * startup is never blocked, while giving `GpuQuirkEngine` real `graphicCard`
 * metadata to match quirk rules against.
 */

import { spawnSync } from "node:child_process";
import type { DeviceFacts } from "./v11-chroma444-abr.ts";

export interface GpuProbeCommandResult {
  status?: number | null;
  stdout?: string;
}

export type GpuProbeCommandRunner = (
  cmd: string,
  args: string[],
  timeoutMs: number,
) => GpuProbeCommandResult;

export interface ProbeHostGraphicCardOptions {
  platform?: string;
  timeoutMs?: number;
  run?: GpuProbeCommandRunner;
  env?: Record<string, string | undefined>;
}

function defaultRunner(cmd: string, args: string[], timeoutMs: number): GpuProbeCommandResult {
  try {
    const res = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return {
      status: res.status,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
    };
  } catch {
    return { status: -1, stdout: "" };
  }
}

function parseLinuxLspci(stdout: string): string {
  const names: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/(?:VGA compatible controller|3D controller|Display controller)\s*:\s*(.+)$/i);
    if (m && m[1]) {
      const cleaned = m[1].replace(/\s*\(rev [^)]+\)\s*$/i, "").trim();
      if (cleaned && !names.includes(cleaned)) names.push(cleaned);
    }
  }
  return names.join("; ");
}

function parseLineList(stdout: string, skipHeader?: RegExp): string {
  const names: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (skipHeader && skipHeader.test(line)) continue;
    if (!names.includes(line)) names.push(line);
  }
  return names.join("; ");
}

function parseMacSystemProfiler(stdout: string): string {
  const names: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const m = rawLine.match(/Chipset Model:\s*(.+)$/i);
    if (m && m[1]) {
      const cleaned = m[1].trim();
      if (cleaned && !names.includes(cleaned)) names.push(cleaned);
    }
  }
  return names.join("; ");
}

/**
 * Probe the host GPU adapter name on Linux, Windows, or macOS with a bounded
 * timeout. Never throws; returns `""` when no adapter string can be obtained.
 */
export function probeHostGraphicCard(opts: ProbeHostGraphicCardOptions = {}): string {
  const env = opts.env ?? process.env;
  const override = env.YOYO_GPU_NAME?.trim();
  if (override) return override;

  const platform = (opts.platform ?? process.platform).toLowerCase();
  const timeoutMs = Math.max(100, Math.min(opts.timeoutMs ?? 1500, 5000));
  const run = opts.run ?? defaultRunner;

  const safeRun = (cmd: string, args: string[]): string => {
    try {
      const r = run(cmd, args, timeoutMs);
      if (r && (r.status === 0 || r.status === undefined) && typeof r.stdout === "string") {
        return r.stdout;
      }
    } catch {
      /* best-effort probe */
    }
    return "";
  };

  if (platform === "linux") {
    const lspciOut = safeRun("lspci", []);
    const fromLspci = parseLinuxLspci(lspciOut);
    if (fromLspci) return fromLspci;

    const nvOut = safeRun("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"]);
    const fromNv = parseLineList(nvOut);
    if (fromNv) return fromNv;
    return "";
  }

  if (platform === "win32" || platform === "windows") {
    const psOut = safeRun("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join \"`n\"",
    ]);
    const fromPs = parseLineList(psOut);
    if (fromPs) return fromPs;

    const wmicOut = safeRun("wmic", ["path", "win32_VideoController", "get", "name"]);
    const fromWmic = parseLineList(wmicOut, /^name$/i);
    if (fromWmic) return fromWmic;
    return "";
  }

  if (platform === "darwin" || platform === "macos") {
    const spOut = safeRun("system_profiler", ["SPDisplaysDataType"]);
    const fromSp = parseMacSystemProfiler(spOut);
    if (fromSp) return fromSp;
    return "";
  }

  return "";
}

/** Build `DeviceFacts` for `GpuQuirkEngine` with the cached host GPU adapter name. */
export function buildV11DeviceFacts(params: {
  platform: string;
  encoders: Record<string, unknown>;
  graphicCard: string;
  streamerVersion: string;
  systemVersion?: string;
  role?: string;
}): DeviceFacts {
  const adapters = Object.entries(params.encoders)
    .filter(([k, v]) => k !== "preferred" && v === true)
    .map(([k]) => k);
  return {
    role: params.role ?? "controlled",
    platform: params.platform,
    systemVersion: params.systemVersion ?? process.version,
    streamerVersion: params.streamerVersion,
    adapters,
    graphicCard: params.graphicCard,
  };
}
