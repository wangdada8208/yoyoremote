/**
 * YoYoRemote v9 — cross-platform OS auto-start manager.
 *
 * Clean-room implementation of the login-item / boot-persistence lifecycle
 * described in `.re/evidence/v9/04-native-tray-installer.md` (§4.2):
 *
 *  - Linux:   XDG autostart entry `~/.config/autostart/yoyoremote.desktop`
 *             plus a `systemd --user` unit (`yoyoremote.service`) enabled
 *             via `systemctl --user enable`.
 *  - macOS:   LaunchAgent plist `~/Library/LaunchAgents/com.yoyoremote.agent.plist`
 *             loaded with `launchctl bootstrap gui/<uid>/…`.
 *  - Windows: per-user Run key `HKCU\…\CurrentVersion\Run` written with
 *             `reg.exe` (`"<tray>" --auto-run`, mirroring the shape — not the
 *             binary — of UU's launcher auto-run entry).
 *
 * Design (mirrors `packages/agent/src/platform-os.ts` discipline):
 *  - Pure plan builders (`build*`, `planEnable`/`planDisable`) produce a
 *    declarative {@link AutoStartPlan} that is 100% testable on any host by
 *    overriding `platform` + `homeDir` — no OS calls needed to inspect a plan.
 *  - Execution goes through an injectable {@link CommandExecutor}; file
 *    actions use `node:fs` synchronously under the (possibly temporary)
 *    home/config dirs supplied in options.
 *  - `dryRun: true` (the unit-test / CI default when explicitly requested)
 *    returns the plan and reports every step as ok without touching the
 *    filesystem or spawning anything.
 *
 * Zero external dependencies.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AutoStartPlatform = "linux" | "macos" | "windows";

/** Node `process.platform` spellings accepted (and normalised) by this module. */
export type AutoStartPlatformInput = AutoStartPlatform | "darwin" | "win32";

export interface AutoStartCommandSpec {
  cmd: string;
  args: string[];
  description?: string;
}

export interface AutoStartCommandResult {
  ok: boolean;
  stdout?: string;
  stderr?: string;
}

/** Injectable command runner (argv-array form, never a shell string). */
export type CommandExecutor = (spec: AutoStartCommandSpec) => AutoStartCommandResult;

export type AutoStartAction =
  | { kind: "write_file"; path: string; content: string; description: string }
  | { kind: "delete_file"; path: string; description: string }
  | { kind: "exec"; cmd: string; args: string[]; description: string };

export interface AutoStartPlan {
  platform: AutoStartPlatform;
  dryRun: boolean;
  actions: AutoStartAction[];
}

export interface AutoStartStepResult {
  description: string;
  ok: boolean;
  /** True when the step was planned but not executed (dry-run). */
  plannedOnly: boolean;
  detail?: string;
}

export interface AutoStartResult {
  platform: AutoStartPlatform;
  action: "enable" | "disable";
  dryRun: boolean;
  ok: boolean;
  steps: AutoStartStepResult[];
  plan: AutoStartPlan;
}

export interface AutoStartStatus {
  platform: AutoStartPlatform;
  enabled: boolean;
  mechanism: "xdg-autostart+systemd-user" | "launchagent" | "windows-run-key";
  /** Filesystem path (linux/macos) or `HKCU\… [<value>]` location (windows). */
  location: string;
  detail: string;
}

export interface AutoStartManagerOptions {
  /** Defaults to the host platform (`process.platform`). */
  platform?: AutoStartPlatformInput | string;
  /**
   * Home directory override. When supplied, the Linux config dir resolves
   * to `<homeDir>/.config` (ignoring a host `XDG_CONFIG_HOME`) so tests are
   * hermetic in a temp dir.
   */
  homeDir?: string;
  /** Explicit config dir (Linux). Overrides `XDG_CONFIG_HOME` and homeDir. */
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Path to the tray/agent executable launched at login. */
  execPath?: string;
  /** Alias for `execPath`. */
  trayPath?: string;
  /** Extra argv appended after `--auto-run` (e.g. `--server ws://…`). */
  execArgs?: string[];
  appName?: string;
  /** macOS LaunchAgent label. Default `com.yoyoremote.agent`. */
  macosLabel?: string;
  /** GUI uid for `launchctl bootstrap gui/<uid>/…`. Default: `getuid()` or 501. */
  guiUid?: number;
  /** Windows Run-key value name. Default `YoYoRemote`. */
  windowsRunValueName?: string;
  /** Windows Run-key path. Default the per-user `…\CurrentVersion\Run`. */
  windowsRunKey?: string;
  /** Injectable executor. Default: `spawnSync` argv-array runner. */
  executor?: CommandExecutor;
  /** When true, plans are returned and nothing is executed. Default false. */
  dryRun?: boolean;
}

