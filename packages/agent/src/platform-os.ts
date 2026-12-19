/**
 * YoYoRemote v6 — cross-platform OS control adapter (Linux / Windows / macOS).
 *
 * 1:1 parity with UU Remote's OS-side controls:
 *  - screen capture command specs (ffmpeg x11grab / gdigrab / avfoundation)
 *  - lock workstation
 *  - DPMS monitor power off/on
 *  - host audio mute & restore on session end ("远程结束后，恢复被控端声音设置")
 *  - scheduled shutdown/restart/sleep + cancel
 *
 * All spec builders are pure functions returning { cmd, args, description }
 * so they are 100% unit-testable on any host OS. Execution goes through an
 * injectable CommandRunner; with no runner supplied the controller defaults
 * to dryRun mode and never spawns a real OS process (headless/CI safe).
 *
 * Zero external dependencies.
 */

import { execFileSync } from "node:child_process";

export type PlatformKind = "linux" | "windows" | "macos";

export type CommandSpec = {
  cmd: string;
  args: string[];
  description: string;
};

export type CommandRunResult = {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
};

export type CommandRunner = (spec: CommandSpec) => CommandRunResult;

export interface ArgvCommandRunnerOptions {
  /** Override `execFileSync` for deterministic unit testing. */
  execFileSyncFn?: typeof execFileSync;
  /** Per-command execution timeout in ms (default 10000). */
  timeoutMs?: number;
}

/**
 * Gate for live OS command execution. Defaults to false (dry-run) whenever
 * `YOYO_OS_EXEC` is unset or not `"1"`, so CI and tests never spawn real OS
 * commands.
 */
export function isOsExecEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.YOYO_OS_EXEC === "1";
}

/**
 * Create a safe argv-only `CommandRunner` backed by `execFileSync` with
 * `shell: false`. Never interpolates commands through a shell, and returns
 * real stdout/stderr/exitCode without throwing.
 */
