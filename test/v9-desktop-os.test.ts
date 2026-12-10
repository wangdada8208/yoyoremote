import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AUTOSTART_LINUX_DESKTOP_FILE,
  AUTOSTART_MACOS_LABEL,
  AUTOSTART_MACOS_PLIST_FILE,
  AUTOSTART_SYSTEMD_UNIT,
  AUTOSTART_WINDOWS_RUN_KEY,
  AUTOSTART_WINDOWS_RUN_VALUE,
  AutoStartManager,
  buildLinuxDesktopEntry,
  buildMacLaunchAgentPlist,
  buildSystemdUnit,
  buildWindowsRunAddCommand,
  buildWindowsRunDeleteCommand,
  buildWindowsRunQueryCommand,
  buildWindowsRunValue,
  createAutoStartManager,
  normalizeAutoStartPlatform,
  quoteDesktopExecArg,
  resolveAutoStartPaths,
  type AutoStartCommandSpec,
} from "../packages/desktop/src/autostart.ts";
import {
  LINUX_UINPUT_REMEDIATIONS,
  MACOS_REMEDIATION,
  inspectOsPermissions,
  inspectOsPermissionsDetailed,
  linuxPipewireSocketPresent,
  linuxPulseSocketPresent,
  normalizeOsPermissionsPlatform,
  resolveLinuxSessionKind,
  type OsProbeRunner,
} from "../packages/desktop/src/tcc-permissions.ts";
import {
  isHostPermissionsReportMsg,
  isV9ControlMessage,
  type HostPermissionsReportMsg,
} from "../packages/protocol/src/v9-types.ts";

async function tempHome(prefix = "yoyo-autostart-"): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

function assertValidReport(r: HostPermissionsReportMsg): void {
  assert.equal(r.v, 1);
  assert.equal(r.type, "host.permissions.report");
  assert.ok(isHostPermissionsReportMsg(r), `report must validate: ${JSON.stringify(r)}`);
  assert.ok(isV9ControlMessage(r));
  assert.ok(r.deviceId.length > 0);
  assert.ok(r.platform.length > 0);
}

// ===========================================================================
// autostart.ts — pure builders
// ===========================================================================

