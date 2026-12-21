/**
 * v11 Multi-Monitor Popout / PiP / Canvas Drop & Rich Paste tests:
 *   - apps/controller/v11-multimon-pip.js  (window.YoYoMultiMonPipV11 + CJS)
 *
 * Run via: TMPDIR=/tmp node --test test/v11-ui-multimon-pip.test.ts
 *
 * Points:
 *  - UMD shape: classic-script parse (vm, no window/module), CJS
 *    require, and window.YoYoMultiMonPipV11 exposure; zero ESM syntax.
 *  - MultiMonitorPopoutManagerV11: screens[] + 3 view modes
 *    (single/multi/super_screen), switchScreen validation,
 *    popoutMonitor via window.open + BroadcastChannel
 *    ("yoyo-multimon-"+roomId) frame/input/teardown sync,
 *    secondary-cannot-clone guard, blocked-popup + already-open
 *    handling, tab-close (beforeunload) cleanup.
 *  - Single-window capture: requestWindowList/selectWindowCapture/
 *    exitWindowCapture emitting session.window.list /
 *    session.window.capture, unknown-window rejection.
 *  - PictureInPictureControllerV11: real PiP via captureStream(30)
 *    -> hidden muted/playsinline video -> requestPictureInPicture,
 *    mini-window fallback (drag/resize/pin/opacity 0.3-1.0) and
 *    geometry-snapshot restore on exit (incl. off-screen centering).
 *  - CanvasDropAndRichPasteV11: dragover overlay + drop coordinate
 *    normalization (targetX,targetY,screenId), file.ole_drop +
 *    256KiB chunk slicing with progress toasts, rich PNG paste
 *    (clip.format_list + chunked base64 clip.block) and text paste
 *    (clip.text_change) with SHA-256/content dedup.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const UMD_PATH = new URL("../apps/controller/v11-multimon-pip.js", import.meta.url);
const UMD_SRC = readFileSync(UMD_PATH, "utf8");

function loadUmdCjs(): AnyObj {
  const mod: AnyObj = { exports: {} };
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", UMD_SRC);
  wrapper(mod.exports, () => ({}), mod, "v11-multimon-pip.js", ".");
  return mod.exports;
}

const api: AnyObj = loadUmdCjs();
const {
  MultiMonitorPopoutManagerV11,
  PictureInPictureControllerV11,
  CanvasDropAndRichPasteV11,
  createV11MultiMonPipEngine,
  normalizeDropCoords,
  sliceRangeList,
  bytesToBase64,
  base64ToBytes,
  contentKeyForString,
  sha256Hex,
  DEFAULT_CHUNK_SIZE,
  VIEW_MODES,
} = api;

/* ------------------------------------------------------------------ */
/* Realistic mocks                                                     */
/* ------------------------------------------------------------------ */

function makeEl(tag = "div"): AnyObj {
  const el: AnyObj = {
    tagName: tag.toUpperCase(),
    style: {} as AnyObj,
    children: [] as AnyObj[],
    attributes: {} as AnyObj,
    _listeners: new Map<string, AnyObj[]>(),
    clientWidth: 800,
    clientHeight: 600,
    setAttribute(k: string, v: string) { this.attributes[k] = v; },
    appendChild(c: AnyObj) { this.children.push(c); c.parentNode = this; return c; },
    removeChild(c: AnyObj) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      return c;
    },
    addEventListener(t: string, fn: AnyObj) {
      const arr = this._listeners.get(t) || [];
      arr.push(fn);
      this._listeners.set(t, arr);
    },
    removeEventListener(t: string, fn: AnyObj) {
      const arr = this._listeners.get(t) || [];
      this._listeners.set(t, arr.filter((f: AnyObj) => f !== fn));
    },
    dispatch(t: string, ev: AnyObj) {
      for (const fn of (this._listeners.get(t) || []).slice()) fn(ev);
    },
    getBoundingClientRect() { return { left: 0, top: 0, x: 0, y: 0, width: 800, height: 600 }; },
  };
  return el;
}

function makeFakeWindow(): AnyObj {
  return {
    closed: false,
    focused: 0,
    close() { this.closed = true; },
    focus() { this.focused++; },
  };
}

class FakeBroadcastChannel {
  static peers = new Map<string, Set<FakeBroadcastChannel>>();
  name: string;
  closed = false;
  _listeners: AnyObj[] = [];
  onmessage: AnyObj = null;
  constructor(name: string) {
    this.name = name;
    let set = FakeBroadcastChannel.peers.get(name);
    if (!set) { set = new Set(); FakeBroadcastChannel.peers.set(name, set); }
    set.add(this);
  }
  addEventListener(_t: string, fn: AnyObj) { this._listeners.push(fn); }
  removeEventListener(_t: string, fn: AnyObj) { this._listeners = this._listeners.filter((f) => f !== fn); }
  postMessage(data: AnyObj) {
    const set = FakeBroadcastChannel.peers.get(this.name);
    if (!set) return;
    for (const peer of [...set]) {
      if (peer === this || peer.closed) continue;
      for (const fn of peer._listeners.slice()) fn({ data });
      if (typeof peer.onmessage === "function") peer.onmessage({ data });
    }
  }
  close() {
    this.closed = true;
    FakeBroadcastChannel.peers.get(this.name)?.delete(this);
  }
}

