/**
 * Multi-monitor popout viewer <-> primary session BroadcastChannel relay tests.
 *
 * Boots paired primary + popout controller instances inside `happy-dom` Windows
 * connected by a shared in-memory `BroadcastChannel` bus and verifies:
 *   1. Popout boot routing (`?popout=1&screenId=...&roomId=...` and Electron
 *      `onMonitorPopout`) renders `#remote-canvas` directly, never displays
 *      lobby or login, and never opens a WebSocket or RTCPeerConnection.
 *   2. Secondary `MultiMonitorPopoutManagerV11` initialization with `roomId`,
 *      `screenId`, and `secondary_cannot_clone` guard.
 *   3. Primary-to-popout frame relay over `BroadcastChannel` with zero-cost
 *      skip when 0 popouts are open, and visible canvas rendering + resolution
 *      updates when >=1 popout is active (both RGBA and ImageBitmap paths).
 *   4. Popout-to-primary pointer, wheel, and keyboard input forwarding via
 *      `broadcastInput` -> `bindV11MultiMonPip` `onEvent` -> `sendInput`,
 *      including `super_screen` coordinate mapping and strict `viewOnly` gate.
 *   5. Lifecycle cleanup: popout close notifies primary (`popout.closed`) and
 *      stops frame relay; `teardownV11Session()` broadcasts `multimon.teardown`,
 *      clears popout state, stops frame relay, and resets/closes popouts in
 *      both browser and Electron desktop shell modes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CTRL_DIR = join(ROOT, "apps", "controller");
const INDEX_HTML = readFileSync(join(CTRL_DIR, "index.html"), "utf8");
const MULTIMON_SRC = readFileSync(join(CTRL_DIR, "v11-multimon-pip.js"), "utf8");
const APP_SRC = readFileSync(join(CTRL_DIR, "app.js"), "utf8");

function stripScripts(html: string): string {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
}

function createSharedBroadcastBus() {
  const peers = new Map<string, Set<AnyObj>>();
  const posted: Array<{ channel: string; data: AnyObj }> = [];

  class SharedBroadcastChannel {
    name: string;
    closed = false;
    _listeners: Array<(ev: { data: AnyObj }) => void> = [];
    onmessage: ((ev: { data: AnyObj }) => void) | null = null;

    constructor(name: string) {
      this.name = name;
      let set = peers.get(name);
      if (!set) {
        set = new Set();
        peers.set(name, set);
      }
      set.add(this);
    }

    addEventListener(_type: string, fn: (ev: { data: AnyObj }) => void) {
      this._listeners.push(fn);
    }

    removeEventListener(_type: string, fn: (ev: { data: AnyObj }) => void) {
      this._listeners = this._listeners.filter((f) => f !== fn);
    }

    postMessage(data: AnyObj) {
      if (this.closed) return;
      posted.push({ channel: this.name, data });
      const set = peers.get(this.name);
      if (!set) return;
      for (const peer of [...set]) {
        if (peer === this || peer.closed) continue;
        for (const fn of peer._listeners.slice()) fn({ data });
        if (typeof peer.onmessage === "function") peer.onmessage({ data });
      }
    }

    close() {
      this.closed = true;
      peers.get(this.name)?.delete(this);
    }
  }

  return { SharedBroadcastChannel, posted, peers };
}

/** Build a valid 32-byte YRM1 VIDEO_RGBA (type=1) binary frame. */
function makeRgbaYrm1Frame(width: number, height: number, fillByte = 0x7f): Uint8Array {
  const payloadLen = width * height * 4;
  const buf = new Uint8Array(32 + payloadLen);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x59524d31, false); // "YRM1"
  view.setUint8(4, 1); // version
  view.setUint8(5, 1); // VIDEO_RGBA
  view.setUint32(20, width, false);
  view.setUint32(24, height, false);
  view.setUint32(28, payloadLen, false);
  buf.fill(fillByte, 32);
  return buf;
}