export function createArgvCommandRunner(
  opts: ArgvCommandRunnerOptions = {},
): CommandRunner {
  const execFn = opts.execFileSyncFn ?? execFileSync;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return (spec: CommandSpec): CommandRunResult => {
    try {
      const out = execFn(spec.cmd, [...spec.args], {
        shell: false,
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        ok: true,
        stdout: typeof out === "string" ? out : String(out ?? ""),
        stderr: "",
        exitCode: 0,
      };
    } catch (err) {
      const e = err as {
        status?: number | null;
        code?: string | number;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        message?: string;
      };
      const stdout =
        typeof e.stdout === "string"
          ? e.stdout
          : Buffer.isBuffer(e.stdout)
            ? e.stdout.toString("utf8")
            : "";
      const stderrRaw =
        typeof e.stderr === "string"
          ? e.stderr
          : Buffer.isBuffer(e.stderr)
            ? e.stderr.toString("utf8")
            : "";
      const stderr = stderrRaw || e.message || String(err);
      const exitCode = typeof e.status === "number" ? e.status : 1;
      return {
        ok: false,
        stdout,
        stderr,
        exitCode,
      };
    }
  };
}

export type ScheduledPower = {
  action: "shutdown" | "restart" | "sleep";
  triggerAtMs: number;
  timer?: ReturnType<typeof setTimeout>;
};

export type PlatformOsStatus = {
  platform: PlatformKind;
  dryRun: boolean;
  live: boolean;
  hostMutedBySession: boolean;
  scheduledPower: { action: string; triggerAtMs: number } | null;
};

// ---------------------------------------------------------------------------
// Pure spec builders
// ---------------------------------------------------------------------------

export function buildCaptureSpec(
  platform: PlatformKind,
  opts: { width: number; height: number; fps: number; display?: string },
): CommandSpec {
  const { width, height, fps } = opts;
  if (platform === "linux") {
    const display = opts.display ?? ":0.0";
    return {
      cmd: "ffmpeg",
      args: [
        "-f",
        "x11grab",
        "-video_size",
        `${width}x${height}`,
        "-framerate",
        String(fps),
        "-i",
        display,
      ],
      description: `Capture X11 screen ${width}x${height}@${fps}fps from ${display} via ffmpeg`,
    };
  }
  if (platform === "windows") {
    return {
      cmd: "ffmpeg",
      args: [
        "-f",
        "gdigrab",
        "-framerate",
        String(fps),
        "-video_size",
        `${width}x${height}`,
        "-i",
        "desktop",
      ],
      description: `Capture Windows desktop ${width}x${height}@${fps}fps via ffmpeg gdigrab`,
    };
  }
  // macOS: avfoundation, "1:none" = capture the screen (device 1), no audio.
  return {
    cmd: "ffmpeg",
    args: ["-f", "avfoundation", "-framerate", String(fps), "-i", "1:none"],
    description: `Capture macOS screen via ffmpeg avfoundation (${fps}fps)`,
  };
}

export function buildLockScreenSpec(platform: PlatformKind): CommandSpec {
  if (platform === "linux") {
    return {
      cmd: "loginctl",
      args: ["lock-session"],
      description: "Lock the current graphical session (loginctl)",
    };
  }
  if (platform === "windows") {
    return {
      cmd: "rundll32.exe",
      args: ["user32.dll,LockWorkStation"],
      description: "Lock the workstation (user32 LockWorkStation)",
    };
  }
  return {
    cmd: "pmset",
    args: ["displaysleepnow"],
    description: "Put displays to sleep immediately, locking macOS (pmset)",
  };
}

export function buildMonitorPowerSpec(
  platform: PlatformKind,
  off: boolean,
): CommandSpec {
  if (platform === "linux") {
    return {
      cmd: "xset",
      args: ["dpms", "force", off ? "off" : "on"],
      description: off
        ? "Turn monitor off via DPMS (xset)"
        : "Turn monitor back on via DPMS (xset)",
    };
  }
  if (platform === "windows") {
    // SendMessageTimeout(HWND_BROADCAST=0xFFFF, WM_SYSCOMMAND=0x112,
    // SC_MONITORPOWER=0xF170, 2=off / -1=on)
    const power = off ? 2 : -1;
    const script =
      'Add-Type -TypeDefinition "using System;using System.Runtime.InteropServices;public class Mon{[DllImport(\\"user32.dll\\",EntrySet=\\"SendMessageTimeoutW\\")]public static extern IntPtr S(IntPtr h,uint m,IntPtr p,IntPtr d,int x,int y,out IntPtr r);}";' +
      `[Mon]::S([IntPtr]0xffff,0x0112,[IntPtr]0xf170,[IntPtr]${power},2,0,[ref]([IntPtr]::Zero)) | Out-Null`;
    return {
      cmd: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
      description: off
        ? "Turn monitor off via SC_MONITORPOWER PowerShell call"
        : "Turn monitor back on via SC_MONITORPOWER PowerShell call",
    };
  }
  // macOS: pmset puts displays to sleep; caffeinate -u simulates user
  // activity to wake them back up.
  return off
    ? {
        cmd: "pmset",
        args: ["displaysleepnow"],
        description: "Turn macOS monitor off (pmset displaysleepnow)",
      }
    : {
        cmd: "caffeinate",
        args: ["-u", "-t", "1"],
        description: "Wake macOS monitor (caffeinate -u -t 1)",
      };
}

export function buildHostMuteSpec(
  platform: PlatformKind,
  mute: boolean,
): CommandSpec {
  if (platform === "linux") {
    return {
      cmd: "pactl",
      args: ["set-sink-mute", "@DEFAULT_SINK@", mute ? "1" : "0"],
      description: mute
        ? "Mute host default audio sink (pactl)"
        : "Unmute host default audio sink (pactl)",
    };
  }
  if (platform === "windows") {
    // Mute/unmute the default render endpoint via the Core Audio COM API.
    // IAudioEndpointVolume vtable index 9 is SetMute; the MMDeviceEnumerator
    // CLSID and IMMDeviceEnumerator IID are the standard Windows ones.
    const iface =
      "using System;using System.Runtime.InteropServices;" +
      "[Guid(\"5CDF2C82-841E-4546-9722-0CF74078229A\")," +
      "InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]" +
      "public interface IAudioEndpointVolume{" +
      "int AddRef();int Release();" +
      "int RegisterControlChangeCallback(IntPtr a,IntPtr b);" +
      "int NotifyFilterChange(IntPtr a);" +
      "int GetVolumeLevel(out float v);" +
      "int SetVolumeLevel(float v);" +
      "int GetVolumeLevelScalar(out float v);" +
      "int SetVolumeLevelScalar(float v);" +
      "int GetMute(out int m);" +
      "int SetMute(int m);}";
    const script =
      `Add-Type -TypeDefinition "${iface.replace(/"/g, '`"')}";` +
      "$enum=[Activator]::CreateInstance([Type]::GetTypeFromCLSID([Guid]\"BCDE0395-E52F-467C-8E3D-C4579291692E\"));" +
      "$dev=$enum.Activate([Guid]\"A95664D2-9614-4F35-A746-DE8DB63617E6\",0,0,0," +
      "[ref]([Type]::GetTypeFromCLSID([Guid]\"5CDF2C82-841E-4546-9722-0CF74078229A\")));" +
      `$dev.SetMute(${mute ? 1 : 0})`;
    return {
      cmd: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
      description: mute
        ? "Mute host system audio (PowerShell Core Audio)"
        : "Unmute host system audio (PowerShell Core Audio)",
    };
  }
  return {
    cmd: "osascript",
    args: ["-e", `set volume output muted ${mute ? "true" : "false"}`],
    description: mute
      ? "Mute host audio (osascript)"
      : "Unmute host audio (osascript)",
  };
}

export function buildPowerActionSpec(
  platform: PlatformKind,
  action: "shutdown" | "restart" | "sleep",
  afterMinutes?: number,
): CommandSpec {
  const valid: Array<"shutdown" | "restart" | "sleep"> = [
    "shutdown",
    "restart",
    "sleep",
  ];
  if (!valid.includes(action)) {
    throw new Error(`Invalid power action: ${String(action)}`);
  }
  const minutes = afterMinutes ?? 0;
  if (!Number.isInteger(minutes) || minutes < 0) {
    throw new Error(`afterMinutes must be a non-negative integer: ${minutes}`);
  }

  if (platform === "linux") {
    // systemd shutdown; `-c` cancels via buildPowerCancelSpec.
    const args =
      minutes > 0
        ? action === "restart"
          ? [`+${minutes}`, "reboot"]
          : [`+${minutes}`]
        : action === "restart"
          ? ["reboot"]
          : action === "sleep"
            ? ["suspend"]
            : ["poweroff"];
    return {
      cmd: "shutdown",
      args,
      description:
        minutes > 0
          ? `Schedule Linux ${action} in ${minutes} minute(s)`
          : `Perform Linux ${action} immediately`,
    };
  }
  if (platform === "windows") {
    const flag =
      action === "restart"
        ? "/r"
        : action === "sleep"
          ? "/hybrid"
          : "/s";
    const args =
      minutes > 0
        ? ["/f", "/t", String(minutes * 60), flag]
        : ["/f", "/s", "/t", "0"];
    return {
      cmd: "shutdown.exe",
      args,
      description:
        minutes > 0
          ? `Schedule Windows ${action} in ${minutes} minute(s)`
          : `Perform Windows ${action} immediately`,
    };
  }
  // macOS
  if (action === "sleep") {
    return {
      cmd: "pmset",
      args: ["sleepnow"],
      description: "Put macOS to sleep immediately (pmset sleepnow)",
    };
  }
  return {
    cmd: "shutdown",
    args: minutes > 0 ? [`-${minutes}`] : ["-h", "now"],
    description:
      minutes > 0
        ? `Schedule macOS ${action} in ${minutes} minute(s)`
        : `Perform macOS ${action} immediately`,
  };
}

export function buildPowerCancelSpec(platform: PlatformKind): CommandSpec {
  if (platform === "linux") {
    return {
      cmd: "shutdown",
      args: ["-c"],
      description: "Cancel scheduled Linux shutdown (shutdown -c)",
    };
  }
  if (platform === "windows") {
    return {
      cmd: "shutdown.exe",
      args: ["/a"],
      description: "Abort scheduled Windows shutdown (shutdown /a)",
    };
  }
  return {
    cmd: "killall",
    args: ["shutdown"],
    description: "Cancel scheduled macOS shutdown (killall shutdown)",
  };
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

export class PlatformOsController {
  readonly platform: PlatformKind;
  readonly dryRun: boolean;
  private readonly runner: CommandRunner | null;
  private readonly allowLive: boolean;
  private readonly onPowerTrigger: (() => void) | null;

  hostMutedBySession = false;
  scheduledPower: ScheduledPower | null = null;

  constructor(opts?: {
    platform?: PlatformKind;
    runner?: CommandRunner;
    dryRun?: boolean;
    /** Fire callback when a scheduled power action's timer elapses. */
    onPowerTrigger?: () => void;
  }) {
    this.platform = opts?.platform ?? detectPlatform();
    this.runner = opts?.runner ?? null;
    this.allowLive = this.runner !== null;
    // dryRun defaults to true unless explicitly disabled AND a runner exists.
    this.dryRun = opts?.dryRun ?? !(this.runner !== null && opts?.dryRun === false);
    this.onPowerTrigger = opts?.onPowerTrigger ?? null;
  }

  /** Lock the workstation screen. */
  async lockScreen(): Promise<CommandRunResult> {
    return this.exec(buildLockScreenSpec(this.platform), "lock screen");
  }

  /** Turn monitor power off (`off=true`) or back on via DPMS. */
  async setMonitorOff(off: boolean): Promise<CommandRunResult> {
    return this.exec(buildMonitorPowerSpec(this.platform, off), "monitor power");
  }

  /**
   * Mute the host audio. When `mute=true` the controller remembers it so
   * restoreHostAudio() can undo exactly this change on session end.
   */
  async setHostMuted(mute: boolean): Promise<CommandRunResult> {
    const result = await this.exec(
      buildHostMuteSpec(this.platform, mute),
      mute ? "mute host audio" : "unmute host audio",
    );
    if (result.ok) {
      this.hostMutedBySession = mute;
    }
    return result;
  }

  /**
   * Restore host audio on session end — mirrors UU's "远程结束后，恢复被控端
   * 声音设置": only unmute if THIS session muted it. Otherwise a safe no-op.
   */
  async restoreHostAudio(): Promise<CommandRunResult> {
    if (!this.hostMutedBySession) {
      return { ok: true, stdout: "not muted by session; nothing to restore" };
    }
    const result = await this.exec(
      buildHostMuteSpec(this.platform, false),
      "restore host audio",
    );
    if (result.ok) {
      this.hostMutedBySession = false;
    }
    return result;
  }

  /**
   * Schedule a power action (shutdown/restart/sleep) after `afterMinutes`.
   * Omitting afterMinutes (or 0) means immediate execution.
   */
  async schedulePower(
    action: "shutdown" | "restart" | "sleep",
    afterMinutes?: number,
  ): Promise<CommandRunResult> {
    // Validate before touching state so a bad action never half-schedules.
    const spec = buildPowerActionSpec(this.platform, action, afterMinutes);
    this.clearScheduledTimer();

    const delayMs = (afterMinutes ?? 0) * 60_000;
    const triggerAtMs = Date.now() + delayMs;
    this.scheduledPower = { action, triggerAtMs };

    const result = await this.exec(spec, `power ${action}`);
    if (result.ok && delayMs > 0) {
      const timer = setTimeout(() => {
        this.scheduledPower = null;
        this.onPowerTrigger?.();
      }, delayMs);
      // Don't hold the event loop open just for a bookkeeping timer.
      timer.unref?.();
      if (this.scheduledPower) this.scheduledPower.timer = timer;
    } else if (!result.ok) {
      this.scheduledPower = null;
    }
    return result;
  }

  /** Cancel a scheduled power action and clear controller state. */
  async cancelScheduledPower(): Promise<CommandRunResult> {
    const had = this.scheduledPower !== null;
    this.clearScheduledTimer();
    this.scheduledPower = null;
    if (!had) {
      return { ok: true, stdout: "no scheduled power action; nothing to cancel" };
    }
    return this.exec(buildPowerCancelSpec(this.platform), "cancel power action");
  }

  getStatus(): PlatformOsStatus {
    return {
      platform: this.platform,
      dryRun: this.dryRun,
      live: this.allowLive && !this.dryRun,
      hostMutedBySession: this.hostMutedBySession,
      scheduledPower: this.scheduledPower
        ? {
            action: this.scheduledPower.action,
            triggerAtMs: this.scheduledPower.triggerAtMs,
          }
        : null,
    };
  }

  private clearScheduledTimer(): void {
    if (this.scheduledPower?.timer) {
      clearTimeout(this.scheduledPower.timer);
    }
  }

  private async exec(
    spec: CommandSpec,
    label: string,
  ): Promise<CommandRunResult> {
    if (this.dryRun || this.runner === null) {
      return {
        ok: true,
        stdout: `dry-run: ${label} -> ${spec.cmd} ${spec.args.join(" ")}`,
      };
    }
    try {
      return this.runner(spec);
    } catch (err) {
      return {
        ok: false,
        stderr: `command failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

/** Best-effort host platform detection (overridable via constructor). */
export function detectPlatform(): PlatformKind {
  switch (process.platform) {
    case "win32":
      return "windows";
    case "darwin":
      return "macos";
    default:
      return "linux";
  }
}