function makeManager(extra: AnyObj = {}): AnyObj {
  const sent: AnyObj[] = [];
  const events: AnyObj[] = [];
  const opens: AnyObj[] = [];
  const mgr = new MultiMonitorPopoutManagerV11({
    roomId: "room-1",
    send: (m: AnyObj) => sent.push(m),
    onEvent: (e: AnyObj) => events.push(e),
    windowOpen: (url: string, target: string, features: string) => {
      const win = makeFakeWindow();
      opens.push({ url, target, features, win });
      return win;
    },
    broadcastChannelFactory: (name: string) => new FakeBroadcastChannel(name),
    windowObj: makeEl("window"),
    ...extra,
  });
  return { mgr, sent, events, opens };
}

const SCREENS = [
  { screenId: "s1", label: "Main", primary: true, width: 1920, height: 1080, rect: { x: 0, y: 0, w: 1920, h: 1080 } },
  { screenId: "s2", label: "Left", width: 1280, height: 720, dpiScale: 1.25, rect: { x: -1280, y: 0, w: 1280, h: 720 } },
];

function fakeFile(name: string, bytes: Uint8Array, type = "application/octet-stream"): AnyObj {
  return {
    name, size: bytes.length, type,
    _bytes: bytes,
    slice(start: number, end: number) {
      const part = bytes.subarray(start, end);
      return { _bytes: part, size: part.length, arrayBuffer: async () => part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) };
    },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function collapsePaste(cdp: AnyObj): AnyObj {
  return cdp;
}

/* ------------------------------------------------------------------ */
/* UMD shape                                                           */
/* ------------------------------------------------------------------ */

describe("UMD shape", () => {
  it("exposes constructors + helpers via CJS and window global", () => {
    assert.equal(typeof MultiMonitorPopoutManagerV11, "function");
    assert.equal(typeof PictureInPictureControllerV11, "function");
    assert.equal(typeof CanvasDropAndRichPasteV11, "function");
    assert.equal(typeof createV11MultiMonPipEngine, "function");
    assert.deepEqual([...VIEW_MODES], ["single", "multi", "super_screen"]);
    assert.equal(DEFAULT_CHUNK_SIZE, 256 * 1024);
  });

  it("parses as a classic script under vm and sets window.YoYoMultiMonPipV11", () => {
    const sandbox: AnyObj = { console };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(UMD_SRC, sandbox);
    assert.equal(typeof sandbox.window.YoYoMultiMonPipV11.MultiMonitorPopoutManagerV11, "function");
    // zero ESM syntax
    assert.doesNotMatch(UMD_SRC, /^\s*import\s/m);
    assert.doesNotMatch(UMD_SRC, /^\s*export\s/m);
  });
});

/* ------------------------------------------------------------------ */
/* MultiMonitorPopoutManagerV11                                        */
/* ------------------------------------------------------------------ */

describe("MultiMonitorPopoutManagerV11 topology + view modes", () => {
  it("normalizes screens, derives single/multi, tracks primary/active", () => {
    const { mgr } = makeManager();
    mgr.setScreens(SCREENS);
    assert.equal(mgr.screens.length, 2);
    assert.equal(mgr.viewMode, "multi");
    assert.equal(mgr.activeScreenId, "s1"); // primary
    assert.equal(mgr.getScreen("s2").dpiScale, 1.25);
    assert.equal(mgr.getScreen("nope"), null);

    const solo = makeManager().mgr;
    solo.setScreens([SCREENS[0]]);
    assert.equal(solo.viewMode, "single");
    solo.setScreens([]);
    assert.equal(solo.viewMode, "single");
    assert.equal(solo.activeScreenId, null);
  });

  it("accepts screen.list shape {screens, primaryId}", () => {
    const { mgr } = makeManager();
    mgr.setScreens({ screens: SCREENS, primaryId: "s2" });
    assert.equal(mgr.activeScreenId, "s2");
  });

  it("setViewMode accepts the 3 modes, rejects unknown, emits screen.view_mode", () => {
    const { mgr, sent } = makeManager();
    mgr.setScreens(SCREENS);
    assert.equal(mgr.setViewMode("super_screen"), true);
    assert.equal(mgr.viewMode, "super_screen");
    assert.equal(mgr.setViewMode("bogus"), false);
    assert.equal(mgr.viewMode, "super_screen");
    assert.equal(mgr.setViewMode("single"), true);
    assert.equal(mgr.setViewMode("multi"), true);
    const modes = sent.filter((m: AnyObj) => m.type === "screen.view_mode");
    assert.deepEqual(modes.map((m: AnyObj) => m.mode), ["super_screen", "single", "multi"]);
  });

  it("switchScreen validates ids and keeps previousScreenId", () => {
    const { mgr, sent } = makeManager();
    mgr.setScreens(SCREENS);
    assert.equal(mgr.switchScreen("s2"), true);
    assert.equal(mgr.activeScreenId, "s2");
    assert.equal(mgr.previousScreenId, "s1");
    assert.equal(mgr.switchScreen("ghost"), false);
    assert.equal(mgr.activeScreenId, "s2");
    assert.ok(sent.some((m: AnyObj) => m.type === "screen.switch" && m.activeScreenId === "s2"));
  });

  it("mapPointer maps per-screen with independent axes, null before first frame", () => {
    const { mgr } = makeManager();
    mgr.setScreens(SCREENS);
    assert.equal(mgr.mapPointer("s1", 100, 50, null), null);
    assert.equal(mgr.mapPointer("s1", 100, 50, {}), null);
    const p = mgr.mapPointer("s1", 100, 50, { sourceWidth: 3840, sourceHeight: 1080, viewWidth: 960, viewHeight: 540 });
    assert.deepEqual(p, { screenId: "s1", x: 400, y: 100, dpiScale: 1 });
    const p2 = mgr.mapPointer("s2", 0, 0, { sourceWidth: 1280, sourceHeight: 720, viewWidth: 1280, viewHeight: 720 });
    assert.equal(p2.x, -1280); // rect origin honored
  });
});

describe("MultiMonitorPopoutManagerV11 popouts + BroadcastChannel", () => {
  it("popoutMonitor opens a window, registers it, syncs over yoyo-multimon-<room>", () => {
    const { mgr, events, opens } = makeManager();
    mgr.setScreens(SCREENS);
    assert.equal(mgr.channelName(), "yoyo-multimon-room-1");

    const peer = new FakeBroadcastChannel("yoyo-multimon-room-1");
    const peerMsgs: AnyObj[] = [];
    peer.addEventListener("message", (ev: AnyObj) => peerMsgs.push(ev.data));

    const res = mgr.popoutMonitor("s2");
    assert.equal(res.ok, true);
    assert.equal(opens.length, 1);
    assert.equal(opens[0].target, "_blank");
    assert.match(opens[0].features, /width=1280/);
    assert.equal(mgr.getPopout("s2").screenId, "s2");
    assert.ok(peerMsgs.some((m: AnyObj) => m.type === "multimon.popout_opened" && m.screenId === "s2"));
    assert.ok(events.some((e: AnyObj) => e.type === "popout.opened"));

    // re-popout focuses existing window, no second window.open
    const again = mgr.popoutMonitor("s2");
    assert.equal(again.ok, true);
    assert.equal(again.reason, "already_open");
    assert.equal(opens.length, 1);
    assert.equal(opens[0].win.focused, 1);

    // frames + input sync to peer
    mgr.broadcastFrame("s2", { width: 1280, height: 720, seq: 7 });
    mgr.broadcastInput("s2", { kind: "mouse.move", x: 10, y: 20 });
    assert.ok(peerMsgs.some((m: AnyObj) => m.type === "multimon.frame" && m.seq === 7));
    assert.ok(peerMsgs.some((m: AnyObj) => m.type === "multimon.input" && m.x === 10));

    // peer -> manager direction
    peer.postMessage({ v: 1, type: "multimon.frame", screenId: "s1", seq: 99 });
    assert.ok(events.some((e: AnyObj) => e.type === "multimon.frame" && e.message.seq === 99));

    // close broadcasts + unregisters
    assert.equal(mgr.closePopout("s2"), true);
    assert.equal(opens[0].win.closed, true);
    assert.equal(mgr.getPopout("s2"), null);
    assert.ok(peerMsgs.some((m: AnyObj) => m.type === "multimon.popout_closed"));
    peer.close();
  });

  it("secondary-cannot-clone guard: secondary manager never calls window.open", () => {
    const { mgr, opens } = makeManager({ isSecondary: true });
    mgr.setScreens(SCREENS);
    const res = mgr.popoutMonitor("s1");
    assert.equal(res.ok, false);
    assert.equal(res.reason, "secondary_cannot_clone");
    assert.equal(opens.length, 0);
    assert.equal(mgr.cloneBlocked, 1);

    const byRole = makeManager({ role: "secondary" }).mgr;
    byRole.setScreens(SCREENS);
    assert.equal(byRole.popoutMonitor("s1").reason, "secondary_cannot_clone");
  });

  it("rejects unknown screens and blocked popups; teardown cleans up + broadcasts", () => {
    const blocked = makeManager({ windowOpen: () => null });
    blocked.mgr.setScreens(SCREENS);
    assert.equal(blocked.mgr.popoutMonitor("ghost").reason, "invalid_screen");
    assert.equal(blocked.mgr.popoutMonitor("s1").reason, "window_open_blocked");

    const { mgr, events } = makeManager();
    mgr.setScreens(SCREENS);
    const peer = new FakeBroadcastChannel("yoyo-multimon-room-1");
    const peerMsgs: AnyObj[] = [];
    peer.addEventListener("message", (ev: AnyObj) => peerMsgs.push(ev.data));
    mgr.popoutMonitor("s1");
    mgr.popoutMonitor("s2");
    assert.equal(mgr.listPopouts().length, 2);
    assert.equal(mgr.teardown(), true);
    assert.equal(mgr.listPopouts().length, 0);
    assert.ok(peerMsgs.some((m: AnyObj) => m.type === "multimon.teardown"));
    assert.ok(events.some((e: AnyObj) => e.type === "multimon.teardown_done"));
    assert.equal(mgr.teardown(), false); // idempotent
    peer.close();
  });

  it("tab-close cleanup: beforeunload on the window object tears down", () => {
    const winObj = makeEl("window");
    const { mgr } = makeManager({ windowObj: winObj });
    mgr.setScreens(SCREENS);
    mgr.popoutMonitor("s1");
    winObj.dispatch("beforeunload", {});
    assert.equal(mgr.listPopouts().length, 0);
    assert.equal(mgr.getStats().destroyed, true);
  });

  it("handles inbound teardown by dropping only that popout", () => {
    const { mgr } = makeManager();
    mgr.setScreens(SCREENS);
    mgr.popoutMonitor("s1");
    mgr.popoutMonitor("s2");
    mgr.handleChannelMessage({ type: "multimon.teardown", screenId: "s1" });
    assert.equal(mgr.getPopout("s1"), null);
    assert.ok(mgr.getPopout("s2"));
  });

  it("browser mode passes a valid popout viewer URL instead of empty string", () => {
    const winObj = makeEl("window");
    winObj.location = { href: "http://127.0.0.1:8787/" };
    const { mgr, opens } = makeManager({ windowObj: winObj });
    mgr.setScreens(SCREENS);
    const res = mgr.popoutMonitor("s2");
    assert.equal(res.ok, true);
    assert.equal(opens.length, 1);
    assert.ok(opens[0].url && opens[0].url !== "" && opens[0].url !== "about:blank", `non-blank url: ${opens[0].url}`);
    const parsed = new URL(opens[0].url);
    assert.equal(parsed.searchParams.get("popout"), "1");
    assert.equal(parsed.searchParams.get("screenId"), "s2");
    assert.equal(parsed.searchParams.get("roomId"), "room-1");
  });

  it("Electron desktopShell mode uses openMonitorPopout/closeMonitorPopout and cleans up on native close", async () => {
    const openCalls: AnyObj[] = [];
    const closeCalls: AnyObj[] = [];
    let closedCb: ((info: AnyObj) => void) | null = null;
    const desktopShell = {
      openMonitorPopout: async (payload: AnyObj) => {
        openCalls.push(payload);
        return { ok: true, display: { id: "2" }, popoutUrl: "http://127.0.0.1:8787/?popout=1&displayId=2&screenId=s2" };
      },
      closeMonitorPopout: async (payload: AnyObj) => {
        closeCalls.push(payload);
        return { ok: true, closed: true };
      },
      onMonitorPopoutClosed: (cb: (info: AnyObj) => void) => {
        closedCb = cb;
        return () => { closedCb = null; };
      },
    };
    const { mgr, opens, events } = makeManager({ desktopShell });
    mgr.setScreens(SCREENS);
    const res = mgr.popoutMonitor("s2", { displayId: "2" });
    assert.equal(res.ok, true);
    assert.equal(res.native, true);
    assert.equal(opens.length, 0, "window.open must not be called in Electron mode");
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].displayId, "2");
    assert.equal(openCalls[0].screenId, "s2");
    assert.equal(openCalls[0].roomId, "room-1");
    await Promise.resolve();

    // Explicit close calls closeMonitorPopout
    assert.equal(mgr.closePopout("s2"), true);
    assert.equal(closeCalls.length, 1);
    assert.equal(closeCalls[0].displayId, "2");
    assert.equal(mgr.getPopout("s2"), null);

    // Native window close event from main process cleans up renderer popout state
    mgr.popoutMonitor("s1", { displayId: "1" });
    assert.ok(mgr.getPopout("s1"));
    (closedCb as ((ev: AnyObj) => void) | null)?.({ displayId: "1", screenId: "s1", roomId: "room-1" });
    assert.equal(mgr.getPopout("s1"), null);
    assert.ok(events.some((e: AnyObj) => e.type === "popout.closed" && e.screenId === "s1" && e.native === true));
    mgr.teardown();
    assert.equal(closedCb, null, "unsubscribed on teardown");
  });
});