interface BootOptions {
  url?: string;
  BroadcastChannelCtor: AnyObj;
  token?: string;
  desktopShell?: AnyObj;
  opener?: AnyObj;
  withCreateImageBitmap?: boolean;
}

function bootController(opts: BootOptions) {
  const win = new Window({ url: opts.url || "http://127.0.0.1:8787/" }) as AnyObj;
  win.document.write(stripScripts(INDEX_HTML));
  win.document.close();

  const canvasOps: Array<{ op: string; args: AnyObj[] }> = [];
  let lastImageData: AnyObj = null;
  let getImageDataCalls = 0;

  win.HTMLCanvasElement.prototype.getContext = function () {
    return {
      clearRect(...args: AnyObj[]) {
        canvasOps.push({ op: "clearRect", args });
      },
      fillRect(...args: AnyObj[]) {
        canvasOps.push({ op: "fillRect", args });
      },
      drawImage(...args: AnyObj[]) {
        canvasOps.push({ op: "drawImage", args });
      },
      putImageData(imgData: AnyObj, x: number, y: number) {
        lastImageData = imgData;
        canvasOps.push({ op: "putImageData", args: [imgData, x, y] });
      },
      getImageData(x: number, y: number, w: number, h: number) {
        getImageDataCalls++;
        if (lastImageData && lastImageData.width === w && lastImageData.height === h) {
          return lastImageData;
        }
        return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
      },
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      fillText() {},
      save() {},
      restore() {},
      scale() {},
      setTransform() {},
    };
  };

  win.ImageData = class FakeImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    constructor(dataOrWidth: Uint8ClampedArray | number, width: number, height?: number) {
      if (typeof dataOrWidth === "number") {
        this.width = dataOrWidth;
        this.height = width;
        this.data = new Uint8ClampedArray(this.width * this.height * 4);
      } else {
        this.data = dataOrWidth;
        this.width = width;
        this.height = height ?? Math.floor(dataOrWidth.length / (width * 4));
      }
    }
  };

  let wsConstructed = 0;
  let rtcConstructed = 0;
  const wsSent: AnyObj[] = [];

  class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 1;
    url: string;
    constructor(url: string) {
      this.url = url;
      wsConstructed++;
    }
    send(payload: AnyObj) {
      if (typeof payload === "string") {
        try { wsSent.push(JSON.parse(payload)); } catch { wsSent.push(payload); }
      } else {
        wsSent.push(payload);
      }
    }
    close() {
      this.readyState = 3;
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class MockRTCPeerConnection {
    constructor() {
      rtcConstructed++;
    }
    close() {}
  }

  win.WebSocket = MockWebSocket;
  win.RTCPeerConnection = MockRTCPeerConnection;
  win.BroadcastChannel = opts.BroadcastChannelCtor;
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  let windowClosed = false;
  win.close = () => {
    windowClosed = true;
  };
  if (opts.opener !== undefined) {
    Object.defineProperty(win, "opener", { value: opts.opener, configurable: true });
  }

  let createImageBitmapCalls = 0;
  let closedBitmaps = 0;
  if (opts.withCreateImageBitmap) {
    win.createImageBitmap = async (canvas: AnyObj) => {
      createImageBitmapCalls++;
      return {
        width: canvas.width || 320,
        height: canvas.height || 180,
        _tag: "fake-bitmap",
        close() {
          closedBitmaps++;
        },
      };
    };
  } else {
    win.createImageBitmap = undefined;
  }

  if (opts.token) {
    win.localStorage.setItem("yoyo.token", opts.token);
  }
  if (opts.desktopShell) {
    win.yoyoDesktopShell = opts.desktopShell;
  }

  win.eval(MULTIMON_SRC);
  win.eval(
    APP_SRC +
      "\n;window.__testHook = { state, handleFrame, sendV11RoomId, teardownV11Session };",
  );

  return {
    win,
    hook: win.__testHook,
    canvasOps,
    wsSent,
    getWsConstructed: () => wsConstructed,
    getRtcConstructed: () => rtcConstructed,
    getImageDataCalls: () => getImageDataCalls,
    getCreateImageBitmapCalls: () => createImageBitmapCalls,
    getClosedBitmaps: () => closedBitmaps,
    isWindowClosed: () => windowClosed,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

describe("Multi-monitor popout viewer BroadcastChannel relay", () => {
  it("routes ?popout=1 directly to #remote-canvas without lobby, login, WS, or WebRTC and enforces secondary_cannot_clone", async () => {
    const bus = createSharedBroadcastBus();
    const popout = bootController({
      url: "http://127.0.0.1:8787/?popout=1&screenId=s2&roomId=room-42&label=Second+Display",
      BroadcastChannelCtor: bus.SharedBroadcastChannel,
      token: "existing-session-token",
    });

    try {
      await flush();
      const doc = popout.win.document;
      assert.equal(doc.body.dataset.popoutMode, "1");
      assert.equal(doc.body.dataset.popoutScreenId, "s2");
      assert.equal(doc.body.dataset.popoutRoomId, "room-42");
      assert.equal(doc.getElementById("view-session").hidden, false, "#view-session must be visible");
      assert.equal(doc.getElementById("view-login").hidden, true, "#view-login must be hidden");
      assert.equal(doc.getElementById("view-devices").hidden, true, "#view-devices must be hidden");
      assert.ok(doc.getElementById("remote-canvas"), "#remote-canvas must exist");

      // Must never open a duplicate WS or WebRTC peer connection
      assert.equal(popout.getWsConstructed(), 0, "popout must not open WebSocket");
      assert.equal(popout.getRtcConstructed(), 0, "popout must not open RTCPeerConnection");

      // Secondary MultiMonitorPopoutManagerV11 initialized with roomId + screenId + secondary_cannot_clone guard
      const mm = popout.win.__yoyoV11 && popout.win.__yoyoV11.multiMon;
      assert.ok(mm, "secondary MultiMonitorPopoutManagerV11 must be initialized");
      assert.equal(mm.isSecondary, true);
      assert.equal(mm.role, "secondary");
      assert.equal(mm.roomId, "room-42");
      assert.equal(mm.screenId, "s2");
      assert.equal(mm.channelName(), "yoyo-multimon-room-42");

      let openCalls = 0;
      popout.win.open = () => {
        openCalls++;
        return {};
      };
      const cloneRes = mm.popoutMonitor("s2");
      assert.equal(cloneRes.ok, false);
      assert.equal(cloneRes.reason, "secondary_cannot_clone");
      assert.equal(openCalls, 0);
    } finally {
      await popout.win.happyDOM.close();
    }
  });

  it("relays frames from primary to popout over BroadcastChannel with zero-cost skip when no popouts are open", async () => {
    const bus = createSharedBroadcastBus();
    const primary = bootController({
      url: "http://127.0.0.1:8787/",
      BroadcastChannelCtor: bus.SharedBroadcastChannel,
    });

    try {
      // Simulate an active primary remote session on room-42
      primary.hook.state.roomId = "room-42";
      primary.hook.state.ws = new primary.win.WebSocket("ws://127.0.0.1:8787/ws");
      primary.hook.sendV11RoomId();

      const primaryMm = primary.win.__yoyoV11.multiMon;
      assert.equal(primaryMm.channelName(), "yoyo-multimon-room-42");

      // Zero-cost check: with 0 popouts open, decoding a frame does NOT read pixels or post on BroadcastChannel
      const frame1 = makeRgbaYrm1Frame(64, 36, 0xaa);
      primary.hook.handleFrame(frame1);
      assert.equal(primaryMm.framesBroadcast, 0, "zero frames broadcast when no popouts are open");
      assert.equal(primary.getImageDataCalls(), 0, "zero getImageData calls when no popouts are open");
      assert.equal(bus.posted.filter((m) => m.data.type === "multimon.frame").length, 0);

      // Now open a popout window for screenId=s2 on the same room
      const popout = bootController({
        url: "http://127.0.0.1:8787/?popout=1&screenId=s2&roomId=room-42",
        BroadcastChannelCtor: bus.SharedBroadcastChannel,
      });

      try {
        await flush();
        // Secondary's announcePopoutReady triggers initial snapshot frame immediately on primary!
        const popoutCanvas = popout.win.document.getElementById("remote-canvas");
        assert.equal(popoutCanvas.width, 64);
        assert.equal(popoutCanvas.height, 36);
        assert.ok(primaryMm.framesBroadcast >= 1, "initial frame broadcast after popout opened");
        assert.ok(popout.canvasOps.some((c) => c.op === "putImageData"), "popout rendered pixels via putImageData");
        assert.equal(popout.win.document.getElementById("session-overlay").hidden, true, "overlay hidden after frame");

        // Send a new frame at a different resolution (128x72) and verify aspect ratio & resolution update
        const frame2 = makeRgbaYrm1Frame(128, 72, 0x55);
        primary.hook.handleFrame(frame2);
        await flush();

        assert.equal(popoutCanvas.width, 128);
        assert.equal(popoutCanvas.height, 72);
        assert.equal(popout.win.__yoyoDesktopShellState.popoutMeta.lastFrameWidth, 128);
        assert.equal(popout.win.__yoyoDesktopShellState.popoutMeta.lastFrameHeight, 72);
        assert.ok(popout.win.__yoyoDesktopShellState.popoutMeta.framesReceived >= 2);
      } finally {
        await popout.win.happyDOM.close();
      }
    } finally {
      await primary.win.happyDOM.close();
    }
  });

  it("relays ImageBitmap frames when createImageBitmap is available and closes bitmaps cleanly", async () => {
    const bus = createSharedBroadcastBus();
    const primary = bootController({
      url: "http://127.0.0.1:8787/",
      BroadcastChannelCtor: bus.SharedBroadcastChannel,
      withCreateImageBitmap: true,
    });
    const popout = bootController({
      url: "http://127.0.0.1:8787/?popout=1&screenId=s2&roomId=room-bmp",
      BroadcastChannelCtor: bus.SharedBroadcastChannel,
    });

    try {
      primary.hook.state.roomId = "room-bmp";
      primary.hook.state.ws = new primary.win.WebSocket("ws://127.0.0.1:8787/ws");
      primary.hook.sendV11RoomId();
      // Re-announce now that primary is on room-bmp
      popout.win.__yoyoV11.multiMon._announcedKey = null;
      popout.win.__yoyoV11.multiMon.announcePopoutReady("s2");

      const frame = makeRgbaYrm1Frame(96, 54, 0x33);
      primary.hook.handleFrame(frame);
      await flush();

      assert.ok(primary.getCreateImageBitmapCalls() >= 1, "primary used createImageBitmap");
      assert.ok(primary.getClosedBitmaps() >= 1, "bitmap closed after broadcast/render");
      assert.ok(popout.canvasOps.some((c) => c.op === "drawImage"), "popout rendered bitmap via drawImage");
      assert.equal(popout.win.document.getElementById("remote-canvas").width, 96);
      assert.equal(popout.win.document.getElementById("remote-canvas").height, 54);
    } finally {
      await popout.win.happyDOM.close();
      await primary.win.happyDOM.close();
    }
  });

  it("forwards pointer, wheel, and keyboard input from popout to primary sendInput and strictly enforces state.viewOnly", async () => {
    const bus = createSharedBroadcastBus();
    const primary = bootController({
      url: "http://127.0.0.1:8787/",
      BroadcastChannelCtor: bus.SharedBroadcastChannel,
    });
    const popout = bootController({
      url: "http://127.0.0.1:8787/?popout=1&screenId=s2&roomId=room-input",
      BroadcastChannelCtor: bus.SharedBroadcastChannel,
    });

    try {
      primary.hook.state.roomId = "room-input";
      primary.hook.state.canvasW = 1920;
      primary.hook.state.canvasH = 1080;
      primary.hook.state.viewOnly = false;
      primary.hook.state.ws = new primary.win.WebSocket("ws://127.0.0.1:8787/ws");
      primary.hook.sendV11RoomId();
      primary.hook.state.v11.multiMon.setScreens([
        { screenId: "s1", label: "Main", primary: true, width: 1920, height: 1080, rect: { x: 0, y: 0, w: 1920, h: 1080 } },
        { screenId: "s2", label: "Right", width: 1280, height: 720, rect: { x: 1920, y: 0, w: 1280, h: 720 } },
      ]);

      const popoutCanvas = popout.win.document.getElementById("remote-canvas");
      popoutCanvas.width = 1280;
      popoutCanvas.height = 720;
      popout.hook.state.canvasW = 1280;
      popout.hook.state.canvasH = 720;
      popoutCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 720 });

      // Pointer move + down + up + wheel on popout canvas
      popoutCanvas.dispatchEvent(new popout.win.MouseEvent("mousemove", { clientX: 640, clientY: 360 }));
      popoutCanvas.dispatchEvent(new popout.win.MouseEvent("mousedown", { clientX: 640, clientY: 360, button: 0 }));
      popout.win.dispatchEvent(new popout.win.MouseEvent("mouseup", { clientX: 640, clientY: 360, button: 0 }));
      popoutCanvas.dispatchEvent(new popout.win.WheelEvent("wheel", { clientX: 640, clientY: 360, deltaX: 0, deltaY: 120 }));
      // Keyboard down + up on popout window
      popout.win.dispatchEvent(new popout.win.KeyboardEvent("keydown", { code: "KeyA", key: "a" }));
      popout.win.dispatchEvent(new popout.win.KeyboardEvent("keyup", { code: "KeyA", key: "a" }));

      await flush();

      const inputMsgs = primary.wsSent.filter((m) => m && m.type === "input");
      const kinds = inputMsgs.map((m) => m.event && m.event.kind);
      assert.deepEqual(kinds, ["mouse.move", "mouse.down", "mouse.up", "mouse.wheel", "key.down", "key.up"]);

      // Verify scaling from popout 1280x720 center (640, 360) -> primary 1920x1080 center (960, 540)
      assert.equal(inputMsgs[0].event.x, 960);
      assert.equal(inputMsgs[0].event.y, 540);
      assert.equal(inputMsgs[3].event.deltaY, 120);
      assert.equal(inputMsgs[4].event.code, "KeyA");

      // Super-screen coordinate mapping: s2 rect origin (1920, 0) honored
      primary.wsSent.length = 0;
      primary.hook.state.v11.multiMon.setViewMode("super_screen");
      popoutCanvas.dispatchEvent(new popout.win.MouseEvent("mousemove", { clientX: 100, clientY: 50 }));
      await flush();
      const superMoves = primary.wsSent.filter((m) => m && m.type === "input" && m.event?.kind === "mouse.move");
      assert.equal(superMoves.length, 1);
      assert.equal(superMoves[0].event.x, 2020, "s2 rect.x (1920) + 100");
      assert.equal(superMoves[0].event.y, 50);

      // Strictly enforce state.viewOnly on primary
      primary.wsSent.length = 0;
      primary.hook.state.viewOnly = true;
      popoutCanvas.dispatchEvent(new popout.win.MouseEvent("mousedown", { clientX: 200, clientY: 100, button: 0 }));
      popout.win.dispatchEvent(new popout.win.KeyboardEvent("keydown", { code: "KeyB", key: "b" }));
      await flush();
      assert.equal(
        primary.wsSent.filter((m) => m && m.type === "input").length,
        0,
        "primary must drop all popout inputs when state.viewOnly is true",
      );
    } finally {
      await popout.win.happyDOM.close();
      await primary.win.happyDOM.close();
    }
  });

  it("stops frame relay when popout closes and tears down popouts cleanly on teardownV11Session()", async () => {
    const bus = createSharedBroadcastBus();
    const closeCalls: AnyObj[] = [];
    const primary = bootController({
      url: "http://127.0.0.1:8787/",
      BroadcastChannelCtor: bus.SharedBroadcastChannel,
    });
    const popoutA = bootController({
      url: "http://127.0.0.1:8787/?popout=1&screenId=s2&roomId=room-life",
      BroadcastChannelCtor: bus.SharedBroadcastChannel,
      opener: {},
    });

    try {
      primary.hook.state.roomId = "room-life";
      primary.hook.state.ws = new primary.win.WebSocket("ws://127.0.0.1:8787/ws");
      primary.hook.sendV11RoomId();
      popoutA.win.__yoyoV11.multiMon._announcedKey = null;
      popoutA.win.__yoyoV11.multiMon.announcePopoutReady("s2");

      const primaryMm = primary.win.__yoyoV11.multiMon;
      assert.equal(primaryMm.hasActivePopouts(), true);

      // Closing popoutA notifies primary via multimon.popout_closed and stops frame relay
      popoutA.win.dispatchEvent(new popoutA.win.Event("beforeunload"));
      await flush();

      assert.equal(primaryMm.hasActivePopouts(), false, "primary should have zero active popouts after popout closes");
      const beforeCount = primaryMm.framesBroadcast;
      primary.hook.handleFrame(makeRgbaYrm1Frame(32, 18, 0x11));
      assert.equal(primaryMm.framesBroadcast, beforeCount, "frame relay must stop when no popouts remain");

      // Now test primary teardownV11Session() with an Electron desktop shell popout
      const listeners = new Map<string, Array<(p: AnyObj) => void>>();
      const mockShell = {
        onMonitorPopout: (cb: (p: AnyObj) => void) => {
          const arr = listeners.get("monitorPopout") || [];
          arr.push(cb);
          listeners.set("monitorPopout", arr);
          return () => {};
        },
        closeMonitorPopout: async (payload: AnyObj) => {
          closeCalls.push(payload);
          return { ok: true, closed: true };
        },
      };

      const popoutB = bootController({
        url: "http://127.0.0.1:8787/",
        BroadcastChannelCtor: bus.SharedBroadcastChannel,
        desktopShell: mockShell,
      });

      try {
        // Electron delivers POPOUT_MONITOR metadata on did-finish-load
        for (const fn of listeners.get("monitorPopout") || []) {
          fn({ displayId: "2", screenId: "s3", roomId: "room-life", label: "Studio Display" });
        }
        await flush();

        assert.equal(popoutB.win.document.getElementById("view-session").hidden, false);
        assert.equal(popoutB.win.document.getElementById("view-login").hidden, true);
        assert.equal(primaryMm.hasActivePopouts(), true);

        // Teardown primary session -> broadcasts multimon.teardown, clears popout state, stops frame relay
        primary.hook.teardownV11Session();
        await flush();

        assert.equal(primary.win.__yoyoV11.multiMon, null);
        assert.equal(primary.win.__yoyoV11.activePopoutCount, 0);
        assert.equal(popoutB.win.__yoyoDesktopShellState.popoutMeta.tornDown, true);
        assert.match(popoutB.win.document.getElementById("session-overlay").textContent, /断开/);
        assert.ok(popoutB.canvasOps.some((c) => c.op === "clearRect"), "popout canvas cleared on teardown");
        assert.ok(
          closeCalls.some((c) => c.screenId === "s3" && c.displayId === "2"),
          "Electron closeMonitorPopout called on teardown",
        );

        // Subsequent frames on primary after teardown do not broadcast
        const postedBefore = bus.posted.filter((m) => m.data.type === "multimon.frame").length;
        primary.hook.handleFrame(makeRgbaYrm1Frame(32, 18, 0x22));
        assert.equal(bus.posted.filter((m) => m.data.type === "multimon.frame").length, postedBefore);
      } finally {
        await popoutB.win.happyDOM.close();
      }
    } finally {
      await popoutA.win.happyDOM.close();
      await primary.win.happyDOM.close();
    }
  });
});
