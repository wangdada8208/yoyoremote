/**
 * v4/v5 Pro UI module tests (apps/controller/v4-pro.js).
 *
 * Run via npm test (glob: test/v5-controller-v4pro.test.ts).
 *
 * Loads the classic IIFE browser script inside a happy-dom Window with a
 * minimal mount DOM, then exercises:
 *  - DISCONNECT_COPY: all 8 canonical disconnect codes with zh/en/severity
 *  - PtyMuxPanel: live & detached session rows, status pills, scrollback badge,
 *    detach/attach/close buttons firing hooks with the exact ptyId, toolbar
 *  - DisconnectBanner.show()/hide(): graded severity, zh copy, reconnect hook
 *  - CodecPolicyCard.render(): codec chips, SW decode, H.265 disable, rules
 *  - RecordControl: toggle + stats update, and zero crash with absent DOM
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Window as HappyWindow } from "happy-dom";
const Window: any = HappyWindow;

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "..", "apps", "controller", "v4-pro.js");
const source = readFileSync(scriptPath, "utf8");

const MOUNT_HTML = `
  <ul id="pty-mux-list"></ul>
  <button id="btn-pty-list">list</button>
  <button id="btn-pty-new">new</button>
  <div id="disconnect-banner" hidden></div>
  <div id="codec-policy-card"></div>
  <button id="btn-record-toggle">rec</button>
  <span id="record-status"></span>
  <span id="record-elapsed"></span>
  <span id="record-bytes"></span>
`;

/** Build a fresh happy-dom Window with the minimal mount DOM + eval'd module. */
function createEnv(): any {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  // Run the classic IIFE with window as its root, exposing window.YoYoV4.
  win.eval(source);
  return win;
}

// ---------------------------------------------------------------------------
// Module surface
// ---------------------------------------------------------------------------

test("YoYoV4 exposes all Pro UI components", () => {
  const win = createEnv();
  const api = win.YoYoV4;
  assert.ok(api, "window.YoYoV4 exists");
  assert.equal(typeof api.PtyMuxPanel, "function");
  assert.equal(typeof api.DisconnectBanner, "function");
  assert.equal(typeof api.CodecPolicyCard, "function");
  assert.equal(typeof api.RecordControl, "function");
  assert.ok(api.DISCONNECT_COPY && typeof api.DISCONNECT_COPY === "object");
});

test("DISCONNECT_COPY covers all 8 canonical disconnect codes with zh/en/severity", () => {
  const win = createEnv();
  const { DISCONNECT_COPY, DISCONNECT_REASONS } = win.YoYoV4;

  // Mirrors packages/protocol/src/codec-policy.ts DISCONNECT_REASONS.
  const canonical = [
    "peer_disconnected",
    "kicked",
    "network_lost",
    "all_disconnected",
    "power_action",
    "session_replaced",
    "ended_by_controller",
    "disconnect_lock",
  ];
  assert.deepEqual([...DISCONNECT_REASONS].sort(), [...canonical].sort());

  for (const code of canonical) {
    const entry = DISCONNECT_COPY[code];
    assert.ok(entry, `${code} present`);
    assert.equal(typeof entry.zh, "string");
    assert.ok(entry.zh.length > 0, `${code} has zh copy`);
    assert.equal(typeof entry.en, "string");
    assert.ok(["info", "warn", "error"].includes(entry.severity), `${code} severity valid`);
  }

  // Severity grades match the protocol table.
  assert.equal(DISCONNECT_COPY.peer_disconnected.severity, "info");
  assert.equal(DISCONNECT_COPY.kicked.severity, "warn");
  assert.equal(DISCONNECT_COPY.network_lost.severity, "warn");
  assert.equal(DISCONNECT_COPY.all_disconnected.severity, "error");
  assert.equal(DISCONNECT_COPY.power_action.severity, "info");
  assert.equal(DISCONNECT_COPY.session_replaced.severity, "info");
  assert.equal(DISCONNECT_COPY.ended_by_controller.severity, "info");
  assert.equal(DISCONNECT_COPY.disconnect_lock.severity, "warn");

  assert.equal(DISCONNECT_COPY.peer_disconnected.zh, "对方已断开连接");
  assert.equal(DISCONNECT_COPY.kicked.zh, "你已被移出会话");
  assert.equal(DISCONNECT_COPY.network_lost.zh, "网络连接丢失，正在尝试重连");
  assert.equal(DISCONNECT_COPY.all_disconnected.zh, "所有连接已断开");
});