describe("MultiMonitorPopoutManagerV11 single-window capture", () => {
  it("request/select/exit emit session.window.list + session.window.capture", () => {
    const { mgr, sent } = makeManager();
    mgr.setScreens(SCREENS);

    const listMsg = mgr.requestWindowList();
    assert.equal(listMsg.type, "session.window.list");

    mgr.handleWindowList({
      windows: [
        { windowId: "w1", title: "Editor", exe: "code", pid: 42 },
        { id: "w2", title: "Term", exe: "foot", pid: 7 },
      ],
    });
    assert.equal(mgr.listWindows().length, 2);
    assert.equal(mgr.getWindow("w2").title, "Term");

    const sel = mgr.selectWindowCapture("w1");
    assert.equal(sel.ok, true);
    assert.equal(mgr.captureMode, "window");
    assert.equal(mgr.captureWindowId, "w1");
    const capMsg = sent.find((m: AnyObj) => m.type === "session.window.capture");
    assert.equal(capMsg.windowId, "w1");
    assert.equal(capMsg.mode, "window");

    const bad = mgr.selectWindowCapture("ghost-window");
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "window_not_found");
    assert.equal(mgr.captureWindowId, "w1"); // unchanged

    mgr.exitWindowCapture();
    assert.equal(mgr.captureWindowId, null);
    assert.equal(mgr.captureMode, "desktop");
    const exitMsg = sent.filter((m: AnyObj) => m.type === "session.window.capture").pop();
    assert.equal(exitMsg.windowId, null);
    assert.equal(exitMsg.mode, "desktop");
    assert.equal(exitMsg.exited, true);
  });
});

