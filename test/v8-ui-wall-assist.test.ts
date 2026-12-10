/**
 * v8 UI wall-assist tests (Zero-Build Controller modules):
 *   - apps/controller/v8-fleet-wall.js    FleetWallUI + RemoteAppDockUI
 *   - apps/controller/v8-guest-assist.js  GuestAssistUI
 *   - apps/controller/v8-watermark.js     WatermarkOverlay + ViewportPipController
 *
 * Run via: node --test test/v8-ui-wall-assist.test.ts
 *
 * Points:
 *  - Fleet wall: 2x2/3x3/auto layout math + grid columns, online/FPS/RTT
 *    badges, click-to-promote + Esc return, Broadcast Mode checkbox
 *    selection emitting exact fleet.broadcast.input payloads (and refusing
 *    to broadcast while disabled / with no targets), batch jobs dispatching
 *    fleet.job.dispatch per device and applying fleet.job.status legs.
 *  - RemoteApp Dock: catalog search filter, pin/unpin emitting app.pin,
 *    one-click launch (app.launch) and focus (app.action), pinned chips.
 *  - Guest assist: 9-digit XXX-XXX-XXX formatting, temporary/custom PIN
 *    toggle + refresh, Copy Invite Link, live confirmation modal with
 *    countdown (Accept View-Only / Accept Full Control / Reject),
 *    active-guest Switch Mode + Cancel Assist, zero-account quick-join
 *    by 9-digit code + PIN (invalid code / missing PIN never send).
 *  - Watermark/PiP: pointer-events-none tiled diagonal overlay from
 *    security.watermark.config, opacity/angle/density clamps, IP-omitted
 *    text; triple-scale viewport (fit / 100% / custom 50%..400%), pan drag
 *    + exact coordinate mapping round-trip, mini-window PiP fallback toggle.
 *  - Every module also constructs state-only (no containerEl) without throwing.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { FleetWallUI, RemoteAppDockUI, gridColumnsFor } from "../apps/controller/v8-fleet-wall.js";
import {
  GuestAssistUI,
  formatDeviceCode,
  normalizeDeviceCode,
  isValidDeviceCode,
} from "../apps/controller/v8-guest-assist.js";
import {
  WatermarkOverlay,
  ViewportPipController,
  normalizeWatermarkConfig,
  watermarkTileSize,
  watermarkTileCount,
} from "../apps/controller/v8-watermark.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

function makeEnv() {
  const win = new Window({ url: "http://localhost/" });
  const doc = win.document;
  doc.body.innerHTML = `
    <div id="wall"></div>
    <div id="dock"></div>
    <div id="assist-host"></div>
    <div id="assist-join"></div>
    <div id="stage"></div>
  `;
  return { win, doc };
}

function qsa(root: AnyObj, sel: string): AnyObj[] {
  return [...root.querySelectorAll(sel)];
}

describe("v8 FleetWallUI — grid, badges, promote, broadcast, batch jobs", () => {
  it("layout math: auto ramp and named 2x2 / 3x3 grids", () => {
    assert.equal(gridColumnsFor("auto", 1), 1);
    assert.equal(gridColumnsFor("auto", 4), 2);
    assert.equal(gridColumnsFor("auto", 9), 3);
    assert.equal(gridColumnsFor("auto", 16), 4);
    assert.equal(gridColumnsFor("2x2", 9), 2);
    assert.equal(gridColumnsFor("3x3", 2), 3);
    assert.equal(gridColumnsFor("bogus", 9), 3);
  });

  it("renders tiles with live online/FPS/RTT badges and promotes on click", () => {
    const { doc } = makeEnv();
    const sent: AnyObj[] = [];
    const promoted: string[] = [];
    const wall = new FleetWallUI({
      doc,
      containerEl: doc.getElementById("wall"),
      send: (m: AnyObj) => sent.push(m),
      hooks: { onPromote: (id: string) => promoted.push(id) },
      fleetId: "fleet-test",
    });

    wall.setDevices([
      { deviceId: "dev-1", name: "Living PC", online: true, fps: 60, rttMs: 12 },
      { deviceId: "dev-2", name: "Office PC", online: false, fps: null, rttMs: null },
      { deviceId: "dev-3", name: "Lab <b>evil</b>", online: true, fps: 30, rttMs: 45 },
    ]);

    const tiles = qsa(doc, "[data-device-id]");
    const wallTiles = tiles.filter((t: AnyObj) => t.classList.contains("fleet-tile"));
    assert.equal(wallTiles.length, 3);
    assert.match(doc.getElementById("wall")!.textContent ?? "", /60 fps/);
    assert.match(doc.getElementById("wall")!.textContent ?? "", /12 ms/);
    assert.match(doc.getElementById("wall")!.textContent ?? "", /离线/);
    // Untrusted names render as text, never markup.
    assert.equal(doc.querySelectorAll("#wall b").length, 0);

    wall.setLayout("3x3");
    assert.equal(doc.getElementById("wall")!.getAttribute("data-layout"), "3x3");
    assert.equal(doc.getElementById("wall")!.getAttribute("data-cols"), "3");
    assert.equal(wall.getColumns(), 3);

    wallTiles[1].click();
    assert.deepEqual(promoted, ["dev-2"]);
    assert.equal(wall.getPromotedId(), "dev-2");
    wall.returnToWall();
    assert.equal(wall.getPromotedId(), null);
  });

  it("broadcast mode: checkbox selection emits exact fleet.broadcast.input; guards hold", () => {
    const { doc } = makeEnv();
    const sent: AnyObj[] = [];
    const wall = new FleetWallUI({
      doc,
      containerEl: doc.getElementById("wall"),
      send: (m: AnyObj) => sent.push(m),
      fleetId: "fleet-bcast",
      broadcastEnabled: true,
    });
    wall.setDevices([
      { deviceId: "dev-1", name: "A", online: true, fps: 60, rttMs: 10 },
      { deviceId: "dev-2", name: "B", online: true, fps: 60, rttMs: 11 },
      { deviceId: "dev-3", name: "C", online: true, fps: 60, rttMs: 12 },
    ]);

    // No selection yet -> refuse, send nothing.
    assert.equal(wall.broadcastInput({ kind: "key", data: { key: "a" } }).ok, false);
    assert.equal(sent.length, 0);

    // Check dev-1 + dev-3 via their checkboxes.
    const boxes = qsa(doc, ".fleet-tile-check");
    assert.equal(boxes.length, 3);
    for (const box of boxes) {
      if (box.getAttribute("data-device-id") !== "dev-2") {
        box.checked = true;
        box.dispatchEvent(new (doc.defaultView as AnyObj).Event("change"));
      }
    }
    assert.deepEqual(wall.getSelectedIds(), ["dev-1", "dev-3"]);

    const res = wall.broadcastInput({ kind: "key", data: { key: "Enter" } });
    assert.equal(res.ok, true);
    assert.equal(sent.length, 1);
    assert.deepEqual(
      {
        v: sent[0].v,
        type: sent[0].type,
        fleetId: sent[0].fleetId,
        deviceIds: sent[0].deviceIds,
        kind: sent[0].input.kind,
      },
      { v: 1, type: "fleet.broadcast.input", fleetId: "fleet-bcast", deviceIds: ["dev-1", "dev-3"], kind: "key" },
    );

    // Turning Broadcast Mode off blocks further broadcasts entirely.
    wall.setBroadcastEnabled(false);
    assert.equal(wall.broadcastInput({ kind: "key" }).ok, false);
    assert.equal(sent.length, 1);
  });

  it("batch job runner: dispatches per device and applies fleet.job.status legs", () => {
    const { doc } = makeEnv();
    const sent: AnyObj[] = [];
    const wall = new FleetWallUI({
      doc,
      containerEl: doc.getElementById("wall"),
      send: (m: AnyObj) => sent.push(m),
      fleetId: "fleet-jobs",
    });
    wall.setDevices([
      { deviceId: "dev-1", name: "A", online: true },
      { deviceId: "dev-2", name: "B", online: true },
    ]);
    wall.selectAll();

    const dispatched = wall.dispatchJob("wol", {}, ["dev-1", "dev-2"]);
    assert.equal(dispatched.ok, true);
    const jobMsgs = sent.filter((m: AnyObj) => m.type === "fleet.job.dispatch");
    assert.equal(jobMsgs.length, 2);
    assert.equal(jobMsgs[0].jobId, dispatched.jobId);
    assert.equal(jobMsgs[0].v, 1);
    assert.equal(jobMsgs[0].jobType, "wol");
    assert.equal(wall.getJobLegStatus(dispatched.jobId, "dev-1")?.status, "queued");

    const ok = wall.handleMessage({
      v: 1,
      type: "fleet.job.status",
      fleetId: "fleet-jobs",
      jobId: dispatched.jobId,
      deviceId: "dev-1",
      status: "succeeded",
      progressPct: 100,
      timestamp: 123,
    });
    assert.equal(ok, true);
    assert.equal(wall.getJobLegStatus(dispatched.jobId, "dev-1")?.status, "succeeded");
    assert.equal(wall.getJobLegStatus(dispatched.jobId, "dev-2")?.status, "queued");
    // Unknown job is ignored, never throws.
    assert.equal(
      wall.applyJobStatus({ v: 1, type: "fleet.job.status", fleetId: "f", jobId: "nope", deviceId: "dev-1", status: "failed", timestamp: 1 }),
      false,
    );
  });

  it("degrades to state-only without containerEl (no throw)", () => {
    const wall = new FleetWallUI({});
    wall.setDevices([{ deviceId: "d1", name: "Solo" }]);
    wall.promote("d1");
    wall.setBroadcastEnabled(true);
    wall.toggleSelect("d1", true);
    assert.equal(wall.broadcastInput({ kind: "click" }).ok, true);
    assert.equal(wall.dispatchJob("reboot").ok, true);
  });
});

describe("v8 RemoteAppDockUI — pinned apps, search, launch/focus", () => {
  it("catalog search, pin toggle, one-click launch and focus", () => {
    const { doc } = makeEnv();
    const sent: AnyObj[] = [];
    const launched: string[] = [];
    const dock = new RemoteAppDockUI({
      doc,
      containerEl: doc.getElementById("dock"),
      deviceId: "dev-1",
      roomId: "room-1",
      send: (m: AnyObj) => sent.push(m),
      hooks: { onLaunch: (id: string) => launched.push(id) },
    });

    dock.setCatalog([
      { appId: "app-vscode", name: "Visual Studio Code", pinned: true, running: true },
      { appId: "app-term", name: "Terminal", running: false },
      { appId: "app-browser", name: "Chromium", running: false },
    ]);

    // Search narrows the rendered list.
    dock.setQuery("term");
    const visible = qsa(doc, ".remoteapp-item");
    assert.equal(visible.length, 1);
    assert.match(visible[0].textContent ?? "", /Terminal/);
    dock.setQuery("");

    // Pinned chip exists for the pre-pinned app.
    assert.equal(qsa(doc, ".remoteapp-pinned-chip").length, 1);
    assert.deepEqual(dock.getPinnedAppIds(), ["app-vscode"]);

    // One-click launch emits the exact app.launch payload + hook.
    const launch = dock.launchApp("app-term");
    assert.equal(launch.ok, true);
    assert.deepEqual(launched, ["app-term"]);
    const launchMsg = sent.find((m: AnyObj) => m.type === "app.launch");
    assert.deepEqual(
      { v: launchMsg.v, roomId: launchMsg.roomId, deviceId: launchMsg.deviceId, appId: launchMsg.appId },
      { v: 1, roomId: "room-1", deviceId: "dev-1", appId: "app-term" },
    );

    // Running app gets a Focus button emitting app.action focus.
    const focusBtn = qsa(doc, ".remoteapp-focus").find((b: AnyObj) => b.getAttribute("data-app-id") === "app-vscode");
    assert.ok(focusBtn);
    focusBtn.click();
    const focusMsg = sent.find((m: AnyObj) => m.type === "app.action");
    assert.equal(focusMsg.action, "focus");
    assert.equal(focusMsg.appId, "app-vscode");

    // Pinning Terminal emits app.pin and adds a chip.
    const pinBtn = qsa(doc, ".remoteapp-pin").find((b: AnyObj) => b.getAttribute("data-app-id") === "app-term");
    assert.ok(pinBtn);
    pinBtn.click();
    assert.equal(dock.isPinned("app-term"), true);
    const pinMsg = sent.find((m: AnyObj) => m.type === "app.pin");
    assert.deepEqual(
      { type: pinMsg.type, deviceId: pinMsg.deviceId, appId: pinMsg.appId, pinned: pinMsg.pinned },
      { type: "app.pin", deviceId: "dev-1", appId: "app-term", pinned: true },
    );
    assert.equal(qsa(doc, ".remoteapp-pinned-chip").length, 2);

    // Unknown app never sends.
    const before = sent.length;
    assert.equal(dock.launchApp("app-nope").ok, false);
    assert.equal(sent.length, before);
  });

  it("handleMessage applies app.catalog.report + app.pin pushes", () => {
    const { doc } = makeEnv();
    const dock = new RemoteAppDockUI({ doc, containerEl: doc.getElementById("dock"), deviceId: "dev-9" });
    assert.equal(
      dock.handleMessage({
        v: 1,
        type: "app.catalog.report",
        deviceId: "dev-9",
        apps: [{ appId: "a1", name: "Notes", pinned: true }],
      }),
      true,
    );
    assert.equal(dock.isPinned("a1"), true);
    dock.handleMessage({ v: 1, type: "app.pin", deviceId: "dev-9", appId: "a1", pinned: false });
    assert.equal(dock.isPinned("a1"), false);
  });
});

describe("v8 GuestAssistUI — 9-digit code, PIN, invite, confirm modal, badge, join", () => {
  it("pure helpers: XXX-XXX-XXX formatting and validation", () => {
    assert.equal(formatDeviceCode("123456789"), "123-456-789");
    assert.equal(formatDeviceCode("123-456-789"), "123-456-789");
    assert.equal(formatDeviceCode("12345"), "123-45");
    assert.equal(normalizeDeviceCode("12a3-456 789x"), "123456789");
    assert.equal(isValidDeviceCode("123456789"), true);
    assert.equal(isValidDeviceCode("12345678"), false);
  });

  it("host side: formatted code, PIN toggle + refresh, copy invite link", () => {
    const { doc } = makeEnv();
    const sent: AnyObj[] = [];
    const copied: string[] = [];
    const ui = new GuestAssistUI({
      doc,
      containerEl: doc.getElementById("assist-host"),
      joinContainerEl: doc.getElementById("assist-join"),
      send: (m: AnyObj) => sent.push(m),
      hooks: { onCopy: (text: string) => copied.push(text) },
      info: {
        deviceId: "dev-host",
        deviceCode: "987654321",
        hostName: "Mom Laptop",
        platform: "win32",
        pinMode: "temporary",
        pin: "482916",
        confirmTimeoutSec: 90,
      },
    });

    assert.equal(ui.getFormattedCode(), "987-654-321");
    assert.match(doc.getElementById("assist-host")!.textContent ?? "", /987-654-321/);

    // PIN masked by default, revealed via the eye toggle.
    assert.equal(ui.getPin(), "482916");
    assert.equal(ui.isPinVisible(), false);
    ui.setPinVisible(true);
    assert.match(doc.getElementById("assist-host")!.textContent ?? "", /482916/);
    ui.setPinVisible(false);

    // Custom PIN toggle emits assist.refresh and updates the mode select.
    ui.setPinMode("custom");
    assert.equal(ui.getPinMode(), "custom");
    const refreshMsg = sent.find((m: AnyObj) => m.type === "assist.refresh");
    assert.ok(refreshMsg);
    assert.equal(refreshMsg.pinMode, "custom");
    assert.equal(refreshMsg.deviceCode, "987654321");

    // None mode clears the displayed PIN.
    ui.setPinMode("none");
    assert.match(doc.getElementById("assist-host")!.textContent ?? "", /无需 PIN/);

    // Refresh button asks again under the current mode.
    const before = sent.filter((m: AnyObj) => m.type === "assist.refresh").length;
    ui.refreshPin();
    assert.equal(sent.filter((m: AnyObj) => m.type === "assist.refresh").length, before + 1);

    // Copy Invite Link carries the code + link, never the PIN.
    const res = ui.copyInviteLink();
    assert.equal(res.ok, true);
    assert.match(res.link, /\?d=987654321/);
    assert.match(copied[0] ?? "", /987-654-321/);
    assert.doesNotMatch(copied[0] ?? "", /482916/);
    ui.dispose();
  });

  it("confirmation modal: countdown, Accept View-Only, Switch Mode, Cancel Assist", () => {
    const { doc } = makeEnv();
    const sent: AnyObj[] = [];
    let nowMs = 1_700_000_000_000;
    const ui = new GuestAssistUI({
      doc,
      containerEl: doc.getElementById("assist-host"),
      joinContainerEl: doc.getElementById("assist-join"),
      send: (m: AnyObj) => sent.push(m),
      now: () => nowMs,
      info: { deviceId: "dev-host", deviceCode: "111222333", hostName: "Host", platform: "linux", pinMode: "none" },
    });

    ui.showIncomingConfirm({
      guestId: "guest-1",
      guestName: "Alice Helper",
      requestedMode: "control",
      roomId: "room-9",
      confirmTimeoutSec: 60,
    });
    assert.equal(ui.isConfirmVisible(), true);
    assert.equal(ui.getCountdownSec(), 60);
    assert.match(doc.querySelector(".guest-confirm-countdown")!.textContent ?? "", /60s/);
    // Reject button mirrors the UU countdown copy shape.
    assert.match(doc.querySelector(".guest-confirm-reject")!.textContent ?? "", /Reject \(60s\)/);

    nowMs += 15_000;
    ui.acceptViewOnly();
    assert.equal(ui.isConfirmVisible(), false);
    const confirmMsg = sent.find((m: AnyObj) => m.type === "assist.confirm");
    assert.deepEqual(
      {
        v: confirmMsg.v,
        roomId: confirmMsg.roomId,
        deviceId: confirmMsg.deviceId,
        guestId: confirmMsg.guestId,
        approved: confirmMsg.approved,
        mode: confirmMsg.mode,
      },
      { v: 1, roomId: "room-9", deviceId: "dev-host", guestId: "guest-1", approved: true, mode: "view" },
    );
    assert.equal(confirmMsg.countdownSec, 45);

    // Active guest badge: instant Switch Mode flips to full control...
    assert.deepEqual(ui.getActiveGuest()?.mode, "view");
    const switched = ui.switchMode();
    assert.equal(switched.ok, true);
    assert.equal(switched.msg.type, "assist.control_mode");
    assert.equal(switched.msg.mode, "control");
    assert.equal(switched.msg.previousMode, "view");
    assert.equal(ui.getActiveGuest()?.mode, "control");

    // ...and Cancel Assist tears it down immediately.
    const cancelled = ui.cancelAssist("done");
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.msg.type, "assist.cancel");
    assert.equal(cancelled.msg.guestId, "guest-1");
    assert.equal(ui.getActiveGuest(), null);
    ui.dispose();
  });

  it("confirmation modal: Reject and full-control accept paths", () => {
    const { doc } = makeEnv();
    const sent: AnyObj[] = [];
    const ui = new GuestAssistUI({
      doc,
      containerEl: doc.getElementById("assist-host"),
      joinContainerEl: doc.getElementById("assist-join"),
      send: (m: AnyObj) => sent.push(m),
      guestId: "g-self",
    });

    ui.showIncomingConfirm({ guestId: "g2", guestName: "Bob", roomId: "r2", confirmTimeoutSec: 30 });
    const rejected = ui.reject();
    assert.equal(rejected.ok, true);
    assert.equal(rejected.msg.approved, false);
    assert.equal(rejected.msg.mode, "disabled");
    assert.equal(ui.getActiveGuest(), null);

    ui.showIncomingConfirm({ guestId: "g3", guestName: "Carol", roomId: "r3", confirmTimeoutSec: 30 });
    ui.acceptFullControl();
    assert.equal(ui.getActiveGuest()?.mode, "control");
    assert.equal(ui.getActiveGuest()?.guestName, "Carol");
    ui.dispose();
  });

  it("helper side: zero-account quick-join by 9-digit code + PIN; bad input never sends", () => {
    const { doc } = makeEnv();
    const sent: AnyObj[] = [];
    const joined: AnyObj[] = [];
    const ui = new GuestAssistUI({
      doc,
      containerEl: doc.getElementById("assist-host"),
      joinContainerEl: doc.getElementById("assist-join"),
      send: (m: AnyObj) => sent.push(m),
      hooks: { onJoin: (m: AnyObj) => joined.push(m) },
      guestId: "guest-helper-1",
    });

    // Short code -> refused locally, nothing sent.
    const bad = ui.submitJoin({ deviceCode: "12345", pinMode: "none", guestName: "Helper" });
    assert.equal(bad.ok, false);
    assert.equal(bad.field, "deviceCode");
    assert.equal(sent.length, 0);
    assert.match(doc.querySelector(".guest-join-error")!.textContent ?? "", /9 位设备码/);

    // Temporary-PIN host but no PIN supplied -> refused locally.
    const noPin = ui.submitJoin({ deviceCode: "123-456-789", pinMode: "temporary", guestName: "Helper" });
    assert.equal(noPin.ok, false);
    assert.equal(noPin.error, "pin_required");
    assert.equal(sent.length, 0);

    // Valid zero-account join: code + PIN + display name only.
    const good = ui.submitJoin({
      deviceCode: "123-456-789",
      pin: "778899",
      pinMode: "temporary",
      guestName: "Helper Ana",
      requestedMode: "view",
    });
    assert.equal(good.ok, true);
    assert.equal(joined.length, 1);
    assert.deepEqual(
      {
        v: good.msg.v,
        type: good.msg.type,
        deviceCode: good.msg.deviceCode,
        pin: good.msg.pin,
        guestId: good.msg.guestId,
        guestName: good.msg.guestName,
        requestedMode: good.msg.requestedMode,
      },
      {
        v: 1,
        type: "assist.join",
        deviceCode: "123456789",
        pin: "778899",
        guestId: "guest-helper-1",
        guestName: "Helper Ana",
        requestedMode: "view",
      },
    );

    // Form path: type into the inputs and click submit.
    const codeInput = doc.querySelector(".guest-join-code") as AnyObj;
    const pinInput = doc.querySelector(".guest-join-pin") as AnyObj;
    const nameInput = doc.querySelector(".guest-join-name") as AnyObj;
    codeInput.value = "555666777";
    pinInput.value = "112233";
    nameInput.value = "Form Helper";
    (doc.querySelector(".guest-join-submit") as AnyObj).click();
    assert.equal(joined.length, 2);
    assert.equal(joined[1].deviceCode, "555666777");
    ui.dispose();
  });

  it("degrades to state-only without containers (no throw)", () => {
    const ui = new GuestAssistUI({ guestId: "g" });
    ui.setHostInfo({ deviceId: "d", deviceCode: "123456789", hostName: "H", platform: "win32", pinMode: "none" });
    ui.showIncomingConfirm({ guestId: "g2", guestName: "X", confirmTimeoutSec: 10 });
    assert.equal(ui.getCountdownSec() > 0, true);
    ui.accept("control");
    assert.equal(ui.getActiveGuest()?.mode, "control");
    ui.dispose();
  });
});

describe("v8 WatermarkOverlay — anti-leak tiled diagonal overlay", () => {
  it("config normalization clamps opacity/density/angle (security.watermark.config)", () => {
    const cfg = normalizeWatermarkConfig({
      enabled: true,
      text: "alice · PC-1 · s-9f2 · 10.0.0.8",
      opacity: 5,
      density: -3,
      rotateDeg: 999,
      roomId: "room-1",
    });
    assert.equal(cfg.opacity, 0.6);
    assert.equal(cfg.density, 0);
    assert.equal(cfg.rotateDeg, 180);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.roomId, "room-1");

    const sparse = watermarkTileSize(0);
    const dense = watermarkTileSize(1);
    assert.ok(dense < sparse);
    const layout = watermarkTileCount(960, 540, 0.5);
    assert.equal(layout.total, layout.cols * layout.rows);
    assert.ok(layout.total > 4);
  });

  it("renders a non-interactive tiled layer; IP omitted when excluded from text", () => {
    const { doc } = makeEnv();
    const stage = doc.getElementById("stage")!;
    const overlay = new WatermarkOverlay({
      doc,
      containerEl: stage,
      width: 800,
      height: 450,
      config: { enabled: true, text: "alice · PC-1 · sess-7", opacity: 0.15, density: 0.75, rotateDeg: -30, roomId: "room-5" },
    });

    const layer = doc.querySelector(".yoyo-watermark-overlay") as AnyObj;
    assert.ok(layer);
    assert.equal(layer.style.pointerEvents, "none");
    assert.equal(layer.getAttribute("data-enabled"), "true");
    assert.equal(layer.getAttribute("data-opacity"), "0.15");
    assert.equal(layer.getAttribute("data-rotate-deg"), "-30");

    const tiles = qsa(doc, ".yoyo-watermark-tile");
    assert.ok(tiles.length >= 4);
    assert.match(tiles[0].textContent ?? "", /alice · PC-1 · sess-7/);
    assert.doesNotMatch(stage.textContent ?? "", /10\.0\.0\.8/);

    // Policy push: disable hides the layer without removing the mount.
    assert.equal(
      overlay.handleMessage({ v: 1, type: "security.watermark.config", roomId: "room-5", enabled: false }),
      true,
    );
    assert.equal(overlay.isEnabled(), false);
    assert.equal(qsa(doc, ".yoyo-watermark-tile").length, 0);

    // Re-enable via setters; text updates stay text-only.
    overlay.setEnabled(true);
    overlay.setText("<img src=x onerror=alert(1)>");
    assert.ok(qsa(doc, ".yoyo-watermark-tile").length >= 4);
    assert.equal(doc.querySelectorAll("#stage img").length, 0);
    overlay.dispose();
  });

  it("live clock stamp advances the displayed text", () => {
    const { doc } = makeEnv();
    const overlay = new WatermarkOverlay({
      doc,
      containerEl: doc.getElementById("stage"),
      liveClock: true,
      now: () => new Date(2026, 0, 2, 3, 4, 5).getTime(),
      config: { enabled: true, text: "bob · WS-2" },
    });
    assert.match(overlay.getDisplayText(), /03:04:05/);
    overlay.dispose();
  });

  it("state-only construction without containerEl never throws", () => {
    const overlay = new WatermarkOverlay({ config: { enabled: true, text: "x" } });
    assert.equal(overlay.isEnabled(), true);
    overlay.setOpacity(0.2);
    assert.equal(overlay.getConfig().opacity, 0.2);
    overlay.dispose();
  });
});

describe("v8 ViewportPipController — triple-scale zoom/pan + PiP", () => {
  it("triple scale: fit / 100% / custom clamped to 50%..400%", () => {
    const { doc } = makeEnv();
    const vp = new ViewportPipController({
      doc,
      containerEl: doc.getElementById("stage"),
      contentEl: doc.getElementById("stage"),
      size: { width: 1920, height: 1080 },
    });
    vp.setViewportSize(960, 540);
    assert.equal(vp.getMode(), "fit");
    assert.equal(vp.getScale(), 0.5);
    assert.equal(vp.getZoomPct(), 50);

    vp.actualSize();
    assert.equal(vp.getScale(), 1);
    assert.equal(vp.getZoomPct(), 100);

    assert.equal(vp.setZoomPct(240), 240);
    assert.equal(vp.getMode(), "custom");
    assert.equal(vp.getScale(), 2.4);

    // Clamps hard at both ends of the custom range.
    assert.equal(vp.setZoomPct(5000), 400);
    assert.equal(vp.setZoomPct(1), 50);

    // Toolbar buttons drive the same state machine.
    (doc.querySelector(".viewport-fit") as AnyObj).click();
    assert.equal(vp.getMode(), "fit");
    (doc.querySelector(".viewport-actual") as AnyObj).click();
    assert.equal(vp.getMode(), "actual");
  });

  it("pan drag updates offsets and coordinate mapping round-trips exactly", () => {
    const { doc } = makeEnv();
    const vp = new ViewportPipController({
      doc,
      containerEl: doc.getElementById("stage"),
      contentEl: doc.getElementById("stage"),
      size: { width: 2000, height: 1000 },
    });
    vp.setZoomPct(200); // scale 2
    vp.panTo(0, 0);

    // Center maps to remote center; +100 viewport px == +50 remote px at 200%.
    assert.deepEqual(vp.viewportToRemote(0, 0), { x: 1000, y: 500 });
    assert.deepEqual(vp.viewportToRemote(100, -50), { x: 1050, y: 475 });
    assert.deepEqual(vp.remoteToViewport(1050, 475), { x: 100, y: -50 });
    assert.deepEqual(vp.viewportToNormalized(0, 0), { x: 0.5, y: 0.5 });

    // Drag pan: pointerdown -> move -> up.
    vp.beginPan(10, 10);
    vp.movePan(110, 60);
    assert.deepEqual(vp.getOffset(), { x: 100, y: 50 });
    vp.endPan();
    assert.equal(vp.panning, false);
    // After panning, the same viewport point now maps 50/25 remote px earlier.
    assert.deepEqual(vp.viewportToRemote(100, 50), { x: 1000, y: 500 });

    // Offsets clamp so the content center stays reachable.
    vp.panBy(1e9, -1e9);
    const off = vp.getOffset();
    assert.ok(Math.abs(off.x) <= 2000);
    assert.ok(Math.abs(off.y) <= 1000);
  });

  it("PiP mini-window toggle falls back to a floating tile without Document PiP", () => {
    const { doc } = makeEnv();
    const stage = doc.getElementById("stage")!;
    const toggles: boolean[] = [];
    const vp = new ViewportPipController({
      doc,
      containerEl: stage,
      contentEl: stage,
      hooks: { onPipToggle: (active: boolean) => toggles.push(active) },
    });

    const entered = vp.togglePip() as AnyObj;
    assert.equal(entered.ok, true);
    assert.equal(entered.active, true);
    assert.equal(vp.isPipActive(), true);
    assert.equal(stage.getAttribute("data-pip"), "true");
    assert.equal(stage.getAttribute("data-pip-mode"), "fallback-tile");
    assert.deepEqual(toggles, [true]);

    vp.setPipOpacity(0.6);
    assert.equal(vp.getState().pipOpacity, 0.6);
    vp.setPipPinned(true);
    assert.equal(vp.getState().pipPinned, true);

    const exited = vp.togglePip() as AnyObj;
    assert.equal(exited.active, false);
    assert.equal(vp.isPipActive(), false);
    assert.equal(stage.getAttribute("data-pip"), "false");
    assert.deepEqual(toggles, [true, false]);
  });

  it("state-only construction without DOM never throws", () => {
    const vp = new ViewportPipController({});
    vp.setZoomPct(150);
    assert.equal(vp.getScale(), 1.5);
    vp.panBy(10, 10);
    // Coordinate mapping returns round-4 values: 960 - 10/1.5 = 953.3333…
    assert.equal(vp.viewportToRemote(0, 0).x, 953.3333);
    assert.equal(vp.enterPip().active, true);
    assert.equal(vp.exitPip().active, false);
  });
});
