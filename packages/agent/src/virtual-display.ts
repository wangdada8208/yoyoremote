/**
 * v6/v15 超级屏虚拟显示器管理器 (SuperScreen virtual display manager).
 *
 * Mirrors UU Remote 4.50's "超级屏" mode: create/switch a virtual display at
 * the requested resolution/refresh, optionally blank the physical monitor, and
 * restore prior resolution + wake physical displays on disable/shutdown.
 *
 * Cross-platform OS backends (gated by `osExecEnabled` / `isOsExecEnabled()`):
 *  - Linux X11 (`xrandr`): CVT-RB modeline `--newmode` / `--addmode` /
 *    `--output ... --mode ... --rate ...` + `xset dpms force off/on` + teardown
 *    restore & `--delmode`/`--rmmode`.
 *  - Windows (`win32-vdd`): probes `win-virtual-display` / VDD driver and
 *    switches resolution/refresh via `ChangeDisplaySettingsEx` PowerShell hook
 *    (plus `SC_MONITORPOWER` blanking/wake).
 *  - macOS (`darwin-virtual`): invokes `displayplacer` or bundled CoreGraphics
 *    virtual display helper (plus `pmset displaysleepnow` / `caffeinate`).
 *
 * All external invocations go through an injectable `commandRunner` so unit
 * tests never touch real host monitors.
 */

import { spawnSync } from "node:child_process";
import { isOsExecEnabled } from "./platform-os.ts";
import { calculateCvtRbModeline } from "./v8-audio-edid-hw.ts";

export type VirtualDisplayPreset = "1080p60" | "1440p120" | "4k60" | "custom";

export type VirtualDisplayBackend = "xrandr" | "win32-vdd" | "darwin-virtual" | "virtual-synthetic";

export type VirtualDisplayPlatform = NodeJS.Platform | "windows" | "macos";

export const PRESET_DIMS: Readonly<Record<VirtualDisplayPreset, { width: number; height: number; fps: number }>> = {
  "1080p60": { width: 1920, height: 1080, fps: 60 },
  "1440p120": { width: 2560, height: 1440, fps: 120 },
  "4k60": { width: 3840, height: 2160, fps: 60 },
  custom: { width: 1920, height: 1080, fps: 60 },
};

export interface VirtualDisplayState {
  active: boolean;
  width: number;
  height: number;
  fps: number;
  physicalOff: boolean;
  previousDisplayIndex: number;
  backend: VirtualDisplayBackend;
  message: string;
}

export interface VirtualDisplayManagerOptions {
  /** Runs an external command; defaults to a real argv-only runner. */
  commandRunner?: (cmd: string, args: string[]) => { ok: boolean; stdout: string };
  /** Whether a real display server is present (defaults to true). */
  hasDisplayServer?: boolean;
  /** Target OS platform (defaults to `process.platform`). */
  platform?: VirtualDisplayPlatform;
  /** Gate for live OS mode-switching commands (defaults to `isOsExecEnabled()`). */
  osExecEnabled?: boolean;
  /** Explicit X11 output name (auto-detected via `xrandr --query` when omitted). */
  outputName?: string;
  /** Optional Windows `win-virtual-display` / VDD availability override. */
  windowsVddAvailable?: boolean;
  /** Optional PowerShell executable path (defaults to `"powershell.exe"`). */
  powershellPath?: string;
  /** Optional macOS helper binary (`displayplacer` or CoreGraphics helper). */
  macosHelperPath?: string;
}

interface AppliedX11Session {
  output: string;
  modeName: string;
  previousMode: string | null;
  previousRate: string | null;
}

interface AppliedWin32Session {
  vddDetected: boolean;
  previousMode: { width: number; height: number; fps: number } | null;
}

interface AppliedDarwinSession {
  helper: string;
  isDisplayPlacer: boolean;
  displayId: string;
  previousRestoreArg: string | null;
  previousMode: { width: number; height: number; fps: number } | null;
}

const MIN_WIDTH = 640;
const MAX_WIDTH = 3840;
const MIN_HEIGHT = 480;
const MAX_HEIGHT = 2160;
const MIN_FPS = 15;
const MAX_FPS = 144;