/* ------------------------------------------------------------------ */
/* PictureInPictureControllerV11                                       */
/* ------------------------------------------------------------------ */

function makeDoc(opts: AnyObj = {}): AnyObj {
  return {
    pictureInPictureEnabled: opts.enabled !== false,
    pictureInPictureElement: null,
    createElement(tag: string) { return makeEl(tag); },
    async exitPictureInPicture() { this.pictureInPictureElement = null; },
  };
}

function makeCanvas(): AnyObj {
  const calls: AnyObj[] = [];
  return {
    calls,
    width: 1920, height: 1080,
    captureStream(fps: number) { calls.push(fps); return { fakeStream: true, fps }; },
  };
}

function makeVideo(doc?: AnyObj): AnyObj {
  const v: AnyObj = makeEl("video");
  v.muted = false;
  v.playsInline = false;
  v.srcObject = null;
  v.played = false;
  v.pipRequested = false;
  v.play = async () => { v.played = true; };
  v.pause = () => {};
  v.requestPictureInPicture = async () => {
    v.pipRequested = true;
    if (doc) doc.pictureInPictureElement = v;
  };
  return v;
}

describe("PictureInPictureControllerV11 real PiP", () => {
  it("enters via captureStream(30) -> hidden muted video -> requestPictureInPicture, restores geometry on exit", async () => {
    const doc = makeDoc();
    const canvas = makeCanvas();
    const applied: AnyObj[] = [];
    let video: AnyObj = null;
    const pip = new PictureInPictureControllerV11({
      canvas,
      documentObj: doc,
      createVideo: () => { video = makeVideo(doc); return video; },
      getGeometry: () => ({ x: 100, y: 50, width: 960, height: 540 }),
      applyGeometry: (g: AnyObj) => applied.push(g),
      viewport: { width: 1920, height: 1080 },
    });

    const res = await pip.enterPictureInPicture();
    assert.equal(res.ok, true);
    assert.equal(res.mode, "pip");
    assert.deepEqual(canvas.calls, [30]); // captureStream(30)
    assert.equal(video.muted, true);
    assert.equal(video.playsInline, true);
    assert.equal(video.srcObject.fakeStream, true);
    assert.equal(video.pipRequested, true);
    assert.equal(pip.isInPictureInPicture, true);
    assert.equal(pip.getSavedGeometry().width, 960);

    const out = await pip.exitPictureInPicture();
    assert.equal(out.mode, "inline");
    assert.equal(pip.state, "inline");
    assert.equal(video.srcObject, null);
    assert.deepEqual(applied, [{ x: 100, y: 50, width: 960, height: 540 }]);
    assert.equal(pip.getStats().pipEntered, 1);
    assert.equal(pip.getStats().pipExited, 1);
  });

  it("toggle enters and exits PiP", async () => {
    const doc = makeDoc();
    const pip = new PictureInPictureControllerV11({
      canvas: makeCanvas(),
      documentObj: doc,
      createVideo: () => makeVideo(doc),
    });
    assert.equal((await pip.togglePictureInPicture()).mode, "pip");
    assert.equal((await pip.togglePictureInPicture()).mode, "inline");
  });
});