// ---------------------------------------------------------------------------
// PtyMuxPanel
// ---------------------------------------------------------------------------

test("PtyMuxPanel renders active + detached session rows with pills & scrollback", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const panel = new win.YoYoV4.PtyMuxPanel({ doc: win.document, hooks: {} });
  panel.setSessions([
    { ptyId: "pty-1", name: "ops-shell", cols: 100, rows: 30, detached: false, attachedRoomId: "room-1", scrollbackBytes: 2048, alive: true },
    { ptyId: "pty-2", name: "build", cols: 80, rows: 24, detached: true, attachedRoomId: null, scrollbackBytes: 65536, alive: true },
  ]);

  const list = win.document.getElementById("pty-mux-list");
  const rows = list.querySelectorAll(".pty-row");
  assert.equal(rows.length, 2);

  const [row1, row2] = rows;
  assert.equal(row1.getAttribute("data-pty-id"), "pty-1");
  assert.equal(row2.getAttribute("data-pty-id"), "pty-2");

  // Status pills: attached -> connected, detached -> background keepalive.
  assert.equal(row1.querySelector(".pty-pill").textContent, "已连接");
  assert.equal(row1.querySelector(".pty-pill").getAttribute("data-status"), "attached");
  assert.equal(row2.querySelector(".pty-pill").textContent, "后台保活");
  assert.equal(row2.querySelector(".pty-pill").getAttribute("data-status"), "detached");

  // Scrollback size badges.
  assert.equal(row1.querySelector(".pty-scrollback").textContent, "2.0 KB");
  assert.equal(row2.querySelector(".pty-scrollback").textContent, "64.0 KB");

  // Active row: detach + close (no reconnect); detached row: reconnect + close.
  const row1Text = row1.textContent;
  assert.ok(row1Text.includes("分离"));
  assert.ok(row1Text.includes("关闭"));
  assert.ok(!row1Text.includes("重连"));
  const row2Text = row2.textContent;
  assert.ok(row2Text.includes("重连"));
  assert.ok(row2Text.includes("关闭"));
  assert.ok(!row2Text.includes("分离"));
});

test("PtyMuxPanel detach/attach/close buttons fire hooks with the exact ptyId", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const calls: any[] = [];
  const panel = new win.YoYoV4.PtyMuxPanel({
    doc: win.document,
    hooks: {
      detach: (id: any) => calls.push(["detach", id]),
      attach: (id: any) => calls.push(["attach", id]),
      close: (id: any) => calls.push(["close", id]),
    },
  });
  panel.setSessions([
    { ptyId: "alpha", name: "a", detached: false, attachedRoomId: "room", scrollbackBytes: 0, alive: true },
    { ptyId: "beta", name: "b", detached: true, attachedRoomId: null, scrollbackBytes: 10, alive: true },
  ]);

  const list = win.document.getElementById("pty-mux-list");
  const rows = list.querySelectorAll(".pty-row");

  rows[0].querySelector(".pty-detach").dispatchEvent(new win.Event("click", { bubbles: true }));
  rows[1].querySelector(".pty-attach").dispatchEvent(new win.Event("click", { bubbles: true }));
  rows[0].querySelector(".pty-close").dispatchEvent(new win.Event("click", { bubbles: true }));
  rows[1].querySelector(".pty-close").dispatchEvent(new win.Event("click", { bubbles: true }));

  assert.deepEqual(calls, [
    ["detach", "alpha"],
    ["attach", "beta"],
    ["close", "alpha"],
    ["close", "beta"],
  ]);
});

test("PtyMuxPanel binds #btn-pty-list/#btn-pty-new toolbar hooks", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const calls: any[] = [];
  new win.YoYoV4.PtyMuxPanel({
    doc: win.document,
    hooks: {
      list: () => calls.push("list"),
      open: () => calls.push("open"),
    },
  });
  win.document.getElementById("btn-pty-list").dispatchEvent(new win.Event("click", { bubbles: true }));
  win.document.getElementById("btn-pty-new").dispatchEvent(new win.Event("click", { bubbles: true }));
  assert.deepEqual(calls, ["list", "open"]);
});