// ---------------------------------------------------------------------------
// Constants (YoYoRemote-owned names — clean-room, see evidence §4.3)
// ---------------------------------------------------------------------------

export const AUTOSTART_LINUX_DESKTOP_FILE = "yoyoremote.desktop";
export const AUTOSTART_SYSTEMD_UNIT = "yoyoremote.service";
export const AUTOSTART_MACOS_LABEL = "com.yoyoremote.agent";
export const AUTOSTART_MACOS_PLIST_FILE = "com.yoyoremote.agent.plist";
export const AUTOSTART_MACOS_LOG_DIR = "YoYoRemote";
export const AUTOSTART_WINDOWS_RUN_VALUE = "YoYoRemote";
export const AUTOSTART_WINDOWS_RUN_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const AUTOSTART_AUTO_RUN_ARG = "--auto-run";

const DEFAULT_APP_NAME = "YoYoRemote";
const DEFAULT_EXEC_LINUX = "/usr/local/bin/yoyoremote-tray";
const DEFAULT_EXEC_MACOS = "/usr/local/bin/yoyoremote-tray";
const DEFAULT_EXEC_WINDOWS = "C:\\Program Files\\YoYoRemote\\yoyo-tray.exe";

// ---------------------------------------------------------------------------
// Platform / path resolution (pure)
// ---------------------------------------------------------------------------

export function normalizeAutoStartPlatform(
  platform: string | undefined,
): AutoStartPlatform {
  const p = (platform ?? process.platform).trim().toLowerCase();
  if (p === "linux") return "linux";
  if (p === "darwin" || p === "macos") return "macos";
  if (p === "win32" || p === "windows") return "windows";
  throw new Error(`unsupported platform for auto-start: ${platform ?? process.platform}`);
}

export interface ResolvedEntryPaths {
  platform: AutoStartPlatform;
  homeDir: string;
  configDir: string;
  desktopPath?: string;
  systemdUnitPath?: string;
  launchAgentPath?: string;
  logDir?: string;
}

/**
 * Resolve every autostart location for a platform without touching the OS.
 * `homeDir` (explicit) wins over `XDG_CONFIG_HOME` for the Linux config dir
 * so temp-dir tests never leak into the developer's real `~/.config`.
 */
export function resolveAutoStartPaths(opts: {
  platform: AutoStartPlatform;
  homeDir?: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  macosLabel?: string;
}): ResolvedEntryPaths {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const configDir =
    opts.configDir ??
    (opts.homeDir
      ? path.join(homeDir, ".config")
      : env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0
        ? env.XDG_CONFIG_HOME
        : path.join(homeDir, ".config"));

  if (opts.platform === "linux") {
    return {
      platform: "linux",
      homeDir,
      configDir,
      desktopPath: path.join(configDir, "autostart", AUTOSTART_LINUX_DESKTOP_FILE),
      systemdUnitPath: path.join(configDir, "systemd", "user", AUTOSTART_SYSTEMD_UNIT),
    };
  }
  if (opts.platform === "macos") {
    const label = opts.macosLabel ?? AUTOSTART_MACOS_LABEL;
    return {
      platform: "macos",
      homeDir,
      configDir,
      launchAgentPath: path.join(homeDir, "Library", "LaunchAgents", `${label}.plist`),
      logDir: path.join(homeDir, "Library", "Logs", AUTOSTART_MACOS_LOG_DIR),
    };
  }
  return { platform: "windows", homeDir, configDir };
}

function defaultExecPath(platform: AutoStartPlatform): string {
  if (platform === "windows") return DEFAULT_EXEC_WINDOWS;
  if (platform === "macos") return DEFAULT_EXEC_MACOS;
  return DEFAULT_EXEC_LINUX;
}

// ---------------------------------------------------------------------------
// Pure content builders
// ---------------------------------------------------------------------------

