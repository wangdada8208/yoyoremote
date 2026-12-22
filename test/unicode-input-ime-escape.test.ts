/**
 * Tests for native Unicode text injection, Escape pass-through, IME proxy
 * composition handling, cross-OS modifier translation, and view-only gating.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { Window } from "happy-dom";

import {
  isInputEvent,
  MAX_TEXT_INPUT_LENGTH,
  type TextInputEvent,
} from "../packages/protocol/src/types.ts";
import { Store } from "../packages/server/src/store.ts";
import { Auth } from "../packages/server/src/auth.ts";
import { RoomRegistry } from "../packages/server/src/rooms.ts";
import { RelayHub } from "../packages/server/src/hub.ts";
import {
  SyntheticInput,
  NativeX11InputAdapter,
  NativeWin32InputAdapter,
  NativeMacOsInputAdapter,
  type NativeX11InputLike,
  type NativeWin32InputLike,
  type NativeMacOsInputLike,
} from "../packages/agent/src/input.ts";
import { loadX11HidAddon, NativeX11Input } from "../packages/native-core/x11-hid.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CTRL_DIR = join(ROOT, "apps", "controller");
const INDEX_HTML = readFileSync(join(CTRL_DIR, "index.html"), "utf8");
const APP_SRC = readFileSync(join(CTRL_DIR, "app.js"), "utf8");

function stripScripts(html: string): string {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
}

function bootControllerWithMockWs(opts: { platform?: string; userAgent?: string } = {}) {
  const win = new Window({ url: "http://127.0.0.1:8787/" }) as AnyObj;
  win.document.write(stripScripts(INDEX_HTML));
  win.document.close();

  if (opts.platform !== undefined) {
    Object.defineProperty(win.navigator, "platform", { value: opts.platform, configurable: true });
  }
  if (opts.userAgent !== undefined) {
    Object.defineProperty(win.navigator, "userAgent", { value: opts.userAgent, configurable: true });
  }

  win.HTMLCanvasElement.prototype.getContext = () => ({
    clearRect() {},
    fillRect() {},
    drawImage() {},
    putImageData() {},
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    fillText() {},
    save() {},
    restore() {},
    scale() {},
    setTransform() {},
  });
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  const sentMessages: AnyObj[] = [];
  const mockWs = {
    OPEN: 1,
    readyState: 1,
    send(payload: string) {
      sentMessages.push(JSON.parse(payload));
    },
    close() {},
    addEventListener() {},
  };
  win.WebSocket = { OPEN: 1 };

  // Expose internal state/handleControl for deterministic testing without changing app.js logic.
  win.eval(`${APP_SRC}\n;window.__testHooks = { state, els, handleControl, endSession };`);
  win.__testHooks.state.ws = mockWs;
  win.__testHooks.state.roomId = "room-test-unicode";
  win.__testHooks.state.viewOnly = false;
  win.__testHooks.state.inputEnabled.keyboard = true;

  return { win, sentMessages, hooks: win.__testHooks };
}

describe("1. Protocol isInputEvent validation for text.input", () => {
  it("accepts valid ASCII, CJK, accented, emoji, and standard whitespace text.input", () => {
    const validSamples = [
      "a",
      "Hello, world!",
      "你好世界",
      "日本語テスト",
      "한국어 입력",
      "café résumé naïve",
      "🚀🔥👨‍👩‍👧‍👦",
      "line1\nline2\tindented\r\n",
      "x".repeat(MAX_TEXT_INPUT_LENGTH),
    ];
    for (const text of validSamples) {
      const ev: TextInputEvent = { kind: "text.input", text };
      assert.equal(isInputEvent(ev), true, `expected valid text.input for ${JSON.stringify(text.slice(0, 20))}`);
    }
  });

  it("rejects empty, non-string, oversized, and control-character text.input payloads", () => {
    const invalidPayloads: unknown[] = [
      { kind: "text.input", text: "" },
      { kind: "text.input", text: 123 },
      { kind: "text.input", text: null },
      { kind: "text.input" },
      { kind: "text.input", text: "a".repeat(MAX_TEXT_INPUT_LENGTH + 1) },
      { kind: "text.input", text: "hello\x00world" },
      { kind: "text.input", text: "bell\x07" },
      { kind: "text.input", text: "esc\x1b[31m" },
      { kind: "text.input", text: "del\x7f" },
      { kind: "text.input", text: "c1\u0085ctrl" },
      { kind: "text.input", text: "c1\u009fctrl" },
    ];
    for (const payload of invalidPayloads) {
      assert.equal(isInputEvent(payload), false, `expected invalid text.input for ${JSON.stringify(payload)}`);
    }
  });
});

describe("2. Agent InputAdapters text.input & viewOnly gating", () => {
  it("SyntheticInput appends text.input to typed state and blocks when viewOnly is true", () => {
    const inp = new SyntheticInput();
    assert.equal(inp.apply({ kind: "text.input", text: "你好" }), true);
    assert.equal(inp.apply({ kind: "text.input", text: "🚀" }), true);
    assert.equal(inp.state().typed, "你好🚀");

    inp.setViewOnly(true);
    assert.equal(inp.apply({ kind: "text.input", text: "blocked" }), false);
    assert.equal(inp.state().typed, "你好🚀");
  });

  it("NativeX11InputAdapter delegates text.input to injectUnicodeText and respects viewOnly & dryRun", () => {
    const injected: string[] = [];
    const inner: NativeX11InputLike = {
      move: () => true,
      button: () => true,
      keycode: () => true,
      injectUnicodeText: (t: string) => {
        injected.push(t);
        return true;
      },
      close: () => true,
    };
    const adapter = new NativeX11InputAdapter({ inner });
    assert.equal(adapter.apply({ kind: "text.input", text: "中文输入" }), true);
    assert.deepEqual(injected, ["中文输入"]);
    assert.equal(adapter.state().typed, "中文输入");

    adapter.setViewOnly(true);
    assert.equal(adapter.apply({ kind: "text.input", text: "nope" }), false);
    assert.deepEqual(injected, ["中文输入"]);
    adapter.close();

    const dry = new NativeX11InputAdapter({ dryRun: true, inner });
    assert.equal(dry.apply({ kind: "text.input", text: "dry你好" }), true);
    assert.deepEqual(injected, ["中文输入"]);
    assert.equal(dry.state().typed, "dry你好");
    dry.close();
  });

  it("NativeWin32InputAdapter delegates text.input to injectUnicodeText and respects viewOnly", () => {
    const injected: string[] = [];
    const inner: NativeWin32InputLike = {
      move: () => true,
      button: () => true,
      wheel: () => true,
      key: () => true,
      injectUnicodeText: (t: string) => {
        injected.push(t);
        return true;
      },
      close: () => true,
    };
    const adapter = new NativeWin32InputAdapter({ inner });
    assert.equal(adapter.apply({ kind: "text.input", text: "日本語" }), true);
    assert.deepEqual(injected, ["日本語"]);
    assert.equal(adapter.state().typed, "日本語");

    adapter.setViewOnly(true);
    assert.equal(adapter.apply({ kind: "text.input", text: "blocked" }), false);
    assert.deepEqual(injected, ["日本語"]);
    adapter.close();
  });

  it("NativeMacOsInputAdapter delegates text.input to injectUnicodeText and respects viewOnly", () => {
    const injected: string[] = [];
    const inner: NativeMacOsInputLike = {
      move: () => true,
      button: () => true,
      wheel: () => true,
      key: () => true,
      injectUnicodeText: (t: string) => {
        injected.push(t);
        return true;
      },
    };
    const adapter = new NativeMacOsInputAdapter({ inner });
    assert.equal(adapter.apply({ kind: "text.input", text: "한국어 café" }), true);
    assert.deepEqual(injected, ["한국어 café"]);
    assert.equal(adapter.state().typed, "한국어 café");

    adapter.setViewOnly(true);
    assert.equal(adapter.apply({ kind: "text.input", text: "blocked" }), false);
    assert.deepEqual(injected, ["한국어 café"]);
    adapter.close();
  });
});

describe("3. Controller Escape pass-through, IME proxy, and cross-OS modifier mapping", () => {
  it("forwards bare Escape as key.down/key.up without ending the session", () => {
    const { win, sentMessages, hooks } = bootControllerWithMockWs({ platform: "Linux x86_64" });

    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    win.dispatchEvent(new win.KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));

    assert.equal(hooks.state.roomId, "room-test-unicode", "bare Escape must NOT end the active session");
    assert.equal(sentMessages.some((m) => m.type === "room.end"), false);

    const inputs = sentMessages.filter((m) => m.type === "input").map((m) => m.event);
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0].kind, "key.down");
    assert.equal(inputs[0].code, "Escape");
    assert.equal(inputs[0].key, "Escape");
    assert.equal(inputs[1].kind, "key.up");
    assert.equal(inputs[1].code, "Escape");
    win.close();
  });

  it("ends the session on deliberate Ctrl+Shift+Alt+Escape disconnect chord", () => {
    const { win, sentMessages, hooks } = bootControllerWithMockWs({ platform: "Linux x86_64" });

    win.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        ctrlKey: true,
        shiftKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    assert.equal(hooks.state.roomId, null, "Ctrl+Shift+Alt+Escape should end the session");
    assert.equal(sentMessages.some((m) => m.type === "room.end"), true);
    win.close();
  });

  it("captures IME composition on #ime-proxy-input, suppresses intermediate keydowns, deduplicates trailing input, and respects viewOnly", () => {
    const { win, sentMessages, hooks } = bootControllerWithMockWs({ platform: "Linux x86_64" });
    const proxy = hooks.els.imeProxy;
    assert.ok(proxy, "expected #ime-proxy-input element in DOM");

    // 1. Start composition -> intermediate keydown events must be suppressed
    proxy.dispatchEvent(new win.Event("compositionstart", { bubbles: true }));
    const kdComposing = new win.KeyboardEvent("keydown", { key: "n", code: "KeyN", bubbles: true });
    Object.defineProperty(kdComposing, "isComposing", { value: true });
    proxy.dispatchEvent(kdComposing);

    const kdProcess = new win.KeyboardEvent("keydown", { key: "Process", code: "KeyI", bubbles: true });
    proxy.dispatchEvent(kdProcess);

    assert.equal(sentMessages.filter((m) => m.type === "input").length, 0, "intermediate IME keydowns must be suppressed");

    // 2. End composition -> sends text.input
    const compEnd = new win.Event("compositionend", { bubbles: true });
    Object.defineProperty(compEnd, "data", { value: "你好世界🚀" });
    proxy.value = "你好世界🚀";
    proxy.dispatchEvent(compEnd);

    // 3. Trailing browser input event with same text -> deduplicated
    proxy.value = "你好世界🚀";
    const dupInput = new win.Event("input", { bubbles: true });
    Object.defineProperty(dupInput, "data", { value: "你好世界🚀" });
    proxy.dispatchEvent(dupInput);

    // 4. Direct non-ASCII input (e.g. accented Latin dead key) -> sends text.input
    proxy.value = "café";
    const nonAsciiInput = new win.Event("input", { bubbles: true });
    Object.defineProperty(nonAsciiInput, "data", { value: "café" });
    proxy.dispatchEvent(nonAsciiInput);

    // 5. Direct pure ASCII input -> ignored (already handled by keydown/keyup)
    proxy.value = "a";
    const asciiInput = new win.Event("input", { bubbles: true });
    Object.defineProperty(asciiInput, "data", { value: "a" });
    proxy.dispatchEvent(asciiInput);

    // 6. viewOnly blocks text.input
    hooks.state.viewOnly = true;
    const blockedEnd = new win.Event("compositionend", { bubbles: true });
    Object.defineProperty(blockedEnd, "data", { value: "禁止输入" });
    proxy.dispatchEvent(blockedEnd);

    const textInputs = sentMessages
      .filter((m) => m.type === "input" && m.event.kind === "text.input")
      .map((m) => m.event.text);
    assert.deepEqual(textInputs, ["你好世界🚀", "café"]);
    win.close();
  });

  it("translates macOS Meta to Ctrl for Windows/Linux hosts and supports toggling raw modifier mode", () => {
    const { win, sentMessages, hooks } = bootControllerWithMockWs({ platform: "MacIntel" });
    assert.equal(hooks.state.clientPlatform, "darwin");

    // Simulate capabilities.report from a Windows host
    hooks.handleControl({ type: "capabilities.report", platform: "win32", abilities: {} });
    assert.equal(hooks.state.hostPlatform, "win32");

    // Cmd+C should translate Meta -> Ctrl
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "c", code: "KeyC", metaKey: true, bubbles: true }));
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Meta", code: "MetaLeft", metaKey: true, bubbles: true }));

    // Toggle off cross-OS modifier mapping -> raw Meta preserved
    const toggle = hooks.els.chkTranslateModifiers;
    assert.ok(toggle, "expected #chk-translate-modifiers toggle");
    toggle.checked = false;
    toggle.dispatchEvent(new win.Event("change", { bubbles: true }));
    assert.equal(hooks.state.translateModifiers, false);

    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "v", code: "KeyV", metaKey: true, bubbles: true }));

    // Re-enable toggle, but switch host to darwin -> Meta preserved
    toggle.checked = true;
    toggle.dispatchEvent(new win.Event("change", { bubbles: true }));
    hooks.handleControl({ type: "capabilities.report", platform: "darwin", abilities: {} });
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "z", code: "KeyZ", metaKey: true, bubbles: true }));

    const keyEvents = sentMessages.filter((m) => m.type === "input").map((m) => m.event);
    assert.equal(keyEvents.length, 4);

    // 1. Cmd+C on win32 -> Ctrl+C
    assert.equal(keyEvents[0].code, "KeyC");
    assert.equal(keyEvents[0].modifiers.ctrl, true);
    assert.equal(keyEvents[0].modifiers.meta, false);

    // 2. MetaLeft on win32 -> ControlLeft / Control
    assert.equal(keyEvents[1].code, "ControlLeft");
    assert.equal(keyEvents[1].key, "Control");
    assert.equal(keyEvents[1].modifiers.ctrl, true);
    assert.equal(keyEvents[1].modifiers.meta, false);

    // 3. Raw mode -> Cmd+V stays Meta
    assert.equal(keyEvents[2].code, "KeyV");
    assert.equal(keyEvents[2].modifiers.meta, true);
    assert.equal(keyEvents[2].modifiers.ctrl, false);

    // 4. macOS -> macOS -> Cmd+Z stays Meta
    assert.equal(keyEvents[3].code, "KeyZ");
    assert.equal(keyEvents[3].modifiers.meta, true);
    assert.equal(keyEvents[3].modifiers.ctrl, false);

    win.close();
  });
});

describe("4. Native Unicode text injection source invariants & X11 addon export", () => {
  it("Win32 native source exports injectUnicodeText using SendInput + KEYEVENTF_UNICODE", () => {
    const src = readFileSync(join(ROOT, "packages/native-core/src/win_capture_hid.c"), "utf8");
    assert.match(src, /fn_inject_unicode_text/);
    assert.match(src, /KEYEVENTF_UNICODE/);
    assert.match(src, /KEYEVENTF_KEYUP/);
    assert.match(src, /SendInput/);
    assert.match(src, /EXPORT_FN\(exports,\s*"injectUnicodeText",\s*fn_inject_unicode_text\)/);
    assert.match(src, /EXPORT_STUB\("injectUnicodeText"\)/);
  });

  it("macOS native source exports injectUnicodeText using CGEventKeyboardSetUnicodeString chunked <=20", () => {
    const src = readFileSync(join(ROOT, "packages/native-core/src/mac_capture_hid.m"), "utf8");
    assert.match(src, /#define YOYO_MAC_UNICODE_CHUNK 20/);
    assert.match(src, /fn_inject_unicode_text/);
    assert.match(src, /CGEventKeyboardSetUnicodeString/);
    assert.match(src, /EXPORT_FN\("injectUnicodeText",\s*fn_inject_unicode_text\)/);
  });

  it("X11 native source exports injectUnicodeText using XChangeKeyboardMapping + XTestFakeKeyEvent + 0x01000000", () => {
    const src = readFileSync(join(ROOT, "packages/native-core/src/x11_hid.c"), "utf8");
    assert.match(src, /fn_inject_unicode_text/);
    assert.match(src, /XChangeKeyboardMapping/);
    assert.match(src, /XGetKeyboardMapping/);
    assert.match(src, /XDisplayKeycodes/);
    assert.match(src, /0x01000000UL/);
    assert.match(src, /EXPORT_FN\("injectUnicodeText",\s*fn_inject_unicode_text\)/);
  });

  it("compiled yoyo_x11_hid.node exports injectUnicodeText and injects cleanly when DISPLAY is available", () => {
    const addon = loadX11HidAddon();
    assert.equal(typeof addon.injectUnicodeText, "function");
    if (process.env.DISPLAY) {
      const inp = new NativeX11Input(process.env.DISPLAY);
      try {
        assert.equal(inp.injectUnicodeText("Hi你好é🚀"), true);
      } finally {
        inp.close();
      }
    }
  });
});

describe("5. Server RelayHub relays valid text.input and drops invalid text.input", () => {
  it("relays valid text.input from controller to agent and ignores invalid payloads", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yoyo-unicode-hub-"));
    const store = new Store({ YOYO_DATA_DIR: dataDir });
    const auth = new Auth(store);
    const rooms = new RoomRegistry();
    const httpServer = createServer();
    new RelayHub(httpServer, store, auth, rooms);

    await new Promise<void>((res) => httpServer.listen(0, "127.0.0.1", () => res()));
    const port = (httpServer.address() as { port: number }).port;
    const baseUrl = `ws://127.0.0.1:${port}`;

    store.createAccount("alice", "UnicodePass123!");
    const token = auth.issueToken("alice");

    const openWs = (path: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`${baseUrl}${path}`);
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });

    const waitMsg = (ws: WebSocket, pred: (m: AnyObj) => boolean, timeoutMs = 4000) =>
      new Promise<AnyObj>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), timeoutMs);
        const onMsg = (raw: Buffer) => {
          const msg = JSON.parse(raw.toString("utf8"));
          if (pred(msg)) {
            clearTimeout(timer);
            ws.off("message", onMsg);
            resolve(msg);
          }
        };
        ws.on("message", onMsg);
      });

    const agentWs = await openWs("/ws/agent");
    const ctrlWs = await openWs("/ws/controller");

    try {
      const agentAuthed = waitMsg(agentWs, (m) => m.type === "auth.ok");
      agentWs.send(
        JSON.stringify({
          v: 1,
          type: "hello",
          username: "alice",
          password: "UnicodePass123!",
          deviceName: "win-box",
          os: "win32",
        }),
      );
      const helloOk = await agentAuthed;
      const deviceId = helloOk.deviceId as string;

      const ctrlAuthed = waitMsg(ctrlWs, (m) => m.type === "auth.ok");
      ctrlWs.send(JSON.stringify({ v: 1, type: "login", token }));
      await ctrlAuthed;

      const agentReq = waitMsg(agentWs, (m) => m.type === "room.request");
      const ctrlJoined = waitMsg(ctrlWs, (m) => m.type === "room.joined");
      ctrlWs.send(JSON.stringify({ v: 1, type: "room.join", deviceId, quality: "hd" }));
      const req = await agentReq;
      const roomId = req.roomId as string;
      agentWs.send(JSON.stringify({ v: 1, type: "room.ready", roomId, width: 1280, height: 720 }));
      await ctrlJoined;

      const receivedInputs: AnyObj[] = [];
      agentWs.on("message", (raw: Buffer) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "input") receivedInputs.push(msg);
      });

      // Invalid text.input (empty, control char) should be dropped by hub
      ctrlWs.send(JSON.stringify({ v: 1, type: "input", roomId, seq: 1, event: { kind: "text.input", text: "" } }));
      ctrlWs.send(JSON.stringify({ v: 1, type: "input", roomId, seq: 2, event: { kind: "text.input", text: "bad\x00" } }));

      // Valid text.input should be relayed to agent
      const validRelayed = waitMsg(agentWs, (m) => m.type === "input" && m.seq === 3);
      ctrlWs.send(JSON.stringify({ v: 1, type: "input", roomId, seq: 3, event: { kind: "text.input", text: "你好世界🚀" } }));
      const relayed = await validRelayed;

      assert.equal(relayed.event.kind, "text.input");
      assert.equal(relayed.event.text, "你好世界🚀");
      assert.equal(receivedInputs.length, 1, "only valid text.input should be relayed");
    } finally {
      agentWs.close();
      ctrlWs.close();
      await new Promise<void>((res) => httpServer.close(() => res()));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