test("PtyMuxPanel tolerates a missing #pty-mux-list (null-safe)", () => {
  const win = new Window(); // empty DOM — no mount elements at all
  win.eval(source);
  const panel = new win.YoYoV4.PtyMuxPanel({ doc: win.document, hooks: {} });
  panel.setSessions([{ ptyId: "x", name: "x", detached: false, attachedRoomId: null, scrollbackBytes: 0, alive: true }]);
  panel.setSessions(null); // no throw
  assert.ok(panel);
});

// ---------------------------------------------------------------------------
// DisconnectBanner
// ---------------------------------------------------------------------------

test("DisconnectBanner renders graded severity + zh copy for all 8 canonical codes", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const counts: Record<string, number> = { info: 0, warn: 0, error: 0 };
  const expected = [
    ["peer_disconnected", "info", "对方已断开连接"],
    ["kicked", "warn", "你已被移出会话"],
    ["network_lost", "warn", "网络连接丢失，正在尝试重连"],
    ["all_disconnected", "error", "所有连接已断开"],
    ["power_action", "info", "对端设备执行了电源操作，连接已结束"],
    ["session_replaced", "info", "会话已被新的连接取代"],
    ["ended_by_controller", "info", "控制端结束了本次会话"],
    ["disconnect_lock", "warn", "连接已锁定，会话结束"],
  ];
  for (const [code, severity, zh] of expected) {
    const banner = new win.YoYoV4.DisconnectBanner({ doc: win.document, hooks: {} });
    banner.show(code, undefined);
    const el = win.document.getElementById("disconnect-banner");
    assert.equal(el.getAttribute("data-severity"), severity, `${code} severity`);
    assert.equal(el.getAttribute("data-code"), code);
    assert.ok(el.textContent.includes(zh), `${code} zh copy shown`);
    counts[severity]++;

    banner.hide();
    assert.equal(el.hidden, true);
    assert.equal(el.getAttribute("data-severity"), null);
    assert.equal(el.textContent, "");
  }
  // All three grades exercised by the canonical table.
  assert.equal(counts.info, 4);
  assert.equal(counts.warn, 3);
  assert.equal(counts.error, 1);
});

test("DisconnectBanner reconnect button fires the reconnect hook", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  let reconnects = 0;
  const banner = new win.YoYoV4.DisconnectBanner({
    doc: win.document,
    hooks: { reconnect: () => reconnects++ },
  });
  banner.show("network_lost", undefined);
  const el = win.document.getElementById("disconnect-banner");
  const btn = el.querySelector(".disconnect-reconnect");
  assert.ok(btn, "reconnect button rendered");
  assert.equal(btn.textContent, "重新连接");
  btn.dispatchEvent(new win.Event("click", { bubbles: true }));
  assert.equal(reconnects, 1);

  banner.hide();
  assert.equal(el.hidden, true);
  btn.dispatchEvent(new win.Event("click", { bubbles: true }));
  assert.equal(reconnects, 1, "no hook after hide");
});

test("DisconnectBanner hides cleanly and shows raw detail line", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const banner = new win.YoYoV4.DisconnectBanner({ doc: win.document, hooks: {} });
  const returned = banner.show("weird_code", "socket hang up");
  assert.equal(returned, "peer_disconnected", "unknown code falls back to canonical default");
  const el = win.document.getElementById("disconnect-banner");
  assert.equal(el.getAttribute("data-code"), "peer_disconnected");
  assert.ok(el.textContent.includes("socket hang up"), "raw reason shown as detail");

  banner.hide();
  banner.hide(); // idempotent
  assert.equal(el.hidden, true);
  assert.equal(el.textContent, "");
});

// ---------------------------------------------------------------------------
// CodecPolicyCard
// ---------------------------------------------------------------------------