/** Quote one Exec argv token per the freedesktop Desktop Entry spec. */
export function quoteDesktopExecArg(arg: string): string {
  if (/^[A-Za-z0-9_\-./:=+@%]+$/.test(arg)) return arg;
  return `"${arg.replace(/["$`\\]/g, (ch) => `\\${ch}`)}"`;
}

export function escapeXmlText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export interface EntryContentOptions {
  execPath: string;
  execArgs?: string[];
  appName?: string;
}

/** XDG `.desktop` autostart entry (Linux). */
export function buildLinuxDesktopEntry(opts: EntryContentOptions): string {
  const name = opts.appName ?? DEFAULT_APP_NAME;
  const exec = [opts.execPath, AUTOSTART_AUTO_RUN_ARG, ...(opts.execArgs ?? [])]
    .map(quoteDesktopEntryToken)
    .join(" ");
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    `Name=${name}`,
    "GenericName=Remote Desktop Host",
    `Comment=${name} remote desktop host (auto-start)`,
    `Exec=${exec}`,
    "Icon=yoyoremote",
    "Terminal=false",
    "Categories=Network;RemoteAccess;",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

// Tokens must be quoted as whole tokens, not char-by-char.
function quoteDesktopEntryToken(token: string): string {
  return quoteDesktopExecArg(token);
}

/** systemd user unit (Linux). ExecStart quoting follows systemd rules. */
export function buildSystemdUnit(opts: EntryContentOptions): string {
  const name = opts.appName ?? DEFAULT_APP_NAME;
  const exec = systemdQuote([opts.execPath, AUTOSTART_AUTO_RUN_ARG, ...(opts.execArgs ?? [])]);
  return [
    "[Unit]",
    `Description=${name} remote desktop host`,
    "After=graphical-session.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${exec}`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function systemdQuote(argv: string[]): string {
  return argv
    .map((tok) => (/^[A-Za-z0-9_\-./:=+@%]+$/.test(tok) ? tok : `"${tok.replace(/["\\]/g, (c) => `\\${c}`)}"`))
    .join(" ");
}

export interface MacLaunchAgentOptions extends EntryContentOptions {
  label?: string;
  logDir: string;
  throttleIntervalSec?: number;
}

/** launchd LaunchAgent plist (macOS). */
export function buildMacLaunchAgentPlist(opts: MacLaunchAgentOptions): string {
  const label = opts.label ?? AUTOSTART_MACOS_LABEL;
  const args = [opts.execPath, AUTOSTART_AUTO_RUN_ARG, ...(opts.execArgs ?? [])];
  const outPath = `${opts.logDir.replace(/\/+$/, "")}/agent.out.log`;
  const errPath = `${opts.logDir.replace(/\/+$/, "")}/agent.err.log`;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>Label</key>",
    `\t<string>${escapeXmlText(label)}</string>`,
    "\t<key>ProgramArguments</key>",
    "\t<array>",
    ...args.map((a) => `\t\t<string>${escapeXmlText(a)}</string>`),
    "\t</array>",
    "\t<key>RunAtLoad</key>",
    "\t<true/>",
    "\t<key>KeepAlive</key>",
    "\t<dict>",
    "\t\t<key>SuccessfulExit</key>",
    "\t\t<false/>",
    "\t</dict>",
    "\t<key>ThrottleInterval</key>",
    `\t<integer>${opts.throttleIntervalSec ?? 5}</integer>`,
    "\t<key>StandardOutPath</key>",
    `\t<string>${escapeXmlText(outPath)}</string>`,
    "\t<key>StandardErrorPath</key>",
    `\t<string>${escapeXmlText(errPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

/** The command-line value stored in the Windows Run key. */
export function buildWindowsRunValue(execPath: string, execArgs: string[] = []): string {
  const tokens = [`"${execPath}"`, AUTOSTART_AUTO_RUN_ARG, ...execArgs];
  return tokens.join(" ");
}

export function buildWindowsRunAddCommand(opts: {
  execPath: string;
  execArgs?: string[];
  valueName?: string;
  runKey?: string;
}): AutoStartCommandSpec {
  return {
    cmd: "reg.exe",
    args: [
      "add",
      opts.runKey ?? AUTOSTART_WINDOWS_RUN_KEY,
      "/v",
      opts.valueName ?? AUTOSTART_WINDOWS_RUN_VALUE,
      "/t",
      "REG_SZ",
      "/d",
      buildWindowsRunValue(opts.execPath, opts.execArgs ?? []),
      "/f",
    ],
    description: "Add YoYoRemote to the per-user Windows Run key (auto-start at logon)",
  };
}

export function buildWindowsRunDeleteCommand(opts: {
  valueName?: string;
  runKey?: string;
}): AutoStartCommandSpec {
  return {
    cmd: "reg.exe",
    args: [
      "delete",
      opts.runKey ?? AUTOSTART_WINDOWS_RUN_KEY,
      "/v",
      opts.valueName ?? AUTOSTART_WINDOWS_RUN_VALUE,
      "/f",
    ],
    description: "Remove YoYoRemote from the per-user Windows Run key",
  };
}

export function buildWindowsRunQueryCommand(opts: {
  valueName?: string;
  runKey?: string;
}): AutoStartCommandSpec {
  return {
    cmd: "reg.exe",
    args: [
      "query",
      opts.runKey ?? AUTOSTART_WINDOWS_RUN_KEY,
      "/v",
      opts.valueName ?? AUTOSTART_WINDOWS_RUN_VALUE,
    ],
    description: "Query the per-user Windows Run key for the YoYoRemote entry",
  };
}

// ---------------------------------------------------------------------------
// Default executor
// ---------------------------------------------------------------------------

export const defaultAutoStartExecutor: CommandExecutor = (spec) => {
  const r = spawnSync(spec.cmd, spec.args, {
    encoding: "utf8",
    timeout: 10_000,
    shell: false,
    windowsHide: true,
  });
  if (r.error) return { ok: false, stderr: String(r.error.message ?? r.error) };
  return {
    ok: r.status === 0,
    stdout: r.stdout ?? undefined,
    stderr: r.stderr ?? undefined,
  };
};

// ---------------------------------------------------------------------------
// AutoStartManager
// ---------------------------------------------------------------------------

export class AutoStartManager {
  readonly platform: AutoStartPlatform;
  readonly dryRun: boolean;
  readonly paths: ResolvedEntryPaths;
  readonly execPath: string;
  readonly execArgs: string[];
  readonly appName: string;
  readonly macosLabel: string;
  readonly guiUid: number;
  readonly windowsRunValueName: string;
  readonly windowsRunKey: string;
  private readonly executor: CommandExecutor;

  constructor(opts: AutoStartManagerOptions = {}) {
    this.platform = normalizeAutoStartPlatform(opts.platform);
    this.dryRun = opts.dryRun ?? false;
    this.paths = resolveAutoStartPaths({
      platform: this.platform,
      homeDir: opts.homeDir,
      configDir: opts.configDir,
      env: opts.env,
      macosLabel: opts.macosLabel,
    });
    this.execPath =
      opts.execPath ?? opts.trayPath ?? defaultExecPath(this.platform);
    this.execArgs = opts.execArgs ?? [];
    this.appName = opts.appName ?? DEFAULT_APP_NAME;
    this.macosLabel = opts.macosLabel ?? AUTOSTART_MACOS_LABEL;
    this.guiUid =
      opts.guiUid ??
      (typeof process.getuid === "function" ? process.getuid() : 501);
    this.windowsRunValueName = opts.windowsRunValueName ?? AUTOSTART_WINDOWS_RUN_VALUE;
    this.windowsRunKey = opts.windowsRunKey ?? AUTOSTART_WINDOWS_RUN_KEY;
    this.executor = opts.executor ?? defaultAutoStartExecutor;
  }

  private entryOpts(): EntryContentOptions {
    return { execPath: this.execPath, execArgs: this.execArgs, appName: this.appName };
  }

  /** Pure enable plan for this platform (no side effects). */
  planEnable(): AutoStartPlan {
    const dryRun = this.dryRun;
    if (this.platform === "linux") {
      const desktopPath = this.paths.desktopPath!;
      const unitPath = this.paths.systemdUnitPath!;
      return {
        platform: this.platform,
        dryRun,
        actions: [
          {
            kind: "write_file",
            path: desktopPath,
            content: buildLinuxDesktopEntry(this.entryOpts()),
            description: `Write XDG autostart entry ${desktopPath}`,
          },
          {
            kind: "write_file",
            path: unitPath,
            content: buildSystemdUnit(this.entryOpts()),
            description: `Write systemd user unit ${unitPath}`,
          },
          {
            kind: "exec",
            cmd: "systemctl",
            args: ["--user", "daemon-reload"],
            description: "Reload systemd user units",
          },
          {
            kind: "exec",
            cmd: "systemctl",
            args: ["--user", "enable", AUTOSTART_SYSTEMD_UNIT],
            description: `Enable ${AUTOSTART_SYSTEMD_UNIT} at login (systemd --user)`,
          },
        ],
      };
    }
    if (this.platform === "macos") {
      const plistPath = this.paths.launchAgentPath!;
      return {
        platform: this.platform,
        dryRun,
        actions: [
          {
            kind: "write_file",
            path: plistPath,
            content: buildMacLaunchAgentPlist({
              ...this.entryOpts(),
              label: this.macosLabel,
              logDir: this.paths.logDir!,
            }),
            description: `Write LaunchAgent plist ${plistPath}`,
          },
          {
            kind: "exec",
            cmd: "launchctl",
            args: ["bootstrap", `gui/${this.guiUid}`, plistPath],
            description: `Load LaunchAgent ${this.macosLabel} (launchctl bootstrap gui/${this.guiUid})`,
          },
        ],
      };
    }
    const spec = buildWindowsRunAddCommand({
      execPath: this.execPath,
      execArgs: this.execArgs,
      valueName: this.windowsRunValueName,
      runKey: this.windowsRunKey,
    });
    return {
      platform: this.platform,
      dryRun,
      actions: [
        {
          kind: "exec",
          cmd: spec.cmd,
          args: spec.args,
          description: spec.description ?? "Add Windows Run entry",
        },
      ],
    };
  }

  /** Pure disable plan for this platform (no side effects). */
  planDisable(): AutoStartPlan {
    const dryRun = this.dryRun;
    if (this.platform === "linux") {
      const desktopPath = this.paths.desktopPath!;
      const unitPath = this.paths.systemdUnitPath!;
      return {
        platform: this.platform,
        dryRun,
        actions: [
          {
            kind: "exec",
            cmd: "systemctl",
            args: ["--user", "disable", AUTOSTART_SYSTEMD_UNIT],
            description: `Disable ${AUTOSTART_SYSTEMD_UNIT} (systemd --user)`,
          },
          {
            kind: "delete_file",
            path: unitPath,
            description: `Remove systemd user unit ${unitPath}`,
          },
          {
            kind: "delete_file",
            path: desktopPath,
            description: `Remove XDG autostart entry ${desktopPath}`,
          },
          {
            kind: "exec",
            cmd: "systemctl",
            args: ["--user", "daemon-reload"],
            description: "Reload systemd user units",
          },
        ],
      };
    }
    if (this.platform === "macos") {
      const plistPath = this.paths.launchAgentPath!;
      return {
        platform: this.platform,
        dryRun,
        actions: [
          {
            kind: "exec",
            cmd: "launchctl",
            args: ["bootout", `gui/${this.guiUid}/${this.macosLabel}`],
            description: `Unload LaunchAgent ${this.macosLabel} (launchctl bootout)`,
          },
          {
            kind: "delete_file",
            path: plistPath,
            description: `Remove LaunchAgent plist ${plistPath}`,
          },
        ],
      };
    }
    const spec = buildWindowsRunDeleteCommand({
      valueName: this.windowsRunValueName,
      runKey: this.windowsRunKey,
    });
    return {
      platform: this.platform,
      dryRun,
      actions: [
        {
          kind: "exec",
          cmd: spec.cmd,
          args: spec.args,
          description: spec.description ?? "Remove Windows Run entry",
        },
      ],
    };
  }

  /** Current auto-start state. Linux/macOS probe the filesystem; Windows queries `reg.exe` via the executor. */
  status(): AutoStartStatus {
    if (this.platform === "linux") {
      const desktopPath = this.paths.desktopPath!;
      const unitPath = this.paths.systemdUnitPath!;
      const desktopExists = fs.existsSync(desktopPath);
      const unitExists = fs.existsSync(unitPath);
      return {
        platform: this.platform,
        enabled: desktopExists,
        mechanism: "xdg-autostart+systemd-user",
        location: desktopPath,
        detail: `xdg-autostart ${desktopExists ? "present" : "absent"} (${desktopPath}); systemd user unit ${unitExists ? "present" : "absent"} (${unitPath})`,
      };
    }
    if (this.platform === "macos") {
      const plistPath = this.paths.launchAgentPath!;
      const exists = fs.existsSync(plistPath);
      return {
        platform: this.platform,
        enabled: exists,
        mechanism: "launchagent",
        location: plistPath,
        detail: `LaunchAgent ${this.macosLabel} plist ${exists ? "present" : "absent"} (${plistPath})`,
      };
    }
    const location = `${this.windowsRunKey} [${this.windowsRunValueName}]`;
    if (this.dryRun) {
      return {
        platform: this.platform,
        enabled: false,
        mechanism: "windows-run-key",
        location,
        detail: "dry-run: registry not queried",
      };
    }
    const spec = buildWindowsRunQueryCommand({
      valueName: this.windowsRunValueName,
      runKey: this.windowsRunKey,
    });
    let res: AutoStartCommandResult;
    try {
      res = this.executor(spec);
    } catch (e) {
      return {
        platform: this.platform,
        enabled: false,
        mechanism: "windows-run-key",
        location,
        detail: `reg.exe query failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const stdout = res.stdout ?? "";
    const enabled = res.ok && stdout.includes(this.windowsRunValueName);
    return {
      platform: this.platform,
      enabled,
      mechanism: "windows-run-key",
      location,
      detail: enabled
        ? `Run entry ${this.windowsRunValueName} present`
        : `Run entry ${this.windowsRunValueName} absent or reg.exe query failed`,
    };
  }

  /** Apply the enable plan (honouring `dryRun`). */
  enable(): AutoStartResult {
    return this.apply(this.planEnable(), "enable");
  }

  /** Apply the disable plan (honouring `dryRun`). */
  disable(): AutoStartResult {
    return this.apply(this.planDisable(), "disable");
  }

  private apply(plan: AutoStartPlan, action: "enable" | "disable"): AutoStartResult {
    const steps: AutoStartStepResult[] = [];
    for (const a of plan.actions) {
      if (plan.dryRun) {
        steps.push({ description: a.description, ok: true, plannedOnly: true });
        continue;
      }
      try {
        if (a.kind === "write_file") {
          fs.mkdirSync(path.dirname(a.path), { recursive: true });
          fs.writeFileSync(a.path, a.content, "utf8");
          steps.push({ description: a.description, ok: true, plannedOnly: false });
        } else if (a.kind === "delete_file") {
          fs.rmSync(a.path, { force: true });
          steps.push({ description: a.description, ok: true, plannedOnly: false });
        } else {
          const r = this.executor({ cmd: a.cmd, args: a.args, description: a.description });
          steps.push({
            description: a.description,
            ok: r.ok,
            plannedOnly: false,
            detail: r.ok ? undefined : (r.stderr ?? r.stdout ?? "command failed"),
          });
        }
      } catch (e) {
        steps.push({
          description: a.description,
          ok: false,
          plannedOnly: false,
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return {
      platform: this.platform,
      action,
      dryRun: plan.dryRun,
      ok: steps.every((s) => s.ok),
      steps,
      plan,
    };
  }

  /** The exact command an installer would run to register auto-start (diagnostics). */
  describeEnableCommand(): AutoStartCommandSpec | null {
    if (this.platform === "windows") {
      return buildWindowsRunAddCommand({
        execPath: this.execPath,
        execArgs: this.execArgs,
        valueName: this.windowsRunValueName,
        runKey: this.windowsRunKey,
      });
    }
    if (this.platform === "linux") {
      return {
        cmd: "systemctl",
        args: ["--user", "enable", AUTOSTART_SYSTEMD_UNIT],
        description: "Enable the YoYoRemote systemd user unit at login",
      };
    }
    return {
      cmd: "launchctl",
      args: ["bootstrap", `gui/${this.guiUid}`, this.paths.launchAgentPath!],
      description: "Load the YoYoRemote LaunchAgent",
    };
  }
}

export function createAutoStartManager(
  opts: AutoStartManagerOptions = {},
): AutoStartManager {
  return new AutoStartManager(opts);
}
