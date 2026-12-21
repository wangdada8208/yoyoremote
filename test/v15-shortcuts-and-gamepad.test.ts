/**
 * YoYoRemote v15 — System Shortcut Dispatcher & Virtual Gamepad Injector tests.
 *
 * Covers:
 *  - All 5 InputShortcutKind values (`alt_tab`, `win_d`, `task_mgr`, `lock`,
 *    `ctrl_alt_del`) across `win32`, `darwin`, and `linux`.
 *  - OS lock dry-run gate (`isOsExecEnabled`) + macOS CGSession -> pmset fallback.
 *  - Windows `SendSAS` success vs honest unavailable/non-Windows error reporting.
 *  - `VirtualGamepadInjector`:
 *      * Linux `/dev/uinput` Xbox 360 (`EV_KEY` / `EV_ABS` / `EV_SYN`)
 *      * Windows ViGEmBus detection via `v13-driver-manager.ts` + XUSB dispatch
 *      * Automatic keyboard/mouse fallback (WASD, right-stick mouse delta,
 *        D-pad arrows, action bindings, LT/RT mouse buttons) with `PressedStateGuard`
 *      * Stick deadzone filtering and axis clamping
 *      * Release-on-disconnect cleanup (no stuck keys/buttons/axes)
 *      * `gamepad.rumble` emission & rate-limiting through `GamepadRumbleRouter`
 *      * Agent `index.ts` end-to-end wiring checks
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { GamepadRumbleMsg, InputEvent, InputShortcutKind } from "@yoyoremote/protocol";
import {
  NativeWin32InputAdapter,
  executeSystemShortcut,
  type InputAdapter,
  type NativeWin32InputLike,
} from "../packages/agent/src/input.ts";
import type { CommandRunResult, CommandSpec } from "../packages/agent/src/platform-os.ts";
import { GamepadRumbleRouter, PressedStateGuard } from "../packages/agent/src/v8-cursor-input.ts";
import { DriverManager, type DriverRunner } from "../packages/agent/src/v13-driver-manager.ts";
import {
  NativeUinputGamepadSink,
  loadX11HidAddon,
  type NativeUinputGamepadAddonLike,
} from "../packages/native-core/x11-hid.ts";
import {
  NativeWin32ViGEmBridge,
  type Win32ViGEmAddonLike,
  type Win32ViGEmReport,
  type Win32ViGEmRumbleEvent,
} from "../packages/native-core/win32.ts";
import {
  EV_ABS,
  EV_KEY,
  EV_SYN,
  SYN_REPORT,
  UINPUT_GAMEPAD_AXES,
  UINPUT_GAMEPAD_BUTTONS,
  VirtualGamepadInjector,
  applyStickDeadzone,
  clampAxis,
  type GamepadRumbleEvent,
  type UinputDeviceSink,
  type UinputEventRecord,
  type ViGEmBridgeLike,
  type ViGEmReport,
} from "../packages/agent/src/v11-gamepad-injector.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function createRecordingInput(opts: { withRelative?: boolean; sendSas?: () => boolean } = {}) {
  const events: InputEvent[] = [];
  const relMoves: Array<{ dx: number; dy: number; wheel?: number; buttons?: number }> = [];
  const state = { mouseX: 500, mouseY: 400, mouseDown: false, typed: "", scrollY: 0 };

  const adapter: InputAdapter = {
    apply(ev: InputEvent): boolean {
      events.push(ev);
      if (ev.kind === "mouse.move") {
        state.mouseX = ev.x;
        state.mouseY = ev.y;
      } else if (ev.kind === "mouse.down") {
        state.mouseDown = true;
      } else if (ev.kind === "mouse.up") {
        state.mouseDown = false;
      }
      return true;
    },
    ...(opts.withRelative !== false
      ? {
          applyRelativeMouse(dx: number, dy: number, wheel?: number, buttons?: number): boolean {
            relMoves.push({ dx, dy, wheel, buttons });
            state.mouseX = Math.max(0, state.mouseX + Math.round(dx));
            state.mouseY = Math.max(0, state.mouseY + Math.round(dy));
            return true;
          },
        }
      : {}),
    ...(opts.sendSas ? { sendSas: opts.sendSas } : {}),
    state: () => state,
    close: () => {},
  };

  return { adapter, events, relMoves, state };
}

function createMockDriverRunner(platform: "win32" | "darwin" | "linux", probeOutput: string): DriverRunner {
  return {
    platform: () => platform,
    isAdmin: () => false,
    download: async () => {},
    sha256File: async () => "0".repeat(64),
    authenticodeSignature: async () => "",
    runInstaller: async () => ({ ok: false, output: "stub" }),
    runUninstaller: async () => ({ ok: false, output: "stub" }),
    probePresent: async () => probeOutput,
  };
}

// ---------------------------------------------------------------------------
// 1. System Shortcut Dispatcher — all 5 InputShortcutKind across win32/darwin/linux
// ---------------------------------------------------------------------------

describe("executeSystemShortcut — key-chord shortcuts across platforms", () => {
  const chordCases: Array<{
    platform: "win32" | "darwin" | "linux";
    shortcut: InputShortcutKind;
    expectedCodes: string[];
  }> = [
    { platform: "win32", shortcut: "alt_tab", expectedCodes: ["AltLeft", "Tab"] },
    { platform: "linux", shortcut: "alt_tab", expectedCodes: ["AltLeft", "Tab"] },
    { platform: "darwin", shortcut: "alt_tab", expectedCodes: ["MetaLeft", "Tab"] },
    { platform: "win32", shortcut: "win_d", expectedCodes: ["MetaLeft", "KeyD"] },
    { platform: "linux", shortcut: "win_d", expectedCodes: ["MetaLeft", "KeyD"] },
    { platform: "darwin", shortcut: "win_d", expectedCodes: ["F11"] },
    { platform: "win32", shortcut: "task_mgr", expectedCodes: ["ControlLeft", "ShiftLeft", "Escape"] },
    { platform: "linux", shortcut: "task_mgr", expectedCodes: ["ControlLeft", "ShiftLeft", "Escape"] },
    { platform: "darwin", shortcut: "task_mgr", expectedCodes: ["MetaLeft", "AltLeft", "Escape"] },
  ];

  for (const tc of chordCases) {
    it(`dispatches ${tc.shortcut} on ${tc.platform} (${tc.expectedCodes.join("+")}) with symmetric down/up`, () => {
      const { adapter, events } = createRecordingInput();
      const res = executeSystemShortcut(tc.shortcut, {
        input: adapter,
        platform: tc.platform,
      });

      assert.equal(res.ok, true);
      assert.equal(res.method, "key_chord");
      assert.equal(res.dryRun, false);
      assert.equal(res.platform, tc.platform);
      assert.deepEqual(res.chord, tc.expectedCodes);

      const expectedSeq = [
        ...tc.expectedCodes.map((c) => `down:${c}`),
        ...[...tc.expectedCodes].reverse().map((c) => `up:${c}`),
      ];
      const actualSeq = events.map((e) =>
        e.kind === "key.down" ? `down:${e.code}` : e.kind === "key.up" ? `up:${e.code}` : e.kind,
      );
      assert.deepEqual(actualSeq, expectedSeq);
    });
  }

  it("blocks all shortcuts when viewOnly is true", () => {
    const { adapter, events } = createRecordingInput();
    const shortcuts: InputShortcutKind[] = ["alt_tab", "win_d", "task_mgr", "lock", "ctrl_alt_del"];
    for (const s of shortcuts) {
      const res = executeSystemShortcut(s, {
        input: adapter,
        platform: "win32",
        viewOnly: true,
        osExecEnabled: true,
      });
      assert.equal(res.ok, false);
      assert.equal(res.method, "blocked");
    }
    assert.equal(events.length, 0);
  });

  it("reports unsupported for unknown shortcut names", () => {
    const { adapter } = createRecordingInput();
    const res = executeSystemShortcut("reboot_now", { input: adapter, platform: "linux" });
    assert.equal(res.ok, false);
    assert.equal(res.method, "unsupported");
  });
});

describe("executeSystemShortcut — lock command & isOsExecEnabled gate", () => {
  it("reports honest dry-run status without executing when osExecEnabled is false", () => {
    const { adapter } = createRecordingInput();
    const executed: CommandSpec[] = [];
    const runner = (spec: CommandSpec): CommandRunResult => {
      executed.push(spec);
      return { ok: true };
    };

    const winRes = executeSystemShortcut("lock", {
      input: adapter,
      platform: "win32",
      osExecEnabled: false,
      runCommand: runner,
    });
    assert.equal(winRes.ok, false);
    assert.equal(winRes.dryRun, true);
    assert.equal(winRes.method, "dry_run");
    assert.equal(winRes.command?.cmd, "rundll32.exe");
    assert.deepEqual(winRes.command?.args, ["user32.dll,LockWorkStation"]);

    const macRes = executeSystemShortcut("lock", {
      input: adapter,
      platform: "darwin",
      osExecEnabled: false,
      runCommand: runner,
    });
    assert.equal(macRes.ok, false);
    assert.equal(macRes.dryRun, true);
    assert.equal(macRes.method, "dry_run");
    assert.match(macRes.command?.cmd ?? "", /CGSession/);

    const linRes = executeSystemShortcut("lock", {
      input: adapter,
      platform: "linux",
      osExecEnabled: false,
      runCommand: runner,
    });
    assert.equal(linRes.ok, false);
    assert.equal(linRes.dryRun, true);
    assert.equal(linRes.method, "dry_run");
    assert.equal(linRes.command?.cmd, "loginctl");
    assert.deepEqual(linRes.command?.args, ["lock-session"]);

    assert.equal(executed.length, 0);
  });

  it("executes platform lock commands when osExecEnabled is true (including macOS CGSession -> pmset fallback)", () => {
    const { adapter } = createRecordingInput();

    // Win32
    const winRan: CommandSpec[] = [];
    const winRes = executeSystemShortcut("lock", {
      input: adapter,
      platform: "win32",
      osExecEnabled: true,
      runCommand: (spec) => {
        winRan.push(spec);
        return { ok: true, exitCode: 0 };
      },
    });
    assert.equal(winRes.ok, true);
    assert.equal(winRes.method, "os_command");
    assert.equal(winRan.length, 1);
    assert.equal(winRan[0].cmd, "rundll32.exe");
    assert.deepEqual(winRan[0].args, ["user32.dll,LockWorkStation"]);

    // Linux
    const linRan: CommandSpec[] = [];
    const linRes = executeSystemShortcut("lock", {
      input: adapter,
      platform: "linux",
      osExecEnabled: true,
      runCommand: (spec) => {
        linRan.push(spec);
        return { ok: true, exitCode: 0 };
      },
    });
    assert.equal(linRes.ok, true);
    assert.equal(linRes.method, "os_command");
    assert.equal(linRan[0].cmd, "loginctl");
    assert.deepEqual(linRan[0].args, ["lock-session"]);

    // macOS: CGSession fails -> falls back to pmset displaysleepnow
    const macRan: CommandSpec[] = [];
    const macRes = executeSystemShortcut("lock", {
      input: adapter,
      platform: "darwin",
      osExecEnabled: true,
      runCommand: (spec) => {
        macRan.push(spec);
        if (spec.cmd.includes("CGSession")) {
          return { ok: false, stderr: "ENOENT", exitCode: 127 };
        }
        return { ok: true, exitCode: 0 };
      },
    });
    assert.equal(macRes.ok, true);
    assert.equal(macRes.method, "os_command");
    assert.equal(macRan.length, 2);
    assert.match(macRan[0].cmd, /CGSession/);
    assert.equal(macRan[1].cmd, "pmset");
    assert.deepEqual(macRan[1].args, ["displaysleepnow"]);
  });
});

describe("executeSystemShortcut — ctrl_alt_del (Windows SendSAS vs honest failure)", () => {
  it("invokes Windows SendSAS when available via NativeWin32InputAdapter without raw keys", () => {
    let sasCalls = 0;
    const keyCalls: Array<{ vk: number; down: boolean }> = [];
    const inner: NativeWin32InputLike = {
      move: () => true,
      button: () => true,
      wheel: () => true,
      key: (vk, _scan, down) => {
        keyCalls.push({ vk, down });
        return true;
      },
      sendSas: () => {
        sasCalls++;
        return true;
      },
    };
    const adapter = new NativeWin32InputAdapter({ inner });
    const res = executeSystemShortcut("ctrl_alt_del", {
      input: adapter,
      platform: "win32",
    });

    assert.equal(res.ok, true);
    assert.equal(res.method, "send_sas");
    assert.equal(sasCalls, 1);
    assert.equal(keyCalls.length, 0);
    adapter.close();
  });

  it("reports honest failure on win32 when SendSAS is unavailable (does not fake success)", () => {
    const { adapter, events } = createRecordingInput({ sendSas: () => false });
    const res = executeSystemShortcut("ctrl_alt_del", {
      input: adapter,
      platform: "win32",
    });
    assert.equal(res.ok, false);
    assert.equal(res.method, "unsupported");
    assert.equal(events.length, 0);
  });

  it("reports honest unsupported error on darwin and linux without faking success", () => {
    const { adapter, events } = createRecordingInput();
    for (const platform of ["darwin", "linux"] as const) {
      const res = executeSystemShortcut("ctrl_alt_del", { input: adapter, platform });
      assert.equal(res.ok, false);
      assert.equal(res.method, "unsupported");
      assert.match(res.message, /not supported/i);
    }
    assert.equal(events.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 2. VirtualGamepadInjector — Linux uinput, Windows ViGEmBus, Fallback, Cleanup, Rumble
// ---------------------------------------------------------------------------

describe("VirtualGamepadInjector — deadzone & axis clamping", () => {
  it("zeroes values inside deadzone and clamps out-of-range / non-finite axes", () => {
    assert.equal(clampAxis(2.5), 1);
    assert.equal(clampAxis(-3.1), -1);
    assert.equal(clampAxis(Number.NaN), 0);
    assert.equal(clampAxis(Number.POSITIVE_INFINITY), 0);

    assert.equal(applyStickDeadzone(0.1, 0.15), 0);
    assert.equal(applyStickDeadzone(-0.14, 0.15), 0);
    assert.equal(applyStickDeadzone(1, 0.15), 1);
    assert.equal(applyStickDeadzone(-1, 0.15), -1);
    assert.equal(applyStickDeadzone(5, 0.15), 1);
    const mid = applyStickDeadzone(0.575, 0.15);
    assert.ok(Math.abs(mid - 0.5) < 1e-6, `expected ~0.5, got ${mid}`);
  });
});

describe("VirtualGamepadInjector — Linux /dev/uinput backend", () => {
  it("emits EV_KEY, EV_ABS, and EV_SYN 24-byte input_event frames and zeroes on disconnect", () => {
    const emitted: UinputEventRecord[] = [];
    let closed = false;
    const sink: UinputDeviceSink = {
      emit(ev) {
        emitted.push(ev);
        return true;
      },
      close() {
        closed = true;
      },
    };
    const { adapter } = createRecordingInput();
    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "linux",
      uinputSink: sink,
      deadzone: 0.15,
    });

    assert.equal(injector.backend, "uinput");
    assert.equal(injector.usingFallback, false);

    // Press A (bit 0) + D-Pad Up (bit 12) + push left stick right (1.0) + RT (bit 7)
    const r1 = injector.inject({
      roomId: "room-uinput",
      buttons: (1 << 0) | (1 << 7) | (1 << 12),
      axes: [1.0, 0.05, 0, -1.0], // LY=0.05 inside deadzone -> 0
    });
    assert.equal(r1.applied, true);
    assert.equal(r1.backend, "uinput");
    assert.equal(r1.fallback, false);
    assert.ok((r1.uinputEvents ?? 0) > 0);

    // Verify EV_KEY for A & DPAD_UP, EV_ABS for ABS_X / ABS_RY / ABS_RZ / ABS_HAT0Y, and trailing EV_SYN
    assert.ok(emitted.some((e) => e.type === EV_KEY && e.code === UINPUT_GAMEPAD_BUTTONS.A && e.value === 1));
    assert.ok(emitted.some((e) => e.type === EV_KEY && e.code === UINPUT_GAMEPAD_BUTTONS.DPAD_UP && e.value === 1));
    assert.ok(emitted.some((e) => e.type === EV_ABS && e.code === UINPUT_GAMEPAD_AXES.ABS_X && e.value === 32767));
    assert.ok(emitted.some((e) => e.type === EV_ABS && e.code === UINPUT_GAMEPAD_AXES.ABS_RY && e.value === -32768));
    assert.ok(emitted.some((e) => e.type === EV_ABS && e.code === UINPUT_GAMEPAD_AXES.ABS_RZ && e.value === 255));
    assert.ok(emitted.some((e) => e.type === EV_ABS && e.code === UINPUT_GAMEPAD_AXES.ABS_HAT0Y && e.value === -1));
    assert.equal(emitted.at(-1)?.type, EV_SYN);
    assert.equal(emitted.at(-1)?.code, SYN_REPORT);
    assert.equal(emitted.at(-1)?.buffer.length, 24);

    // Release on disconnect -> all pressed buttons/axes return to 0 + EV_SYN
    const beforeRelease = emitted.length;
    injector.releaseAll("disconnect");
    const releaseEvents = emitted.slice(beforeRelease);
    assert.ok(releaseEvents.some((e) => e.type === EV_KEY && e.code === UINPUT_GAMEPAD_BUTTONS.A && e.value === 0));
    assert.ok(releaseEvents.some((e) => e.type === EV_ABS && e.code === UINPUT_GAMEPAD_AXES.ABS_X && e.value === 0));
    assert.ok(releaseEvents.some((e) => e.type === EV_ABS && e.code === UINPUT_GAMEPAD_AXES.ABS_RZ && e.value === 0));
    assert.equal(releaseEvents.at(-1)?.type, EV_SYN);

    injector.close();
    assert.equal(closed, false); // injected external sink is not owned
  });

  it("falls back to keyboard-mouse on Linux when /dev/uinput is not writable", () => {
    const { adapter } = createRecordingInput();
    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "linux",
      isUinputWritable: () => false,
    });
    assert.equal(injector.backend, "keyboard-mouse");
    assert.equal(injector.usingFallback, true);
  });
});

describe("VirtualGamepadInjector — Windows ViGEmBus detection & bridge", () => {
  it("detects ViGEmBus via v13 DriverManager and dispatches XUSB reports when present", async () => {
    const reports: ViGEmReport[] = [];
    let connectedPads: number[] = [];
    const bridge: ViGEmBridgeLike = {
      connect: (pad) => {
        connectedPads.push(pad);
        return true;
      },
      submitReport: (rep) => {
        reports.push(rep);
        return true;
      },
    };
    const driverManager = new DriverManager({
      runner: createMockDriverRunner("win32", "Published Name : oem12.inf\nOriginal Name : ViGEmBus.inf\nProvider : Nefarius"),
    });
    const { adapter } = createRecordingInput();
    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "win32",
      driverManager,
      vigemBridge: bridge,
      deadzone: 0.15,
    });

    // Before probe, starts safely on keyboard-mouse
    assert.equal(injector.backend, "keyboard-mouse");
    const status = await injector.probeDriverStatus();
    assert.equal(status?.present, true);
    assert.equal(injector.backend, "vigem");

    const res = injector.inject({
      roomId: "room-win",
      padIndex: 0,
      buttons: (1 << 0) | (1 << 9), // A + Start
      axes: [0.5, -1.0, 0, 0], // LY=-1 (up) -> XInput thumbLY=+32767
    });
    assert.equal(res.applied, true);
    assert.equal(res.backend, "vigem");
    assert.deepEqual(connectedPads, [0]);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].buttons, 0x1000 | 0x0010);
    assert.equal(reports[0].thumbLY, 32767);

    // Release on disconnect submits neutral XUSB report
    injector.releaseAll("disconnect");
    assert.equal(reports.length, 2);
    assert.equal(reports[1].buttons, 0);
    assert.equal(reports[1].thumbLY, 0);
  });

  it("stays on keyboard-mouse fallback on Windows when ViGEmBus is absent", async () => {
    const driverManager = new DriverManager({
      runner: createMockDriverRunner("win32", "No matching drivers found"),
    });
    const { adapter } = createRecordingInput();
    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "win32",
      driverManager,
    });
    const status = await injector.probeDriverStatus();
    assert.equal(status?.present, false);
    assert.equal(injector.backend, "keyboard-mouse");
    assert.equal(injector.usingFallback, true);
  });
});

describe("VirtualGamepadInjector — keyboard/mouse fallback + PressedStateGuard cleanup", () => {
  it("maps WASD, right-stick mouse delta, D-pad arrows, and action/trigger buttons, releasing all on disconnect", () => {
    const { adapter, events, relMoves } = createRecordingInput({ withRelative: true });
    const guard = new PressedStateGuard();
    const injector = new VirtualGamepadInjector({
      input: adapter,
      guard,
      platform: "darwin",
      deadzone: 0.15,
      stickDigitalThreshold: 0.35,
      rightStickMouseSpeed: 20,
    });

    assert.equal(injector.backend, "keyboard-mouse");

    // Push left stick up-left (-1, -1) -> KeyW + KeyA, right stick right (+1, 0) -> rel mouse +20,
    // press A (Space), D-pad Right (ArrowRight), RT (left mouse button 0)
    const r1 = injector.inject({
      roomId: "room-fb",
      buttons: (1 << 0) | (1 << 7) | (1 << 15),
      axes: [-1.0, -1.0, 1.0, 0.05], // RY inside deadzone -> 0
    });
    assert.equal(r1.applied, true);
    assert.equal(r1.backend, "keyboard-mouse");
    assert.equal(r1.fallback, true);

    const pressedCodes = new Set(
      events.filter((e) => e.kind === "key.down").map((e) => (e.kind === "key.down" ? e.code : "")),
    );
    assert.ok(pressedCodes.has("KeyW"));
    assert.ok(pressedCodes.has("KeyA"));
    assert.ok(pressedCodes.has("Space"));
    assert.ok(pressedCodes.has("ArrowRight"));
    assert.ok(events.some((e) => e.kind === "mouse.down" && e.button === 0));
    assert.deepEqual(relMoves, [{ dx: 20, dy: 0, wheel: undefined, buttons: undefined }]);

    // Verify PressedStateGuard tracks every held key and mouse button
    const snapBefore = guard.snapshot("gamepad:0");
    assert.ok(snapBefore.keys.includes("KeyW"));
    assert.ok(snapBefore.keys.includes("Space"));
    assert.ok(snapBefore.buttons.includes(0));

    // Disconnect cleanup releases all held keys & mouse buttons with zero stuck state
    const beforeRelease = events.length;
    injector.releaseAll("session_close");
    const relEvents = events.slice(beforeRelease);
    const releasedCodes = new Set(
      relEvents.filter((e) => e.kind === "key.up").map((e) => (e.kind === "key.up" ? e.code : "")),
    );
    assert.ok(releasedCodes.has("KeyW"));
    assert.ok(releasedCodes.has("KeyA"));
    assert.ok(releasedCodes.has("Space"));
    assert.ok(releasedCodes.has("ArrowRight"));
    assert.ok(relEvents.some((e) => e.kind === "mouse.up" && e.button === 0));

    // Guard is completely empty and a second releaseAll is a clean no-op
    const snapAfter = guard.snapshot("gamepad:0");
    assert.deepEqual(snapAfter, { keys: [], buttons: [], touches: [] });
    const countAfterFirst = events.length;
    injector.releaseAll("session_close_repeat");
    assert.equal(events.length, countAfterFirst);
  });

  it("supports v10/v11 array buttons and namedButtons snapshots", () => {
    const { adapter, events } = createRecordingInput();
    const injector = new VirtualGamepadInjector({ input: adapter, platform: "darwin" });

    injector.inject({
      roomId: "room-named",
      buttons: [{ pressed: true, value: 1, name: "A" }],
      namedButtons: { Y: true },
      axes: [0, 0, 0, 0],
    });
    const codes = events.filter((e) => e.kind === "key.down").map((e) => (e.kind === "key.down" ? e.code : ""));
    assert.ok(codes.includes("Space"));
    assert.ok(codes.includes("KeyE"));
    injector.releaseAll("done");
  });
});

describe("VirtualGamepadInjector — gamepad.rumble feedback through GamepadRumbleRouter", () => {
  it("emits rate-limited gamepad.rumble messages when host driver or test harness reports vibration", () => {
    const emitted: GamepadRumbleMsg[] = [];
    let driverRumbleCb: ((ev: GamepadRumbleEvent) => void) | null = null;
    const bridge: ViGEmBridgeLike = {
      submitReport: () => true,
      onRumble: (cb) => {
        driverRumbleCb = cb;
      },
    };
    let now = 1000;
    const router = new GamepadRumbleRouter({ roomId: "room-rumble", minIntervalMs: 50, now: () => now });
    const { adapter } = createRecordingInput();

    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "win32",
      vigemPresent: true,
      vigemBridge: bridge,
      rumbleRouter: router,
      onRumble: (msg) => emitted.push(msg),
    });

    // Trigger from host driver callback
    assert.ok(driverRumbleCb !== null);
    (driverRumbleCb as unknown as (ev: Record<string, unknown>) => void)({ padIndex: 0, strongMagnitude: 0.8, weakMagnitude: 0.4, durationMs: 250 });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].type, "gamepad.rumble");
    assert.equal(emitted[0].roomId, "room-rumble");
    assert.equal(emitted[0].padIndex, 0);
    assert.equal(emitted[0].strongMagnitude, 0.8);
    assert.equal(emitted[0].weakMagnitude, 0.4);
    assert.equal(emitted[0].durationMs, 250);

    // Immediate second vibration within minIntervalMs (50ms) is rate-limited
    now = 1020;
    const throttled = injector.reportRumble({ padIndex: 0, strongMagnitude: 1, weakMagnitude: 1, durationMs: 100 });
    assert.equal(throttled, null);
    assert.equal(emitted.length, 1);

    // After minIntervalMs elapses, test harness vibration emits cleanly with clamped magnitude
    now = 1080;
    const second = injector.reportRumble({ padIndex: 0, strongMagnitude: 1.5, weakMagnitude: -0.2, durationMs: 300 });
    assert.ok(second !== null);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].strongMagnitude, 1);
    assert.equal(emitted[1].weakMagnitude, 0);
  });
});

describe("Agent index.ts wiring verification", () => {
  it("routes input.shortcut via executeSystemShortcut and gamepad.state via VirtualGamepadInjector with disconnect cleanup", () => {
    const src = readFileSync(join(ROOT, "packages/agent/src/index.ts"), "utf8");
    assert.match(src, /executeSystemShortcut\(/);
    assert.match(src, /new VirtualGamepadInjector\(/);
    assert.match(src, /virtualGamepad\.inject\(/);
    assert.match(src, /virtualGamepad\.releaseAll\(/);
    assert.match(src, /case "input\.shortcut":[\s\S]*?executeSystemShortcut\(/);
    assert.match(src, /case "gamepad\.state":[\s\S]*?virtualGamepad\.inject\(/);
    assert.match(src, /NativeUinputGamepadSink/);
    assert.match(src, /NativeWin32ViGEmBridge/);
    assert.match(src, /virtualGamepad\.probeDriverStatus\(/);
    assert.match(src, /virtualGamepad\.close\(/);
  });
});

describe("Native Linux uinput gamepad bridge (x11_hid.c + NativeUinputGamepadSink)", () => {
  it("exports standalone uinput gamepad functions from yoyo_x11_hid.node and degrades cleanly when device is unavailable", () => {
    const addon = loadX11HidAddon();
    assert.equal(typeof addon.openUinputGamepad, "function");
    assert.equal(typeof addon.emitUinputGamepadEvent, "function");
    assert.equal(typeof addon.closeUinputGamepad, "function");

    // Nonexistent device path returns null without throwing
    assert.equal(addon.openUinputGamepad!("/dev/nonexistent-yoyo-uinput"), null);
    assert.equal(NativeUinputGamepadSink.tryOpen("/dev/nonexistent-yoyo-uinput"), null);
    assert.equal(addon.emitUinputGamepadEvent!(null, EV_KEY, UINPUT_GAMEPAD_BUTTONS.A, 1), false);
    assert.equal(addon.closeUinputGamepad!(null), false);
  });

  it("wraps openUinputGamepad/emitUinputGamepadEvent/closeUinputGamepad via NativeUinputGamepadSink and destroys device on connected:false and exit", () => {
    const events: Array<{ type: number; code: number; value: number }> = [];
    let openCalls = 0;
    let closeCalls = 0;
    const mockAddon: NativeUinputGamepadAddonLike = {
      openUinputGamepad: (path) => {
        openCalls++;
        return { fd: 42 + openCalls, path: path ?? "/dev/uinput", _native: { id: openCalls } };
      },
      emitUinputGamepadEvent: (_handle, type, code, value) => {
        events.push({ type, code, value });
        return true;
      },
      closeUinputGamepad: () => {
        closeCalls++;
        return true;
      },
    };

    const { adapter } = createRecordingInput();
    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "linux",
      isUinputWritable: () => true,
      createUinputSink: () => NativeUinputGamepadSink.tryOpen("/dev/uinput", mockAddon),
    });

    assert.equal(injector.backend, "uinput");
    assert.equal(openCalls, 1);

    const r1 = injector.inject({
      roomId: "room-native-uinput",
      padIndex: 0,
      buttons: 1 << 0, // A
      axes: [0.5, 0, 0, 0],
    });
    assert.equal(r1.applied, true);
    assert.equal(r1.backend, "uinput");
    assert.ok(events.some((e) => e.type === EV_KEY && e.code === UINPUT_GAMEPAD_BUTTONS.A && e.value === 1));
    assert.equal(events.at(-1)?.type, EV_SYN);

    // Pad disconnect (connected: false) zeroes active inputs and destroys the virtual uinput device
    const beforeDisconnect = events.length;
    const rDisc = injector.inject({
      roomId: "room-native-uinput",
      padIndex: 0,
      connected: false,
      buttons: 0,
      axes: [0, 0, 0, 0],
    });
    assert.equal(rDisc.applied, true);
    const discEvents = events.slice(beforeDisconnect);
    assert.ok(discEvents.some((e) => e.type === EV_KEY && e.code === UINPUT_GAMEPAD_BUTTONS.A && e.value === 0));
    assert.equal(closeCalls, 1);

    // Subsequent gamepad.state reopens the native uinput device cleanly
    const r2 = injector.inject({
      roomId: "room-native-uinput",
      padIndex: 0,
      buttons: 1 << 1, // B
      axes: [0, 0, 0, 0],
    });
    assert.equal(r2.backend, "uinput");
    assert.equal(openCalls, 2);

    // Agent exit closes the owned sink cleanly (idempotent)
    injector.close();
    assert.equal(closeCalls, 2);
    injector.close();
    assert.equal(closeCalls, 2);
  });

  it("never opens unconfigured raw /dev/uinput on Linux when no native sink factory is provided", () => {
    const { adapter } = createRecordingInput();
    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "linux",
      isUinputWritable: () => true,
      dryRun: false,
    });
    assert.equal(injector.backend, "keyboard-mouse");
    assert.equal(injector.usingFallback, true);
  });
});

describe("Native Windows ViGEmClient bridge (win_capture_hid.c + NativeWin32ViGEmBridge)", () => {
  it("wires NativeWin32ViGEmBridge with probeDriverStatus, forwards rumble callbacks, and removes targets on connected:false and exit", async () => {
    const connected: number[] = [];
    const disconnected: Array<number | undefined> = [];
    const reports: Win32ViGEmReport[] = [];
    let registeredRumbleCb: ((ev: Win32ViGEmRumbleEvent) => void) | null = null;

    const mockAddon: Win32ViGEmAddonLike = {
      vigemConnect: (padIndex) => {
        connected.push(padIndex);
        return true;
      },
      vigemSubmitReport: (rep) => {
        reports.push(rep);
        return true;
      },
      vigemDisconnect: (padIndex) => {
        disconnected.push(padIndex);
        return true;
      },
      vigemSetRumbleCallback: (cb) => {
        registeredRumbleCb = cb;
        return true;
      },
    };

    const bridge = NativeWin32ViGEmBridge.tryCreate(mockAddon);
    assert.ok(bridge !== null);

    const emittedRumble: GamepadRumbleMsg[] = [];
    const router = new GamepadRumbleRouter({ roomId: "room-win-vigem", minIntervalMs: 0 });
    const driverManager = new DriverManager({
      runner: createMockDriverRunner(
        "win32",
        "Published Name : oem12.inf\nOriginal Name : ViGEmBus.inf\nProvider : Nefarius",
      ),
    });
    const { adapter } = createRecordingInput();
    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "win32",
      driverManager,
      vigemBridge: bridge,
      rumbleRouter: router,
      onRumble: (msg) => emittedRumble.push(msg),
    });

    const status = await injector.probeDriverStatus();
    assert.equal(status?.present, true);
    assert.equal(injector.backend, "vigem");

    const r1 = injector.inject({
      roomId: "room-win-vigem",
      padIndex: 1,
      buttons: (1 << 0) | (1 << 3), // A + Y
      axes: [0, -1, 0, 0],
    });
    assert.equal(r1.backend, "vigem");
    assert.deepEqual(connected, [1]);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].padIndex, 1);
    assert.equal(reports[0].buttons, 0x1000 | 0x8000);
    assert.equal(reports[0].thumbLY, 32767);

    // Rumble notification from ViGEmClient.dll forwards through GamepadRumbleRouter
    assert.ok(registeredRumbleCb !== null);
    (registeredRumbleCb as unknown as (ev: Record<string, unknown>) => void)({ padIndex: 1, strongMagnitude: 0.75, weakMagnitude: 0.25, durationMs: 250 });
    assert.equal(emittedRumble.length, 1);
    assert.equal(emittedRumble[0].padIndex, 1);
    assert.equal(emittedRumble[0].strongMagnitude, 0.75);
    assert.equal(emittedRumble[0].weakMagnitude, 0.25);

    // connected: false zeroes active report and disconnects target to prevent ghost controller
    injector.inject({ roomId: "room-win-vigem", padIndex: 1, connected: false, buttons: 0, axes: [0, 0, 0, 0] });
    assert.equal(reports.length, 2);
    assert.equal(reports[1].buttons, 0);
    assert.equal(reports[1].thumbLY, 0);
    assert.deepEqual(disconnected, [1]);

    // Exit closes bridge, clears rumble callback, and disconnects all remaining targets
    injector.close();
    assert.equal(registeredRumbleCb, null);
    assert.ok((disconnected as Array<number | undefined>).includes(undefined));
  });

  it("degrades cleanly to keyboard-mouse when ViGEmClient.dll or yoyo_win32.node is unavailable", async () => {
    // Non-Windows host or missing addon -> tryCreate returns null without throwing
    assert.equal(NativeWin32ViGEmBridge.tryCreate({}), null);
    if (process.platform !== "win32") {
      assert.equal(NativeWin32ViGEmBridge.tryCreate(), null);
    }

    // Even when ViGEmBus driver is detected, if ViGEmClient.dll load fails (submitReport returns false),
    // VirtualGamepadInjector falls back cleanly to keyboard-mouse.
    const missingDllAddon: Win32ViGEmAddonLike = {
      vigemConnect: () => false,
      vigemSubmitReport: () => false,
      vigemDisconnect: () => true,
      vigemSetRumbleCallback: () => true,
    };
    const bridge = NativeWin32ViGEmBridge.tryCreate(missingDllAddon)!;
    const { adapter, events } = createRecordingInput();
    const driverManager = new DriverManager({
      runner: createMockDriverRunner("win32", "Original Name : ViGEmBus.inf"),
    });
    const injector = new VirtualGamepadInjector({
      input: adapter,
      platform: "win32",
      driverManager,
      vigemBridge: bridge,
    });
    await injector.probeDriverStatus();
    assert.equal(injector.backend, "vigem");

    const r = injector.inject({
      roomId: "room-win-fallback",
      padIndex: 0,
      buttons: 1 << 0, // A -> Space
      axes: [0, 0, 0, 0],
    });
    assert.equal(r.backend, "keyboard-mouse");
    assert.equal(r.fallback, true);
    assert.ok(events.some((e) => e.kind === "key.down" && e.code === "Space"));
    injector.close();
  });

  it("defines dynamic ViGEmClient.dll loading, cleanup hook, and non-Windows stubs in win_capture_hid.c", () => {
    const winC = readFileSync(join(ROOT, "packages/native-core/src/win_capture_hid.c"), "utf8");
    for (const sym of [
      'LoadLibraryW(L"ViGEmClient.dll")',
      '"vigem_alloc"',
      '"vigem_free"',
      '"vigem_connect"',
      '"vigem_disconnect"',
      '"vigem_target_x360_alloc"',
      '"vigem_target_free"',
      '"vigem_target_add"',
      '"vigem_target_remove"',
      '"vigem_target_x360_update"',
      '"vigem_target_x360_register_notification"',
      '"vigem_target_x360_unregister_notification"',
      "destroy_vigem_all();",
      '"vigemConnect"',
      '"vigemSubmitReport"',
      '"vigemDisconnect"',
      '"vigemSetRumbleCallback"',
    ]) {
      assert.ok(winC.includes(sym), `win_capture_hid.c includes ${sym}`);
    }
    const stub = winC.slice(winC.indexOf("#else /* !_WIN32 */"));
    for (const fn of ["vigemConnect", "vigemSubmitReport", "vigemDisconnect", "vigemSetRumbleCallback"]) {
      assert.ok(stub.includes(`EXPORT_STUB("${fn}")`), `non-Windows stub exports ${fn}`);
    }
  });
});