test("CodecPolicyCard renders codec chips, SW decode, H.265 disable & rules", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const card = new win.YoYoV4.CodecPolicyCard({ doc: win.document });
  card.render({
    preferredCodec: "h264",
    disableH265: true,
    forceSoftwareDecoder: true,
    maxDecoderCap: { maxWidth: 1920, maxHeight: 1080, maxFps: 60 },
    matchedRules: ["legacy-gpu-hevc-blacklist", "force-software-decoder"],
  });
  const el = win.document.getElementById("codec-policy-card");
  const text = el.textContent;
  assert.ok(text.includes("h264"), "preferred codec chip");
  assert.ok(text.includes("SW 解码"), "software decoder chip");
  assert.ok(text.includes("禁用 H.265"), "H.265 kill chip");
  assert.ok(text.includes("legacy-gpu-hevc-blacklist"), "matched rule badge");
  assert.ok(text.includes("force-software-decoder"), "matched rule badge");
});

test("CodecPolicyCard renders tile codec without fuses or rules", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const card = new win.YoYoV4.CodecPolicyCard({ doc: win.document });
  card.render({
    preferredCodec: "tile",
    disableH265: false,
    forceSoftwareDecoder: false,
    maxDecoderCap: null,
    matchedRules: [],
  });
  const el = win.document.getElementById("codec-policy-card");
  const text = el.textContent;
  assert.ok(text.includes("tile"), "tile codec chip");
  assert.ok(!text.includes("SW 解码"), "no SW fuse chip");
  assert.ok(!text.includes("禁用 H.265"), "no H.265 chip");
});

test("CodecPolicyCard survives null decision / missing card (null-safe)", () => {
  const win = new Window(); // no DOM at all
  win.eval(source);
  const card = new win.YoYoV4.CodecPolicyCard({ doc: win.document });
  card.render({ preferredCodec: "tile", disableH265: false, forceSoftwareDecoder: false, maxDecoderCap: null, matchedRules: [] });
  card.render(null);
  assert.ok(card);
});

// ---------------------------------------------------------------------------
// RecordControl
// ---------------------------------------------------------------------------

test("RecordControl toggles recording state with stats and active class", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const calls: any[] = [];
  const ctrl = new win.YoYoV4.RecordControl({
    doc: win.document,
    hooks: {
      recordOn: (on: any) => calls.push(["on", on]),
      recordOff: (on: any) => calls.push(["off", on]),
    },
  });
  const btn = win.document.getElementById("btn-record-toggle");

  assert.equal(ctrl.recording, false);
  btn.dispatchEvent(new win.Event("click", { bubbles: true }));
  assert.equal(ctrl.recording, true);
  assert.ok(btn.classList.contains("active"), "active class while recording");
  assert.deepEqual(calls, [["on", true]]);

  // setRecording(true) again refreshes stats (and re-fires the on-hook).
  ctrl.setRecording(true, { elapsed: 65, bytes: 2048 });
  const elapsed = win.document.getElementById("record-elapsed").textContent;
  const bytes = win.document.getElementById("record-bytes").textContent;
  assert.equal(elapsed, "01:05", "elapsed formatted mm:ss");
  assert.equal(bytes, "2.0 KB", "byte counter formatted");

  btn.dispatchEvent(new win.Event("click", { bubbles: true }));
  assert.equal(ctrl.recording, false);
  assert.ok(!btn.classList.contains("active"), "active class removed when stopped");
  assert.deepEqual(calls, [
    ["on", true],
    ["on", true],
    ["off", false],
  ]);
});

test("RecordControl toggles via setRecording API directly", () => {
  const win = new Window();
  win.document.body.innerHTML = MOUNT_HTML;
  win.eval(source);
  const ctrl = new win.YoYoV4.RecordControl({ doc: win.document, hooks: {} });
  ctrl.setRecording(true, { elapsed: 5, bytes: 100 });
  assert.equal(ctrl.recording, true);
  assert.equal(win.document.getElementById("record-elapsed").textContent, "00:05");
  ctrl.setRecording(false);
  assert.equal(ctrl.recording, false);
});

test("RecordControl crashes nothing when DOM elements are absent", () => {
  const win = new Window(); // empty DOM
  win.eval(source);
  const ctrl = new win.YoYoV4.RecordControl({ doc: win.document, hooks: {} });
  ctrl.setRecording(true, { elapsed: 1, bytes: 1 });
  ctrl.setRecording(false);
  ctrl.updateStats({ elapsed: 9, bytes: 9 });
  ctrl.toggle();
  ctrl.toggle();
  assert.ok(ctrl);
});