function normalizePlatform(p?: VirtualDisplayPlatform): "linux" | "win32" | "darwin" {
  const raw = p ?? process.platform;
  if (raw === "win32" || raw === "windows") return "win32";
  if (raw === "darwin" || raw === "macos") return "darwin";
  return "linux";
}

function realRunner(cmd: string, args: string[]): { ok: boolean; stdout: string } {
  // Best-effort real invocation; tests always inject their own runner.
  try {
    const r = spawnSync(cmd, args, { shell: false, encoding: "utf8", timeout: 3000 });
    return { ok: r.status === 0, stdout: String(r.stdout ?? "") };
  } catch {
    return { ok: false, stdout: "" };
  }
}

function toEvenClamp(value: number, min: number, max: number): number {
  let v = Math.round(value);
  v = Math.min(max, Math.max(min, v));
  if (v % 2 !== 0) v += 1;
  if (v > max) v -= 2;
  return v;
}

function parseXrandrActiveOutput(stdout: string, preferredOutput?: string): {
  output: string;
  currentMode: string | null;
  currentRate: string | null;
} {
  const lines = stdout.split(/\r?\n/);
  let fallbackOutput: string | null = null;
  let fallbackMode: string | null = null;
  let fallbackRate: string | null = null;

  let activeOut: string | null = null;
  let isPrimary = false;
  let currentOutput: string | null = null;

  for (const line of lines) {
    const header = /^([A-Za-z0-9._-]+)\s+connected\b(.*)$/.exec(line);
    if (header) {
      currentOutput = header[1]!;
      const rest = header[2] ?? "";
      const primary = /\bprimary\b/.test(rest);
      if (!fallbackOutput) fallbackOutput = currentOutput;
      if (preferredOutput && currentOutput === preferredOutput) {
        activeOut = currentOutput;
        isPrimary = true;
      } else if (!preferredOutput && (primary || !activeOut)) {
        activeOut = currentOutput;
        isPrimary = primary;
      }
      continue;
    }
    if (/^[A-Za-z0-9._-]+\s+disconnected\b/.test(line)) {
      currentOutput = null;
      continue;
    }
    if (currentOutput && line.includes("*")) {
      const modeMatch = /^\s+(\S+)\s+([\d.]+)\*/.exec(line);
      if (modeMatch) {
        if (currentOutput === activeOut) {
          return { output: currentOutput, currentMode: modeMatch[1]!, currentRate: modeMatch[2]! };
        }
        if (!fallbackMode) {
          fallbackOutput = currentOutput;
          fallbackMode = modeMatch[1]!;
          fallbackRate = modeMatch[2]!;
        }
      }
    }
  }

  void isPrimary;
  return {
    output: preferredOutput ?? activeOut ?? fallbackOutput ?? "VIRTUAL1",
    currentMode: fallbackMode,
    currentRate: fallbackRate,
  };
}

function buildWin32ChangeDisplayScript(width: number, height: number, fps: number): string {
  const fields = 0x80000 | 0x100000 | 0x400000; // DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY
  const defs =
    "using System;using System.Runtime.InteropServices;" +
    "[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Ansi)]public struct DEVMODE{" +
    "[MarshalAs(UnmanagedType.ByValArray,SizeConst=32)]public byte[] dmDeviceName;public short dmSpecVersion;public short dmDriverVersion;public short dmSize;public short dmDriverExtra;public int dmFields;" +
    "public int dmPositionX;public int dmPositionY;public int dmDisplayOrientation;public int dmDisplayFixedOutput;public short dmColor;public short dmDuplex;public short dmYResolution;public short dmTTOption;public short dmCollate;" +
    "[MarshalAs(UnmanagedType.ByValArray,SizeConst=32)]public byte[] dmFormName;public short dmLogPixels;public int dmBitsPerPel;public int dmPelsWidth;public int dmPelsHeight;" +
    "public int dmDisplayFlags;public int dmDisplayFrequency;public int dmICMMethod;public int dmICMIntent;public int dmMediaType;public int dmDitherType;public int dmReserved1;public int dmReserved2;public int dmPanningWidth;public int dmPanningHeight;}" +
    "public class Disp{[DllImport(\"user32.dll\",CharSet=CharSet.Ansi)]public static extern int ChangeDisplaySettingsEx(string lpszDeviceName,ref DEVMODE lpDevMode,IntPtr hwnd,int dwFlags,IntPtr lParam);}";
  return (
    `Add-Type -TypeDefinition "${defs}";` +
    `$dm=New-Object DEVMODE;$dm.dmDeviceName=New-Object byte[] 32;$dm.dmFormName=New-Object byte[] 32;` +
    `$dm.dmSize=[Runtime.InteropServices.Marshal]::SizeOf($dm);$dm.dmFields=${fields};` +
    `$dm.dmPelsWidth=${Math.round(width)};$dm.dmPelsHeight=${Math.round(height)};$dm.dmDisplayFrequency=${Math.round(fps)};` +
    `$dm.dmBitsPerPel=32;$rc=[Disp]::ChangeDisplaySettingsEx($null,[ref]$dm,[IntPtr]::Zero,9,[IntPtr]::Zero);if($rc -ne 0){exit $rc}`
  );
}

