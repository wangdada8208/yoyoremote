import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  InstallerPlanBuilder,
  buildServiceStatus,
  defaultInstallDir,
  isHostServiceStatusMsg,
  linuxAgentUnitContent,
  macosPlistContent,
  shellLine,
  shellQuote,
  windowsScCommands,
  MACOS_LABEL,
  MACOS_PLIST_NAME,
  UDEV_RULE_PATH,
  UDEV_RULE_CONTENT,
  WINDOWS_AGENT_SERVICE,
} from "../packages/desktop/src/installer-engine.ts";
import { isHostServiceStatusMsg as protocolIsHostServiceStatusMsg } from "../packages/protocol/src/v9-types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LINUX_SH = join(ROOT, "scripts/install-linux.sh");
const MACOS_SH = join(ROOT, "scripts/install-macos.sh");
const WIN_PS1 = join(ROOT, "scripts/install-windows.ps1");
const PLIST = join(ROOT, "deploy/com.yoyoremote.agent.plist");
const NSI = join(ROOT, "deploy/yoyoremote-v9.nsi");

function readUtf8(path: string): string {
  return readFileSync(path, "utf8");
}

function runShell(script: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("bash", [script, ...args], { encoding: "utf8", timeout: 30_000 });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("v9 installer scripts exist with required flags", () => {
  it("install-linux.sh documents --user/--system/--uninstall/--dry-run/--server", () => {
    const src = readUtf8(LINUX_SH);
    assert.match(src, /set -euo pipefail/);
    for (const flag of ["--user", "--system", "--uninstall", "--dry-run", "--server", "--purge"]) {
      assert.ok(src.includes(flag), `install-linux.sh should mention ${flag}`);
    }
    assert.match(src, /systemd/);
    assert.match(src, /yoyoremote-agent\.service/);
    assert.match(src, /yoyoremote-tray\.service/);
    assert.match(src, /uinput/);
    assert.ok(src.includes(UDEV_RULE_PATH), "linux installer should install the uinput udev rule");
    assert.match(src, /systemctl/);
    assert.match(src, /yoyo-cli/);
    assert.match(src, /yoyo-tray/);
    assert.match(src, /ln -sfn/);
  });

  it("install-macos.sh documents --uninstall/--dry-run/--server and launchd flow", () => {
    const src = readUtf8(MACOS_SH);
    assert.match(src, /set -euo pipefail/);
    for (const flag of ["--uninstall", "--dry-run", "--server"]) {
      assert.ok(src.includes(flag), `install-macos.sh should mention ${flag}`);
    }
    assert.match(src, /launchctl bootstrap/);
    assert.match(src, /launchctl bootout/);
    assert.match(src, /LaunchAgents/);
    assert.match(src, /com\.yoyoremote\.agent\.plist/);
    assert.match(src, /Screen Recording/i);
    assert.match(src, /Accessibility/);
    assert.match(src, /x-apple\.systempreferences/);
    assert.match(src, /plutil -lint/);
  });

  it("install-windows.ps1 uses native sc.exe with delayed-auto + failure recovery, no SimpleSC.dll", () => {
    const src = readUtf8(WIN_PS1);
    assert.match(src, /\[CmdletBinding\(\)\]/);
    for (const token of ["-Uninstall", "-DryRun", "-Server", "-AddFirewallRule"]) {
      assert.ok(src.includes(token), `install-windows.ps1 should expose ${token}`);
    }
    assert.match(src, /sc\.exe/);
    assert.match(src, /delayed-auto/);
    assert.match(src, /failure/);
    assert.match(src, /restart\/60000/);
    assert.match(src, /netsh advfirewall firewall/);
    assert.match(src, /YoYoRemoteAgent/);
    // Zero unsigned third-party DLL debt: the legacy Delphi plugin must never
    // be loaded. (The word may appear in explanatory comments only with NO.)
    const loadsPlugin = /SimpleSC\.dll(?![^\n]*\b(NO|never|not|do not|without|replacing)\b)/i.test(src);
    assert.equal(loadsPlugin, false, "install-windows.ps1 must not load SimpleSC.dll");
    assert.ok(!/LoadLibrary|DllImport|Add-Type[^)]*\.dll/i.test(src), "no native DLL loading in PowerShell installer");
  });

  it("yoyoremote-v9.nsi is a clean-room NSIS script (stock helpers only)", () => {
    const src = readUtf8(NSI);
    assert.match(src, /Unicode true/);
    assert.match(src, /MUI2\.nsh/);
    assert.match(src, /sc\.exe create/);
    assert.match(src, /sc\.exe delete/);
    assert.match(src, /delayed-auto/);
    assert.match(src, /restart\/60000/);
    assert.match(src, /netsh advfirewall firewall add rule/);
    assert.match(src, /icacls/);
    assert.match(src, /Uninstall\.exe/);
    assert.match(src, /YoYoRemoteAgent/);
    assert.match(src, /CreateShortCut/);
    assert.match(src, /WriteUninstaller/);
    assert.match(src, /HKLM/);
    // No unsigned third-party DLL plugin invocations.
    assert.ok(!/SimpleSC::|AccessControl::|ShellExecAsUser::/i.test(src), "NSIS must not call SimpleSC/AccessControl/ShellExecAsUser plugins");
    assert.ok(!/UURemoteHelper/i.test(src), "NSIS must not bundle the vendor helper plugin");
  });
});