describe("PictureInPictureControllerV11 mini-window fallback", () => {
  it("falls back to mini when PiP is disabled, with no canvas/video needed", async () => {
    const pip = new PictureInPictureControllerV11({
      documentObj: makeDoc({ enabled: false }),
      miniGeometry: { x: 8, y: 8, width: 320, height: 180 },
    });
    const res = await pip.enterPictureInPicture();
    assert.equal(res.ok, true);
    assert.equal(res.mode, "mini");
    assert.equal(pip.isMini, true);
    assert.equal(pip.getStats().fallbacks, 1);
  });

  it("falls back to mini when requestPictureInPicture rejects", async () => {
    const doc = makeDoc();
    const badVideo = makeEl("video");
    badVideo.requestPictureInPicture = async () => { throw new Error("denied"); };
    badVideo.play = async () => {};
    const pip = new PictureInPictureControllerV11({
      canvas: makeCanvas(),
      documentObj: doc,
      createVideo: () => badVideo,
    });
    const res = await pip.enterPictureInPicture();
    assert.equal(res.mode, "mini");
    assert.equal(pip.state, "mini");
  });

  it("mini is draggable, resizable, pinnable; opacity clamps to 0.3-1.0", () => {
    const pip = new PictureInPictureControllerV11({ documentObj: makeDoc({ enabled: false }) });
    pip.enterMiniWindow();
    assert.deepEqual(pip.moveMini(40, 60), { x: 40, y: 60, width: 320, height: 180 });
    assert.deepEqual(pip.resizeMini(480, 270), { x: 40, y: 60, width: 480, height: 270 });
    assert.equal(pip.resizeMini(0, -5).width, 480); // invalid ignored

    assert.equal(pip.setOpacity(0.1), 0.3);
    assert.equal(pip.setOpacity(2), 1);
    assert.equal(pip.setOpacity(0.55), 0.55);

    assert.equal(pip.setPinned(false), false);
    assert.equal(pip.togglePin(), true);
    const el = (pip as AnyObj)._miniEl;
    assert.equal(el.style.opacity, "0.55");
    assert.equal(el.style.zIndex, "2147483647"); // pinned on top
    assert.equal(el.style.width, "480px");
  });

  it("exiting mini restores the pre-enter geometry snapshot", async () => {
    const applied: AnyObj[] = [];
    const pip = new PictureInPictureControllerV11({
      documentObj: makeDoc({ enabled: false }),
      getGeometry: () => ({ x: 200, y: 120, width: 800, height: 450 }),
      applyGeometry: (g: AnyObj) => applied.push(g),
      viewport: { width: 1920, height: 1080 },
      miniGeometry: { x: 24, y: 24, width: 320, height: 180 },
    });
    await pip.enterPictureInPicture(); // -> mini fallback
    assert.equal(pip.state, "mini");
    pip.moveMini(900, 700);
    const out = pip.exitMiniWindow();
    assert.deepEqual(out.geometry, { x: 200, y: 120, width: 800, height: 450 });
    assert.deepEqual(applied, [{ x: 200, y: 120, width: 800, height: 450 }]);
    assert.equal(pip.state, "inline");
  });

  it("saved geometry off-screen (monitor unplugged) restores centered instead", () => {
    const applied: AnyObj[] = [];
    const pip = new PictureInPictureControllerV11({
      documentObj: makeDoc({ enabled: false }),
      getGeometry: () => ({ x: 5000, y: 4000, width: 960, height: 540 }),
      applyGeometry: (g: AnyObj) => applied.push(g),
      viewport: { width: 1920, height: 1080 },
    });
    pip.enterMiniWindow();
    const out = pip.exitMiniWindow();
    assert.deepEqual(out.geometry, { x: 480, y: 270, width: 960, height: 540 });
    assert.deepEqual(applied, [out.geometry]);
  });
});

