/**
 * YoYoRemote v9 — Installer Plan Engine (`InstallerPlanBuilder`).
 *
 * Pure, side-effect-free planner that mirrors the production one-click
 * installers so the desktop tray / CLI can answer "what would an install do?"
 * without touching the OS:
 *
 *   - `buildPlan()`        → ordered, reviewable `InstallerStep[]` for
 *                            Linux (systemd + uinput udev), macOS (launchd
 *                            LaunchAgent) and Windows (SCM `sc.exe` + firewall),
 *                            for install / uninstall, with or without the
 *                            optional relay server.
 *   - `renderShell()` / `renderPowerShell()` → the exact command lines the
 *                            shell/PowerShell installers run (single source of
 *                            truth shared with scripts/install-*.{sh,ps1}).
 *   - `buildServiceStatus()` → a protocol-valid `host.service.status`
 *                            message (`v9-types.ts`) describing whether the
 *                            service is installed/running/autostart.
 *
 * Clean-room rule (see `.re/evidence/v9/04-native-tray-installer.md`): every
 * step uses OS-native tooling only (`systemctl`, `launchctl`, `sc.exe`,
 * `netsh`, `icacls`, `udevadm`, `plutil`). No third-party native helper
 * plugins (e.g. the unsigned Delphi `SimpleSC.dll`) are ever planned.
 */
import type {
  HostServiceStatusMsg,
  V9ServiceManager,
} from "../../protocol/src/v9-types.ts";
import { isHostServiceStatusMsg } from "../../protocol/src/v9-types.ts";

/** Platforms the v9 one-click installers target. */
export type InstallerPlatform = "linux" | "darwin" | "win32";

/** What kind of operation a plan describes. */
export type InstallerAction = "install" | "uninstall";

/** How a step is executed by the real installer scripts. */
export type InstallerStepKind =
  | "mkdir"
  | "copy"
  | "write-file"
  | "symlink"
  | "chmod"
  | "exec"
  | "delete"
  | "rmdir"
  | "service"
  | "firewall"
  | "shortcut"
  | "registry"
  | "note";

/** One ordered, executable step of an install/uninstall plan. */
export interface InstallerStep {
  /** Stable machine-readable step id (unique within a plan). */
  id: string;
  kind: InstallerStepKind;
  /** Human-readable description for UI / logs. */
  description: string;
  /** Exact command line (native tooling only) or target path, when applicable. */
  command?: string;
  /** Target path for file/symlink/delete steps. */
  path?: string;
  /** Link target for symlink steps. */
  target?: string;
  /** File content for write-file steps (units, plists, env files). */
  content?: string;
}

export interface InstallerPlanOptions {
  platform: InstallerPlatform;
  action?: InstallerAction;
  /** per-user install (Linux `--user`, macOS LaunchAgent, Windows HKCU Run). */
  scope?: "user" | "system";
  /** Also install the relay-server service/unit. */
  withServer?: boolean;
  /** Relay server URL baked into the agent command line / env file. */
  serverUrl?: string;
  /** Payload root (defaults per platform/scope, see `defaultInstallDir`). */
  installDir?: string;
  /** Home dir override for user-scope plans (defaults to `~`). */
  homeDir?: string;
  /** Node binary for service command lines. */
  nodeBin?: string;
  /** Uninstall only: also delete user data (default false = keep). */
  purge?: boolean;
  /** Windows only: skip the Defender Firewall rule (default false = add). */
  skipFirewall?: boolean;
}

export interface InstallerPlan {
  platform: InstallerPlatform;
  action: InstallerAction;
  scope: "user" | "system";
  withServer: boolean;
  dryRun: true;
  /** Ordered steps; `steps` always ends with a `note` summary step. */
  steps: InstallerStep[];
  /** OS service manager that owns the service after install. */
  serviceManager: V9ServiceManager;
  /** Service/unit/label name of the agent. */
  serviceName: string;
  /** Display name shown by the OS service manager. */
  displayName: string;
  /** Auto-start warranted by the plan (true for install, false for uninstall). */
  autoStart: boolean;
}

export const INSTALLER_VERSION = "9.0.0";
export const WINDOWS_AGENT_SERVICE = "YoYoRemoteAgent";
export const WINDOWS_SERVER_SERVICE = "YoYoRemoteServer";
export const WINDOWS_DISPLAY_NAME = "YoYoRemote Agent";
export const LINUX_AGENT_UNIT = "yoyoremote-agent.service";
export const MACOS_LABEL = "com.yoyoremote.agent";
export const MACOS_PLIST_NAME = "com.yoyoremote.agent.plist";
export const UDEV_RULE_PATH = "/etc/udev/rules.d/99-yoyoremote-uinput.rules";
export const UDEV_RULE_CONTENT =
  'KERNEL=="uinput", SUBSYSTEM=="misc", GROUP="input", MODE="0660", TAG+="systemd"';
export const LINUX_SYSTEMD_RESTART_SEC = 5;
export const MACOS_THROTTLE_INTERVAL = 5;
export const WINDOWS_FAILURE_RESTART_MS = 60000;