describe("v9 desktop OS — pure autostart builders", () => {
  it("normalises platform spellings", () => {
    assert.equal(normalizeAutoStartPlatform("linux"), "linux");
    assert.equal(normalizeAutoStartPlatform("darwin"), "macos");
    assert.equal(normalizeAutoStartPlatform("macos"), "macos");
    assert.equal(normalizeAutoStartPlatform("win32"), "windows");
    assert.equal(normalizeAutoStartPlatform("windows"), "windows");
    assert.throws(() => normalizeAutoStartPlatform("freebsd"), /unsupported platform/);
  });

  it("builds an XDG desktop entry with a quoted --auto-run Exec line", () => {
    const entry = buildLinuxDesktopEntry({
      execPath: "/usr/local/bin/yoyo-tray",
      execArgs: ["--server", "ws://relay.example:8443"],
    });
    assert.ok(entry.startsWith("[Desktop Entry]\n"));
    assert.match(entry, /^Type=Application$/m);
    assert.match(entry, /^Exec=\/usr\/local\/bin\/yoyo-tray --auto-run --server ws:\/\/relay\.example:8443$/m);
    assert.match(entry, /^X-GNOME-Autostart-enabled=true$/m);
    assert.match(entry, /^Categories=Network;RemoteAccess;$/m);
  });

  it("quotes desktop Exec tokens containing spaces or quotes", () => {
    assert.equal(quoteDesktopExecArg("/usr/local/bin/yoyo-tray"), "/usr/local/bin/yoyo-tray");
    assert.equal(quoteDesktopExecArg("/opt/my app/yoyo tray"), '"/opt/my app/yoyo tray"');
    assert.equal(quoteDesktopExecArg('say "hi"'), '"say \\"hi\\""');
    const entry = buildLinuxDesktopEntry({ execPath: "/opt/my app/yoyo tray" });
    assert.match(entry, /Exec="\/opt\/my app\/yoyo tray" --auto-run/);
  });

  it("builds a systemd --user unit", () => {
    const unit = buildSystemdUnit({ execPath: "/usr/local/bin/yoyo-tray" });
    assert.match(unit, /\[Unit\]/);
    assert.match(unit, /^ExecStart=\/usr\/local\/bin\/yoyo-tray --auto-run$/m);
    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(unit, /^WantedBy=default\.target$/m);
  });

  it("builds a macOS LaunchAgent plist", () => {
    const plist = buildMacLaunchAgentPlist({
      execPath: "/usr/local/bin/yoyo-tray",
      execArgs: ["--server", "ws://relay.example:8443"],
      logDir: "/tmp/home/Library/Logs/YoYoRemote",
    });
    assert.match(plist, new RegExp(`<string>${AUTOSTART_MACOS_LABEL}</string>`));
    assert.match(plist, /<string>\/usr\/local\/bin\/yoyo-tray<\/string>/);
    assert.match(plist, /<string>--auto-run<\/string>/);
    assert.match(plist, /<string>ws:\/\/relay\.example:8443<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
    assert.match(plist, /agent\.out\.log/);
    assert.match(plist, /agent\.err\.log/);
  });

  it("escapes XML special characters in plist values", () => {
    const plist = buildMacLaunchAgentPlist({
      execPath: "/usr/local/bin/yoyo&<tray>",
      logDir: "/tmp/a&b",
    });
    assert.ok(!plist.includes("/usr/local/bin/yoyo&<tray>"));
    assert.match(plist, /yoyo&amp;&lt;tray&gt;/);
  });

  it("builds the Windows Run-key reg.exe add/delete/query specs", () => {
    assert.equal(
      buildWindowsRunValue("C:\\Program Files\\YoYoRemote\\yoyo-tray.exe"),
      '"C:\\Program Files\\YoYoRemote\\yoyo-tray.exe" --auto-run',
    );
    const add = buildWindowsRunAddCommand({
      execPath: "C:\\Program Files\\YoYoRemote\\yoyo-tray.exe",
      execArgs: ["--user", "alice"],
    });
    assert.equal(add.cmd, "reg.exe");
    assert.deepEqual(add.args.slice(0, 2), ["add", AUTOSTART_WINDOWS_RUN_KEY]);
    assert.ok(add.args.includes(AUTOSTART_WINDOWS_RUN_VALUE));
    assert.ok(add.args.includes("REG_SZ"));
    assert.ok(add.args.join(" ").includes("--auto-run"));
    assert.ok(add.args.join(" ").includes("--user alice"));

    const del = buildWindowsRunDeleteCommand({});
    assert.equal(del.cmd, "reg.exe");
    assert.deepEqual(del.args, ["delete", AUTOSTART_WINDOWS_RUN_KEY, "/v", AUTOSTART_WINDOWS_RUN_VALUE, "/f"]);

    const q = buildWindowsRunQueryCommand({});
    assert.deepEqual(q.args, ["query", AUTOSTART_WINDOWS_RUN_KEY, "/v", AUTOSTART_WINDOWS_RUN_VALUE]);
  });

  it("resolves autostart paths under an explicit homeDir (hermetic)", () => {
    const linux = resolveAutoStartPaths({ platform: "linux", homeDir: "/tmp/home-test" });
    assert.equal(
      linux.desktopPath,
      path.join("/tmp/home-test", ".config", "autostart", AUTOSTART_LINUX_DESKTOP_FILE),
    );
    assert.equal(
      linux.systemdUnitPath,
      path.join("/tmp/home-test", ".config", "systemd", "user", AUTOSTART_SYSTEMD_UNIT),
    );

    const mac = resolveAutoStartPaths({ platform: "macos", homeDir: "/tmp/home-test" });
    assert.equal(
      mac.launchAgentPath,
      path.join("/tmp/home-test", "Library", "LaunchAgents", AUTOSTART_MACOS_PLIST_FILE),
    );
    assert.equal(mac.logDir, path.join("/tmp/home-test", "Library", "Logs", "YoYoRemote"));

    const win = resolveAutoStartPaths({ platform: "windows", homeDir: "/tmp/home-test" });
    assert.equal(win.platform, "windows");
    assert.equal(win.desktopPath, undefined);
  });

  it("honours XDG_CONFIG_HOME only when no explicit homeDir is given", () => {
    const withXdg = resolveAutoStartPaths({
      platform: "linux",
      env: { XDG_CONFIG_HOME: "/xdg/custom" },
    });
    assert.equal(withXdg.configDir, "/xdg/custom");
    const withHome = resolveAutoStartPaths({
      platform: "linux",
      homeDir: "/tmp/home-test",
      env: { XDG_CONFIG_HOME: "/xdg/custom" },
    });
    assert.equal(withHome.configDir, path.join("/tmp/home-test", ".config"));
  });
});

// ===========================================================================
// autostart.ts — manager plans + execution (temp-dir / dry-run paths)
// ===========================================================================

describe("v9 desktop OS — AutoStartManager plans", () => {
  it("plans Linux enable as XDG entry + systemd unit + daemon-reload + enable", async () => {
    const home = await tempHome();
    try {
      const mgr = createAutoStartManager({
        platform: "linux",
        homeDir: home,
        execPath: "/usr/local/bin/yoyo-tray",
        dryRun: true,
      });
      const plan = mgr.planEnable();
      assert.equal(plan.platform, "linux");
      assert.equal(plan.dryRun, true);
      assert.deepEqual(
        plan.actions.map((a) => a.kind),
        ["write_file", "write_file", "exec", "exec"],
      );
      const [desktop, unit, reload, enable] = plan.actions;
      assert.equal(desktop.kind, "write_file");
      if (desktop.kind === "write_file") {
        assert.ok(desktop.path.endsWith(path.join(".config", "autostart", AUTOSTART_LINUX_DESKTOP_FILE)));
        assert.match(desktop.content, /--auto-run/);
      }
      assert.equal(unit.kind, "write_file");
      if (unit.kind === "write_file") {
        assert.ok(unit.path.endsWith(path.join(".config", "systemd", "user", AUTOSTART_SYSTEMD_UNIT)));
        assert.match(unit.content, /WantedBy=default\.target/);
      }
      assert.equal(enable.kind, "exec");
      if (enable.kind === "exec") {
        assert.equal(enable.cmd, "systemctl");
        assert.deepEqual(enable.args, ["--user", "enable", AUTOSTART_SYSTEMD_UNIT]);
      }
      assert.equal(reload.kind, "exec");
      if (reload.kind === "exec") assert.deepEqual(reload.args, ["--user", "daemon-reload"]);

      const disable = mgr.planDisable();
      assert.deepEqual(
        disable.actions.map((a) => a.kind),
        ["exec", "delete_file", "delete_file", "exec"],
      );
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it("plans macOS enable as LaunchAgent plist + launchctl bootstrap", async () => {
    const home = await tempHome();
    try {
      const mgr = new AutoStartManager({
        platform: "darwin",
        homeDir: home,
        execPath: "/usr/local/lib/yoyoremote/yoyo-tray",
        guiUid: 501,
        dryRun: true,
      });
      const plan = mgr.planEnable();
      assert.equal(plan.platform, "macos");
      assert.equal(plan.actions.length, 2);
      const [plist, boot] = plan.actions;
      assert.equal(plist.kind, "write_file");
      if (plist.kind === "write_file") {
        assert.ok(plist.path.endsWith(path.join("Library", "LaunchAgents", AUTOSTART_MACOS_PLIST_FILE)));
        assert.match(plist.content, new RegExp(AUTOSTART_MACOS_LABEL));
      }
      assert.equal(boot.kind, "exec");
      if (boot.kind === "exec") {
        assert.equal(boot.cmd, "launchctl");
        assert.deepEqual(boot.args.slice(0, 2), ["bootstrap", "gui/501"]);
        assert.ok(boot.args[2].endsWith(AUTOSTART_MACOS_PLIST_FILE));
      }

      const disable = mgr.planDisable();
      assert.equal(disable.actions[0].kind, "exec");
      const first = disable.actions[0];
      if (first.kind === "exec") {
        assert.deepEqual(first.args, ["bootout", `gui/501/${AUTOSTART_MACOS_LABEL}`]);
      }
      assert.equal(disable.actions[1].kind, "delete_file");
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it("plans Windows enable/disable as reg.exe specs", () => {
    const calls: AutoStartCommandSpec[] = [];
    const mgr = new AutoStartManager({
      platform: "windows",
      execPath: "C:\\Program Files\\YoYoRemote\\yoyo-tray.exe",
      dryRun: true,
      executor: (spec) => {
        calls.push(spec);
        return { ok: true };
      },
    });
    const plan = mgr.planEnable();
    assert.equal(plan.platform, "windows");
    assert.equal(plan.actions.length, 1);
    const a = plan.actions[0];
    assert.equal(a.kind, "exec");
    if (a.kind === "exec") {
      assert.equal(a.cmd, "reg.exe");
      assert.equal(a.args[0], "add");
      assert.equal(a.args[1], AUTOSTART_WINDOWS_RUN_KEY);
    }
    const disable = mgr.planDisable();
    assert.equal(disable.actions[0].kind, "exec");
    const d0 = disable.actions[0];
    if (d0.kind === "exec") assert.equal(d0.args[0], "delete");

    // Dry-run must not invoke the executor.
    mgr.enable();
    mgr.disable();
    assert.equal(calls.length, 0);
  });

  it("describeEnableCommand returns the installer command per platform", () => {
    const win = new AutoStartManager({ platform: "win32", execPath: "C:\\yoyo-tray.exe" });
    const w = win.describeEnableCommand();
    assert.equal(w?.cmd, "reg.exe");
    assert.equal(w?.args[0], "add");

    const lin = new AutoStartManager({ platform: "linux" });
    assert.equal(lin.describeEnableCommand()?.cmd, "systemctl");

    const mac = new AutoStartManager({ platform: "darwin", homeDir: "/tmp/h", guiUid: 502 });
    const m = mac.describeEnableCommand();
    assert.equal(m?.cmd, "launchctl");
    assert.deepEqual(m?.args.slice(0, 2), ["bootstrap", "gui/502"]);
  });
});

describe("v9 desktop OS — AutoStartManager execution (temp dir)", () => {
  it("writes and removes the XDG desktop entry + systemd unit in a temp home", async () => {
    const home = await tempHome();
    let systemctlCalls = 0;
    try {
      const mgr = createAutoStartManager({
        platform: "linux",
        homeDir: home,
        execPath: "/usr/local/bin/yoyo-tray",
        executor: () => {
          systemctlCalls++;
          return { ok: true };
        },
      });

      assert.equal(mgr.status().enabled, false);

      const enabled = mgr.enable();
      assert.equal(enabled.ok, true, JSON.stringify(enabled.steps));
      assert.equal(enabled.steps.length, 4);
      assert.ok(mgr.status().enabled);
      assert.equal(mgr.status().mechanism, "xdg-autostart+systemd-user");

      const desktopOnDisk = fs.readFileSync(mgr.paths.desktopPath!, "utf8");
      assert.match(desktopOnDisk, /^\[Desktop Entry\]$/m);
      assert.match(desktopOnDisk, /--auto-run/);
      const unitOnDisk = fs.readFileSync(mgr.paths.systemdUnitPath!, "utf8");
      assert.match(unitOnDisk, /Restart=on-failure/);
      assert.ok(systemctlCalls >= 2);

      const disabled = mgr.disable();
      assert.equal(disabled.ok, true, JSON.stringify(disabled.steps));
      assert.equal(fs.existsSync(mgr.paths.desktopPath!), false);
      assert.equal(fs.existsSync(mgr.paths.systemdUnitPath!), false);
      assert.equal(mgr.status().enabled, false);
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it("dry-run enable touches nothing on disk", async () => {
    const home = await tempHome();
    try {
      const mgr = createAutoStartManager({
        platform: "linux",
        homeDir: home,
        execPath: "/usr/local/bin/yoyo-tray",
        dryRun: true,
        executor: () => {
          throw new Error("dry-run must not execute");
        },
      });
      const res = mgr.enable();
      assert.equal(res.ok, true);
      assert.equal(res.dryRun, true);
      assert.ok(res.steps.every((s) => s.plannedOnly && s.ok));
      assert.equal(fs.existsSync(mgr.paths.desktopPath!), false);
      assert.equal(mgr.status().enabled, false);
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it("writes and removes the macOS LaunchAgent plist in a temp home", async () => {
    const home = await tempHome();
    try {
      const mgr = createAutoStartManager({
        platform: "macos",
        homeDir: home,
        execPath: "/usr/local/lib/yoyoremote/yoyo-tray",
        guiUid: 501,
        executor: () => ({ ok: true }),
      });
      assert.equal(mgr.status().enabled, false);
      const res = mgr.enable();
      assert.equal(res.ok, true, JSON.stringify(res.steps));
      assert.ok(fs.existsSync(mgr.paths.launchAgentPath!));
      const plist = fs.readFileSync(mgr.paths.launchAgentPath!, "utf8");
      assert.match(plist, new RegExp(AUTOSTART_MACOS_LABEL));
      assert.equal(mgr.status().enabled, true);
      assert.equal(mgr.status().mechanism, "launchagent");

      const off = mgr.disable();
      assert.equal(off.ok, true, JSON.stringify(off.steps));
      assert.equal(fs.existsSync(mgr.paths.launchAgentPath!), false);
      assert.equal(mgr.status().enabled, false);
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it("reports a failed executor step without throwing", async () => {
    const home = await tempHome();
    try {
      const mgr = createAutoStartManager({
        platform: "linux",
        homeDir: home,
        execPath: "/usr/local/bin/yoyo-tray",
        executor: () => ({ ok: false, stderr: "no systemd user manager" }),
      });
      const res = mgr.enable();
      assert.equal(res.ok, false);
      const failed = res.steps.filter((s) => !s.ok);
      assert.ok(failed.length >= 1);
      assert.ok(failed.some((s) => /no systemd/.test(s.detail ?? "")));
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it("Windows status reflects the reg.exe query via the injected executor", () => {
    const present = new AutoStartManager({
      platform: "windows",
      dryRun: false,
      executor: (spec) => ({
        ok: true,
        stdout: `    ${AUTOSTART_WINDOWS_RUN_VALUE}    REG_SZ    "C:\\Apps\\yoyo-tray.exe" --auto-run`,
      }),
    });
    // silence unused-spec warnings in some linters: spec is consumed above.
    const st = present.status();
    assert.equal(st.enabled, true);
    assert.equal(st.mechanism, "windows-run-key");
    assert.ok(st.location.includes(AUTOSTART_WINDOWS_RUN_KEY));

    const absent = new AutoStartManager({
      platform: "windows",
      executor: () => ({ ok: false, stderr: "ERROR: The system was unable to find the specified registry key or value." }),
    });
    assert.equal(absent.status().enabled, false);

    const dry = new AutoStartManager({ platform: "windows", dryRun: true });
    const dryStatus = dry.status();
    assert.equal(dryStatus.enabled, false);
    assert.match(dryStatus.detail, /dry-run/);
  });
});

// ===========================================================================
// tcc-permissions.ts — Linux
// ===========================================================================

describe("v9 desktop OS — inspectOsPermissions (Linux)", () => {
  it("resolves session kind from env", () => {
    assert.equal(resolveLinuxSessionKind({ XDG_SESSION_TYPE: "wayland" }), "wayland");
    assert.equal(resolveLinuxSessionKind({ XDG_SESSION_TYPE: "x11" }), "x11");
    assert.equal(resolveLinuxSessionKind({ XDG_SESSION_TYPE: "xorg" }), "x11");
    assert.equal(resolveLinuxSessionKind({ WAYLAND_DISPLAY: "wayland-1" }), "wayland");
    assert.equal(resolveLinuxSessionKind({ DISPLAY: ":0" }), "x11");
    assert.equal(resolveLinuxSessionKind({}), "unknown");
    // XDG_SESSION_TYPE wins over a stale WAYLAND_DISPLAY.
    assert.equal(
      resolveLinuxSessionKind({ XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "wayland-1" }),
      "x11",
    );
  });

  it("detects PipeWire/PulseAudio sockets from XDG_RUNTIME_DIR", () => {
    const existsPw = (p: string) => p === "/run/user/1000/pipewire-0";
    assert.equal(linuxPipewireSocketPresent({ XDG_RUNTIME_DIR: "/run/user/1000" }, existsPw), true);
    assert.equal(linuxPipewireSocketPresent({ XDG_RUNTIME_DIR: "/run/user/1000" }, () => false), false);
    assert.equal(linuxPipewireSocketPresent({}, existsPw), false);
    assert.equal(
      linuxPipewireSocketPresent({ PIPEWIRE_RUNTIME_DIR: "/pw" }, (p) => p === "/pw/pipewire-0"),
      true,
    );

    const existsPulse = (p: string) => p === "/run/user/1000/pulse/native";
    assert.equal(linuxPulseSocketPresent({ XDG_RUNTIME_DIR: "/run/user/1000" }, existsPulse), true);
    assert.equal(linuxPulseSocketPresent({ PULSE_SERVER: "unix:/run/user/1000/pulse/native" }, () => false), true);
    assert.equal(linuxPulseSocketPresent({}, () => false), false);
  });

  it("Wayland + writable uinput + PipeWire → all granted, no remediation", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "linux",
      env: {
        XDG_SESSION_TYPE: "wayland",
        WAYLAND_DISPLAY: "wayland-1",
        XDG_RUNTIME_DIR: "/run/user/1000",
      },
      deviceId: "host-linux-wayland",
      probes: { uinputExists: true, uinputWritable: true, pipewireSocket: true },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.platform, "linux");
    assert.equal(detailed.report.screenRecording, "granted");
    assert.equal(detailed.report.accessibility, "not_required");
    assert.equal(detailed.report.inputDevice, "granted");
    assert.equal(detailed.sessionKind, "wayland");
    assert.equal(detailed.captureReady, true);
    assert.equal(detailed.inputReady, true);
    assert.equal(detailed.audioReady, true);
    assert.equal(detailed.report.remediation, undefined);
  });

  it("Wayland without uinput write → input denied with usermod + udev remediation", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "linux",
      env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      deviceId: "host-linux-wayland",
      probes: { uinputExists: true, uinputWritable: false, pipewireSocket: true },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.inputDevice, "denied");
    assert.equal(detailed.inputReady, false);
    const remediation = detailed.report.remediation ?? [];
    assert.ok(remediation.some((r) => r.includes("usermod -aG input")), remediation.join("\n"));
    assert.ok(remediation.some((r) => r.includes("/etc/udev/rules.d/99-yoyoremote-uinput.rules")));
    assert.ok(LINUX_UINPUT_REMEDIATIONS.length >= 2);
    const check = detailed.checks.find((c) => c.id === "linux.input.uinput");
    assert.equal(check?.state, "denied");
    assert.match(check?.detail ?? "", /not writable/);
  });

  it("X11 session grants capture without PipeWire; xdotool rescues input", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "linux",
      env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
      deviceId: "host-linux-x11",
      probes: {
        uinputExists: true,
        uinputWritable: false,
        pipewireSocket: false,
        pulseSocket: true,
        xdotoolPresent: true,
      },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.sessionKind, "x11");
    assert.equal(detailed.report.screenRecording, "granted");
    assert.equal(detailed.report.inputDevice, "granted");
    assert.equal(detailed.captureReady, true);
    assert.equal(detailed.inputReady, true);
    assert.equal(detailed.audioReady, true);
  });

  it("missing /dev/uinput entirely is denied with recovery advice", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "linux",
      env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1" },
      deviceId: "host-linux-nouinput",
      probes: { uinputExists: false, uinputWritable: false, pipewireSocket: false, pulseSocket: false },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.inputDevice, "denied");
    assert.equal(detailed.report.screenRecording, "denied");
    assert.equal(detailed.report.microphone, "denied");
    const check = detailed.checks.find((c) => c.id === "linux.input.uinput");
    assert.match(check?.detail ?? "", /does not exist/);
    assert.ok((detailed.report.remediation ?? []).length >= 2);
  });

  it("no graphical session → denied everywhere with session remediation", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "linux",
      env: {},
      deviceId: "host-linux-headless",
      probes: { uinputExists: false, uinputWritable: false, pipewireSocket: false, pulseSocket: false },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.sessionKind, "unknown");
    assert.equal(detailed.report.screenRecording, "denied");
    assert.equal(detailed.captureReady, false);
    assert.equal(detailed.inputReady, false);
    assert.ok((detailed.report.remediation ?? []).some((r) => /graphical session/.test(r)));
  });

  it("probes xdotool via the injected runner on X11 when uinput is unwritable", () => {
    const calls: string[][] = [];
    const run: OsProbeRunner = (cmd, args) => {
      calls.push([cmd, ...args]);
      return cmd === "which" && args[0] === "xdotool" ? { ok: true, stdout: "/usr/bin/xdotool\n" } : { ok: true };
    };
    const detailed = inspectOsPermissionsDetailed({
      platform: "linux",
      env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
      deviceId: "host-linux-x11-runner",
      probes: { uinputExists: true, uinputWritable: false, pulseSocket: true },
      run,
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.inputDevice, "granted");
    assert.ok(calls.some((c) => c[0] === "which" && c[1] === "xdotool"));
  });
});

// ===========================================================================
// tcc-permissions.ts — macOS
// ===========================================================================

describe("v9 desktop OS — inspectOsPermissions (macOS)", () => {
  it("unknown TCC (no helper probe) stays unknown with Settings remediation", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "darwin",
      deviceId: "host-macos-unknown",
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.platform, "macos");
    assert.equal(detailed.report.screenRecording, "unknown");
    assert.equal(detailed.report.accessibility, "unknown");
    assert.equal(detailed.report.microphone, "unknown");
    assert.equal(detailed.inputReady, false);
    assert.equal(detailed.captureReady, false);
    const remediation = (detailed.report.remediation ?? []).join("\n");
    assert.ok(remediation.includes("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"));
    assert.ok(remediation.includes("Privacy_Accessibility"));
    assert.ok(remediation.includes("Privacy_Microphone"));
    assert.ok(MACOS_REMEDIATION.screenRecording.includes("open x-apple.systempreferences:"));
  });

  it("granted TCC probes → all granted, no remediation", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "macos",
      deviceId: "host-macos-granted",
      probes: { screenRecording: "granted", accessibility: "granted", microphone: "granted" },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.screenRecording, "granted");
    assert.equal(detailed.report.accessibility, "granted");
    assert.equal(detailed.report.microphone, "granted");
    assert.equal(detailed.report.inputDevice, "granted");
    assert.equal(detailed.captureReady, true);
    assert.equal(detailed.inputReady, true);
    assert.equal(detailed.audioReady, true);
    assert.equal(detailed.report.remediation, undefined);
  });

  it("denied Accessibility → input denied, capture/mic still report their own state", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "macos",
      deviceId: "host-macos-partial",
      probes: { screenRecording: "granted", accessibility: "denied", microphone: "granted" },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.inputDevice, "denied");
    assert.equal(detailed.captureReady, true);
    assert.equal(detailed.inputReady, false);
    assert.equal(detailed.audioReady, true);
    assert.ok(
      (detailed.report.remediation ?? []).some((r) =>
        r.includes("Privacy_Accessibility"),
      ),
    );
    const check = detailed.checks.find((c) => c.id === "macos.tcc.accessibility");
    assert.equal(check?.state, "denied");
    assert.ok(check?.remedy?.includes("x-apple.systempreferences:"));
  });
});

// ===========================================================================
// tcc-permissions.ts — Windows
// ===========================================================================

describe("v9 desktop OS — inspectOsPermissions (Windows)", () => {
  it("unelevated + no firewall rule + no service → degraded with actionable remediation", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "win32",
      deviceId: "host-windows-plain",
      probes: { windowsElevated: false, windowsFirewallRule: false, windowsSession0Ready: false },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.platform, "windows");
    assert.equal(detailed.report.accessibility, "not_required");
    assert.equal(detailed.report.inputDevice, "granted");
    const remediation = (detailed.report.remediation ?? []).join("\n");
    assert.ok(remediation.includes("netsh advfirewall firewall add rule"));
    assert.ok(remediation.includes("sc.exe create YoYoRemoteAgent"));
    assert.ok(remediation.includes("UIPI"));
    const elev = detailed.checks.find((c) => c.id === "windows.elevation");
    assert.equal(elev?.state, "unknown");
    assert.match(elev?.detail ?? "", /not elevated/);
  });

  it("elevated + firewall rule + Session-0 service → ready with no remediation", () => {
    const detailed = inspectOsPermissionsDetailed({
      platform: "windows",
      deviceId: "host-windows-ready",
      probes: {
        windowsElevated: true,
        windowsFirewallRule: true,
        windowsSession0Ready: true,
        microphone: "granted",
      },
    });
    assertValidReport(detailed.report);
    assert.equal(detailed.report.screenRecording, "granted");
    assert.equal(detailed.report.microphone, "granted");
    assert.equal(detailed.captureReady, true);
    assert.equal(detailed.inputReady, true);
    assert.equal(detailed.audioReady, true);
    assert.equal(detailed.report.remediation, undefined);
    const elev = detailed.checks.find((c) => c.id === "windows.elevation");
    assert.equal(elev?.state, "granted");
    const fw = detailed.checks.find((c) => c.id === "windows.firewall");
    assert.equal(fw?.state, "granted");
    const svc = detailed.checks.find((c) => c.id === "windows.session0-service");
    assert.equal(svc?.state, "granted");
  });

  it("drives the real probes through an injected runner (whoami/netsh/sc.exe)", () => {
    const calls: string[][] = [];
    const run: OsProbeRunner = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "whoami") {
        return {
          ok: true,
          stdout:
            "GROUP INFORMATION\n-----------------\nEveryone WellKnownGroupAuthenticatedUsers Mandatory Label\\Medium Mandatory Level Label   S-1-16-8192\n",
        };
      }
      if (cmd === "netsh") return { ok: true, stdout: "Rule Name: YoYoRemote\r\nEnabled: Yes\r\n" };
      if (cmd === "sc.exe") return { ok: true, stdout: "SERVICE_NAME: YoYoRemoteAgent\r\n        STATE              : 4  RUNNING\r\n" };
      return { ok: false };
    };
    const detailed = inspectOsPermissionsDetailed({
      platform: "windows",
      deviceId: "host-windows-runner",
      run,
    });
    assertValidReport(detailed.report);
    // Not elevated (Medium integrity, no S-1-16-12288) → check records that fact.
    const elev = detailed.checks.find((c) => c.id === "windows.elevation");
    assert.match(elev?.detail ?? "", /not elevated/);
    assert.equal(detailed.checks.find((c) => c.id === "windows.firewall")?.state, "granted");
    assert.equal(detailed.checks.find((c) => c.id === "windows.session0-service")?.state, "granted");
    assert.ok(calls.some((c) => c[0] === "whoami"));
    assert.ok(calls.some((c) => c[0] === "netsh"));
    assert.ok(calls.some((c) => c[0] === "sc.exe"));
  });
});