/* ------------------------------------------------------------------ */
/* CanvasDropAndRichPasteV11 — drop                                    */
/* ------------------------------------------------------------------ */

describe("CanvasDropAndRichPasteV11 canvas drop", () => {
  it("normalizeDropCoords clamps to 0..1 relative to the canvas rect", () => {
    const rect = { left: 100, top: 50, width: 400, height: 200 };
    assert.deepEqual(normalizeDropCoords(100, 50, rect), { targetX: 0, targetY: 0 });
    assert.deepEqual(normalizeDropCoords(300, 150, rect), { targetX: 0.5, targetY: 0.5 });
    assert.deepEqual(normalizeDropCoords(9999, -50, rect), { targetX: 1, targetY: 0 });
  });

  it("dragover shows the overlay and returns normalized coords; drop hides it", async () => {
    const container = makeEl();
    const overlays: boolean[] = [];
    const dp = new CanvasDropAndRichPasteV11({
      container, screenId: "s2", roomId: "room-1",
      onDropOverlay: (v: boolean) => overlays.push(v),
    });
    assert.equal(dp.attach(container), true);

    const over = dp.handleDragOver({ clientX: 400, clientY: 300, preventDefault() {} });
    assert.deepEqual(over, { targetX: 0.5, targetY: 0.5, screenId: "s2" });
    assert.deepEqual(overlays, [false, true]); // attach() hides overlay once, dragover shows it
    assert.equal(dp.dropOverlayVisible, true);

    // real listener path
    const empty = fakeFile("empty.txt", new Uint8Array(0));
    await new Promise<void>((resolve) => {
      container.dispatch("drop", {
        clientX: 0, clientY: 0, preventDefault() {},
        dataTransfer: { files: [empty] },
      });
      resolve();
    });
    assert.equal(dp.dropOverlayVisible, false);
    dp.detach();
  });

  it("drop slices a file into 256KiB chunks: ole_drop + chunk callbacks + progress toasts, byte-exact", async () => {
    const container = makeEl();
    const sent: AnyObj[] = [];
    const chunks: AnyObj[] = [];
    const toasts: AnyObj[] = [];
    const dp = new CanvasDropAndRichPasteV11({
      container, screenId: "s1", roomId: "room-1",
      send: (m: AnyObj) => sent.push(m),
      onChunk: (c: AnyObj) => chunks.push(c),
      onProgress: (t: AnyObj) => toasts.push(t),
    });

    const size = DEFAULT_CHUNK_SIZE * 2 + 123;
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = i % 251;
    const file = fakeFile("big.bin", bytes);

    const result = await dp.handleDrop({
      clientX: 200, clientY: 150, preventDefault() {},
      dataTransfer: { files: [file] },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.coords, { targetX: 0.25, targetY: 0.25, screenId: "s1" });

    const ole = sent.filter((m: AnyObj) => m.type === "file.ole_drop");
    assert.equal(ole.length, 1);
    assert.equal(ole[0].fileName, "big.bin");
    assert.equal(ole[0].fileSize, size);
    assert.equal(ole[0].targetX, 0.25);
    assert.equal(ole[0].targetY, 0.25);
    assert.equal(ole[0].screenId, "s1");
    assert.equal(ole[0].totalChunks, 3);
    assert.equal(ole[0].chunkSize, 256 * 1024);

    assert.equal(chunks.length, 3);
    assert.deepEqual(chunks.map((c: AnyObj) => c.byteLength), [256 * 1024, 256 * 1024, 123]);
    assert.deepEqual(chunks.map((c: AnyObj) => c.chunkIndex), [0, 1, 2]);
    const rejoined = chunks.reduce((acc: number[], c: AnyObj) => acc.concat([...c.data]), [] as number[]);
    assert.deepEqual(new Uint8Array(rejoined), bytes);

    // live progress: one toast per chunk + final done toast at 100%
    const progress = toasts.filter((t: AnyObj) => t.type === "transfer.progress");
    assert.ok(progress.length >= 3);
    assert.equal(progress[progress.length - 1].percent, 1);
    assert.equal(progress[progress.length - 1].done, true);

    const stats = dp.getStats();
    assert.equal(stats.chunksSent, 3);
    assert.equal(stats.bytesSent, size);
    assert.equal(stats.filesDropped, 1);
  });

  it("sliceRangeList plans chunk ranges; without onChunk, chunks go via send", async () => {
    assert.deepEqual(sliceRangeList(0, 10), [{ index: 0, start: 0, end: 0, length: 0 }]);
    assert.deepEqual(
      sliceRangeList(25, 10).map((r: AnyObj) => [r.start, r.end]),
      [[0, 10], [10, 20], [20, 25]],
    );

    const sent: AnyObj[] = [];
    const dp = new CanvasDropAndRichPasteV11({ screenId: "s1", send: (m: AnyObj) => sent.push(m), chunkSize: 4 });
    await dp.handleDrop({
      clientX: 0, clientY: 0, preventDefault() {},
      dataTransfer: { files: [fakeFile("a.txt", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]))] },
    });
    assert.equal(sent.filter((m: AnyObj) => m.type === "file.parallel.init").length, 1);
    assert.equal(sent.filter((m: AnyObj) => m.type === "file.parallel.chunk").length, 3);
  });
});