function buildWin32ResetDisplayScript(): string {
  const defs =
    "using System;using System.Runtime.InteropServices;" +
    "public class DispReset{[DllImport(\"user32.dll\",CharSet=CharSet.Ansi)]public static extern int ChangeDisplaySettingsEx(string lpszDeviceName,IntPtr lpDevMode,IntPtr hwnd,int dwFlags,IntPtr lParam);}";
  return (
    `Add-Type -TypeDefinition "${defs}";` +
    `$rc=[DispReset]::ChangeDisplaySettingsEx($null,[IntPtr]::Zero,[IntPtr]::Zero,0,[IntPtr]::Zero);if($rc -ne 0){exit $rc}`
  );
}

function buildWin32MonitorPowerScript(powerState: 2 | -1): string {
  const defs =
    "using System;using System.Runtime.InteropServices;" +
    "public class MonPwr{[DllImport(\"user32.dll\")]public static extern IntPtr SendMessage(IntPtr hWnd,int Msg,IntPtr wParam,IntPtr lParam);}";
  return (
    `Add-Type -TypeDefinition "${defs}";` +
    `[MonPwr]::SendMessage([IntPtr]0xFFFF,0x0112,[IntPtr]0xF170,[IntPtr](${powerState}))|Out-Null`
  );
}

function parseDisplayPlacerList(stdout: string): {
  displayId: string;
  restoreArg: string | null;
  previousMode: { width: number; height: number; fps: number } | null;
} {
  const idMatch = /Persistent screen id:\s*(\S+)/i.exec(stdout);
  const displayId = idMatch ? idMatch[1]! : "1";

  // `displayplacer list` ends with a ready-to-run `displayplacer "id:..."` line.
  const restoreMatch = /displayplacer\s+"([^"]+)"/.exec(stdout);
  const restoreArg = restoreMatch ? restoreMatch[1]! : null;

  const modeMatch = /res:(\d+)x(\d+)(?:[^\n]*?hz:(\d+))?/i.exec(restoreArg ?? stdout);
  const previousMode = modeMatch
    ? {
        width: Number(modeMatch[1]),
        height: Number(modeMatch[2]),
        fps: modeMatch[3] ? Number(modeMatch[3]) : 60,
      }
    : null;

  return { displayId, restoreArg, previousMode };
}

export class VirtualDisplayManager {
  private readonly run: (cmd: string, args: string[]) => { ok: boolean; stdout: string };
  private readonly hasDisplayServer: boolean;
  private readonly platform: "linux" | "win32" | "darwin";
  private readonly osExecEnabled: boolean;
  private readonly osExecExplicit: boolean;
  private readonly outputName?: string;
  private readonly windowsVddAvailable?: boolean;
  private readonly powershellPath: string;
  private readonly macosHelperPath: string;

  private appliedX11: AppliedX11Session | null = null;
  private appliedWin32: AppliedWin32Session | null = null;
  private appliedDarwin: AppliedDarwinSession | null = null;

  private state_: VirtualDisplayState = {
    active: false,
    width: PRESET_DIMS["1080p60"].width,
    height: PRESET_DIMS["1080p60"].height,
    fps: PRESET_DIMS["1080p60"].fps,
    physicalOff: false,
    previousDisplayIndex: 0,
    backend: "virtual-synthetic",
    message: "超级屏未启用",
  };

