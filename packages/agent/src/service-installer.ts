/**
 * YoYoRemote — Cross-platform OS service installer for `yoyo-hostd`.
 *
 * Generates and manages unattended host supervisor service definitions for:
 *   - Linux:   systemd unit (`yoyoremote-hostd.service`)
 *   - macOS:   launchd plist (`com.yoyoremote.hostd.plist`)
 *   - Windows: PowerShell / `sc.exe` registration script (`YoYoRemoteHostd`)
 *
 * All filesystem writes, OS service-manager invocations, and HTTP status probes
 * are gated by `dryRun` and injectable collaborators so CLI commands and tests
 * can inspect, write, or install cleanly on any host platform.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ServicePlatform = "linux" | "macos" | "windows";

export interface ServiceCommand {
  cmd: string;
  args: string[];
  display: string;
}

export interface ServiceManifest {
  platform: ServicePlatform;
  serviceName: string;
  fileName: string;
  defaultPath: string;
  content: string;
  installCommands: ServiceCommand[];
  uninstallCommands: ServiceCommand[];
  statusCommands: ServiceCommand[];
}

export interface ServiceInstallerOptions {
  /** Target platform (`linux` | `macos` | `windows` | `darwin` | `win32`). Defaults to current OS. */
  platform?: string;
  /** Path to the Node.js binary. */
  nodeBin?: string;
  /** Working directory (repo/install root). */
  workingDir?: string;
  /** Path to `packages/agent/src/hostd.ts`. */
  hostdEntry?: string;
  /** Service account user (Linux systemd `User=`). */
  user?: string;
  /** Service account group (Linux systemd `Group=`). */
  group?: string;
  /** Loopback HTTP port for `yoyo-hostd` (default `19877`). */
  hostdPort?: number;
  /** Optional log directory override. */
  logDir?: string;
  /** Install as per-user service (systemd `--user` / `~/Library/LaunchAgents`). */
  userMode?: boolean;
  /** Additional environment variables to embed in the service definition. */
  env?: Record<string, string>;
}

export type ServiceCommandRunner = (cmd: string, args: string[]) => { ok: boolean; stdout: string; stderr: string; exitCode: number };

export interface ServiceInstallOptions extends ServiceInstallerOptions {
  dryRun?: boolean;
  output?: string;
  execCommand?: ServiceCommandRunner;
}

export interface ServiceUninstallOptions extends ServiceInstallerOptions {
  dryRun?: boolean;
  output?: string;
  execCommand?: ServiceCommandRunner;
}

export interface ServiceActionResult {
  action: "install" | "uninstall";
  platform: ServicePlatform;
  serviceName: string;
  dryRun: boolean;
  targetPath: string;
  wroteFile: boolean;
  removedFile: boolean;
  executedCommands: Array<{ command: string; ok: boolean; exitCode: number; stdout?: string; stderr?: string }>;
  plannedCommands: string[];
  manifest: ServiceManifest;
}

