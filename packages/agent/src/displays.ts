/**
 * Multi-monitor manager.
 *
 * Queries real native monitors via `probeNativeWin32` on Windows,
 * `probeMacOsCapabilities` on macOS, and `xrandr --listmonitors` on Linux,
 * falling back to two realistic virtual monitors only when native discovery
 * is unavailable. Supports `display.list` (display.info) and live
 * `display.select`.
 */
import { execFileSync } from "node:child_process";
import { probeNativeWin32 } from "../../native-core/win32.ts";
import { probeMacOsCapabilities } from "../../native-core/macos.ts";

export interface DisplayInfo {
  index: number;
  name?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  /** Native OS display identifier (macOS CGDirectDisplayID or Win32 monitor index). */
  nativeId?: number;
}

export interface ListDisplaysOptions {
  /** Override `process.platform` (for deterministic cross-platform tests). */
  platform?: NodeJS.Platform;
  /** Override `probeNativeWin32` (for tests). */
  probeWin32?: typeof probeNativeWin32;
  /** Override `probeMacOsCapabilities` (for tests). */
  probeMacOs?: typeof probeMacOsCapabilities;
  /** Override `xrandr --listmonitors` execution (for tests). */
  execXrandr?: () => string;
}

export function virtualDisplays(): DisplayInfo[] {
  // Two realistic virtual monitors when native discovery is unavailable.
  return [
    { index: 0, name: "Virtual-1", x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 1, name: "Virtual-2", x: 1920, y: 0, width: 1920, height: 1080, primary: false },
  ];
}

function parseXrandrMonitors(out: string): DisplayInfo[] {
  const lines = out.split("\n").filter((l) => /^\s*\d+:/.test(l));
  if (lines.length === 0) return [];
  const hasExplicitPrimary = lines.some((l) => /^\s*\d+:\s+\+?\*/.test(l));
  return lines.map((line, i) => {
    // Supports both " 0: +1920x1080+0+0 297x167mm  eDP1" and
    // " 0: +*DP-1 1920/527x1080/296+0+0  DP-1" (including signed offsets).
    const m = line.match(/\+?(\d+)(?:\/\d+)?x(\d+)(?:\/\d+)?([+-]\d+)([+-]\d+)/);
    const name = line.trim().split(/\s+/).pop();
    const w = m ? parseInt(m[1], 10) : 1920;
    const h = m ? parseInt(m[2], 10) : 1080;
    const x = m ? parseInt(m[3], 10) : i * 1920;
    const y = m ? parseInt(m[4], 10) : 0;
    const primary = hasExplicitPrimary ? /^\s*\d+:\s+\+?\*/.test(line) : i === 0;
    return { index: i, name, x, y, width: w, height: h, primary };
  });
}

let cachedDisplays: DisplayInfo[] | null = null;

export function listDisplays(opts?: ListDisplaysOptions): DisplayInfo[] {
  const platform = opts?.platform ?? process.platform;
  let result: DisplayInfo[] | null = null;

  if (platform === "win32") {
    try {
      const probe = (opts?.probeWin32 ?? probeNativeWin32)();
      const monitors = probe?.capabilities?.monitors;
      if (Array.isArray(monitors) && monitors.length > 0) {
        result = monitors.map((m, i) => ({
          index: i,
          name: m.deviceName || `DISPLAY${i + 1}`,
          x: Number.isFinite(m.left) ? m.left : 0,
          y: Number.isFinite(m.top) ? m.top : 0,
          width: m.width > 0 ? m.width : (m.currentWidth > 0 ? m.currentWidth : 1920),
          height: m.height > 0 ? m.height : (m.currentHeight > 0 ? m.currentHeight : 1080),
          primary: Boolean(m.isPrimary),
          nativeId: typeof m.index === "number" ? m.index : i,
        }));
      }
    } catch {
      /* native Win32 addon not available */
    }
  } else if (platform === "darwin") {
    try {
      const caps = (opts?.probeMacOs ?? probeMacOsCapabilities)();
      const displays = caps?.displays;
      if (Array.isArray(displays) && displays.length > 0) {
        result = displays.map((d, i) => ({
          index: i,
          name: d.isBuiltin ? "Built-in Display" : `Display ${i + 1}`,
          x: Number.isFinite(d.bounds?.x) ? d.bounds.x : 0,
          y: Number.isFinite(d.bounds?.y) ? d.bounds.y : 0,
          width: d.width > 0 ? d.width : (d.bounds?.width > 0 ? d.bounds.width : 1920),
          height: d.height > 0 ? d.height : (d.bounds?.height > 0 ? d.bounds.height : 1080),
          primary: Boolean(d.isMain),
          nativeId: d.displayId,
        }));
      }
    } catch {
      /* native macOS addon not available */
    }
  } else if (platform === "linux") {
    try {
      const out = opts?.execXrandr
        ? opts.execXrandr()
        : execFileSync("xrandr", ["--listmonitors"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const parsed = parseXrandrMonitors(out);
      if (parsed.length > 0) {
        result = parsed;
      }
    } catch {
      /* xrandr not available */
    }
  }

  const finalDisplays = result ?? virtualDisplays();
  if (!opts) {
    cachedDisplays = finalDisplays;
  }
  return finalDisplays;
}

let activeIndex = 0;

export function selectDisplay(index: number, preloadedDisplays?: DisplayInfo[]): boolean {
  const displays = preloadedDisplays ?? listDisplays();
  if (!Number.isInteger(index) || index < 0 || index >= displays.length) return false;
  activeIndex = index;
  cachedDisplays = displays;
  return true;
}

export function activeDisplay(): DisplayInfo {
  const displays = cachedDisplays ?? listDisplays();
  return displays[activeIndex] ?? displays[0];
}

export function activeIndexGet(): number {
  return activeIndex;
}
