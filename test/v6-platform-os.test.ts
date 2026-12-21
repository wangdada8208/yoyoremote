/**
 * v6 platform-os tests — cross-platform OS control adapter.
 *
 * Run via: node --test test/v6-platform-os.test.ts
 *
 * Points:
 *  - all 6 spec builders verified across linux / windows / macos (exact cmd+args)
 *  - PlatformOsController with mock runner: mute-once-restore semantics,
 *    restoreHostAudio no-op when not muted by session
 *  - schedulePower records state; cancelScheduledPower runs cancel spec & clears
 *  - dryRun: true never spawns real OS commands (runner is never invoked)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCaptureSpec,
  buildLockScreenSpec,
  buildMonitorPowerSpec,
  buildHostMuteSpec,
  buildPowerActionSpec,
  buildPowerCancelSpec,
  PlatformOsController,
  type CommandSpec,
  type CommandRunner,
  type PlatformKind,
} from "../packages/agent/src/platform-os.ts";

const PLATFORMS: PlatformKind[] = ["linux", "windows", "macos"];

// ---------------------------------------------------------------------------
// 1. buildCaptureSpec
// ---------------------------------------------------------------------------

test("buildCaptureSpec: linux uses x11grab with display and video_size", () => {
  const spec = buildCaptureSpec("linux", { width: 1920, height: 1080, fps: 30 });
  assert.equal(spec.cmd, "ffmpeg");
  assert.deepEqual(spec.args, [
    "-f", "x11grab",
    "-video_size", "1920x1080",
    "-framerate", "30",
    "-i", ":0.0",
  ]);
  assert.ok(spec.description.length > 0);
});

test("buildCaptureSpec: linux honors custom display", () => {
  const spec = buildCaptureSpec("linux", {
    width: 1280,
    height: 720,
    fps: 15,
    display: ":1.0",
  });
  assert.deepEqual(spec.args, [
    "-f", "x11grab",
    "-video_size", "1280x720",
    "-framerate", "15",
    "-i", ":1.0",
  ]);
});

test("buildCaptureSpec: windows uses gdigrab on desktop", () => {
  const spec = buildCaptureSpec("windows", { width: 2560, height: 1440, fps: 60 });
  assert.equal(spec.cmd, "ffmpeg");
  assert.deepEqual(spec.args, [
    "-f", "gdigrab",
    "-framerate", "60",
    "-video_size", "2560x1440",
    "-i", "desktop",
  ]);
});

test("buildCaptureSpec: macos uses avfoundation screen device, no audio", () => {
  const spec = buildCaptureSpec("macos", { width: 1440, height: 900, fps: 30 });
  assert.equal(spec.cmd, "ffmpeg");
  assert.deepEqual(spec.args, [
    "-f", "avfoundation",
    "-framerate", "30",
    "-i", "1:none",
  ]);
});

test("buildCaptureSpec: every platform returns a valid CommandSpec shape", () => {
  for (const p of PLATFORMS) {
    const spec: CommandSpec = buildCaptureSpec(p, { width: 800, height: 600, fps: 24 });
    assert.equal(typeof spec.cmd, "string");
    assert.ok(Array.isArray(spec.args));
    assert.ok(spec.args.every((a) => typeof a === "string"));
    assert.equal(typeof spec.description, "string");
  }
});

// ---------------------------------------------------------------------------
// 2. buildLockScreenSpec
// ---------------------------------------------------------------------------

test("buildLockScreenSpec: linux locks via loginctl", () => {
  const spec = buildLockScreenSpec("linux");
  assert.equal(spec.cmd, "loginctl");
  assert.deepEqual(spec.args, ["lock-session"]);
  assert.ok(spec.description.length > 0);
});

test("buildLockScreenSpec: windows locks via rundll32 user32", () => {
  const spec = buildLockScreenSpec("windows");
  assert.equal(spec.cmd, "rundll32.exe");
  assert.deepEqual(spec.args, ["user32.dll,LockWorkStation"]);
  assert.ok(spec.description.length > 0);
});

test("buildLockScreenSpec: macos sleeps displays via pmset", () => {
  const spec = buildLockScreenSpec("macos");
  assert.equal(spec.cmd, "pmset");
  assert.deepEqual(spec.args, ["displaysleepnow"]);
  assert.ok(spec.description.length > 0);
});

// ---------------------------------------------------------------------------
// 3. buildMonitorPowerSpec
// ---------------------------------------------------------------------------

test("buildMonitorPowerSpec: linux DPMS off/on via xset", () => {
  const off = buildMonitorPowerSpec("linux", true);
  assert.equal(off.cmd, "xset");
  assert.deepEqual(off.args, ["dpms", "force", "off"]);

  const on = buildMonitorPowerSpec("linux", false);
  assert.equal(on.cmd, "xset");
  assert.deepEqual(on.args, ["dpms", "force", "on"]);
});

test("buildMonitorPowerSpec: windows PowerShell SC_MONITORPOWER 2 off / -1 on", () => {
  const off = buildMonitorPowerSpec("windows", true);
  assert.equal(off.cmd, "powershell.exe");
  assert.ok(off.args.includes("-Command"));
  const offScript = off.args[off.args.length - 1];
  assert.match(offScript, /SendMessage/);
  assert.match(offScript, /0xf170/); // SC_MONITORPOWER
  assert.match(offScript, /2\b/); // power = 2 (off)

  const on = buildMonitorPowerSpec("windows", false);
  assert.equal(on.cmd, "powershell.exe");
  const onScript = on.args[on.args.length - 1];
  assert.match(onScript, /SendMessage/);
  assert.match(onScript, /-1\b/); // power = -1 (on)
});

test("buildMonitorPowerSpec: macos pmset sleep / caffeinate wake", () => {
  const off = buildMonitorPowerSpec("macos", true);
  assert.equal(off.cmd, "pmset");
  assert.deepEqual(off.args, ["displaysleepnow"]);

  const on = buildMonitorPowerSpec("macos", false);
  assert.equal(on.cmd, "caffeinate");
  assert.deepEqual(on.args, ["-u", "-t", "1"]);
});

test("buildMonitorPowerSpec: descriptions are non-empty strings", () => {
  for (const p of PLATFORMS) {
    for (const off of [true, false]) {
      const spec = buildMonitorPowerSpec(p, off);
      assert.ok(spec.description.length > 0);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. buildHostMuteSpec
// ---------------------------------------------------------------------------

test("buildHostMuteSpec: linux pactl set-sink-mute 1|0", () => {
  const mute = buildHostMuteSpec("linux", true);
  assert.equal(mute.cmd, "pactl");
  assert.deepEqual(mute.args, ["set-sink-mute", "@DEFAULT_SINK@", "1"]);

  const unmute = buildHostMuteSpec("linux", false);
  assert.equal(unmute.cmd, "pactl");
  assert.deepEqual(unmute.args, ["set-sink-mute", "@DEFAULT_SINK@", "0"]);
});

test("buildHostMuteSpec: windows PowerShell audio toggle", () => {
  for (const mute of [true, false]) {
    const spec = buildHostMuteSpec("windows", mute);
    assert.equal(spec.cmd, "powershell.exe");
    assert.ok(spec.args.includes("-Command"));
    const script = spec.args[spec.args.length - 1];
    assert.match(script, /SetMute/);
    assert.ok(script.endsWith(`SetMute(${mute ? 1 : 0})`));
  }
});

test("buildHostMuteSpec: macos osascript set volume output muted", () => {
  const mute = buildHostMuteSpec("macos", true);
  assert.equal(mute.cmd, "osascript");
  assert.deepEqual(mute.args, ["-e", "set volume output muted true"]);

  const unmute = buildHostMuteSpec("macos", false);
  assert.equal(unmute.cmd, "osascript");
  assert.deepEqual(unmute.args, ["-e", "set volume output muted false"]);
});

// ---------------------------------------------------------------------------
// 5. buildPowerActionSpec
// ---------------------------------------------------------------------------

test("buildPowerActionSpec: linux shutdown/restart/sleep with delay", () => {
  const s1 = buildPowerActionSpec("linux", "shutdown", 30);
  assert.equal(s1.cmd, "shutdown");
  assert.deepEqual(s1.args, ["+30"]);

  const s2 = buildPowerActionSpec("linux", "restart", 5);
  assert.equal(s2.cmd, "shutdown");
  assert.deepEqual(s2.args, ["+5", "reboot"]);

  const s3 = buildPowerActionSpec("linux", "sleep");
  assert.equal(s3.cmd, "shutdown");
  assert.deepEqual(s3.args, ["suspend"]);
});

test("buildPowerActionSpec: windows shutdown flags and timeout", () => {
  const s1 = buildPowerActionSpec("windows", "shutdown", 10);
  assert.equal(s1.cmd, "shutdown.exe");
  assert.deepEqual(s1.args, ["/f", "/t", "600", "/s"]);

  const s2 = buildPowerActionSpec("windows", "restart", 1);
  assert.deepEqual(s2.args, ["/f", "/t", "60", "/r"]);

  const s3 = buildPowerActionSpec("windows", "shutdown");
  assert.deepEqual(s3.args, ["/f", "/s", "/t", "0"]);
});

test("buildPowerActionSpec: macos shutdown delay and immediate sleep", () => {
  const s1 = buildPowerActionSpec("macos", "shutdown", 15);
  assert.equal(s1.cmd, "shutdown");
  assert.deepEqual(s1.args, ["-15"]);

  const s2 = buildPowerActionSpec("macos", "sleep");
  assert.equal(s2.cmd, "pmset");
  assert.deepEqual(s2.args, ["sleepnow"]);
});

test("buildPowerActionSpec: rejects invalid action and bad minutes", () => {
  assert.throws(
    () => buildPowerActionSpec("linux", "hibernate" as never),
    /Invalid power action/,
  );
  assert.throws(
    () => buildPowerActionSpec("linux", "shutdown", -5),
    /non-negative integer/,
  );
  assert.throws(
    () => buildPowerActionSpec("linux", "shutdown", 1.5),
    /non-negative integer/,
  );
});

// ---------------------------------------------------------------------------
// 6. buildPowerCancelSpec
// ---------------------------------------------------------------------------

test("buildPowerCancelSpec: per-platform cancel commands", () => {
  const l = buildPowerCancelSpec("linux");
  assert.equal(l.cmd, "shutdown");
  assert.deepEqual(l.args, ["-c"]);

  const w = buildPowerCancelSpec("windows");
  assert.equal(w.cmd, "shutdown.exe");
  assert.deepEqual(w.args, ["/a"]);

  const m = buildPowerCancelSpec("macos");
  assert.equal(m.cmd, "killall");
  assert.deepEqual(m.args, ["shutdown"]);

  for (const p of PLATFORMS) {
    assert.ok(buildPowerCancelSpec(p).description.length > 0);
  }
});

// ---------------------------------------------------------------------------
// PlatformOsController — mock runner
// ---------------------------------------------------------------------------

function makeMockRunner(result: { ok?: boolean; stdout?: string; stderr?: string } = {}) {
  const calls: CommandSpec[] = [];
  const runner: CommandRunner = (spec) => {
    calls.push(spec);
    return {
      ok: result.ok ?? true,
      stdout: result.stdout ?? "mock-stdout",
      stderr: result.stderr,
    };
  };
  return { runner, calls };
}

test("controller: setHostMuted(true) then restoreHostAudio() unmutes exactly once", async () => {
  const { runner, calls } = makeMockRunner();
  const c = new PlatformOsController({ platform: "linux", runner, dryRun: false });

  assert.equal(c.hostMutedBySession, false);
  const muteRes = await c.setHostMuted(true);
  assert.equal(muteRes.ok, true);
  assert.equal(c.hostMutedBySession, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "pactl");
  assert.deepEqual(calls[0].args, ["set-sink-mute", "@DEFAULT_SINK@", "1"]);

  const restore1 = await c.restoreHostAudio();
  assert.equal(restore1.ok, true);
  assert.equal(c.hostMutedBySession, false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ["set-sink-mute", "@DEFAULT_SINK@", "0"]);

  // Second restore: not muted by session -> safe no-op, NO extra command.
  const restore2 = await c.restoreHostAudio();
  assert.equal(restore2.ok, true);
  assert.equal(calls.length, 2, "restoreHostAudio must be a no-op when not muted by session");
  assert.equal(c.hostMutedBySession, false);
});

test("controller: restoreHostAudio is a no-op when session never muted", async () => {
  const { runner, calls } = makeMockRunner();
  const c = new PlatformOsController({ platform: "windows", runner, dryRun: false });
  const res = await c.restoreHostAudio();
  assert.equal(res.ok, true);
  assert.equal(calls.length, 0);
});

test("controller: failed mute does not set hostMutedBySession", async () => {
  const { runner } = makeMockRunner({ ok: false, stderr: "boom" });
  const c = new PlatformOsController({ platform: "linux", runner, dryRun: false });
  const res = await c.setHostMuted(true);
  assert.equal(res.ok, false);
  assert.equal(c.hostMutedBySession, false);
});

test("controller: setHostMuted(false) clears session mute state", async () => {
  const { runner, calls } = makeMockRunner();
  const c = new PlatformOsController({ platform: "linux", runner, dryRun: false });
  await c.setHostMuted(true);
  assert.equal(c.hostMutedBySession, true);
  await c.setHostMuted(false);
  assert.equal(c.hostMutedBySession, false);
  assert.equal(calls.length, 2);
});

test("controller: schedulePower records scheduledPower; cancel runs cancel spec & clears", async () => {
  const { runner, calls } = makeMockRunner();
  const c = new PlatformOsController({ platform: "linux", runner, dryRun: false });

  assert.equal(c.scheduledPower, null);
  const before = Date.now();
  await c.schedulePower("shutdown", 30);
  const sp = c.scheduledPower as { action: string; triggerAtMs: number } | null;
  assert.ok(sp !== null);
  assert.equal(sp.action, "shutdown");
  assert.ok(sp.triggerAtMs >= before + 30 * 60_000 - 5000);
  assert.ok(sp.triggerAtMs <= Date.now() + 30 * 60_000 + 5000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "shutdown");
  assert.deepEqual(calls[0].args, ["+30"]);

  const cancelRes = await c.cancelScheduledPower();
  assert.equal(cancelRes.ok, true);
  assert.equal(c.scheduledPower, null);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].cmd, "shutdown");
  assert.deepEqual(calls[1].args, ["-c"]);
});

test("controller: cancelScheduledPower with nothing scheduled is a no-op", async () => {
  const { runner, calls } = makeMockRunner();
  const c = new PlatformOsController({ platform: "macos", runner, dryRun: false });
  const res = await c.cancelScheduledPower();
  assert.equal(res.ok, true);
  assert.equal(calls.length, 0);
});

test("controller: schedulePower invalid action throws and leaves state untouched", async () => {
  const { runner, calls } = makeMockRunner();
  const c = new PlatformOsController({ platform: "linux", runner, dryRun: false });
  await assert.rejects(
    () => c.schedulePower("hibernate" as never),
    /Invalid power action/,
  );
  assert.equal(c.scheduledPower, null);
  assert.equal(calls.length, 0);
});

test("controller: dryRun never spawns real OS commands", async () => {
  const { runner, calls } = makeMockRunner();
  // Even WITH a runner, explicit dryRun suppresses execution.
  const c = new PlatformOsController({
    platform: "linux",
    runner,
    dryRun: true,
  });
  assert.equal(c.dryRun, true);
  const status = c.getStatus();
  assert.equal(status.dryRun, true);
  assert.equal(status.live, false);

  await c.lockScreen();
  await c.setMonitorOff(true);
  await c.setMonitorOff(false);
  await c.setHostMuted(true);
  await c.setHostMuted(false);
  await c.restoreHostAudio();
  await c.schedulePower("shutdown", 5);
  await c.cancelScheduledPower();

  assert.equal(calls.length, 0, "dryRun must never invoke the runner");
});

test("controller: dryRun default when no runner provided (headless/CI)", async () => {
  const c = new PlatformOsController({ platform: "linux" });
  assert.equal(c.dryRun, true);
  // Executing in dry-run mode with no runner must not throw.
  const res = await c.lockScreen();
  assert.equal(res.ok, true);
  assert.match(res.stdout ?? "", /dry-run/);
});

test("controller: runner exception is caught and reported as failure", async () => {
  const runner: CommandRunner = () => {
    throw new Error("spawn ENOENT");
  };
  const c = new PlatformOsController({ platform: "linux", runner, dryRun: false });
  const res = await c.lockScreen();
  assert.equal(res.ok, false);
  assert.match(res.stderr ?? "", /spawn ENOENT/);
});

test("controller: getStatus reflects state", async () => {
  const { runner } = makeMockRunner();
  const c = new PlatformOsController({ platform: "darwin" as any, runner, dryRun: false });
  let st = c.getStatus();
  assert.equal(st.platform, "darwin");
  assert.equal(st.hostMutedBySession, false);
  assert.equal(st.scheduledPower, null);

  await c.setHostMuted(true);
  await c.schedulePower("restart", 10);
  st = c.getStatus();
  assert.equal(st.hostMutedBySession, true);
  assert.ok(st.scheduledPower);
  assert.equal(st.scheduledPower.action, "restart");
  assert.ok(st.scheduledPower.triggerAtMs > Date.now());
});
