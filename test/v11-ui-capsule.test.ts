/**
 * v11 Flagship Session Capsule & Hardened Host Bridge tests.
 *
 * Run via: TMPDIR=/tmp node --test test/v11-ui-capsule.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Window } from "happy-dom";
import { isV11ControlMessage } from "../packages/protocol/src/v11-types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "..", "apps", "controller", "v11-flagship-capsule.js");
const cssPath = join(here, "..", "apps", "controller", "v11-styles.css");
const scriptSrc = readFileSync(scriptPath, "utf8");
const cssSrc = readFileSync(cssPath, "utf8");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadViaVm(): any {
  const sandbox: Record<string, unknown> = { window: {}, URL, crypto: globalThis.crypto };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptSrc, sandbox, { filename: "v11-flagship-capsule.js" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox.window as any).YoYoFlagshipCapsuleV11;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadViaCjs(): any {
  const sandbox: Record<string, unknown> = {
    window: {},
    module: { exports: {} },
    URL,
    crypto: globalThis.crypto,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptSrc, sandbox, { filename: "v11-flagship-capsule.js" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox.module as any).exports;
}

function makeFakeClock() {
  let now = 1_700_000_000_000;
  let nextId = 1;
  const timeouts = new Map<number, { fn: () => void; at: number }>();
  const intervals = new Map<number, { fn: () => void; every: number; next: number }>();

  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timeouts.set(id, { fn, at: now + Math.max(0, ms) });
      return id;
    },
    clearTimeout: (id: number) => {
      timeouts.delete(id);
    },
    setInterval: (fn: () => void, ms: number) => {
      const id = nextId++;
      const every = Math.max(1, ms);
      intervals.set(id, { fn, every, next: now + every });
      return id;
    },
    clearInterval: (id: number) => {
      intervals.delete(id);
    },
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let nextTime = Infinity;
        let nextTask: { kind: "timeout" | "interval"; id: number } | null = null;
        for (const [id, t] of timeouts) {
          if (t.at <= target && t.at < nextTime) {
            nextTime = t.at;
            nextTask = { kind: "timeout", id };
          }
        }
        for (const [id, iv] of intervals) {
          if (iv.next <= target && iv.next < nextTime) {
            nextTime = iv.next;
            nextTask = { kind: "interval", id };
          }
        }
        if (!nextTask) break;
        now = nextTime;
        if (nextTask.kind === "timeout") {
          const t = timeouts.get(nextTask.id);
          timeouts.delete(nextTask.id);
          t?.fn();
        } else {
          const iv = intervals.get(nextTask.id);
          if (iv) {
            iv.next = now + iv.every;
            iv.fn();
          }
        }
      }
      now = target;
    },
  };
}

function makeDomEnv() {
  const win = new Window({ url: "https://controller.yoyo.local/" });
  win.eval(scriptSrc);
  const doc = win.document;
  const container = doc.createElement("div");
  container.id = "capsule-host";
  doc.body.appendChild(container);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { win, doc, container, api: (win as any).YoYoFlagshipCapsuleV11 };
}

describe("v11 UMD & CSS contract", () => {
  it("loads cleanly as classic UMD with zero ESM syntax and no window.prompt()", () => {
    assert.equal(/^\s*(import|export)\s/m.test(scriptSrc), false, "must contain zero ESM syntax");
    assert.equal(/window\.prompt\s*\(/m.test(scriptSrc), false, "must never call window.prompt()");

    const vmApi = loadViaVm();
    const cjsApi = loadViaCjs();
    const { api: domApi } = makeDomEnv();

    for (const api of [vmApi, cjsApi, domApi]) {
      assert.equal(typeof api.FlagshipSessionCapsuleV11, "function");
      assert.equal(typeof api.HardenedHostBridgeV11, "function");
      assert.deepEqual({ ...api.BRIDGE_CODES }, { OK: 0, LOAD_FAILED: -1, NOT_IN_HOST: -2, PARSE_FAILED: -4 });
    }
  });

  it("ships flagship dark-glass styles for capsule, HUD, and Touch Gamepad Studio", () => {
    assert.match(cssSrc, /backdrop-filter:\s*blur/);
    assert.match(cssSrc, /\.yy11-capsule\.yy11-dock-top/);
    assert.match(cssSrc, /\.yy11-capsule\.yy11-dock-left/);
    assert.match(cssSrc, /\.yy11-capsule\.yy11-dock-right/);
    assert.match(cssSrc, /\.yy11-capsule\.yy11-collapsed/);
    assert.match(cssSrc, /\.yy11-capsule-pulltab/);
    assert.match(cssSrc, /\.yoyo-perf-hud-pro-v11/);
    assert.match(cssSrc, /\.yy11-touch-studio/);
    assert.match(cssSrc, /\.yy11-tg-knob/);
  });
});

describe("FlagshipSessionCapsuleV11 mount, docking, auto-collapse & telemetry", () => {
  it("mounts, docks top/left/right, auto-collapses after idle ms, and expands on hover/click", () => {
    const { win, doc, container, api } = makeDomEnv();
    const clock = makeFakeClock();
    const capsule = new api.FlagshipSessionCapsuleV11({
      document: doc,
      window: win,
      idleCollapseMs: 3000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });

    const root = capsule.mount(container);
    assert.ok(root);
    assert.equal(root.getAttribute("data-dock"), "top");
    assert.equal(root.getAttribute("data-collapsed"), "false");

    // Docking switch
    capsule.setDock("left");
    assert.equal(root.getAttribute("data-dock"), "left");
    assert.ok(root.className.includes("yy11-dock-left"));
    capsule.setDock("right");
    assert.equal(root.getAttribute("data-dock"), "right");
    assert.throws(() => capsule.setDock("bottom"));

    // Idle auto-collapse to slim pull-tab
    clock.advance(2999);
    assert.equal(capsule.getState().collapsed, false);
    clock.advance(2);
    assert.equal(capsule.getState().collapsed, true);
    assert.equal(root.getAttribute("data-collapsed"), "true");
    assert.ok(root.className.includes("yy11-collapsed"));

    // Expand on pull-tab mouseenter
    const pullTab = root.querySelector('[data-role="pulltab"]');
    assert.ok(pullTab);
    pullTab.dispatchEvent(new win.Event("mouseenter"));
    assert.equal(capsule.getState().collapsed, false);
    assert.equal(root.getAttribute("data-collapsed"), "false");

    // Collapse manually, then expand on pull-tab click
    capsule.collapse();
    assert.equal(capsule.getState().collapsed, true);
    pullTab.dispatchEvent(new win.Event("click"));
    assert.equal(capsule.getState().collapsed, false);

    // Live latency / transport telemetry pill
    capsule.updateTelemetry({ rttMs: 14.4, fps: 120, transport: "p2p_direct", lossPct: 0 });
    const pill = root.querySelector('[data-role="telemetry-pill"]');
    assert.equal(pill.textContent, "14ms · 120fps · P2P");
    assert.equal(pill.getAttribute("data-health"), "good");

    capsule.updateTelemetry({ rttMs: 95, fps: 58, transport: "relay", lossPct: 4.2 });
    assert.equal(pill.textContent, "95ms · 58fps · RELAY");
    assert.equal(pill.getAttribute("data-health"), "bad");

    capsule.destroy();
    assert.equal(container.querySelector(".yy11-capsule"), null);
  });
});

describe("FlagshipSessionCapsuleV11 popovers & v11 protocol emission", () => {
  it("emits valid v11 control messages across Display, Quality, Privacy/Audio, and Pro Input", () => {
    const { win, doc, container, api } = makeDomEnv();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const emitted: any[] = [];
    let pipState = false;
    let gamepadOpen = false;
    let perfHudOpen = false;
    let disconnected = false;

    const capsule = new api.FlagshipSessionCapsuleV11({
      document: doc,
      window: win,
      idleCollapseMs: 0,
      send: (msg: unknown) => emitted.push(msg),
      onTogglePiP: (v: boolean) => { pipState = v; },
      onToggleGamepadStudio: (v: boolean) => { gamepadOpen = v; },
      onTogglePerfHud: (v: boolean) => { perfHudOpen = v; },
      onDisconnect: () => { disconnected = true; },
    });
    capsule.mount(container);

    // Open Quality popover in DOM
    capsule.openPopover("quality");
    const popover = container.querySelector('[data-role="popover"]');
    assert.equal(popover?.getAttribute("data-active-group"), "quality");
    assert.ok(popover?.querySelector('[data-action="quality.chroma444"]'));
    assert.ok(popover?.querySelector('[data-action="quality.hdr10"]'));

    // Display actions
    capsule.runAction("display.switch", { screenId: "scr-2", mode: "multi" });
    capsule.runAction("display.auto_match", { enabled: true });
    capsule.runAction("display.super_screen", { enabled: true, width: 3840, height: 2160, refreshRate: 144 });
    capsule.runAction("display.window_capture", {});
    capsule.runAction("display.window_capture", { windowId: "win-42" });
    capsule.runAction("display.popout", { screenId: "scr-2" });
    capsule.runAction("display.pip", { enabled: true });
    assert.equal(pipState, true);

    // Video Quality actions (presets, FPS, 4:4:4, 10-bit HDR, codec)
    capsule.runAction("quality.preset", { preset: "lossless_444" });
    assert.equal(capsule.getState().chroma444, true);
    capsule.runAction("quality.fps", { fps: 240 });
    assert.equal(capsule.getState().fps, 240);
    assert.equal(capsule.runAction("quality.fps", { fps: 75 }).ok, false);
    capsule.runAction("quality.hdr10", { enabled: true });
    capsule.runAction("quality.codec", { codec: "h265" });

    // Privacy & Audio
    capsule.runAction("privacy.curtain", { mode: "enhanced" });
    capsule.runAction("audio.host_mute", { muted: true });
    capsule.runAction("audio.mic_dsp", { micEnabled: true, aec: true, ans: true, agc2: true });

    // Pro Input
    capsule.runAction("input.fps_lock", { enabled: true, sensitivity: 2.2 });
    capsule.runAction("input.keyboard_lock", { enabled: true });
    capsule.runAction("input.cad_sas", {});
    capsule.runAction("input.gamepad_studio", { open: true });
    assert.equal(gamepadOpen, true);

    // Tools
    capsule.runAction("tools.perf_hud", { open: true });
    assert.equal(perfHudOpen, true);
    capsule.runAction("session.disconnect", {});
    assert.equal(disconnected, true);

    const types = emitted.map((m) => m.type);
    assert.ok(types.includes("display.topology.apply"));
    assert.ok(types.includes("display.virtual.create"));
    assert.ok(types.includes("session.window.list"));
    assert.ok(types.includes("session.window.capture"));
    assert.ok(types.includes("media.bitrate.set"));
    assert.ok(types.includes("media.color.config"));
    assert.ok(types.includes("privacy.curtain.set"));
    assert.ok(types.includes("audio.privacy_mute.set"));
    assert.ok(types.includes("audio.dsp.config"));
    assert.ok(types.includes("input.fps_lock.set"));
    assert.ok(types.includes("input.hotkeys.config"));
    assert.ok(types.includes("host.power.action"));

    // Verify key emitted payloads conform to official v11 protocol validators
    const colorMsgs = emitted.filter((m) => m.type === "media.color.config");
    const lastColor = colorMsgs[colorMsgs.length - 1];
    assert.equal(lastColor.chromaSampling, "444");
    assert.equal(lastColor.hdr, true);
    assert.equal(lastColor.bitDepthMinus8, 2);
    assert.equal(lastColor.codec, "hevc");
    assert.equal(isV11ControlMessage(lastColor), true);

    const privacyMsg = emitted.find((m) => m.type === "privacy.curtain.set");
    assert.equal(privacyMsg.mode, "enhanced");
    assert.equal(isV11ControlMessage(privacyMsg), true);

    const hostMuteMsg = emitted.find((m) => m.type === "audio.privacy_mute.set");
    assert.equal(hostMuteMsg.muteHostSpeakers, true);
    assert.equal(isV11ControlMessage(hostMuteMsg), true);

    const dspMsg = emitted.find((m) => m.type === "audio.dsp.config");
    assert.equal(isV11ControlMessage(dspMsg), true);

    const sasMsg = emitted.find((m) => m.type === "host.power.action");
    assert.equal(sasMsg.action, "CAD_SAS");
    assert.equal(isV11ControlMessage(sasMsg), true);

    capsule.destroy();
  });
});

describe("FlagshipSessionCapsuleV11 Hard View-Only Gate & Ability Gate", () => {
  it("disables mutating DOM buttons and blocks mutating actions while allowing local tools", () => {
    const { win, doc, container, api } = makeDomEnv();
    const emitted: unknown[] = [];
    let perfHudToggled = false;

    const capsule = new api.FlagshipSessionCapsuleV11({
      document: doc,
      window: win,
      idleCollapseMs: 0,
      viewOnly: true,
      send: (m: unknown) => emitted.push(m),
      onTogglePerfHud: () => { perfHudToggled = true; },
    });
    const root = capsule.mount(container);

    assert.equal(capsule.isViewOnly(), true);
    assert.equal(root.getAttribute("data-view-only"), "true");

    // Open Pro Input popover -> all mutating buttons must be disabled
    capsule.openPopover("pro_input");
    const fpsBtn = root.querySelector('[data-action="input.fps_lock"]') as HTMLButtonElement;
    const sasBtn = root.querySelector('[data-action="input.cad_sas"]') as HTMLButtonElement;
    assert.equal(fpsBtn.disabled, true);
    assert.equal(fpsBtn.getAttribute("aria-disabled"), "true");
    assert.equal(sasBtn.disabled, true);

    // Programmatic execution of mutating actions is hard-blocked with zero emissions
    for (const id of [
      "display.switch",
      "quality.chroma444",
      "quality.hdr10",
      "privacy.curtain",
      "audio.host_mute",
      "input.fps_lock",
      "input.keyboard_lock",
      "input.cad_sas",
      "tools.file_transfer",
    ]) {
      const res = capsule.runAction(id, {});
      assert.equal(res.ok, false, `${id} must be blocked in view-only`);
      assert.equal(res.blocked, true);
      assert.equal(res.reason, "view_only");
    }
    assert.equal(emitted.length, 0);

    // Non-mutating local actions still work
    const hudRes = capsule.runAction("tools.perf_hud", {});
    assert.equal(hudRes.ok, true);
    assert.equal(perfHudToggled, true);

    // Turning off view-only re-enables buttons and allows execution
    capsule.setViewOnly(false);
    assert.equal(fpsBtn.disabled, false);
    const sasRes = capsule.runAction("input.cad_sas", {});
    assert.equal(sasRes.ok, true);
    assert.equal(emitted.length, 1);

    // Ability gate blocks disabled capability
    capsule.setAbilities({ screen_hdr: false });
    const hdrBlocked = capsule.runAction("quality.hdr10", { enabled: true });
    assert.equal(hdrBlocked.ok, false);
    assert.equal(hdrBlocked.reason, "missing_ability");

    capsule.destroy();
  });
});

describe("FlagshipSessionCapsuleV11 PNG Screenshot & Local WebM Recording", () => {
  it("captures 1-click PNG screenshot and runs full MediaRecorder WebM lifecycle with live REC timer", () => {
    const { win, doc, container, api } = makeDomEnv();
    const clock = makeFakeClock();

    let tracksStopped = 0;
    const fakeStream = {
      getTracks: () => [{ stop: () => { tracksStopped += 1; } }],
    };
    const fakeCanvas = {
      toDataURL: (mime: string) => `data:${mime};base64,iVBORw0KGgoAAAANSUhEUg==`,
      captureStream: (fps: number) => {
        assert.equal(fps, 30);
        return fakeStream;
      },
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let activeRecorder: any = null;
    class FakeMediaRecorder {
      stream: unknown;
      mimeType: string;
      state = "inactive";
      ondataavailable: ((ev: { data: { size: number; bytes: string } }) => void) | null = null;
      static isTypeSupported(mime: string) {
        return mime.startsWith("video/webm");
      }
      constructor(stream: unknown, opts: { mimeType: string }) {
        this.stream = stream;
        this.mimeType = opts.mimeType;
        activeRecorder = this;
      }
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        if (this.ondataavailable) {
          this.ondataavailable({ data: { size: 128, bytes: "final-chunk" } });
        }
      }
    }

    let createdUrl = "";
    let revokedUrl = "";
    const fakeUrl = {
      createObjectURL: () => {
        createdUrl = "blob:yoyo-local/rec-1";
        return createdUrl;
      },
      revokeObjectURL: (u: string) => {
        revokedUrl = u;
      },
    };

    const capsule = new api.FlagshipSessionCapsuleV11({
      document: doc,
      window: win,
      canvas: fakeCanvas,
      MediaRecorder: FakeMediaRecorder,
      URL: fakeUrl,
      idleCollapseMs: 0,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
    });
    const root = capsule.mount(container);

    // 1. Screenshot
    const shot = capsule.runAction("capture.screenshot", { filename: "frame.png" });
    assert.equal(shot.ok, true);
    assert.equal(shot.filename, "frame.png");
    assert.equal(shot.mimeType, "image/png");
    assert.ok(shot.dataUrl.startsWith("data:image/png;base64,"));

    // 2. Start WebM recording
    const startRes = capsule.runAction("capture.record", {});
    assert.equal(startRes.ok, true);
    assert.equal(startRes.recording, true);
    assert.equal(capsule.getState().recording, true);
    assert.ok(activeRecorder);

    // Emit chunk & advance timer by 3 seconds to check live REC timer
    activeRecorder.ondataavailable({ data: { size: 512, bytes: "chunk-1" } });
    clock.advance(3000);
    const recBadge = root.querySelector('[data-role="rec-badge"]');
    assert.equal(recBadge.textContent, "REC 00:03");

    // 3. Stop WebM recording
    const stopRes = capsule.runAction("capture.record", {});
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.recording, false);
    assert.equal(stopRes.durationMs, 3000);
    assert.equal(stopRes.durationText, "00:03");
    assert.equal(stopRes.chunksCount, 2);
    assert.equal(tracksStopped, 1);
    assert.equal(createdUrl, "blob:yoyo-local/rec-1");
    assert.equal(revokedUrl, "blob:yoyo-local/rec-1");
    assert.equal(recBadge.textContent, "");

    capsule.destroy();
  });
});

describe("HardenedHostBridgeV11 strict origin allowlist & error codes", () => {
  it("forbids '*' wildcard and invalid origins, never touches window.prompt()", () => {
    const api = loadViaVm();
    assert.throws(() => new api.HardenedHostBridgeV11({ allowedOrigins: ["*"] }), /WILDCARD/);
    assert.throws(() => new api.HardenedHostBridgeV11({ allowedOrigins: [] }), /INVALID_ALLOWED_ORIGINS/);
    assert.throws(
      () => new api.HardenedHostBridgeV11({
        allowedOrigins: ["https://host.yoyo.local"],
        targetOrigin: "*",
      }),
      /WILDCARD/
    );
    assert.throws(
      () => new api.HardenedHostBridgeV11({
        allowedOrigins: ["https://host.yoyo.local"],
        targetOrigin: "https://evil.example",
      }),
      /TARGET_ORIGIN_NOT_ALLOWED/
    );
  });

  it("enforces inbound origin allowlist, explicit outbound targetOrigin, RPC codes 0/-1/-2/-4, and events", async () => {
    const api = loadViaVm();
    const clock = makeFakeClock();
    const listeners: Record<string, Array<(ev: unknown) => void>> = {};
    const dispatchedCustomEvents: string[] = [];
    const posted: Array<{ data: Record<string, unknown>; targetOrigin: string }> = [];

    const listenWindow = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        (listeners[type] ||= []).push(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
      },
      dispatchEvent: (ev: { type: string }) => {
        dispatchedCustomEvents.push(ev.type);
      },
      CustomEvent: class {
        type: string;
        detail: unknown;
        constructor(type: string, init: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      prompt: () => {
        throw new Error("prompt() must never be called!");
      },
    };

    const targetWindow = {
      postMessage: (data: Record<string, unknown>, targetOrigin: string) => {
        posted.push({ data, targetOrigin });
      },
    };

    const rejectedOrigins: string[] = [];
    const bridge = new api.HardenedHostBridgeV11({
      allowedOrigins: ["https://host.yoyo.local"],
      targetWindow,
      listenWindow,
      timeoutMs: 1000,
      readyTimeoutMs: 500,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onRejectedOrigin: (origin: string) => rejectedOrigins.push(origin),
    });

    const emitIncoming = (origin: string, data: unknown) => {
      for (const fn of listeners["message"] || []) {
        fn({ origin, data });
      }
    };

    // 1. Disallowed method -> code -2
    await assert.rejects(
      () => bridge.onBridge("dangerousEval", {}),
      (err: { code: number }) => err.code === -2
    );

    // 2. Outbound RPC uses strict targetOrigin (never "*") and resolves on trusted origin (code 0)
    const callPromise = bridge.getTicket();
    assert.equal(posted.length, 1);
    assert.equal(posted[0].targetOrigin, "https://host.yoyo.local");
    const rpcId = posted[0].data.id as string;

    // Untrusted origin reply is ignored & counted
    emitIncoming("https://attacker.evil", { id: rpcId, code: 0, data: { ticket: "forged" } });
    assert.deepEqual(rejectedOrigins, ["https://attacker.evil"]);
    assert.equal(bridge.getStats().rejectedOriginCount, 1);

    // Trusted origin reply resolves with code 0
    emitIncoming("https://host.yoyo.local", { id: rpcId, code: 0, data: { ticket: "ok-token" } });
    const res = await callPromise;
    assert.equal(res.code, 0);
    assert.deepEqual(res.data, { ticket: "ok-token" });

    // 3. Malformed JSON from trusted origin triggers code -4 error event
    const bridgeErrors: Array<{ code: number }> = [];
    bridge.onEvent("bridge_error", (d: { code: number }) => bridgeErrors.push(d));
    emitIncoming("https://host.yoyo.local", "{not-valid-json");
    assert.equal(bridge.getStats().parseErrorCount, 1);
    assert.equal(bridgeErrors[0].code, -4);

    // 4. Host->JS event dispatch
    const receivedEvents: unknown[] = [];
    bridge.onEvent("theme_changed", (d: unknown) => receivedEvents.push(d));
    emitIncoming("https://host.yoyo.local", { method: "dispatch", event: "theme_changed", data: { dark: true } });
    assert.deepEqual(receivedEvents, [{ dark: true }]);
    assert.ok(dispatchedCustomEvents.includes("yoyo_theme_changed"));

    // 5. Ready timeout -> code -1
    const waitP = bridge.waitReady(500);
    clock.advance(501);
    await assert.rejects(
      () => waitP,
      (err: { code: number }) => err.code === -1
    );

    // 6. Ready signal resolves waitReady with code 0
    const waitP2 = bridge.waitReady(500);
    emitIncoming("https://host.yoyo.local", { type: "bridge.ready" });
    const readyRes = await waitP2;
    assert.equal(readyRes.code, 0);

    bridge.destroy();
  });
});