export interface ServiceStatusOptions {
  platform?: string;
  userMode?: boolean;
  output?: string;
  hostdUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface ServiceStatusResult {
  platform: ServicePlatform;
  serviceName: string;
  manifestPath: string;
  manifestExists: boolean;
  hostdUrl: string;
  running: boolean;
  reachable: boolean;
  hostd: Record<string, unknown> | null;
  error: string | null;
}

export function normalizeServicePlatform(input?: string): ServicePlatform {
  const raw = (input ?? process.platform).trim().toLowerCase();
  if (raw === "linux") return "linux";
  if (raw === "macos" || raw === "darwin" || raw === "osx") return "macos";
  if (raw === "windows" || raw === "win32" || raw === "win") return "windows";
  throw new Error(`unsupported platform: ${input} (expected linux, macos, or windows)`);
}

function defaultRepoRoot(): string {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  return resolve(thisDir, "..", "..", "..");
}

function defaultNodeBinForPlatform(platform: ServicePlatform): string {
  if (platform === "windows") return "C:\\Program Files\\nodejs\\node.exe";
  if (platform === "macos") return "/opt/homebrew/bin/node";
  return "/usr/bin/node";
}

function defaultWorkingDirForPlatform(platform: ServicePlatform): string {
  if (platform === "windows") return "C:\\Program Files\\YoYoRemote";
  if (platform === "macos") return "/usr/local/lib/yoyoremote";
  return "/opt/yoyoremote";
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function systemdQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function resolvePaths(platform: ServicePlatform, opts: ServiceInstallerOptions): {
  nodeBin: string;
  workingDir: string;
  hostdEntry: string;
  hostdPort: number;
  logDir: string;
} {
  const hostPlatform = normalizeServicePlatform(process.platform);
  const samePlatform = platform === hostPlatform;
  const workingDir =
    opts.workingDir ?? (samePlatform ? defaultRepoRoot() : defaultWorkingDirForPlatform(platform));
  const nodeBin =
    opts.nodeBin ?? (samePlatform ? process.execPath : defaultNodeBinForPlatform(platform));
  const hostdEntry =
    opts.hostdEntry ??
    (platform === "windows"
      ? `${workingDir.replace(/[\\/]+$/, "")}\\packages\\agent\\src\\hostd.ts`
      : `${workingDir.replace(/\/+$/, "")}/packages/agent/src/hostd.ts`);
  const hostdPort = opts.hostdPort ?? 19877;
  const logDir =
    opts.logDir ??
    (platform === "windows"
      ? "C:\\ProgramData\\YoYoRemote\\logs"
      : platform === "macos"
        ? "/Users/Shared/YoYoRemote/logs"
        : "/var/log/yoyoremote");
  return { nodeBin, workingDir, hostdEntry, hostdPort, logDir };
}

function generateSystemdManifest(opts: ServiceInstallerOptions): ServiceManifest {
  const { nodeBin, workingDir, hostdEntry, hostdPort } = resolvePaths("linux", opts);
  const serviceName = "yoyoremote-hostd.service";
  const userMode = Boolean(opts.userMode);
  const defaultPath = userMode
    ? join(homedir(), ".config", "systemd", "user", serviceName)
    : `/etc/systemd/system/${serviceName}`;

  const envEntries: Record<string, string> = {
    YOYO_HOSTD_HOST: "127.0.0.1",
    YOYO_HOSTD_PORT: String(hostdPort),
    ...opts.env,
  };
  const envLines = Object.entries(envEntries)
    .map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`)
    .join("\n");

  const userSection = userMode
    ? ""
    : `User=${opts.user ?? "yoyo"}\nGroup=${opts.group ?? opts.user ?? "yoyo"}\n`;

  const content = [
    "# YoYoRemote host supervisor daemon (yoyo-hostd)",
    "[Unit]",
    "Description=YoYoRemote Host Supervisor Daemon (yoyo-hostd)",
    "Documentation=https://github.com/wangdada8208/yoyoremote",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(userSection ? [userSection.trimEnd()] : []),
    `WorkingDirectory=${workingDir}`,
    `ExecStart=${systemdQuote(nodeBin)} ${systemdQuote(hostdEntry)} --port ${hostdPort}`,
    "EnvironmentFile=-/etc/yoyoremote/hostd.env",
    envLines,
    "Restart=always",
    "RestartSec=3",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "",
    "[Install]",
    `WantedBy=${userMode ? "default.target" : "multi-user.target"}`,
    "",
  ].join("\n");

  const scArgs = userMode ? ["--user"] : [];
  const prefix = userMode ? "systemctl --user" : "systemctl";

  return {
    platform: "linux",
    serviceName,
    fileName: serviceName,
    defaultPath,
    content,
    installCommands: [
      { cmd: "systemctl", args: [...scArgs, "daemon-reload"], display: `${prefix} daemon-reload` },
      { cmd: "systemctl", args: [...scArgs, "enable", "--now", serviceName], display: `${prefix} enable --now ${serviceName}` },
    ],
    uninstallCommands: [
      { cmd: "systemctl", args: [...scArgs, "disable", "--now", serviceName], display: `${prefix} disable --now ${serviceName}` },
      { cmd: "systemctl", args: [...scArgs, "daemon-reload"], display: `${prefix} daemon-reload` },
    ],
    statusCommands: [
      { cmd: "systemctl", args: [...scArgs, "status", "--no-pager", serviceName], display: `${prefix} status --no-pager ${serviceName}` },
    ],
  };
}

function generateLaunchdManifest(opts: ServiceInstallerOptions): ServiceManifest {
  const { nodeBin, workingDir, hostdEntry, hostdPort, logDir } = resolvePaths("macos", opts);
  const label = "com.yoyoremote.hostd";
  const fileName = `${label}.plist`;
  const userMode = Boolean(opts.userMode);
  const defaultPath = userMode
    ? join(homedir(), "Library", "LaunchAgents", fileName)
    : `/Library/LaunchDaemons/${fileName}`;

  const envEntries: Record<string, string> = {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    YOYO_HOSTD_HOST: "127.0.0.1",
    YOYO_HOSTD_PORT: String(hostdPort),
    ...opts.env,
  };
  const envXml = Object.entries(envEntries)
    .map(
      ([k, v]) =>
        `\t\t<key>${xmlEscape(k)}</key>\n\t\t<string>${xmlEscape(v)}</string>`,
    )
    .join("\n");

  const content = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `\t<key>Label</key>`,
    `\t<string>${xmlEscape(label)}</string>`,
    `\t<key>ProgramArguments</key>`,
    `\t<array>`,
    `\t\t<string>${xmlEscape(nodeBin)}</string>`,
    `\t\t<string>${xmlEscape(hostdEntry)}</string>`,
    `\t\t<string>--port</string>`,
    `\t\t<string>${hostdPort}</string>`,
    `\t</array>`,
    `\t<key>RunAtLoad</key>`,
    `\t<true/>`,
    `\t<key>KeepAlive</key>`,
    `\t<true/>`,
    `\t<key>ThrottleInterval</key>`,
    `\t<integer>5</integer>`,
    `\t<key>WorkingDirectory</key>`,
    `\t<string>${xmlEscape(workingDir)}</string>`,
    `\t<key>StandardOutPath</key>`,
    `\t<string>${xmlEscape(`${logDir}/hostd.out.log`)}</string>`,
    `\t<key>StandardErrorPath</key>`,
    `\t<string>${xmlEscape(`${logDir}/hostd.err.log`)}</string>`,
    `\t<key>EnvironmentVariables</key>`,
    `\t<dict>`,
    envXml,
    `\t</dict>`,
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n");

  const domain = userMode ? "gui/$(id -u)" : "system";
  return {
    platform: "macos",
    serviceName: label,
    fileName,
    defaultPath,
    content,
    installCommands: [
      { cmd: "launchctl", args: ["bootstrap", domain, defaultPath], display: `launchctl bootstrap ${domain} ${defaultPath}` },
      { cmd: "launchctl", args: ["kickstart", "-k", `${domain}/${label}`], display: `launchctl kickstart -k ${domain}/${label}` },
    ],
    uninstallCommands: [
      { cmd: "launchctl", args: ["bootout", `${domain}/${label}`], display: `launchctl bootout ${domain}/${label}` },
    ],
    statusCommands: [
      { cmd: "launchctl", args: ["print", `${domain}/${label}`], display: `launchctl print ${domain}/${label}` },
    ],
  };
}

function generateWindowsManifest(opts: ServiceInstallerOptions): ServiceManifest {
  const { nodeBin, workingDir, hostdEntry, hostdPort } = resolvePaths("windows", opts);
  const serviceName = "YoYoRemoteHostd";
  const fileName = "install-yoyoremote-hostd.ps1";
  const defaultPath = "C:\\ProgramData\\YoYoRemote\\install-yoyoremote-hostd.ps1";

  const envExports = Object.entries({
    YOYO_HOSTD_HOST: "127.0.0.1",
    YOYO_HOSTD_PORT: String(hostdPort),
    ...opts.env,
  })
    .map(([k, v]) => `[Environment]::SetEnvironmentVariable(${psSingleQuote(k)}, ${psSingleQuote(v)}, 'Machine')`)
    .join("\n");

  const binPath = `\\"${nodeBin}\\" \\"${hostdEntry}\\" --port ${hostdPort}`;

  const content = [
    "# YoYoRemote Windows Service registration script (NSSM-free, sc.exe + PowerShell)",
    "$ErrorActionPreference = 'Stop'",
    `$ServiceName = ${psSingleQuote(serviceName)}`,
    "$DisplayName = 'YoYoRemote Host Supervisor Daemon'",
    "$Description = 'Supervises YoYoRemote agent and healthd watchdog with automatic crash recovery.'",
    `$WorkingDir  = ${psSingleQuote(workingDir)}`,
    `$NodeBin     = ${psSingleQuote(nodeBin)}`,
    `$HostdEntry  = ${psSingleQuote(hostdEntry)}`,
    `$BinPath     = "\\"$NodeBin\\" \\"$HostdEntry\\" --port ${hostdPort}"`,
    "",
    "# Persist machine-scoped environment variables for the hostd service",
    envExports,
    "",
    "# Create or reconfigure the Windows service via sc.exe",
    "if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {",
    "  sc.exe stop $ServiceName | Out-Null",
    "  sc.exe config $ServiceName binPath= $BinPath start= auto DisplayName= $DisplayName",
    "} else {",
    "  sc.exe create $ServiceName binPath= $BinPath start= auto DisplayName= $DisplayName",
    "}",
    "sc.exe description $ServiceName $Description",
    "",
    "# Configure automatic recovery actions (restart on 1st/2nd/subsequent failures)",
    "sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/30000",
    "sc.exe failureflag $ServiceName 1",
    "",
    "# Start the service",
    "sc.exe start $ServiceName",
    "",
  ].join("\n");

  return {
    platform: "windows",
    serviceName,
    fileName,
    defaultPath,
    content,
    installCommands: [
      {
        cmd: "sc.exe",
        args: ["create", serviceName, `binPath=`, binPath, "start=", "auto", "DisplayName=", "YoYoRemote Host Supervisor Daemon"],
        display: `sc.exe create ${serviceName} binPath= "${binPath}" start= auto DisplayName= "YoYoRemote Host Supervisor Daemon"`,
      },
      {
        cmd: "sc.exe",
        args: ["failure", serviceName, "reset=", "86400", "actions=", "restart/5000/restart/10000/restart/30000"],
        display: `sc.exe failure ${serviceName} reset= 86400 actions= restart/5000/restart/10000/restart/30000`,
      },
      {
        cmd: "sc.exe",
        args: ["failureflag", serviceName, "1"],
        display: `sc.exe failureflag ${serviceName} 1`,
      },
      {
        cmd: "sc.exe",
        args: ["start", serviceName],
        display: `sc.exe start ${serviceName}`,
      },
    ],
    uninstallCommands: [
      { cmd: "sc.exe", args: ["stop", serviceName], display: `sc.exe stop ${serviceName}` },
      { cmd: "sc.exe", args: ["delete", serviceName], display: `sc.exe delete ${serviceName}` },
    ],
    statusCommands: [
      { cmd: "sc.exe", args: ["query", serviceName], display: `sc.exe query ${serviceName}` },
    ],
  };
}

/** Generate the OS-specific service manifest for Linux, macOS, or Windows. */
export function generateServiceManifest(opts: ServiceInstallerOptions = {}): ServiceManifest {
  const platform = normalizeServicePlatform(opts.platform);
  if (platform === "linux") return generateSystemdManifest(opts);
  if (platform === "macos") return generateLaunchdManifest(opts);
  return generateWindowsManifest(opts);
}

function defaultExecCommand(cmd: string, args: string[]): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, stdout, stderr: "", exitCode: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return {
      ok: false,
      stdout: e.stdout ? String(e.stdout) : "",
      stderr: e.stderr ? String(e.stderr) : (e.message ?? String(err)),
      exitCode: typeof e.status === "number" ? e.status : 1,
    };
  }
}

/**
 * Install the `yoyo-hostd` OS service.
 * - With `dryRun: true`: makes no filesystem or OS changes; returns the manifest & planned commands.
 * - With `output`: writes the manifest file to `output` without invoking the OS service manager.
 * - Otherwise: writes the manifest to `manifest.defaultPath` and executes `manifest.installCommands`.
 */
export function installService(opts: ServiceInstallOptions = {}): ServiceActionResult {
  const manifest = generateServiceManifest(opts);
  const dryRun = Boolean(opts.dryRun);
  const targetPath = opts.output ?? manifest.defaultPath;
  const plannedCommands = manifest.installCommands.map((c) => c.display);

  if (dryRun) {
    return {
      action: "install",
      platform: manifest.platform,
      serviceName: manifest.serviceName,
      dryRun: true,
      targetPath,
      wroteFile: false,
      removedFile: false,
      executedCommands: [],
      plannedCommands,
      manifest,
    };
  }

  const dir = dirname(targetPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(targetPath, manifest.content, "utf8");

  const executedCommands: ServiceActionResult["executedCommands"] = [];
  if (!opts.output) {
    const runner = opts.execCommand ?? defaultExecCommand;
    for (const step of manifest.installCommands) {
      const res = runner(step.cmd, step.args);
      executedCommands.push({
        command: step.display,
        ok: res.ok,
        exitCode: res.exitCode,
        ...(res.stdout ? { stdout: res.stdout } : {}),
        ...(res.stderr ? { stderr: res.stderr } : {}),
      });
    }
  }

  return {
    action: "install",
    platform: manifest.platform,
    serviceName: manifest.serviceName,
    dryRun: false,
    targetPath,
    wroteFile: true,
    removedFile: false,
    executedCommands,
    plannedCommands,
    manifest,
  };
}

/**
 * Uninstall the `yoyo-hostd` OS service.
 * - With `dryRun: true`: makes no filesystem or OS changes; returns planned uninstall commands.
 * - With `output`: removes `output` if it exists without invoking the OS service manager.
 * - Otherwise: executes `manifest.uninstallCommands` and removes `manifest.defaultPath` if present.
 */
export function uninstallService(opts: ServiceUninstallOptions = {}): ServiceActionResult {
  const manifest = generateServiceManifest(opts);
  const dryRun = Boolean(opts.dryRun);
  const targetPath = opts.output ?? manifest.defaultPath;
  const plannedCommands = manifest.uninstallCommands.map((c) => c.display);

  if (dryRun) {
    return {
      action: "uninstall",
      platform: manifest.platform,
      serviceName: manifest.serviceName,
      dryRun: true,
      targetPath,
      wroteFile: false,
      removedFile: false,
      executedCommands: [],
      plannedCommands,
      manifest,
    };
  }

  const executedCommands: ServiceActionResult["executedCommands"] = [];
  if (!opts.output) {
    const runner = opts.execCommand ?? defaultExecCommand;
    for (const step of manifest.uninstallCommands) {
      const res = runner(step.cmd, step.args);
      executedCommands.push({
        command: step.display,
        ok: res.ok,
        exitCode: res.exitCode,
        ...(res.stdout ? { stdout: res.stdout } : {}),
        ...(res.stderr ? { stderr: res.stderr } : {}),
      });
    }
  }

  let removedFile = false;
  if (existsSync(targetPath)) {
    unlinkSync(targetPath);
    removedFile = true;
  }

  return {
    action: "uninstall",
    platform: manifest.platform,
    serviceName: manifest.serviceName,
    dryRun: false,
    targetPath,
    wroteFile: false,
    removedFile,
    executedCommands,
    plannedCommands,
    manifest,
  };
}

/** Query local `yoyo-hostd` status via `/hostd/status` and check service manifest presence. */
export async function queryServiceStatus(opts: ServiceStatusOptions = {}): Promise<ServiceStatusResult> {
  const manifest = generateServiceManifest({ platform: opts.platform, userMode: opts.userMode });
  const manifestPath = opts.output ?? manifest.defaultPath;
  const manifestExists = existsSync(manifestPath);
  const hostdUrl = (opts.hostdUrl ?? process.env.YOYO_HOSTD_URL ?? "http://127.0.0.1:19877").replace(/\/+$/, "");
  const timeoutMs = Math.max(100, opts.timeoutMs ?? 2_000);
  const fetchImpl = opts.fetchFn ?? fetch;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(`${hostdUrl}/hostd/status`, {
      method: "GET",
      signal: ctrl.signal,
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      const json = JSON.parse(text);
      if (typeof json === "object" && json !== null && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    const ok = res.ok && parsed?.ok === true;
    return {
      platform: manifest.platform,
      serviceName: manifest.serviceName,
      manifestPath,
      manifestExists,
      hostdUrl,
      running: ok,
      reachable: res.ok,
      hostd: parsed,
      error: ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      platform: manifest.platform,
      serviceName: manifest.serviceName,
      manifestPath,
      manifestExists,
      hostdUrl,
      running: false,
      reachable: false,
      hostd: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
