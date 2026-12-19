/**
 * YoYoRemote v16 — Cross-platform Seamless RemoteApp Runner.
 *
 * Executes RemoteApp `app.launch` and `app.action` commands safely:
 *  - Strict catalog allowlist validation: only apps present in the detected
 *    local app catalog may be launched or controlled (no arbitrary command
 *    execution).
 *  - Argv-only execution (`shell: false`, `detached: true`) when
 *    `isOsExecEnabled()` is true:
 *      - Linux:   `gtk-launch` for `.desktop` entries, or direct binary exec
 *      - macOS:   `open -a <target>` (with `--args ...` when args provided)
 *      - Windows: direct executable spawn (or `explorer.exe` for `.lnk` shortcuts)
 *  - Tracks running PIDs per `appId` for `focus` / `minimize` / `maximize` / `close`
 *    and automatically cleans up on child process exit.
 *  - Dry-run mode (`!isOsExecEnabled()`): tracks deterministic simulated PIDs
 *    and window states without spawning real OS processes.
 *  - Injectable spawner, window-action executor, and process killer for
 *    hermetic unit testing on any host OS.
 *
 * Zero external dependencies.
 */

import { spawn, execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import type { AppCatalogEntry } from "@yoyoremote/protocol";
import { isOsExecEnabled, type PlatformKind } from "./platform-os.ts";

export const SUPPORTED_REMOTEAPP_ACTIONS = [
  "focus",
  "minimize",
  "maximize",
  "close",
] as const;

export type RemoteAppAction = (typeof SUPPORTED_REMOTEAPP_ACTIONS)[number];

export type RemoteAppState =
  | "idle"
  | "running"
  | "focused"
  | "minimized"
  | "maximized"
  | "closed"
  | "failed";

export interface RemoteAppLaunchOptions {
  args?: string[];
  cwd?: string;
}

export interface RemoteAppResult {
  ok: boolean;
  appId: string;
  pid: number | null;
  state: RemoteAppState;
  error?: string;
}

export interface TrackedAppProcess {
  appId: string;
  pid: number | null;
  state: RemoteAppState;
  startedAt: number;
  simulated: boolean;
}

export interface RemoteAppSpawnSpec {
  cmd: string;
  args: string[];
  cwd?: string;
  shell: false;
  detached: true;
}

export interface RemoteAppActionCommandSpec {
  cmd: string;
  args: string[];
  shell: false;
}

export interface SpawnedProcessLike {
  pid?: number;
  unref?: () => void;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  kill?: (signal?: NodeJS.Signals | number) => boolean;
}

export type RemoteAppSpawner = (
  cmd: string,
  args: string[],
  options: {
    shell: false;
    detached: true;
    cwd?: string;
    stdio: "ignore";
  },
) => SpawnedProcessLike;

export type RemoteAppWindowExecutor = (
  cmd: string,
  args: string[],
  options: { shell: false; timeout?: number },
) => { ok: boolean; stdout?: string; stderr?: string; error?: string };

export type RemoteAppProcessKiller = (
  pid: number,
  signal?: NodeJS.Signals | number,
) => void;

export interface RemoteAppRunnerOptions {
  /** Returns the current detected local app catalog (strict allowlist). */
  getCatalog: () => AppCatalogEntry[];
  /** Override host platform (defaults to current `process.platform`). */
  platform?: PlatformKind;
  /** Override live OS execution gate (defaults to `() => isOsExecEnabled()`). */
  osExecEnabled?: boolean | (() => boolean);
  /** Injectable process spawner (defaults to `child_process.spawn`). */
  spawnFn?: RemoteAppSpawner;
  /** Injectable window action executor (defaults to `execFileSync` with `shell: false`). */
  execActionFn?: RemoteAppWindowExecutor;
  /** Injectable process killer (defaults to `process.kill`). */
  killFn?: RemoteAppProcessKiller;
  /** Starting PID for simulated dry-run launches (default 50000). */
  simulatedPidStart?: number;
  /** Override `cwd` directory validator in live mode. */
  validateCwd?: (cwd: string) => boolean;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

const MAX_ARGS = 256;

export function detectPlatformKind(
  nodePlatform: NodeJS.Platform = process.platform,
): PlatformKind {
  if (nodePlatform === "win32") return "windows";
  if (nodePlatform === "darwin") return "macos";
  return "linux";
}

export function isRemoteAppAction(value: unknown): value is RemoteAppAction {
  return (
    value === "focus" ||
    value === "minimize" ||
    value === "maximize" ||
    value === "close"
  );
}

function hasNulByte(s: string): boolean {
  return s.includes("\0");
}

function defaultValidateCwd(cwd: string): boolean {
  try {
    return existsSync(cwd) && statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

function defaultSpawn(
  cmd: string,
  args: string[],
  options: { shell: false; detached: true; cwd?: string; stdio: "ignore" },
): SpawnedProcessLike {
  return spawn(cmd, args, options);
}

function defaultExecAction(
  cmd: string,
  args: string[],
  options: { shell: false; timeout?: number },
): { ok: boolean; stdout?: string; stderr?: string; error?: string } {
  try {
    const out = execFileSync(cmd, args, {
      shell: false,
      encoding: "utf8",
      timeout: options.timeout ?? 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      ok: true,
      stdout: typeof out === "string" ? out : String(out ?? ""),
      stderr: "",
    };
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string };
    const stderr =
      typeof e.stderr === "string"
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString("utf8")
          : "";
    return {
      ok: false,
      stderr,
      error: stderr.trim() || e.message || String(err),
    };
  }
}

function defaultKill(pid: number, signal?: NodeJS.Signals | number): void {
  process.kill(pid, signal);
}

/**
 * Pure cross-platform launch command builder. Always produces argv-only specs
 * with `shell: false` and `detached: true` — never invokes a shell interpreter.
 */
export function buildRemoteAppLaunchSpec(
  platform: PlatformKind,
  entry: AppCatalogEntry,
  opts: RemoteAppLaunchOptions = {},
): RemoteAppSpawnSpec {
  const extraArgs = opts.args ? [...opts.args] : [];
  const cwd = opts.cwd;

  if (platform === "macos") {
    const target = entry.path || entry.name || entry.appId;
    const args =
      extraArgs.length > 0
        ? ["-a", target, "--args", ...extraArgs]
        : ["-a", target];
    return {
      cmd: "open",
      args,
      ...(cwd ? { cwd } : {}),
      shell: false,
      detached: true,
    };
  }

  if (platform === "windows") {
    if (entry.path && entry.path.toLowerCase().endsWith(".lnk")) {
      return {
        cmd: "explorer.exe",
        args: [entry.path],
        ...(cwd ? { cwd } : {}),
        shell: false,
        detached: true,
      };
    }
    return {
      cmd: entry.path || entry.appId,
      args: extraArgs,
      ...(cwd ? { cwd } : {}),
      shell: false,
      detached: true,
    };
  }

  // Linux: `.desktop` entries use `gtk-launch`, direct binaries spawn by path.
  if (entry.path && entry.path.endsWith(".desktop")) {
    return {
      cmd: "gtk-launch",
      args: [entry.appId, ...extraArgs],
      ...(cwd ? { cwd } : {}),
      shell: false,
      detached: true,
    };
  }

  return {
    cmd: entry.path || entry.appId,
    args: extraArgs,
    ...(cwd ? { cwd } : {}),
    shell: false,
    detached: true,
  };
}

/**
 * Pure cross-platform window control command builder for `focus`, `minimize`,
 * and `maximize`. All commands execute with `shell: false`.
 */
export function buildRemoteAppActionSpec(
  platform: PlatformKind,
  action: Exclude<RemoteAppAction, "close">,
  entry: AppCatalogEntry,
  pid: number | null,
): RemoteAppActionCommandSpec {
  const safePid = pid !== null && Number.isInteger(pid) && pid > 0 ? pid : null;

  if (platform === "macos") {
    const appName = entry.name || entry.appId;
    if (action === "minimize") {
      return {
        cmd: "osascript",
        args: [
          "-e",
          "on run argv",
          "-e",
          'tell application "System Events" to set visible of process (item 1 of argv) to false',
          "-e",
          "end run",
          "--",
          appName,
        ],
        shell: false,
      };
    }
    return {
      cmd: "osascript",
      args: [
        "-e",
        "on run argv",
        "-e",
        "tell application (item 1 of argv) to activate",
        "-e",
        "end run",
        "--",
        appName,
      ],
      shell: false,
    };
  }

  if (platform === "windows") {
    const swCode = action === "minimize" ? 6 : action === "maximize" ? 3 : 9;
    const pidExpr = safePid !== null ? String(safePid) : "0";
    const foregroundStep =
      action === "focus" ? "[W]::SetForegroundWindow($h) | Out-Null;" : "";
    const script =
      'Add-Type -TypeDefinition "using System;using System.Runtime.InteropServices;public class W{[DllImport(\\"user32.dll\\")]public static extern bool ShowWindowAsync(IntPtr h,int c);[DllImport(\\"user32.dll\\")]public static extern bool SetForegroundWindow(IntPtr h);}";' +
      `$p=Get-Process -Id ${pidExpr} -ErrorAction SilentlyContinue;` +
      `if($p -and $p.MainWindowHandle -ne [IntPtr]::Zero){$h=$p.MainWindowHandle;[W]::ShowWindowAsync($h,${swCode}) | Out-Null;${foregroundStep}}`;
    return {
      cmd: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
      shell: false,
    };
  }

  // Linux (X11 xdotool)
  const pidArgs =
    safePid !== null
      ? ["search", "--pid", String(safePid)]
      : ["search", "--name", entry.name || entry.appId];
  if (action === "minimize") {
    return {
      cmd: "xdotool",
      args: [...pidArgs, "windowminimize"],
      shell: false,
    };
  }
  if (action === "maximize") {
    return {
      cmd: "xdotool",
      args: [...pidArgs, "windowsize", "100%", "100%"],
      shell: false,
    };
  }
  return {
    cmd: "xdotool",
    args: [...pidArgs, "windowactivate"],
    shell: false,
  };
}

export class RemoteAppRunner {
  private readonly getCatalog: () => AppCatalogEntry[];
  private readonly platform: PlatformKind;
  private readonly osExecGate: () => boolean;
  private readonly spawnFn: RemoteAppSpawner;
  private readonly execActionFn: RemoteAppWindowExecutor;
  private readonly killFn: RemoteAppProcessKiller;
  private readonly validateCwdFn: (cwd: string) => boolean;
  private readonly now: () => number;
  private nextSimulatedPid: number;
  private readonly running = new Map<string, TrackedAppProcess>();

  constructor(options: RemoteAppRunnerOptions) {
    this.getCatalog = options.getCatalog;
    this.platform = options.platform ?? detectPlatformKind();
    this.osExecGate =
      typeof options.osExecEnabled === "function"
        ? options.osExecEnabled
        : typeof options.osExecEnabled === "boolean"
          ? () => options.osExecEnabled as boolean
          : () => isOsExecEnabled();
    this.spawnFn = options.spawnFn ?? defaultSpawn;
    this.execActionFn = options.execActionFn ?? defaultExecAction;
    this.killFn = options.killFn ?? defaultKill;
    this.validateCwdFn = options.validateCwd ?? defaultValidateCwd;
    this.now = options.now ?? (() => Date.now());
    this.nextSimulatedPid = options.simulatedPidStart ?? 50_000;
  }

  private findCatalogEntry(appId: string): AppCatalogEntry | null {
    if (typeof appId !== "string" || appId.length === 0 || hasNulByte(appId)) {
      return null;
    }
    const catalog = this.getCatalog();
    for (const entry of catalog) {
      if (entry.appId === appId) return entry;
    }
    return null;
  }

  launch(appId: string, opts: RemoteAppLaunchOptions = {}): RemoteAppResult {
    const safeAppId = typeof appId === "string" ? appId : "";
    const entry = this.findCatalogEntry(safeAppId);
    if (!entry) {
      return {
        ok: false,
        appId: safeAppId,
        pid: null,
        state: "failed",
        error: `app "${safeAppId}" is not in the local app catalog`,
      };
    }

    let validatedArgs: string[] = [];
    if (opts.args !== undefined) {
      if (
        !Array.isArray(opts.args) ||
        opts.args.length > MAX_ARGS ||
        !opts.args.every((a) => typeof a === "string" && !hasNulByte(a))
      ) {
        return {
          ok: false,
          appId: entry.appId,
          pid: null,
          state: "failed",
          error: "invalid launch arguments",
        };
      }
      validatedArgs = [...opts.args];
    }

    let validatedCwd: string | undefined;
    if (opts.cwd !== undefined) {
      if (typeof opts.cwd !== "string" || opts.cwd.length === 0 || hasNulByte(opts.cwd)) {
        return {
          ok: false,
          appId: entry.appId,
          pid: null,
          state: "failed",
          error: "invalid cwd",
        };
      }
      validatedCwd = opts.cwd;
    }

    const live = this.osExecGate();
    if (!live) {
      const existing = this.running.get(entry.appId);
      const pid =
        existing && existing.pid !== null
          ? existing.pid
          : this.nextSimulatedPid++;
      const tracked: TrackedAppProcess = {
        appId: entry.appId,
        pid,
        state: "running",
        startedAt: this.now(),
        simulated: true,
      };
      this.running.set(entry.appId, tracked);
      return {
        ok: true,
        appId: entry.appId,
        pid,
        state: "running",
      };
    }

    if (validatedCwd && !this.validateCwdFn(validatedCwd)) {
      return {
        ok: false,
        appId: entry.appId,
        pid: null,
        state: "failed",
        error: `cwd does not exist or is not a directory: ${validatedCwd}`,
      };
    }

    const spec = buildRemoteAppLaunchSpec(this.platform, entry, {
      args: validatedArgs,
      cwd: validatedCwd,
    });

    try {
      const child = this.spawnFn(spec.cmd, spec.args, {
        shell: false,
        detached: true,
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        stdio: "ignore",
      });
      child.unref?.();

      const pid =
        typeof child.pid === "number" && Number.isInteger(child.pid) && child.pid > 0
          ? child.pid
          : null;

      const tracked: TrackedAppProcess = {
        appId: entry.appId,
        pid,
        state: "running",
        startedAt: this.now(),
        simulated: false,
      };
      this.running.set(entry.appId, tracked);

      const cleanup = () => {
        const cur = this.running.get(entry.appId);
        if (cur && cur.pid === pid && cur.startedAt === tracked.startedAt) {
          this.running.delete(entry.appId);
        }
      };
      const attach = child.once ?? child.on;
      if (attach) {
        attach.call(child, "exit", cleanup);
        attach.call(child, "error", cleanup);
      }

      return {
        ok: true,
        appId: entry.appId,
        pid,
        state: "running",
      };
    } catch (err) {
      return {
        ok: false,
        appId: entry.appId,
        pid: null,
        state: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  action(appId: string, action: string): RemoteAppResult {
    const safeAppId = typeof appId === "string" ? appId : "";
    const entry = this.findCatalogEntry(safeAppId);
    if (!entry) {
      return {
        ok: false,
        appId: safeAppId,
        pid: null,
        state: "failed",
        error: `app "${safeAppId}" is not in the local app catalog`,
      };
    }

    const tracked = this.running.get(entry.appId);
    if (!isRemoteAppAction(action)) {
      return {
        ok: false,
        appId: entry.appId,
        pid: tracked?.pid ?? null,
        state: tracked?.state ?? "idle",
        error: `unsupported action: ${String(action)}`,
      };
    }

    if (!tracked) {
      return {
        ok: false,
        appId: entry.appId,
        pid: null,
        state: "idle",
        error: `app "${entry.appId}" is not running`,
      };
    }

    const live = this.osExecGate();

    if (action === "close") {
      if (live && !tracked.simulated && tracked.pid !== null) {
        try {
          this.killFn(tracked.pid, "SIGTERM");
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code !== "ESRCH") {
            return {
              ok: false,
              appId: entry.appId,
              pid: tracked.pid,
              state: tracked.state,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
      }
      this.running.delete(entry.appId);
      return {
        ok: true,
        appId: entry.appId,
        pid: tracked.pid,
        state: "closed",
      };
    }

    const nextState: RemoteAppState =
      action === "focus"
        ? "focused"
        : action === "minimize"
          ? "minimized"
          : "maximized";

    if (live && !tracked.simulated) {
      const spec = buildRemoteAppActionSpec(
        this.platform,
        action,
        entry,
        tracked.pid,
      );
      const res = this.execActionFn(spec.cmd, spec.args, {
        shell: false,
        timeout: 5_000,
      });
      if (!res.ok) {
        return {
          ok: false,
          appId: entry.appId,
          pid: tracked.pid,
          state: tracked.state,
          error: res.error || res.stderr || `window action "${action}" failed`,
        };
      }
    }

    tracked.state = nextState;
    return {
      ok: true,
      appId: entry.appId,
      pid: tracked.pid,
      state: nextState,
    };
  }

  isRunning(appId: string): boolean {
    return this.running.has(appId);
  }

  getRunningState(appId: string): TrackedAppProcess | null {
    const t = this.running.get(appId);
    return t ? { ...t } : null;
  }

  listRunning(): TrackedAppProcess[] {
    return [...this.running.values()].map((t) => ({ ...t }));
  }

  applyRunningFlags(apps: AppCatalogEntry[]): AppCatalogEntry[] {
    return apps.map((a) => ({
      ...a,
      running: this.running.has(a.appId),
    }));
  }

  closeAll(): void {
    const live = this.osExecGate();
    for (const tracked of this.running.values()) {
      if (live && !tracked.simulated && tracked.pid !== null) {
        try {
          this.killFn(tracked.pid, "SIGTERM");
        } catch {
          /* best-effort shutdown cleanup */
        }
      }
    }
    this.running.clear();
  }
}