  constructor(opts: VirtualDisplayManagerOptions = {}) {
    this.run = opts.commandRunner ?? realRunner;
    this.hasDisplayServer = opts.hasDisplayServer ?? true;
    this.platform = normalizePlatform(opts.platform);
    this.osExecExplicit = opts.osExecEnabled !== undefined;
    this.osExecEnabled = opts.osExecEnabled ?? isOsExecEnabled();
    this.outputName = opts.outputName;
    this.windowsVddAvailable = opts.windowsVddAvailable;
    this.powershellPath = opts.powershellPath ?? "powershell.exe";
    this.macosHelperPath = opts.macosHelperPath ?? "displayplacer";
  }

  get state(): VirtualDisplayState {
    return { ...this.state_ };
  }

  enable(opts: {
    width?: number;
    height?: number;
    fps?: number;
    preset?: VirtualDisplayPreset;
    turnOffPhysical?: boolean;
    currentDisplayIndex?: number;
  } = {}): VirtualDisplayState {
    const preset = opts.preset ?? "1080p60";
    const base = PRESET_DIMS[preset] ?? PRESET_DIMS["1080p60"];

    const rawWidth = opts.width ?? base.width;
    const rawHeight = opts.height ?? base.height;
    const rawFps = opts.fps ?? base.fps;

    const width = toEvenClamp(rawWidth, MIN_WIDTH, MAX_WIDTH);
    const height = toEvenClamp(rawHeight, MIN_HEIGHT, MAX_HEIGHT);
    const fps = Math.min(MAX_FPS, Math.max(MIN_FPS, Math.round(rawFps)));

    this.state_.previousDisplayIndex =
      typeof opts.currentDisplayIndex === "number" ? Math.trunc(opts.currentDisplayIndex) : this.state_.previousDisplayIndex;
    this.state_.width = width;
    this.state_.height = height;
    this.state_.fps = fps;
    this.state_.active = true;

    let physicalOff = false;

    if (!this.hasDisplayServer) {
      this.state_.backend = "virtual-synthetic";
      this.state_.physicalOff = false;
      this.state_.message = "超级屏已启用（虚拟模式）";
      return this.state;
    }

    if (!this.osExecEnabled) {
      // When osExecEnabled is explicitly false, never invoke any OS command.
      // When omitted on Linux (legacy v6 behavior), allow DPMS-only toggling
      // without xrandr mode switching so existing v6 tests remain intact.
      if (!this.osExecExplicit && this.platform === "linux") {
        this.state_.backend = "xrandr";
        if (opts.turnOffPhysical) {
          const r = this.run("xset", ["dpms", "force", "off"]);
          physicalOff = r.ok;
        }
      } else {
        this.state_.backend = "virtual-synthetic";
      }
      this.state_.physicalOff = physicalOff;
      this.state_.message = physicalOff
        ? "超级屏创建成功，同时关闭被控端显示屏"
        : "超级屏已启用（虚拟模式）";
      return this.state;
    }

    if (this.platform === "linux") {
      const ok = this.enableLinuxX11(width, height, fps);
      this.state_.backend = ok ? "xrandr" : "virtual-synthetic";
      if (opts.turnOffPhysical) {
        const r = this.run("xset", ["dpms", "force", "off"]);
        physicalOff = r.ok;
      }
    } else if (this.platform === "win32") {
      const ok = this.enableWindows(width, height, fps);
      this.state_.backend = ok ? "win32-vdd" : "virtual-synthetic";
      if (opts.turnOffPhysical) {
        const r = this.run(this.powershellPath, [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          buildWin32MonitorPowerScript(2),
        ]);
        physicalOff = r.ok;
      }
    } else {
      const ok = this.enableMacos(width, height, fps);
      this.state_.backend = ok ? "darwin-virtual" : "virtual-synthetic";
      if (opts.turnOffPhysical) {
        const r = this.run("pmset", ["displaysleepnow"]);
        physicalOff = r.ok;
      }
    }

    this.state_.physicalOff = physicalOff;
    this.state_.message = physicalOff
      ? "超级屏创建成功，同时关闭被控端显示屏"
      : this.state_.backend === "virtual-synthetic"
        ? "超级屏已启用（虚拟模式）"
        : `超级屏已启用（${this.state_.backend} ${width}x${height}@${fps}Hz）`;
    return this.state;
  }