/** Default payload directories per platform/scope (mirrors the installers). */
export function defaultInstallDir(
  platform: InstallerPlatform,
  scope: "user" | "system",
  homeDir?: string,
): string {
  const home = homeDir ?? "~";
  if (platform === "linux") {
    return scope === "system" ? "/usr/local/lib/yoyoremote" : `${home}/.local/lib/yoyoremote`;
  }
  if (platform === "darwin") {
    return "/usr/local/lib/yoyoremote";
  }
  return scope === "system" ? "C:\\Program Files\\YoYoRemote" : `${home}\\AppData\\Local\\YoYoRemote`;
}

function serviceManagerFor(platform: InstallerPlatform): V9ServiceManager {
  if (platform === "linux") return "systemd";
  if (platform === "darwin") return "launchd";
  return "windows_scm";
}

function serviceNameFor(platform: InstallerPlatform): string {
  if (platform === "linux") return LINUX_AGENT_UNIT;
  if (platform === "darwin") return MACOS_LABEL;
  return WINDOWS_AGENT_SERVICE;
}

function displayNameFor(platform: InstallerPlatform): string {
  return platform === "win32" ? WINDOWS_DISPLAY_NAME : "YoYoRemote Agent";
}

/** Quote one argument for POSIX shells (single-quote wrap, `'\''` escapes). */
export function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Join a command + args into a copy-pasteable shell command line. */
export function shellLine(command: string, ...args: string[]): string {
  return [command, ...args.map(shellQuote)].join(" ");
}

/** Quote one argument for PowerShell (single-quote wrap, `''` escapes). */
export function psQuote(arg: string): string {
  if (arg === "") return "''";
  return `'${arg.replace(/'/g, "''")}'`;
}

/** Join a command + args into a PowerShell command line. */
export function psLine(command: string, ...args: string[]): string {
  return [command, ...args.map(psQuote)].join(" ");
}

