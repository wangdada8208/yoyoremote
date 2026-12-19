/**
 * v15 tests: cross-platform VirtualDisplayManager, EDID profile backends,
 * NativeDisplayBridge dryRun gating, and agent initialization wiring.
 *
 * All external commands run through injectable mock runners so tests never
 * mutate real host displays.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isOsExecEnabled } from "../packages/agent/src/platform-os.ts";
import {
  EdidDisplayProfileManager,
  selectEdidBackend,
  validateEdid,
} from "../packages/agent/src/v8-audio-edid-hw.ts";
import { NativeDisplayBridge } from "../packages/agent/src/v9-native-io-bridge.ts";
import { VirtualDisplayManager } from "../packages/agent/src/virtual-display.ts";

interface CmdCall {
  cmd: string;
  args: string[];
}

const SAMPLE_XRANDR_QUERY = [
  "Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384",
  "HDMI-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 527mm x 296mm",
  "   1920x1080     60.00*+  50.00    59.94",
  "   1280x720      60.00    50.00",
  "DP-1 disconnected (normal left inverted right x axis y axis)",
].join("\n");

const SAMPLE_DISPLAYPLACER_LIST = [
  "Persistent screen id: 37D8832A-2D66-02CA-B9F7-8F30A301B230",
  "Contextual screen id: 1",
  "Resolution: 1920x1080",
  "Hertz: 60",
  "Execute the command below to set your screens to the current arrangement:",
  'displayplacer "id:37D8832A-2D66-02CA-B9F7-8F30A301B230 res:1920x1080 hz:60 color_depth:8 enabled:true scaling:on origin:(0,0) degree:0"',
].join("\n");

// ---------------------------------------------------------------------------
// 1. isOsExecEnabled() & selectEdidBackend() gating
// ---------------------------------------------------------------------------

describe("EDID backend selection & isOsExecEnabled() gating", () => {
  it("falls back to synthetic whenever osExecEnabled is false", () => {
    assert.equal(isOsExecEnabled({}), false);
    assert.equal(isOsExecEnabled({ YOYO_OS_EXEC: "0" }), false);
    assert.equal(isOsExecEnabled({ YOYO_OS_EXEC: "1" }), true);

    assert.equal(selectEdidBackend({ osExecEnabled: false, platform: "linux" }), "synthetic");
    assert.equal(selectEdidBackend({ osExecEnabled: false, platform: "win32" }), "synthetic");
    assert.equal(selectEdidBackend({ osExecEnabled: false, platform: "darwin" }), "synthetic");
  });

  it("selects platform OS backend when osExecEnabled is true", () => {
    assert.equal(selectEdidBackend({ osExecEnabled: true, platform: "linux" }), "xrandr");
    assert.equal(selectEdidBackend({ osExecEnabled: true, platform: "win32" }), "win32");
    assert.equal(selectEdidBackend({ osExecEnabled: true, platform: "darwin" }), "darwin");
  });

  it("NativeDisplayBridge dryRun mirrors !isOsExecEnabled()", () => {
    let executed = 0;
    const dryBridge = new NativeDisplayBridge({
      platform: "linux",
      sessionKind: "x11",
      dryRun: !isOsExecEnabled({}),
      runner: () => {
        executed += 1;
        return { ok: true, stdout: "", stderr: "", exitCode: 0 };
      },
    });
    assert.equal(dryBridge.dryRun, true);
    const dryRes = dryBridge.applyProfile("4k60");
    assert.equal(dryRes.ok, true);
    assert.equal(executed, 0, "dry-run must never invoke the runner");

    const liveBridge = new NativeDisplayBridge({
      platform: "linux",
      sessionKind: "x11",
      dryRun: !isOsExecEnabled({ YOYO_OS_EXEC: "1" }),
      runner: () => {
        executed += 1;
        return { ok: true, stdout: "", stderr: "", exitCode: 0 };
      },
    });
    assert.equal(liveBridge.dryRun, false);
    const liveRes = liveBridge.applyProfile("4k60");
    assert.equal(liveRes.ok, true);
    assert.equal(executed, 3, "live bridge invokes xrandr newmode/addmode/output");
  });
});

// ---------------------------------------------------------------------------
// 2. EdidDisplayProfileManager cross-platform round-trip & rollback
// ---------------------------------------------------------------------------

describe("EdidDisplayProfileManager cross-platform round-trip & rollback", () => {
  it("synthetic backend never invokes commandRunner", () => {
    const calls: CmdCall[] = [];
    const mgr = new EdidDisplayProfileManager({
      backend: "synthetic",
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        return { ok: true };
      },
    });
    const applied = mgr.applyProfile("1440p120");
    assert.equal(applied.ok, true);
    assert.equal(calls.length, 0);
    assert.ok(applied.edid && validateEdid(applied.edid).valid);

    const reverted = mgr.revertProfile();
    assert.equal(reverted.ok, true);
    assert.equal(mgr.getState().currentId, "1080p60");
    assert.equal(calls.length, 0);
  });

  it("xrandr backend applies, reverts, and rolls back on failure", () => {
    const calls: CmdCall[] = [];
    const mgr = new EdidDisplayProfileManager({
      backend: "xrandr",
      outputName: "HDMI-1",
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        return { ok: true };
      },
    });

    const applied = mgr.applyProfile("1440p120");
    assert.equal(applied.ok, true);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.args[0], "--newmode");
    assert.deepEqual(calls[1]!.args.slice(0, 2), ["--addmode", "HDMI-1"]);
    assert.deepEqual(calls[2]!.args.slice(0, 2), ["--output", "HDMI-1"]);

    const reverted = mgr.revertProfile();
    assert.equal(reverted.ok, true);
    assert.equal(mgr.getState().currentId, "1080p60");
    assert.equal(calls.length, 6);

    // Failure on --output triggers rollback to previous profile (1080p60)
    const failCalls: CmdCall[] = [];
    const failMgr = new EdidDisplayProfileManager({
      backend: "xrandr",
      commandRunner: (cmd, args) => {
        failCalls.push({ cmd, args: [...args] });
        if (args[0] === "--output" && args[3]?.startsWith("3840x2160")) {
          return { ok: false };
        }
        return { ok: true };
      },
    });
    const failed = failMgr.applyProfile("4k60");
    assert.equal(failed.ok, false);
    assert.equal(failMgr.getState().currentId, "1080p60");
    assert.equal(failMgr.getState().status, "failed");
    assert.ok(
      failCalls.some((c) => c.args[0] === "--output" && c.args[3]?.startsWith("1920x1080")),
      "rollback must re-apply previous 1080p60 mode",
    );
  });

  it("win32 backend dispatches ChangeDisplaySettingsEx and rolls back on failure", () => {
    const calls: CmdCall[] = [];
    const mgr = new EdidDisplayProfileManager({
      backend: "win32",
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        return { ok: true };
      },
    });

    const applied = mgr.applyProfile("4k60");
    assert.equal(applied.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, "powershell.exe");
    assert.match(calls[0]!.args[3]!, /ChangeDisplaySettingsEx/);
    assert.match(calls[0]!.args[3]!, /dmPelsWidth=3840/);
    assert.match(calls[0]!.args[3]!, /dmPelsHeight=2160/);

    const failCalls: CmdCall[] = [];
    const failMgr = new EdidDisplayProfileManager({
      backend: "win32",
      commandRunner: (cmd, args) => {
        failCalls.push({ cmd, args: [...args] });
        return { ok: !args[3]!.includes("dmPelsWidth=2560") };
      },
    });
    const failed = failMgr.applyProfile("1440p120");
    assert.equal(failed.ok, false);
    assert.equal(failMgr.getState().currentId, "1080p60");
    assert.equal(failCalls.length, 2);
    assert.match(failCalls[1]!.args[3]!, /dmPelsWidth=1920/, "rollback restores 1080p60");
  });

  it("darwin backend dispatches displayplacer / CG helper and rolls back on failure", () => {
    const calls: CmdCall[] = [];
    const mgr = new EdidDisplayProfileManager({
      backend: "darwin",
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        return { ok: true };
      },
    });

    const applied = mgr.applyProfile("1440p120");
    assert.equal(applied.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, "displayplacer");
    assert.match(calls[0]!.args[0]!, /res:2560x1440 hz:120/);

    const cgCalls: CmdCall[] = [];
    const cgMgr = new EdidDisplayProfileManager({
      backend: "darwin",
      macosHelperPath: "/usr/local/bin/yoyo-cg-display",
      commandRunner: (cmd, args) => {
        cgCalls.push({ cmd, args: [...args] });
        return { ok: args[1] !== "3840x2160@60" };
      },
    });
    const failed = cgMgr.applyProfile("4k60");
    assert.equal(failed.ok, false);
    assert.equal(cgMgr.getState().currentId, "1080p60");
    assert.deepEqual(cgCalls, [
      { cmd: "/usr/local/bin/yoyo-cg-display", args: ["--set-mode", "3840x2160@60"] },
      { cmd: "/usr/local/bin/yoyo-cg-display", args: ["--set-mode", "1920x1080@60"] },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. VirtualDisplayManager Linux xrandr modeline creation & teardown
// ---------------------------------------------------------------------------

describe("VirtualDisplayManager Linux xrandr backend", () => {
  it("creates CVT modeline, applies mode, blanks DPMS, and restores prior mode + wakes on disable()", () => {
    const calls: CmdCall[] = [];
    const mgr = new VirtualDisplayManager({
      platform: "linux",
      osExecEnabled: true,
      hasDisplayServer: true,
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        if (cmd === "xrandr" && args[0] === "--query") {
          return { ok: true, stdout: SAMPLE_XRANDR_QUERY };
        }
        return { ok: true, stdout: "" };
      },
    });

    const enabled = mgr.enable({ preset: "1440p120", turnOffPhysical: true, currentDisplayIndex: 0 });
    assert.equal(enabled.active, true);
    assert.equal(enabled.backend, "xrandr");
    assert.equal(enabled.width, 2560);
    assert.equal(enabled.height, 1440);
    assert.equal(enabled.fps, 120);
    assert.equal(enabled.physicalOff, true);

    assert.deepEqual(calls[0], { cmd: "xrandr", args: ["--query"] });
    assert.equal(calls[1]!.cmd, "xrandr");
    assert.equal(calls[1]!.args[0], "--newmode");
    assert.equal(calls[1]!.args[1], "2560x1440_120.00");
    assert.deepEqual(calls[2], { cmd: "xrandr", args: ["--addmode", "HDMI-1", "2560x1440_120.00"] });
    assert.deepEqual(calls[3], {
      cmd: "xrandr",
      args: ["--output", "HDMI-1", "--mode", "2560x1440_120.00", "--rate", "120"],
    });
    assert.deepEqual(calls[4], { cmd: "xset", args: ["dpms", "force", "off"] });

    calls.length = 0;
    const disabled = mgr.disable();
    assert.equal(disabled.active, false);
    assert.equal(disabled.physicalOff, false);
    assert.deepEqual(calls, [
      { cmd: "xrandr", args: ["--output", "HDMI-1", "--mode", "1920x1080", "--rate", "60.00"] },
      { cmd: "xrandr", args: ["--delmode", "HDMI-1", "2560x1440_120.00"] },
      { cmd: "xrandr", args: ["--rmmode", "2560x1440_120.00"] },
      { cmd: "xset", args: ["dpms", "force", "on"] },
    ]);
  });

  it("rolls back to prior mode and falls back to virtual-synthetic if xrandr --output fails", () => {
    const calls: CmdCall[] = [];
    const mgr = new VirtualDisplayManager({
      platform: "linux",
      osExecEnabled: true,
      hasDisplayServer: true,
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        if (cmd === "xrandr" && args[0] === "--query") {
          return { ok: true, stdout: SAMPLE_XRANDR_QUERY };
        }
        if (cmd === "xrandr" && args[0] === "--output" && args[3] === "3840x2160_60.00") {
          return { ok: false, stdout: "" };
        }
        return { ok: true, stdout: "" };
      },
    });

    const st = mgr.enable({ preset: "4k60" });
    assert.equal(st.active, true);
    assert.equal(st.backend, "virtual-synthetic");
    assert.ok(
      calls.some((c) => c.cmd === "xrandr" && c.args[0] === "--output" && c.args[3] === "1920x1080"),
      "must restore previous mode when --output fails",
    );
    assert.ok(calls.some((c) => c.cmd === "xrandr" && c.args[0] === "--rmmode"));
  });
});

// ---------------------------------------------------------------------------
// 4. VirtualDisplayManager Windows & macOS dispatch + osExecEnabled gating
// ---------------------------------------------------------------------------

describe("VirtualDisplayManager Windows & macOS backends", () => {
  it("Windows: probes VDD/current mode, switches via ChangeDisplaySettingsEx, and restores + wakes on disable()", () => {
    const calls: CmdCall[] = [];
    const mgr = new VirtualDisplayManager({
      platform: "win32",
      osExecEnabled: true,
      hasDisplayServer: true,
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        const script = args[3] ?? "";
        if (script.includes("Select-Object -ExpandProperty Name")) {
          return { ok: true, stdout: "IddSampleDriver Virtual Display\nNVIDIA GeForce RTX" };
        }
        if (script.includes("CurrentHorizontalResolution")) {
          return { ok: true, stdout: "1920x1080@60\n" };
        }
        return { ok: true, stdout: "" };
      },
    });

    const enabled = mgr.enable({ preset: "1440p120", turnOffPhysical: true });
    assert.equal(enabled.active, true);
    assert.equal(enabled.backend, "win32-vdd");
    assert.equal(enabled.physicalOff, true);
    assert.ok(
      calls.some((c) => c.cmd === "powershell.exe" && (c.args[3] ?? "").includes("dmPelsWidth=2560")),
      "should invoke ChangeDisplaySettingsEx for 2560x1440@120",
    );
    assert.ok(
      calls.some((c) => c.cmd === "powershell.exe" && (c.args[3] ?? "").includes("[IntPtr](2)")),
      "should turn off monitor via SC_MONITORPOWER=2",
    );

    calls.length = 0;
    const disabled = mgr.disable();
    assert.equal(disabled.active, false);
    assert.equal(disabled.physicalOff, false);
    assert.equal(calls.length, 2);
    assert.match(calls[0]!.args[3]!, /dmPelsWidth=1920.*dmPelsHeight=1080.*dmDisplayFrequency=60/);
    assert.match(calls[1]!.args[3]!, /\[IntPtr\]\(-1\)/, "should wake physical display");
  });

  it("macOS: invokes displayplacer + pmset on enable and restores + caffeinate on disable()", () => {
    const calls: CmdCall[] = [];
    const mgr = new VirtualDisplayManager({
      platform: "darwin",
      osExecEnabled: true,
      hasDisplayServer: true,
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        if (cmd === "displayplacer" && args[0] === "list") {
          return { ok: true, stdout: SAMPLE_DISPLAYPLACER_LIST };
        }
        return { ok: true, stdout: "" };
      },
    });

    const enabled = mgr.enable({ preset: "1440p120", turnOffPhysical: true });
    assert.equal(enabled.active, true);
    assert.equal(enabled.backend, "darwin-virtual");
    assert.equal(enabled.physicalOff, true);
    assert.deepEqual(calls, [
      { cmd: "displayplacer", args: ["list"] },
      { cmd: "displayplacer", args: ["id:37D8832A-2D66-02CA-B9F7-8F30A301B230 res:2560x1440 hz:120 scaling:on"] },
      { cmd: "pmset", args: ["displaysleepnow"] },
    ]);

    calls.length = 0;
    const disabled = mgr.disable();
    assert.equal(disabled.active, false);
    assert.equal(disabled.physicalOff, false);
    assert.deepEqual(calls, [
      {
        cmd: "displayplacer",
        args: [
          "id:37D8832A-2D66-02CA-B9F7-8F30A301B230 res:1920x1080 hz:60 color_depth:8 enabled:true scaling:on origin:(0,0) degree:0",
        ],
      },
      { cmd: "caffeinate", args: ["-u", "-t", "1"] },
    ]);
  });

  it("macOS: supports custom CoreGraphics virtual display helper hook", () => {
    const calls: CmdCall[] = [];
    const mgr = new VirtualDisplayManager({
      platform: "darwin",
      osExecEnabled: true,
      hasDisplayServer: true,
      macosHelperPath: "/usr/local/bin/yoyo-cg-virtual-display",
      commandRunner: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        if (args[0] === "--display-probe") return { ok: true, stdout: "1920x1080@60" };
        return { ok: true, stdout: "" };
      },
    });

    const enabled = mgr.enable({ preset: "4k60" });
    assert.equal(enabled.backend, "darwin-virtual");
    assert.deepEqual(calls, [
      { cmd: "/usr/local/bin/yoyo-cg-virtual-display", args: ["--display-probe"] },
      { cmd: "/usr/local/bin/yoyo-cg-virtual-display", args: ["--set-mode", "3840x2160@60"] },
    ]);

    calls.length = 0;
    mgr.disable();
    assert.deepEqual(calls, [
      { cmd: "/usr/local/bin/yoyo-cg-virtual-display", args: ["--set-mode", "1920x1080@60"] },
    ]);
  });

  it("osExecEnabled: false gates all platforms to virtual-synthetic with zero commands", () => {
    for (const platform of ["linux", "win32", "darwin"] as const) {
      const calls: CmdCall[] = [];
      const mgr = new VirtualDisplayManager({
        platform,
        osExecEnabled: false,
        hasDisplayServer: true,
        commandRunner: (cmd, args) => {
          calls.push({ cmd, args: [...args] });
          return { ok: true, stdout: "" };
        },
      });
      const enabled = mgr.enable({ preset: "1440p120", turnOffPhysical: true });
      assert.equal(enabled.backend, "virtual-synthetic", `platform=${platform}`);
      assert.equal(enabled.physicalOff, false, `platform=${platform}`);
      assert.equal(calls.length, 0, `platform=${platform} must run zero commands on enable`);

      const disabled = mgr.disable();
      assert.equal(disabled.active, false);
      assert.equal(calls.length, 0, `platform=${platform} must run zero commands on disable`);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Agent initialization wiring regression check
// ---------------------------------------------------------------------------

describe("Agent initialization wiring (packages/agent/src/index.ts)", () => {
  it("wires edidManager, v9NativeDisplay, virtualDisplay, and shutdownAgent cleanup to isOsExecEnabled()", () => {
    const agentSrc = readFileSync(join(process.cwd(), "packages/agent/src/index.ts"), "utf8");

    assert.ok(
      !/new EdidDisplayProfileManager\(\{\s*backend:\s*"synthetic"\s*\}\)/.test(agentSrc),
      "edidManager must not hardcode backend: 'synthetic'",
    );
    assert.match(agentSrc, /selectEdidBackend\(\{\s*osExecEnabled:\s*isOsExecEnabled\(\)/);

    assert.ok(
      !/new NativeDisplayBridge\(\{\s*dryRun:\s*true\s*\}\)/.test(agentSrc),
      "v9NativeDisplay must not hardcode dryRun: true",
    );
    assert.match(agentSrc, /new NativeDisplayBridge\(\{\s*dryRun:\s*!isOsExecEnabled\(\)\s*\}\)/);

    assert.match(agentSrc, /new VirtualDisplayManager\(\{[\s\S]*?osExecEnabled:\s*isOsExecEnabled\(\)/);
    assert.match(agentSrc, /function shutdownAgent\(\)[\s\S]*?virtualDisplay\.disable\(\)/);
  });
});