/* ------------------------------------------------------------------ */
/* CanvasDropAndRichPasteV11 — rich paste                              */
/* ------------------------------------------------------------------ */

function pasteEvent(opts: AnyObj): AnyObj {
  return {
    preventDefault() {},
    clipboardData: {
      items: opts.items || [],
      files: opts.files || [],
      getData: (t: string) => (t === "text/plain" ? opts.text || "" : ""),
    },
  };
}

function imagePasteEvent(bytes: Uint8Array, type = "image/png", text = ""): AnyObj {
  const blob = { type, size: bytes.length, _bytes: bytes };
  return pasteEvent({
    text,
    items: [{ kind: "file", type, getAsFile: () => blob }],
  });
}

describe("CanvasDropAndRichPasteV11 rich paste", () => {
  it("PNG paste emits clip.format_list + chunked base64 clip.block that round-trips", async () => {
    const sent: AnyObj[] = [];
    const dp = new CanvasDropAndRichPasteV11({ send: (m: AnyObj) => sent.push(m), chunkSize: 8 });

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const res = await dp.handlePaste(imagePasteEvent(png));
    assert.equal(res.ok, true);
    assert.equal(res.image.ok, true);
    assert.ok(res.image.sha256);

    const list = sent.filter((m: AnyObj) => m.type === "clip.format_list");
    assert.equal(list.length, 1);
    assert.equal(list[0].formats[0].name, "image/png");
    assert.equal(list[0].blockCount, 3); // ceil(18/8)

    const blocks = sent.filter((m: AnyObj) => m.type === "clip.block");
    assert.equal(blocks.length, 3);
    assert.ok(blocks.every((b: AnyObj) => b.blockKey === list[0].blockKey));
    const joined = blocks
      .slice()
      .sort((a: AnyObj, b: AnyObj) => a.blockId - b.blockId)
      .map((b: AnyObj) => base64ToBytes(b.dataB64));
    const total = joined.reduce((n: number, b: Uint8Array) => n + b.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const b of joined) { out.set(b, off); off += b.length; }
    assert.deepEqual(out, png);
    assert.equal(dp.getStats().imagePastes, 1);
  });

  it("webp paste is rich too; text paste takes the clip.text_change fast-path", async () => {
    const sent: AnyObj[] = [];
    const dp = new CanvasDropAndRichPasteV11({ send: (m: AnyObj) => sent.push(m) });

    const webpRes = await dp.handlePaste(imagePasteEvent(new Uint8Array([82, 73, 70, 70, 1]), "image/webp"));
    assert.equal(webpRes.image.ok, true);
    assert.equal(sent.find((m: AnyObj) => m.type === "clip.format_list").formats[0].name, "image/webp");

    sent.length = 0;
    const textRes = await dp.handlePaste(pasteEvent({ text: "hello remote" }));
    assert.equal(textRes.ok, true);
    assert.equal(textRes.text.ok, true);
    const tc = sent.filter((m: AnyObj) => m.type === "clip.text_change");
    assert.equal(tc.length, 1);
    assert.equal(tc[0].data, "hello remote");
    assert.equal(sent.some((m: AnyObj) => m.type === "clip.format_list"), false); // fast-path: no negotiation
  });

  it("dedup: identical image/text pastes and remote-echo content are suppressed", async () => {
    const sent: AnyObj[] = [];
    const dp = new CanvasDropAndRichPasteV11({ send: (m: AnyObj) => sent.push(m) });
    const png = new Uint8Array([9, 9, 9, 9, 9]);

    const first = await dp.handlePaste(imagePasteEvent(png));
    assert.equal(first.image.ok, true);
    const countAfterFirst = sent.length;
    const second = await dp.handlePaste(imagePasteEvent(png));
    assert.equal(second.image.ok, false);
    assert.equal(second.image.deduped, true);
    assert.equal(sent.length, countAfterFirst); // nothing re-emitted

    await dp.handlePaste(pasteEvent({ text: "repeatable" }));
    const dupText = await dp.handlePaste(pasteEvent({ text: "repeatable" }));
    assert.equal(dupText.text.deduped, true);
    assert.equal(sent.filter((m: AnyObj) => m.type === "clip.text_change").length, 1);

    // content that arrived FROM the remote must not bounce back as an echo
    dp.noteRemoteContent("from-remote");
    const echo = await dp.handlePaste(pasteEvent({ text: "from-remote" }));
    assert.equal(echo.text.deduped, true);
    assert.equal(dp.getStats().deduped, 3);
  });

  it("content keys are stable and sha256Hex matches the real SHA-256 of 'abc'", async () => {
    assert.equal(contentKeyForString("abc"), contentKeyForString("abc"));
    assert.notEqual(contentKeyForString("abc"), contentKeyForString("abd"));
    assert.equal(
      await sha256Hex(new TextEncoder().encode("abc")),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    assert.equal(bytesToBase64(new Uint8Array([104, 105])), "aGk=");
  });

  it("attach/detach wire dragover/drop/paste listeners on the container", async () => {
    const container = makeEl();
    const sent: AnyObj[] = [];
    const dp = new CanvasDropAndRichPasteV11({ container, screenId: "s1", send: (m: AnyObj) => sent.push(m) });
    assert.equal(dp.attach(container), true);
    assert.equal(dp.attach(container), true); // idempotent

    container.dispatch("dragover", { clientX: 800, clientY: 600, preventDefault() {} });
    assert.equal(dp.dropOverlayVisible, true);

    container.dispatch("paste", pasteEvent({ text: "via listener" }));
    assert.ok(sent.some((m: AnyObj) => m.type === "clip.text_change" && m.data === "via listener"));

    dp.detach();
    container.dispatch("paste", pasteEvent({ text: "after detach" }));
    assert.equal(sent.filter((m: AnyObj) => m.type === "clip.text_change").length, 1);
  });
});

/* ------------------------------------------------------------------ */
/* Bundle factory                                                      */
/* ------------------------------------------------------------------ */

describe("createV11MultiMonPipEngine", () => {
  it("wires manager + pip + dropPaste with shared opts", () => {
    const engine = createV11MultiMonPipEngine({
      roomId: "room-9",
      send: () => {},
      windowOpen: () => makeFakeWindow(),
      broadcastChannelFactory: (n: string) => new FakeBroadcastChannel(n),
      windowObj: makeEl("window"),
      documentObj: makeDoc({ enabled: false }),
    });
    assert.ok(engine.manager instanceof MultiMonitorPopoutManagerV11);
    assert.ok(engine.pip instanceof PictureInPictureControllerV11);
    assert.ok(engine.dropPaste instanceof CanvasDropAndRichPasteV11);
    engine.manager.setScreens(SCREENS);
    assert.equal(engine.manager.popoutMonitor("s1").ok, true);
    engine.destroy();
    assert.equal(engine.manager.getStats().destroyed, true);
    collapsePaste({});
  });
});