  disable(): VirtualDisplayState {
    if (this.hasDisplayServer) {
      if (this.platform === "linux") {
        this.disableLinuxX11();
        if (this.state_.physicalOff) {
          this.run("xset", ["dpms", "force", "on"]);
        }
      } else if (this.platform === "win32") {
        this.disableWindows();
        if (this.state_.physicalOff) {
          this.run(this.powershellPath, [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            buildWin32MonitorPowerScript(-1),
          ]);
        }
      } else {
        this.disableMacos();
        if (this.state_.physicalOff) {
          this.run("caffeinate", ["-u", "-t", "1"]);
        }
      }
    }

    this.state_.active = false;
    this.state_.physicalOff = false;
    this.state_.message = "已退出超级屏，恢复原有显示状态";
    return this.state;
  }

  // -- platform helpers ------------------------------------------------------

  private enableLinuxX11(width: number, height: number, fps: number): boolean {
    const modeline = calculateCvtRbModeline(width, height, fps);
    const modeName = modeline.name;

    let output = this.outputName ?? "VIRTUAL1";
    let previousMode = this.appliedX11?.previousMode ?? null;
    let previousRate = this.appliedX11?.previousRate ?? null;

    if (!this.appliedX11) {
      const q = this.run("xrandr", ["--query"]);
      if (q.ok && q.stdout) {
        const parsed = parseXrandrActiveOutput(q.stdout, this.outputName);
        output = parsed.output;
        previousMode = parsed.currentMode;
        previousRate = parsed.currentRate;
      }
    } else {
      output = this.appliedX11.output;
    }

    const prevAppliedMode = this.appliedX11?.modeName ?? null;

    // --newmode may return non-zero if the mode already exists; proceed to add/set.
    this.run("xrandr", [
      "--newmode",
      modeName,
      modeline.pixelClockMHz.toFixed(2),
      String(modeline.hActive),
      String(modeline.hSyncStart),
      String(modeline.hSyncEnd),
      String(modeline.hTotal),
      String(modeline.vActive),
      String(modeline.vSyncStart),
      String(modeline.vSyncEnd),
      String(modeline.vTotal),
      `${modeline.hsyncPolarity}hsync`,
      `${modeline.vsyncPolarity}vsync`,
    ]);

    const added = this.run("xrandr", ["--addmode", output, modeName]);
    if (!added.ok) {
      this.run("xrandr", ["--rmmode", modeName]);
      return false;
    }

    const switched = this.run("xrandr", ["--output", output, "--mode", modeName, "--rate", String(fps)]);
    if (!switched.ok) {
      if (previousMode) {
        const restoreArgs = ["--output", output, "--mode", previousMode];
        if (previousRate) restoreArgs.push("--rate", previousRate);
        this.run("xrandr", restoreArgs);
      }
      this.run("xrandr", ["--delmode", output, modeName]);
      this.run("xrandr", ["--rmmode", modeName]);
      return false;
    }

    // If re-enabling with a different mode, clean up the prior custom mode.
    if (prevAppliedMode && prevAppliedMode !== modeName) {
      this.run("xrandr", ["--delmode", output, prevAppliedMode]);
      this.run("xrandr", ["--rmmode", prevAppliedMode]);
    }

    this.appliedX11 = { output, modeName, previousMode, previousRate };
    return true;
  }

  private disableLinuxX11(): void {
    const applied = this.appliedX11;
    if (!applied) return;
    this.appliedX11 = null;

    if (applied.previousMode) {
      const restoreArgs = ["--output", applied.output, "--mode", applied.previousMode];
      if (applied.previousRate) restoreArgs.push("--rate", applied.previousRate);
      this.run("xrandr", restoreArgs);
    } else {
      this.run("xrandr", ["--output", applied.output, "--auto"]);
    }
    this.run("xrandr", ["--delmode", applied.output, applied.modeName]);
    this.run("xrandr", ["--rmmode", applied.modeName]);
  }