/** systemd unit content for the Linux agent (mirrors install-linux.sh). */
export function linuxAgentUnitContent(opts: {
  installDir: string;
  nodeBin: string;
  configDir: string;
  scope: "user" | "system";
  serverUrl?: string;
}): string {
  const target = opts.scope === "system" ? "multi-user.target" : "default.target";
  const serverArgs = opts.serverUrl ? ` --server ${opts.serverUrl}` : "";
  return [
    "[Unit]",
    "Description=YoYoRemote agent (v9 remote desktop endpoint)",
    "Documentation=https://github.com/yoyoremote/yoyoremote",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${opts.installDir}`,
    `ExecStart=${opts.nodeBin} ${opts.installDir}/packages/agent/src/index.ts${serverArgs}`,
    `EnvironmentFile=-${opts.configDir}/agent.env`,
    "Restart=on-failure",
    `RestartSec=${LINUX_SYSTEMD_RESTART_SEC}`,
    "StartLimitBurst=5",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "",
    "[Install]",
    `WantedBy=${target}`,
    "",
  ].join("\n");
}

/** launchd plist content for the macOS agent (mirrors install-macos.sh). */
export function macosPlistContent(opts: {
  installDir: string;
  nodeBin: string;
  logDir: string;
  serverUrl?: string;
}): string {
  const serverArgs = opts.serverUrl
    ? `\n\t\t<string>--server</string>\n\t\t<string>${opts.serverUrl}</string>`
    : "";
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>Label</key>",
    `\t<string>${MACOS_LABEL}</string>`,
    "\t<key>ProgramArguments</key>",
    "\t<array>",
    `\t\t<string>${opts.nodeBin}</string>`,
    `\t\t<string>${opts.installDir}/packages/agent/src/index.ts</string>${serverArgs}`,
    "\t</array>",
    "\t<key>RunAtLoad</key>",
    "\t<true/>",
    "\t<key>KeepAlive</key>",
    "\t<dict>",
    "\t\t<key>SuccessfulExit</key>",
    "\t\t<false/>",
    "\t</dict>",
    "\t<key>ThrottleInterval</key>",
    `\t<integer>${MACOS_THROTTLE_INTERVAL}</integer>`,
    "\t<key>WorkingDirectory</key>",
    `\t<string>${opts.installDir}</string>`,
    "\t<key>StandardOutPath</key>",
    `\t<string>${opts.logDir}/agent.out.log</string>`,
    "\t<key>StandardErrorPath</key>",
    `\t<string>${opts.logDir}/agent.err.log</string>`,
    "\t<key>ProcessType</key>",
    "\t<string>Interactive</string>",
    "\t<key>EnvironmentVariables</key>",
    "\t<dict>",
    "\t\t<key>PATH</key>",
    "\t\t<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>",
    "\t</dict>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** `sc.exe` command lines registering the Windows agent service. */
export function windowsScCommands(opts: {
  installDir: string;
  nodeBin: string;
  serverUrl?: string;
  withServer?: boolean;
}): string[] {
  const serverArgs = opts.serverUrl ? ` --server ${opts.serverUrl}` : "";
  const agentBin = `"${opts.nodeBin}" "${opts.installDir}\\packages\\agent\\src\\index.ts${serverArgs}"`;
  const cmds = [
    `sc.exe create ${WINDOWS_AGENT_SERVICE} binPath= ${agentBin} start= delayed-auto DisplayName= "${WINDOWS_DISPLAY_NAME}"`,
    `sc.exe failure ${WINDOWS_AGENT_SERVICE} reset= 86400 actions= restart/${WINDOWS_FAILURE_RESTART_MS}/restart/${WINDOWS_FAILURE_RESTART_MS}/restart/${WINDOWS_FAILURE_RESTART_MS}`,
    `sc.exe description ${WINDOWS_AGENT_SERVICE} "YoYoRemote v9 agent service (remote desktop endpoint)"`,
    `sc.exe start ${WINDOWS_AGENT_SERVICE}`,
  ];
  if (opts.withServer) {
    const serverBin = `"${opts.nodeBin}" "${opts.installDir}\\packages\\server\\src\\index.ts"`;
    cmds.push(
      `sc.exe create ${WINDOWS_SERVER_SERVICE} binPath= ${serverBin} start= delayed-auto DisplayName= "YoYoRemote Server"`,
      `sc.exe failure ${WINDOWS_SERVER_SERVICE} reset= 86400 actions= restart/${WINDOWS_FAILURE_RESTART_MS}/restart/${WINDOWS_FAILURE_RESTART_MS}/restart/${WINDOWS_FAILURE_RESTART_MS}`,
      `sc.exe description ${WINDOWS_SERVER_SERVICE} "YoYoRemote v9 relay server service"`,
      `sc.exe start ${WINDOWS_SERVER_SERVICE}`,
    );
  }
  return cmds;
}

/** `host.service.status` builder — protocol-valid by construction. */
export function buildServiceStatus(input: {
  deviceId: string;
  platform: InstallerPlatform;
  installed: boolean;
  running: boolean;
  autoStart: boolean;
  version?: string;
  uptimeSec?: number;
}): HostServiceStatusMsg {
  const msg: HostServiceStatusMsg = {
    v: 1,
    type: "host.service.status",
    deviceId: input.deviceId,
    installed: input.installed,
    running: input.running,
    serviceManager: serviceManagerFor(input.platform),
    autoStart: input.autoStart,
    version: input.version ?? INSTALLER_VERSION,
    uptimeSec: Math.max(0, Math.floor(input.uptimeSec ?? 0)),
  };
  if (!isHostServiceStatusMsg(msg)) {
    throw new Error("buildServiceStatus produced an invalid host.service.status message");
  }
  return msg;
}

/** Convenience re-export so callers need only this module for validation. */
export { isHostServiceStatusMsg };

interface ResolvedOptions {
  platform: InstallerPlatform;
  action: InstallerAction;
  scope: "user" | "system";
  withServer: boolean;
  serverUrl?: string;
  installDir: string;
  homeDir: string;
  nodeBin: string;
  purge: boolean;
  skipFirewall: boolean;
}

function resolveOptions(opts: InstallerPlanOptions): ResolvedOptions {
  const platform = opts.platform;
  const scope = opts.scope ?? (platform === "win32" ? "system" : "user");
  const homeDir = opts.homeDir ?? (platform === "linux" || platform === "darwin" ? "~" : "C:\\Users\\user");
  const installDir = opts.installDir ?? defaultInstallDir(platform, scope, homeDir);
  const nodeBin =
    opts.nodeBin ??
    (platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : platform === "darwin" ? "/opt/homebrew/bin/node" : "/usr/bin/node");
  return {
    platform,
    action: opts.action ?? "install",
    scope,
    withServer: opts.withServer ?? false,
    serverUrl: opts.serverUrl,
    installDir,
    homeDir,
    nodeBin,
    purge: opts.purge ?? false,
    skipFirewall: opts.skipFirewall ?? false,
  };
}

/**
 * Builds dry-run install/uninstall plans. Pure: never touches the filesystem,
 * registry or service manager — it only returns the ordered step list the
 * production scripts (install-linux.sh / install-macos.sh /
 * install-windows.ps1 / yoyoremote-v9.nsi) execute.
 */
export class InstallerPlanBuilder {
  readonly options: Readonly<InstallerPlanOptions>;

  constructor(options: InstallerPlanOptions) {
    this.options = options;
  }

  /** Build the full plan for the configured platform/action. */
  buildPlan(): InstallerPlan {
    const o = resolveOptions(this.options);
    const steps = o.platform === "linux" ? this.#linuxSteps(o) : o.platform === "darwin" ? this.#macosSteps(o) : this.#windowsSteps(o);
    return {
      platform: o.platform,
      action: o.action,
      scope: o.scope,
      withServer: o.withServer,
      dryRun: true,
      steps,
      serviceManager: serviceManagerFor(o.platform),
      serviceName: serviceNameFor(o.platform),
      displayName: displayNameFor(o.platform),
      autoStart: o.action === "install",
    };
  }

  /** Protocol-valid `host.service.status` for the post-plan state. */
  buildServiceStatus(deviceId: string): HostServiceStatusMsg {
    const o = resolveOptions(this.options);
    const installed = o.action === "install";
    return buildServiceStatus({
      deviceId,
      platform: o.platform,
      installed,
      running: installed,
      autoStart: installed,
    });
  }

  /** ShellScript rendering of every executable step (Linux/macOS). */
  renderShell(plan: InstallerPlan = this.buildPlan()): string[] {
    return plan.steps
      .filter((s) => s.kind !== "note" && s.kind !== "write-file")
      .map((s) => s.command ?? `${s.kind} ${s.path ?? ""}`.trim());
  }

  /** PowerShell rendering of every executable step (Windows). */
  renderPowerShell(plan: InstallerPlan = this.buildPlan()): string[] {
    return plan.steps
      .filter((s) => s.kind !== "note" && s.kind !== "write-file")
      .map((s) => s.command ?? `${s.kind} ${s.path ?? ""}`.trim());
  }

  #linuxSteps(o: ResolvedOptions): InstallerStep[] {
    const steps: InstallerStep[] = [];
    const isSystem = o.scope === "system";
    const binDir = isSystem ? "/usr/local/bin" : `${o.homeDir}/.local/bin`;
    const systemdDir = isSystem ? "/etc/systemd/system" : `${o.homeDir}/.config/systemd/user`;
    const configDir = isSystem ? "/etc/yoyoremote" : `${o.homeDir}/.config/yoyoremote`;
    const scopeFlag = isSystem ? "" : "--user";
    const units = [LINUX_AGENT_UNIT, "yoyoremote-tray.service", ...(o.withServer ? ["yoyoremote-server.service"] : [])];

    if (o.action === "uninstall") {
      steps.push({
        id: "linux-disable-units",
        kind: "service",
        description: `Disable and stop YoYoRemote systemd units (${units.join(", ")})`,
        command: shellLine("systemctl", ...(scopeFlag ? [scopeFlag] : []), "disable", "--now", ...units),
      });
      for (const u of units) {
        steps.push({
          id: `linux-remove-unit-${u}`,
          kind: "delete",
          description: `Remove systemd unit ${u}`,
          command: shellLine("rm", "-f", `${systemdDir}/${u}`),
          path: `${systemdDir}/${u}`,
        });
      }
      for (const name of ["yoyo-agent", "yoyo-cli", "yoyo-tray"]) {
        steps.push({
          id: `linux-remove-link-${name}`,
          kind: "delete",
          description: `Remove ${binDir}/${name} symlink`,
          command: shellLine("rm", "-f", `${binDir}/${name}`),
          path: `${binDir}/${name}`,
        });
      }
      steps.push({
        id: "linux-remove-autostart",
        kind: "delete",
        description: "Remove XDG autostart desktop entry",
        command: shellLine("rm", "-f", `${o.homeDir}/.config/autostart/yoyoremote-tray.desktop`),
        path: `${o.homeDir}/.config/autostart/yoyoremote-tray.desktop`,
      });
      if (isSystem) {
        steps.push({
          id: "linux-remove-udev",
          kind: "delete",
          description: "Remove /dev/uinput udev rule",
          command: shellLine("rm", "-f", UDEV_RULE_PATH),
          path: UDEV_RULE_PATH,
        });
        steps.push({
          id: "linux-reload-udev",
          kind: "exec",
          description: "Reload udev rules",
          command: shellLine("udevadm", "control", "--reload-rules"),
        });
      }
      steps.push({
        id: "linux-daemon-reload",
        kind: "exec",
        description: "Reload systemd manager configuration",
        command: shellLine("systemctl", ...(scopeFlag ? [scopeFlag] : []), "daemon-reload"),
      });
      if (o.purge) {
        steps.push({
          id: "linux-purge-config",
          kind: "rmdir",
          description: `Delete config directory ${configDir}`,
          command: shellLine("rm", "-rf", configDir),
          path: configDir,
        });
        steps.push({
          id: "linux-purge-payload",
          kind: "rmdir",
          description: `Delete payload directory ${o.installDir}`,
          command: shellLine("rm", "-rf", o.installDir),
          path: o.installDir,
        });
      }
      steps.push({
        id: "linux-summary",
        kind: "note",
        description: o.purge
          ? `Uninstall plan complete (purge): units, symlinks${isSystem ? ", udev rule" : ""}, config and payload removed.`
          : `Uninstall plan complete: units and symlinks removed; user data in ${configDir} kept (purge=false).`,
      });
      return steps;
    }

    steps.push({
      id: "linux-mkdir-payload",
      kind: "mkdir",
      description: `Create payload directories under ${o.installDir}`,
      command: shellLine("mkdir", "-p", `${o.installDir}/packages`, `${o.installDir}/bin`, binDir, configDir, systemdDir),
      path: o.installDir,
    });
    for (const pkg of ["agent", "cli", "protocol", "server"]) {
      steps.push({
        id: `linux-copy-${pkg}`,
        kind: "copy",
        description: `Copy packages/${pkg} payload into ${o.installDir}`,
        command: shellLine("cp", "-R", `packages/${pkg}/.`, `${o.installDir}/packages/${pkg}/`),
        path: `${o.installDir}/packages/${pkg}`,
      });
    }
    steps.push({
      id: "linux-copy-desktop",
      kind: "copy",
      description: `Copy packages/desktop payload into ${o.installDir} (tray, when present)`,
      command: shellLine("cp", "-R", "packages/desktop/.", `${o.installDir}/packages/desktop/`),
      path: `${o.installDir}/packages/desktop`,
    });
    for (const name of ["yoyo-agent", "yoyo-cli", "yoyo-tray"]) {
      steps.push({
        id: `linux-launcher-${name}`,
        kind: "symlink",
        description: `Symlink ${binDir}/${name} -> ${o.installDir}/bin/${name}`,
        command: shellLine("ln", "-sfn", `${o.installDir}/bin/${name}`, `${binDir}/${name}`),
        path: `${binDir}/${name}`,
        target: `${o.installDir}/bin/${name}`,
      });
    }
    if (o.serverUrl) {
      steps.push({
        id: "linux-agent-env",
        kind: "write-file",
        description: `Write relay server URL to ${configDir}/agent.env`,
        path: `${configDir}/agent.env`,
        content: `YOYO_SERVER_URL=${o.serverUrl}\n`,
      });
    }
    steps.push({
      id: "linux-write-agent-unit",
      kind: "write-file",
      description: `Install systemd unit ${LINUX_AGENT_UNIT}`,
      path: `${systemdDir}/${LINUX_AGENT_UNIT}`,
      content: linuxAgentUnitContent({
        installDir: o.installDir,
        nodeBin: o.nodeBin,
        configDir,
        scope: o.scope,
        serverUrl: o.serverUrl,
      }),
    });
    steps.push({
      id: "linux-write-tray-unit",
      kind: "write-file",
      description: "Install systemd user unit yoyoremote-tray.service",
      path: `${systemdDir}/yoyoremote-tray.service`,
      content: [
        "[Unit]",
        "Description=YoYoRemote tray (v9)",
        "After=network-online.target",
        "",
        "[Service]",
        "Type=simple",
        `ExecStart=${o.installDir}/bin/yoyo-tray --auto-run`,
        "Restart=on-failure",
        `RestartSec=${LINUX_SYSTEMD_RESTART_SEC}`,
        "",
        "[Install]",
        `WantedBy=${isSystem ? "multi-user.target" : "default.target"}`,
        "",
      ].join("\n"),
    });
    if (o.withServer) {
      steps.push({
        id: "linux-write-server-unit",
        kind: "write-file",
        description: "Install systemd unit yoyoremote-server.service (relay server)",
        path: `${systemdDir}/yoyoremote-server.service`,
        content: [
          "[Unit]",
          "Description=YoYoRemote relay server (v9)",
          "After=network-online.target",
          "Wants=network-online.target",
          "",
          "[Service]",
          "Type=simple",
          `WorkingDirectory=${o.installDir}`,
          `ExecStart=${o.nodeBin} ${o.installDir}/packages/server/src/index.ts`,
          `EnvironmentFile=-${configDir}/server.env`,
          "Restart=on-failure",
          `RestartSec=${LINUX_SYSTEMD_RESTART_SEC}`,
          "NoNewPrivileges=true",
          "PrivateTmp=true",
          "",
          "[Install]",
          "WantedBy=multi-user.target",
          "",
        ].join("\n"),
      });
    }
    steps.push({
      id: "linux-daemon-reload",
      kind: "exec",
      description: "Reload systemd manager configuration",
      command: shellLine("systemctl", ...(scopeFlag ? [scopeFlag] : []), "daemon-reload"),
    });
    steps.push({
      id: "linux-enable-units",
      kind: "service",
      description: `Enable and start YoYoRemote units (${units.join(", ")})`,
      command: shellLine("systemctl", ...(scopeFlag ? [scopeFlag] : []), "enable", "--now", ...units),
    });
    steps.push({
      id: "linux-autostart-entry",
      kind: "write-file",
      description: "Install XDG autostart desktop entry (fallback for non-systemd desktops)",
      path: `${o.homeDir}/.config/autostart/yoyoremote-tray.desktop`,
      content: [
        "[Desktop Entry]",
        "Type=Application",
        "Name=YoYoRemote",
        `Exec=${binDir}/yoyo-tray --auto-run`,
        "Icon=yoyoremote",
        "Terminal=false",
        "Categories=Network;RemoteAccess;",
        "StartupNotify=true",
        "X-StatusNotifier=true",
        "",
      ].join("\n"),
    });
    if (isSystem) {
      steps.push({
        id: "linux-install-udev",
        kind: "write-file",
        description: "Install /dev/uinput udev rule for the input backend",
        path: UDEV_RULE_PATH,
        content: `${UDEV_RULE_CONTENT}\n`,
      });
      steps.push({
        id: "linux-reload-udev",
        kind: "exec",
        description: "Reload udev rules and retrigger devices",
        command: shellLine("udevadm", "control", "--reload-rules"),
      });
      steps.push({ id: "linux-trigger-udev", kind: "exec", description: "Retrigger udev", command: shellLine("udevadm", "trigger") });
    } else {
      steps.push({
        id: "linux-udev-note",
        kind: "note",
        description: `User install: run once with --system (sudo) to install ${UDEV_RULE_PATH} (${UDEV_RULE_CONTENT}); ensure your user is in the input group (sudo usermod -aG input $USER).`,
      });
    }
    steps.push({
      id: "linux-summary",
      kind: "note",
      description: `Install plan complete (${o.scope}): ${LINUX_AGENT_UNIT} + tray enabled via systemd${o.withServer ? " + relay server" : ""}${o.serverUrl ? `, relay ${o.serverUrl}` : ""}. Verify: systemctl ${scopeFlag} status ${LINUX_AGENT_UNIT}`.trim(),
    });
    return steps;
  }

  #macosSteps(o: ResolvedOptions): InstallerStep[] {
    const steps: InstallerStep[] = [];
    const agentsDir = `${o.homeDir}/Library/LaunchAgents`;
    const targetPlist = `${agentsDir}/${MACOS_PLIST_NAME}`;
    const logDir = `${o.homeDir}/Library/Logs/YoYoRemote`;
    const configDir = `${o.homeDir}/.config/yoyoremote`;
    const guiDomain = "gui/$UID";

    if (o.action === "uninstall") {
      steps.push({
        id: "macos-bootout",
        kind: "service",
        description: `Unload LaunchAgent ${MACOS_LABEL} from the GUI domain`,
        command: `launchctl bootout ${guiDomain}/${MACOS_LABEL}`,
      });
      steps.push({
        id: "macos-unload-plist",
        kind: "exec",
        description: "Unload legacy plist path (idempotent)",
        command: shellLine("launchctl", "unload", targetPlist),
      });
      steps.push({
        id: "macos-remove-plist",
        kind: "delete",
        description: `Remove ${targetPlist}`,
        command: shellLine("rm", "-f", targetPlist),
        path: targetPlist,
      });
      for (const name of ["yoyo-agent", "yoyo-cli", "yoyo-tray"]) {
        steps.push({
          id: `macos-remove-link-${name}`,
          kind: "delete",
          description: `Remove /usr/local/bin/${name} symlink`,
          command: shellLine("rm", "-f", `/usr/local/bin/${name}`),
          path: `/usr/local/bin/${name}`,
        });
      }
      if (o.purge) {
        steps.push({
          id: "macos-purge-payload",
          kind: "rmdir",
          description: `Delete payload ${o.installDir}`,
          command: shellLine("rm", "-rf", o.installDir),
          path: o.installDir,
        });
        steps.push({
          id: "macos-purge-config",
          kind: "rmdir",
          description: `Delete config ${configDir}`,
          command: shellLine("rm", "-rf", configDir),
          path: configDir,
        });
        steps.push({
          id: "macos-purge-logs",
          kind: "rmdir",
          description: `Delete logs ${logDir}`,
          command: shellLine("rm", "-rf", logDir),
          path: logDir,
        });
      }
      steps.push({
        id: "macos-summary",
        kind: "note",
        description: o.purge
          ? "Uninstall plan complete (purge): LaunchAgent booted out; plist, symlinks, payload, config and logs removed."
          : "Uninstall plan complete: LaunchAgent booted out and plist/symlinks removed; payload/config/logs kept (purge=false).",
      });
      return steps;
    }

    steps.push({
      id: "macos-mkdir-payload",
      kind: "mkdir",
      description: `Create payload, log and LaunchAgents directories`,
      command: shellLine("mkdir", "-p", `${o.installDir}/packages`, `${o.installDir}/bin`, logDir, configDir, agentsDir),
      path: o.installDir,
    });
    for (const pkg of ["agent", "cli", "protocol", "server"]) {
      steps.push({
        id: `macos-copy-${pkg}`,
        kind: "copy",
        description: `Copy packages/${pkg} payload into ${o.installDir}`,
        command: shellLine("cp", "-R", `packages/${pkg}/.`, `${o.installDir}/packages/${pkg}/`),
        path: `${o.installDir}/packages/${pkg}`,
      });
    }
    steps.push({
      id: "macos-copy-desktop",
      kind: "copy",
      description: `Copy packages/desktop payload into ${o.installDir} (tray, when present)`,
      command: shellLine("cp", "-R", "packages/desktop/.", `${o.installDir}/packages/desktop/`),
      path: `${o.installDir}/packages/desktop`,
    });
    for (const name of ["yoyo-agent", "yoyo-cli", "yoyo-tray"]) {
      steps.push({
        id: `macos-launcher-${name}`,
        kind: "symlink",
        description: `Symlink /usr/local/bin/${name} -> ${o.installDir}/bin/${name}`,
        command: shellLine("ln", "-sfn", `${o.installDir}/bin/${name}`, `/usr/local/bin/${name}`),
        path: `/usr/local/bin/${name}`,
        target: `${o.installDir}/bin/${name}`,
      });
    }
    if (o.serverUrl) {
      steps.push({
        id: "macos-agent-env",
        kind: "write-file",
        description: `Write relay server URL to ${configDir}/agent.env`,
        path: `${configDir}/agent.env`,
        content: `YOYO_SERVER_URL=${o.serverUrl}\n`,
      });
    }
    steps.push({
      id: "macos-write-plist",
      kind: "write-file",
      description: `Install LaunchAgent plist ${MACOS_PLIST_NAME}`,
      path: targetPlist,
      content: macosPlistContent({
        installDir: o.installDir,
        nodeBin: o.nodeBin,
        logDir,
        serverUrl: o.serverUrl,
      }),
    });
    steps.push({
      id: "macos-bootout-stale",
      kind: "service",
      description: "Boot out any stale registration of the LaunchAgent (idempotent upgrade)",
      command: `launchctl bootout ${guiDomain}/${MACOS_LABEL}`,
    });
    steps.push({
      id: "macos-plutil-lint",
      kind: "exec",
      description: "Validate the generated plist",
      command: shellLine("plutil", "-lint", targetPlist),
    });
    steps.push({
      id: "macos-bootstrap",
      kind: "service",
      description: `Bootstrap LaunchAgent ${MACOS_LABEL} into the GUI domain`,
      command: `launchctl bootstrap ${guiDomain} ${shellQuote(targetPlist)}`,
    });
    steps.push({
      id: "macos-kickstart",
      kind: "service",
      description: `Kickstart ${MACOS_LABEL} (RunAtLoad agent)`,
      command: `launchctl kickstart -k ${guiDomain}/${MACOS_LABEL}`,
    });
    steps.push({
      id: "macos-tcc-guide",
      kind: "note",
      description:
        "TCC preflight: grant Screen Recording (Privacy_ScreenCapture) and Accessibility (Privacy_Accessibility) to YoYoRemote/agent in System Settings > Privacy & Security, then relaunch the agent. Microphone only if audio capture is used.",
    });
    steps.push({
      id: "macos-summary",
      kind: "note",
      description: `Install plan complete: ${MACOS_LABEL} bootstrapped (RunAtLoad, KeepAlive on failure, ThrottleInterval=${MACOS_THROTTLE_INTERVAL}s). Logs: ${logDir}/agent.err.log.`,
    });
    return steps;
  }

  #windowsSteps(o: ResolvedOptions): InstallerStep[] {
    const steps: InstallerStep[] = [];
    const installDir = o.installDir;
    const agentExe = `${installDir}\\yoyo-agent.exe`;
    const trayExe = `${installDir}\\yoyo-tray.exe`;

    if (o.action === "uninstall") {
      steps.push({
        id: "win-stop-agent",
        kind: "service",
        description: `Stop ${WINDOWS_AGENT_SERVICE} service (sc.exe stop)`,
        command: `sc.exe stop ${WINDOWS_AGENT_SERVICE}`,
      });
      steps.push({
        id: "win-delete-agent",
        kind: "service",
        description: `Delete ${WINDOWS_AGENT_SERVICE} service (sc.exe delete)`,
        command: `sc.exe delete ${WINDOWS_AGENT_SERVICE}`,
      });
      if (o.withServer) {
        steps.push({
          id: "win-stop-server",
          kind: "service",
          description: `Stop ${WINDOWS_SERVER_SERVICE} service (sc.exe stop)`,
          command: `sc.exe stop ${WINDOWS_SERVER_SERVICE}`,
        });
        steps.push({
          id: "win-delete-server",
          kind: "service",
          description: `Delete ${WINDOWS_SERVER_SERVICE} service (sc.exe delete)`,
          command: `sc.exe delete ${WINDOWS_SERVER_SERVICE}`,
        });
      }
      steps.push({
        id: "win-kill-processes",
        kind: "exec",
        description: "Stop running agent/tray processes",
        command: "taskkill /IM yoyo-agent.exe /F /T; taskkill /IM yoyo-tray.exe /F /T",
      });
      if (!o.skipFirewall) {
        steps.push({
          id: "win-remove-firewall",
          kind: "firewall",
          description: "Remove Windows Defender Firewall rule (netsh)",
          command: 'netsh advfirewall firewall delete rule name="YoYoRemote Agent"',
        });
      }
      steps.push({
        id: "win-remove-shortcut",
        kind: "shortcut",
        description: "Remove desktop shortcut (NSIS NSIS uninstall parity)",
        command: `${psLine("Remove-Item", "%USERPROFILE%\\Desktop\\YoYoRemote.lnk", "-Force", "-ErrorAction", "SilentlyContinue")}`,
        path: "%USERPROFILE%\\Desktop\\YoYoRemote.lnk",
      });
      steps.push({
        id: "win-remove-autostart",
        kind: "registry",
        description: "Remove per-user Run-key auto-start entry",
        command: psLine(
          "Remove-ItemProperty",
          "-Path",
          "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
          "-Name",
          "YoYoRemoteTray",
          "-ErrorAction",
          "SilentlyContinue",
        ),
      });
      steps.push({
        id: "win-delete-registry",
        kind: "registry",
        description: "Remove HKLM\\Software\\YoYoRemote\\Agent keys",
        command: psLine("Remove-Item", "-Recurse", "-Force", "HKLM:\\Software\\YoYoRemote\\Agent", "-ErrorAction", "SilentlyContinue"),
      });
      steps.push({
        id: "win-remove-payload",
        kind: "rmdir",
        description: `Delete payload ${installDir}`,
        command: psLine("Remove-Item", "-Recurse", "-Force", installDir),
        path: installDir,
      });
      if (o.purge) {
        steps.push({
          id: "win-purge-data",
          kind: "rmdir",
          description: "Delete user data under %ProgramData%\\YoYoRemote",
          command: psLine("Remove-Item", "-Recurse", "-Force", "%ProgramData%\\YoYoRemote"),
          path: "%ProgramData%\\YoYoRemote",
        });
      }
      steps.push({
        id: "win-summary",
        kind: "note",
        description: o.purge
          ? "Uninstall plan complete (purge): SCM service, firewall rule, shortcuts, Run key, registry and payload removed; user data purged."
          : `Uninstall plan complete: SCM service, firewall rule, shortcuts, Run key, registry and payload removed; user data under %ProgramData%\\YoYoRemote kept (purge=false).`,
      });
      return steps;
    }

    steps.push({
      id: "win-mkdir-payload",
      kind: "mkdir",
      description: `Create payload directory ${installDir}`,
      command: psLine("New-Item", "-ItemType", "Directory", "-Force", "-Path", installDir),
      path: installDir,
    });
    for (const pkg of ["agent", "cli", "protocol", "server", "desktop"]) {
      steps.push({
        id: `win-copy-${pkg}`,
        kind: "copy",
        description: `Copy packages\\${pkg} payload into ${installDir}`,
        command: `Copy-Item -Recurse -Force "packages\\${pkg}\\*" "${installDir}\\packages\\${pkg}"`,
        path: `${installDir}\\packages\\${pkg}`,
      });
    }
    steps.push({
      id: "win-icacls",
      kind: "exec",
      description: "Set ACLs on the install directory (icacls; replaces any third-party ACL plugin)",
      command: `icacls "${installDir}" /grant Users:RX Administrators:F SYSTEM:F /T /Q`,
    });
    const scCmds = windowsScCommands({
      installDir,
      nodeBin: o.nodeBin,
      serverUrl: o.serverUrl,
      withServer: o.withServer,
    });
    scCmds.forEach((cmd, i) => {
      steps.push({
        id: `win-sc-${i}`,
        kind: "service",
        description: `Register/start service via native sc.exe (${cmd.split(" ").slice(0, 2).join(" ")})`,
        command: cmd,
      });
    });
    if (!o.skipFirewall) {
      steps.push({
        id: "win-add-firewall",
        kind: "firewall",
        description: "Add inbound Windows Defender Firewall rule for the agent binary (netsh)",
        command: `netsh advfirewall firewall add rule name="YoYoRemote Agent" dir=in action=allow protocol=TCP program="${agentExe}" profile=private,domain enable=yes`,
      });
    }
    steps.push({
      id: "win-shortcut-desktop",
      kind: "shortcut",
      description: "Create desktop shortcut to the tray (AUMID com.yoyoremote.tray stamped by tray)",
      command: `CreateShortCut "%USERPROFILE%\\Desktop\\YoYoRemote.lnk" -> "${trayExe}" (NSIS parity)`,
      path: "%USERPROFILE%\\Desktop\\YoYoRemote.lnk",
    });
    steps.push({
      id: "win-autostart-runkey",
      kind: "registry",
      description: "Register per-user auto-start (HKCU Run key, tray --auto-run)",
      command: psLine(
        "Set-ItemProperty",
        "-Path",
        "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
        "-Name",
        "YoYoRemoteTray",
        "-Value",
        `"${trayExe}" --auto-run`,
      ),
    });
    steps.push({
      id: "win-summary",
      kind: "note",
      description: `Install plan complete: ${WINDOWS_AGENT_SERVICE} registered via sc.exe (delayed-auto, failure restart/${WINDOWS_FAILURE_RESTART_MS}ms)${o.withServer ? " + relay server service" : ""}${o.serverUrl ? `, relay ${o.serverUrl}` : ""}${o.skipFirewall ? ", firewall skipped" : ", firewall rule added"}. Verify: Get-Service ${WINDOWS_AGENT_SERVICE}.`,
    });
    return steps;
  }
}