// ===========================================================================
// Cross-platform contract
// ===========================================================================

describe("v9 desktop OS — cross-platform contract", () => {
  it("normalises platform spellings for the inspector", () => {
    assert.equal(normalizeOsPermissionsPlatform("linux"), "linux");
    assert.equal(normalizeOsPermissionsPlatform("darwin"), "macos");
    assert.equal(normalizeOsPermissionsPlatform("win32"), "windows");
    assert.throws(() => normalizeOsPermissionsPlatform("aix"), /unsupported platform/);
  });

  it("every platform report passes isHostPermissionsReportMsg", () => {
    const reports: HostPermissionsReportMsg[] = [
      inspectOsPermissions({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1" },
        deviceId: "host-x-linux",
        probes: { uinputExists: true, uinputWritable: true, pipewireSocket: true },
      }),
      inspectOsPermissions({
        platform: "darwin",
        deviceId: "host-x-macos",
        probes: { screenRecording: "granted", accessibility: "denied", microphone: "unknown" },
      }),
      inspectOsPermissions({
        platform: "win32",
        deviceId: "host-x-windows",
        probes: { windowsElevated: true, windowsFirewallRule: true, windowsSession0Ready: false },
      }),
    ];
    for (const r of reports) assertValidReport(r);
    assert.deepEqual(reports.map((r) => r.platform), ["linux", "macos", "windows"]);
  });

  it("falls back to a default deviceId and the host platform", () => {
    const r = inspectOsPermissions({ platform: "macos", probes: {} });
    assertValidReport(r);
    assert.equal(r.deviceId, "yoyoremote-host");
    assert.equal(r.platform, "macos");
  });

  it("never throws on the real host (defaults)", () => {
    const r = inspectOsPermissions();
    assertValidReport(r);
    assert.ok(["linux", "macos", "windows"].includes(r.platform));
  });

  it("remediation arrays stay within the protocol limit (≤64 strings)", () => {
    const r = inspectOsPermissions({
      platform: "linux",
      env: {},
      deviceId: "host-linux-many",
      probes: { uinputExists: false, uinputWritable: false, pipewireSocket: false, pulseSocket: false },
    });
    assertValidReport(r);
    assert.ok((r.remediation ?? []).length <= 64);
  });
});