  private enableWindows(width: number, height: number, fps: number): boolean {
    let vddDetected = this.windowsVddAvailable ?? this.appliedWin32?.vddDetected ?? false;
    let previousMode = this.appliedWin32?.previousMode ?? null;

    if (!this.appliedWin32) {
      if (this.windowsVddAvailable === undefined) {
        const vddProbe = this.run(this.powershellPath, [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name",
        ]);
        if (vddProbe.ok && /iddsample|virtual display|indirect display|vdd/i.test(vddProbe.stdout)) {
          vddDetected = true;
        }
      }

      const modeProbe = this.run(this.powershellPath, [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_VideoController | ForEach-Object { \"$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)@$($_.CurrentRefreshRate)\" }",
      ]);
      const match = modeProbe.ok ? /(\d+)x(\d+)@(\d+)/.exec(modeProbe.stdout) : null;
      if (match) {
        previousMode = {
          width: Number(match[1]),
          height: Number(match[2]),
          fps: Number(match[3]) || 60,
        };
      }
    }

    const applied = this.run(this.powershellPath, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      buildWin32ChangeDisplayScript(width, height, fps),
    ]);
    if (!applied.ok) return false;

    this.appliedWin32 = { vddDetected, previousMode };
    return true;
  }

  private disableWindows(): void {
    const applied = this.appliedWin32;
    if (!applied) return;
    this.appliedWin32 = null;

    const script = applied.previousMode
      ? buildWin32ChangeDisplayScript(
          applied.previousMode.width,
          applied.previousMode.height,
          applied.previousMode.fps,
        )
      : buildWin32ResetDisplayScript();
    this.run(this.powershellPath, ["-NoProfile", "-NonInteractive", "-Command", script]);
  }

  private enableMacos(width: number, height: number, fps: number): boolean {
    const helper = this.macosHelperPath;
    const isDisplayPlacer = helper === "displayplacer" || helper.endsWith("/displayplacer");

    let displayId = this.appliedDarwin?.displayId ?? "1";
    let previousRestoreArg = this.appliedDarwin?.previousRestoreArg ?? null;
    let previousMode = this.appliedDarwin?.previousMode ?? null;

    if (!this.appliedDarwin) {
      if (isDisplayPlacer) {
        const probe = this.run(helper, ["list"]);
        if (probe.ok && probe.stdout) {
          const parsed = parseDisplayPlacerList(probe.stdout);
          displayId = parsed.displayId;
          previousRestoreArg = parsed.restoreArg;
          previousMode = parsed.previousMode;
        }
      } else {
        const probe = this.run(helper, ["--display-probe"]);
        const match = probe.ok ? /(\d+)x(\d+)@(\d+)/.exec(probe.stdout) : null;
        if (match) {
          previousMode = {
            width: Number(match[1]),
            height: Number(match[2]),
            fps: Number(match[3]) || 60,
          };
        }
      }
    }

    const args = isDisplayPlacer
      ? [`id:${displayId} res:${width}x${height} hz:${fps} scaling:on`]
      : ["--set-mode", `${width}x${height}@${fps}`];
    const applied = this.run(helper, args);
    if (!applied.ok) return false;

    this.appliedDarwin = { helper, isDisplayPlacer, displayId, previousRestoreArg, previousMode };
    return true;
  }

  private disableMacos(): void {
    const applied = this.appliedDarwin;
    if (!applied) return;
    this.appliedDarwin = null;

    if (applied.isDisplayPlacer) {
      if (applied.previousRestoreArg) {
        this.run(applied.helper, [applied.previousRestoreArg]);
      } else if (applied.previousMode) {
        this.run(applied.helper, [
          `id:${applied.displayId} res:${applied.previousMode.width}x${applied.previousMode.height} hz:${applied.previousMode.fps} scaling:on`,
        ]);
      }
    } else if (applied.previousMode) {
      this.run(applied.helper, [
        "--set-mode",
        `${applied.previousMode.width}x${applied.previousMode.height}@${applied.previousMode.fps}`,
      ]);
    } else {
      this.run(applied.helper, ["--restore"]);
    }
  }
}