describe("bash syntax + dry-run execution", () => {
  it("bash -n passes on install-linux.sh", () => {
    const res = spawnSync("bash", ["-n", LINUX_SH], { encoding: "utf8", timeout: 30_000 });
    assert.equal(res.status, 0, `bash -n failed: ${res.stderr}`);
  });

  it("bash -n passes on install-macos.sh", () => {
    const res = spawnSync("bash", ["-n", MACOS_SH], { encoding: "utf8", timeout: 30_000 });
    assert.equal(res.status, 0, `bash -n failed: ${res.stderr}`);
  });

  it("install-linux.sh --dry-run prints a systemd plan and changes nothing", () => {
    const res = runShell(LINUX_SH, ["--dry-run"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\[dry-run\]/);
    assert.match(res.stdout, /systemctl .*daemon-reload/);
    assert.match(res.stdout, /yoyoremote-agent\.service/);
    assert.match(res.stdout, /yoyoremote-tray\.service/);
    assert.match(res.stdout, /yoyo-cli/);
    assert.match(res.stdout, /yoyo-tray/);
    assert.match(res.stdout, /no changes were made/);
  });

  it("install-linux.sh --dry-run --system shows the udev uinput rule", () => {
    const res = runShell(LINUX_SH, ["--dry-run", "--system"]);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes(UDEV_RULE_PATH), "dry-run system plan should include the udev rule path");
    assert.ok(res.stdout.includes(UDEV_RULE_CONTENT.slice(0, 30)), "dry-run should show uinput rule content");
    assert.match(res.stdout, /udevadm control --reload-rules/);
  });

  it("install-linux.sh --dry-run --server includes the relay server unit", () => {
    const res = runShell(LINUX_SH, ["--dry-run", "--server"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /yoyoremote-server\.service/);
  });

  it("install-linux.sh --dry-run --uninstall prints disable/remove plan", () => {
    const res = runShell(LINUX_SH, ["--dry-run", "--uninstall"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /disable --now/);
    assert.match(res.stdout, /daemon-reload/);
  });

  it("install-macos.sh --dry-run prints a launchd bootstrap plan", () => {
    const res = runShell(MACOS_SH, ["--dry-run"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\[dry-run\]/);
    assert.match(res.stdout, /launchctl bootstrap/);
    assert.match(res.stdout, /launchctl kickstart/);
    assert.ok(res.stdout.includes(MACOS_PLIST_NAME), "dry-run should reference the LaunchAgent plist");
    assert.match(res.stdout, /Screen Recording/);
    assert.match(res.stdout, /Accessibility/);
    assert.match(res.stdout, /no changes were made/);
  });

  it("install-macos.sh --dry-run --uninstall prints bootout plan", () => {
    const res = runShell(MACOS_SH, ["--dry-run", "--uninstall"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /launchctl bootout/);
  });

  it("installers reject unknown options with exit code 2", () => {
    assert.equal(runShell(LINUX_SH, ["--bogus-option-xyz"]).status, 2);
    assert.equal(runShell(MACOS_SH, ["--bogus-option-xyz"]).status, 2);
  });
});

describe("launchd plist structural validation", () => {
  const plist = readUtf8(PLIST);

  it("is a valid Apple plist skeleton with required keys", () => {
    assert.match(plist, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(plist, /<plist version="1\.0">/);
    assert.match(plist, /<!DOCTYPE plist PUBLIC/);
    assert.match(plist, /<dict>/);
    assert.match(plist, /<\/plist>/);
    for (const key of ["Label", "ProgramArguments", "RunAtLoad", "KeepAlive", "ThrottleInterval", "StandardOutPath", "StandardErrorPath"]) {
      assert.ok(plist.includes(`<key>${key}</key>`), `plist should contain <key>${key}</key>`);
    }
    assert.ok(plist.includes(MACOS_LABEL), "plist Label should be com.yoyoremote.agent");
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
    assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
  });

  it("ProgramArguments points at the agent entry point", () => {
    const block = plist.slice(plist.indexOf("<key>ProgramArguments</key>"));
    const arr = block.slice(0, block.indexOf("</array>"));
    assert.match(arr, /<string>[^<]*node<\/string>/);
    assert.match(arr, /packages\/agent\/src\/index\.ts/);
  });

  it("macosPlistContent() generates the same structure", () => {
    const rendered = macosPlistContent({
      installDir: "/usr/local/lib/yoyoremote",
      nodeBin: "/opt/homebrew/bin/node",
      logDir: "/Users/test/Library/Logs/YoYoRemote",
      serverUrl: "ws://relay.example:8787",
    });
    assert.ok(rendered.includes(MACOS_LABEL));
    assert.match(rendered, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(rendered, /<key>ThrottleInterval<\/key>/);
    assert.ok(rendered.includes("ws://relay.example:8787"), "server URL should be baked into ProgramArguments");
    assert.match(rendered, /agent\.err\.log/);
  });
});

describe("InstallerPlanBuilder", () => {
  it("builds a Linux systemd install plan (user scope)", () => {
    const plan = new InstallerPlanBuilder({ platform: "linux", scope: "user" }).buildPlan();
    assert.equal(plan.platform, "linux");
    assert.equal(plan.action, "install");
    assert.equal(plan.serviceManager, "systemd");
    assert.equal(plan.serviceName, "yoyoremote-agent.service");
    assert.equal(plan.autoStart, true);
    assert.equal(plan.dryRun, true);
    const cmds = plan.steps.map((s) => s.command ?? "").join("\n");
    assert.match(cmds, /systemctl .*daemon-reload/);
    assert.match(cmds, /systemctl .*enable --now/);
    const writes = plan.steps.filter((s) => s.kind === "write-file").map((s) => s.path ?? "");
    assert.ok(writes.some((p) => p.endsWith("yoyoremote-agent.service")));
    assert.ok(writes.some((p) => p.endsWith("yoyoremote-tray.service")));
    const agentUnit = plan.steps.find((s) => s.path?.endsWith("yoyoremote-agent.service"));
    assert.ok(agentUnit?.content?.includes("Restart=on-failure"));
    assert.ok(agentUnit?.content?.includes("RestartSec=5"));
  });

  it("builds a Linux system plan with the uinput udev rule", () => {
    const plan = new InstallerPlanBuilder({ platform: "linux", scope: "system" }).buildPlan();
    const udev = plan.steps.find((s) => s.path === UDEV_RULE_PATH);
    assert.ok(udev, "system plan should install the udev rule");
    assert.ok(udev.content?.includes("uinput"));
    const cmds = plan.steps.map((s) => s.command ?? "").join("\n");
    assert.match(cmds, /udevadm control --reload-rules/);
  });

  it("builds a Linux uninstall plan without purge by default", () => {
    const plan = new InstallerPlanBuilder({ platform: "linux", action: "uninstall" }).buildPlan();
    assert.equal(plan.action, "uninstall");
    assert.equal(plan.autoStart, false);
    const cmds = plan.steps.map((s) => s.command ?? "").join("\n");
    assert.match(cmds, /systemctl .*disable --now/);
    assert.ok(!cmds.includes("rm -rf"), "non-purge uninstall must keep user data");
  });

  it("builds a macOS launchd install plan with TCC guidance", () => {
    const plan = new InstallerPlanBuilder({ platform: "darwin", withServer: true, serverUrl: "ws://r:8787" }).buildPlan();
    assert.equal(plan.serviceManager, "launchd");
    assert.equal(plan.serviceName, MACOS_LABEL);
    const cmds = plan.steps.map((s) => s.command ?? "").join("\n");
    assert.match(cmds, /launchctl bootstrap/);
    assert.match(cmds, /launchctl kickstart/);
    const plistStep = plan.steps.find((s) => s.path?.endsWith(MACOS_PLIST_NAME));
    assert.ok(plistStep, "plan should write the LaunchAgent plist");
    assert.ok(plistStep.content?.includes(MACOS_LABEL));
    assert.ok(plistStep.content?.includes("ws://r:8787"));
    const notes = plan.steps.filter((s) => s.kind === "note").map((s) => s.description).join("\n");
    assert.match(notes, /Screen Recording/);
    assert.match(notes, /Accessibility/);
  });

  it("builds a Windows SCM install plan with sc.exe + firewall, no SimpleSC", () => {
    const plan = new InstallerPlanBuilder({ platform: "win32", withServer: true }).buildPlan();
    assert.equal(plan.serviceManager, "windows_scm");
    assert.equal(plan.serviceName, WINDOWS_AGENT_SERVICE);
    const cmds = plan.steps.map((s) => s.command ?? "").join("\n");
    assert.match(cmds, new RegExp(`sc\\.exe create ${WINDOWS_AGENT_SERVICE}`));
    assert.match(cmds, /start= delayed-auto/);
    assert.match(cmds, /failure .* restart\/60000/);
    assert.match(cmds, /YoYoRemoteServer/);
    assert.match(cmds, /netsh advfirewall firewall add rule/);
    assert.match(cmds, /icacls/);
    assert.ok(!cmds.toLowerCase().includes("simplesc"), "plan must never reference SimpleSC.dll");
    const shellFree = plan.steps.every((s) => !/systemctl|launchctl/.test(s.command ?? ""));
    assert.equal(shellFree, true);
  });

  it("builds a Windows uninstall plan (sc.exe delete + firewall delete)", () => {
    const plan = new InstallerPlanBuilder({ platform: "win32", action: "uninstall" }).buildPlan();
    const cmds = plan.steps.map((s) => s.command ?? "").join("\n");
    assert.match(cmds, /sc\.exe stop YoYoRemoteAgent/);
    assert.match(cmds, /sc\.exe delete YoYoRemoteAgent/);
    assert.match(cmds, /netsh advfirewall firewall delete rule/);
  });

  it("windowsScCommands() emits delayed-auto + failure recovery lines", () => {
    const cmds = windowsScCommands({ installDir: "C:\\Program Files\\YoYoRemote", nodeBin: "C:\\node\\node.exe", withServer: true });
    assert.ok(cmds.some((c) => c.includes("create YoYoRemoteAgent") && c.includes("delayed-auto")));
    assert.ok(cmds.some((c) => c.startsWith("sc.exe failure YoYoRemoteAgent") && c.includes("restart/60000")));
    assert.ok(cmds.some((c) => c.includes("create YoYoRemoteServer")));
    assert.ok(cmds.every((c) => c.startsWith("sc.exe ")));
  });

  it("linuxAgentUnitContent() mirrors the systemd unit contract", () => {
    const unit = linuxAgentUnitContent({
      installDir: "/usr/local/lib/yoyoremote",
      nodeBin: "/usr/bin/node",
      configDir: "/etc/yoyoremote",
      scope: "system",
      serverUrl: "ws://relay:8787",
    });
    assert.match(unit, /\[Unit\]/);
    assert.match(unit, /Restart=on-failure/);
    assert.match(unit, /WantedBy=multi-user\.target/);
    assert.ok(unit.includes("ws://relay:8787"));
  });

  it("renderShell/renderPowerShell return executable command lines", () => {
    const linux = new InstallerPlanBuilder({ platform: "linux-nonsense" as never });
    void linux; // platform guard exercised below with real platforms
    const l = new InstallerPlanBuilder({ platform: "linux" });
    const shellCmds = l.renderShell();
    assert.ok(shellCmds.length > 0);
    assert.ok(shellCmds.some((c) => c.startsWith("systemctl")));
    const w = new InstallerPlanBuilder({ platform: "win32" });
    const psCmds = w.renderPowerShell();
    assert.ok(psCmds.some((c) => c.startsWith("sc.exe")));
  });

  it("shellQuote/shellLine produce safe POSIX quoting", () => {
    assert.equal(shellQuote("plain-ok_1.txt"), "plain-ok_1.txt");
    assert.equal(shellQuote("a b"), "'a b'");
    assert.equal(shellQuote("it's"), `'it'\\''s'`);
    assert.equal(shellLine("echo", "hello world"), "echo 'hello world'");
  });

  it("defaultInstallDir matches the installer defaults", () => {
    assert.equal(defaultInstallDir("linux", "system"), "/usr/local/lib/yoyoremote");
    assert.equal(defaultInstallDir("linux", "user", "/home/u"), "/home/u/.local/lib/yoyoremote");
    assert.equal(defaultInstallDir("darwin", "user"), "/usr/local/lib/yoyoremote");
    assert.equal(defaultInstallDir("win32", "system"), "C:\\Program Files\\YoYoRemote");
  });
});

describe("host.service.status builder", () => {
  it("buildServiceStatus produces protocol-valid messages for every platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const msg = buildServiceStatus({
        deviceId: "dev-installer-1",
        platform,
        installed: true,
        running: true,
        autoStart: true,
        uptimeSec: 3661,
      });
      assert.equal(isHostServiceStatusMsg(msg), true, `${platform} status should validate`);
      assert.equal(protocolIsHostServiceStatusMsg(msg), true, `${platform} status should validate via protocol`);
      assert.equal(msg.v, 1);
      assert.equal(msg.type, "host.service.status");
      assert.equal(msg.deviceId, "dev-installer-1");
      assert.equal(msg.version, "9.0.0");
      assert.equal(msg.uptimeSec, 3661);
    }
    assert.equal(
      buildServiceStatus({ deviceId: "d", platform: "linux", installed: true, running: true, autoStart: true }).serviceManager,
      "systemd",
    );
    assert.equal(
      buildServiceStatus({ deviceId: "d", platform: "darwin", installed: true, running: true, autoStart: true }).serviceManager,
      "launchd",
    );
    assert.equal(
      buildServiceStatus({ deviceId: "d", platform: "win32", installed: true, running: true, autoStart: true }).serviceManager,
      "windows_scm",
    );
  });

  it("InstallerPlanBuilder.buildServiceStatus reflects install vs uninstall", () => {
    const hired = new InstallerPlanBuilder({ platform: "win32" }).buildServiceStatus("dev-2");
    assert.equal(hired.installed, true);
    assert.equal(hired.running, true);
    assert.equal(hired.autoStart, true);
    assert.equal(isHostServiceStatusMsg(hired), true);
    const fired = new InstallerPlanBuilder({ platform: "linux", action: "uninstall" }).buildServiceStatus("dev-2");
    assert.equal(fired.installed, false);
    assert.equal(fired.running, false);
    assert.equal(fired.autoStart, false);
    assert.equal(isHostServiceStatusMsg(fired), true);
  });

  it("rejects malformed status payloads", () => {
    assert.equal(isHostServiceStatusMsg(null), false);
    assert.equal(isHostServiceStatusMsg({ v: 1, type: "host.service.status" }), false);
    assert.equal(
      isHostServiceStatusMsg({
        v: 2, type: "host.service.status", deviceId: "d", installed: true, running: true,
        serviceManager: "systemd", autoStart: true, version: "9.0.0", uptimeSec: 0,
      }),
      false,
    );
    assert.equal(
      isHostServiceStatusMsg({
        v: 1, type: "host.service.status", deviceId: "d", installed: true, running: true,
        serviceManager: "bogus-manager", autoStart: true, version: "9.0.0", uptimeSec: 0,
      }),
      false,
    );
  });

  it("all owned files exist", () => {
    for (const p of [LINUX_SH, MACOS_SH, WIN_PS1, PLIST, NSI]) {
      assert.ok(existsSync(p), `expected ${p} to exist`);
    }
    assert.ok(existsSync(join(ROOT, "packages/desktop/src/installer-engine.ts")));
  });
});
