/**
 * YoYoRemote v11 — Display / Privacy / WOL tests
 * (packages/agent/src/v11-display-privacy-wol.ts).
 *
 * Proves: 128-byte EDID v1.4 blocks (header, manufacturer id, DTD timing,
 * modulo-256 checksum) for every preset + arbitrary modes; topology
 * single/multi/super-screen, ChooseType same-rate -> 16:9 -> tier fallback,
 * snapshot + strict restore ladder (transient -> strict -> verify ->
 * enableAllPhysical) that can never strand the host; virtual-display
 * lifecycle over a dry-run xrandr backend; X11 window list + WINDOW capture
 * with privacy exclusion; super-screen pointer mapping across heterogeneous
 * DPIs; privacy curtain off/normal/enhanced with automatic fallback;
 * HealthdWatchdog heartbeats, 60 s session cooldown, crash threshold and
 * guaranteed privacy/topology teardown on crash (the UU gap); REAL
 * localhost UDP Wake-on-LAN magic packets (byte-exact) + MAC validation;
 * safe power actions (dry-run default, confirmation, CAD/SAS honesty).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";

import {
  CaptureMode_WINDOW,
  DisplayTopologyManager,
  EdidBuilder,
  HealthdWatchdog,
  LinuxXrandrBackend,
  PowerActionController,
  PrivacyCurtainController,
  WakeOnLanSender,
  buildMagicPacket,
  buildPowerCommand,
  buildXrandrCreateVirtualCommands,
  calculateCvtRbTiming,
  computeEdidChecksum,
  decodeEdidDetailedTiming,
  decodeManufacturerId,
  edidChecksumValid,
  edidPreset,
  filterCapturableWindows,
  isPrivacyOverlayWindow,
  normalizeMacAddress,
  parseMacAddress,
  parseWmctrlList,
  parseXrandrQuery,
  selectDisplayMode,
  sendMagicPacket,
  validateMacAddress,
  type DisplayMode,
  type OsDisplayBackend,
  type ScreenInput,
} from "../packages/agent/src/v11-display-privacy-wol.ts";

const sum256 = (b: Uint8Array) => [...b].reduce((a, x) => a + x, 0) % 256;

const twoScreens: ScreenInput[] = [
  { id: "DP-1", displayName: "Main", isPrimary: true, type: "physical", rect: { x: 0, y: 0, w: 1920, h: 1080 }, dpiScale: 1, refreshHz: 144 },
  { id: "HDMI-1", displayName: "Side", type: "physical", rect: { x: 1920, y: 0, w: 1920, h: 1080 }, dpiScale: 1.5, refreshHz: 60 },
];

const MODES: DisplayMode[] = [
  { width: 3840, height: 2160, refreshHz: 60 },
  { width: 2560, height: 1440, refreshHz: 144 },
  { width: 2560, height: 1440, refreshHz: 60 },
  { width: 1920, height: 1080, refreshHz: 144 },
  { width: 1920, height: 1080, refreshHz: 60 },
  { width: 1280, height: 720, refreshHz: 60 },
];

// ===========================================================================
// EdidBuilder
// ===========================================================================

describe("EdidBuilder — 128-byte EDID v1.4", () => {
  const presets: Array<[string, number, number, number]> = [
    ["1080p144", 1920, 1080, 144],
    ["1440p144", 2560, 1440, 144],
    ["4k60", 3840, 2160, 60],
    ["4k120", 3840, 2160, 120],
  ];

  for (const [name, w, h, hz] of presets) {
    it(`${name}: header, version, ids, DTD and checksum`, () => {
      const edid = new EdidBuilder().buildForPreset(name);
      assert.equal(edid.length, 128);
      assert.deepEqual([...edid.slice(0, 8)], [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00]);
      assert.equal(sum256(edid), 0, "block must sum to 0 mod 256");
      assert.equal(edidChecksumValid(edid), true);
      assert.equal(edid[127], computeEdidChecksum(edid));
      assert.equal(edid[18], 1);
      assert.equal(edid[19], 4);
      assert.equal(decodeManufacturerId(edid[8]!, edid[9]!), "YOY");
      const product = edid[10]! | (edid[11]! << 8);
      assert.notEqual(product, 0);
      const dtd = decodeEdidDetailedTiming(edid);
      assert.equal(dtd.width, w);
      assert.equal(dtd.height, h);
      assert.ok(Math.abs(dtd.refreshHz - hz) < 1.5, `refresh ${dtd.refreshHz} ~ ${hz}`);
      // Monitor-name descriptor (0xFC) present.
      assert.equal(edid[72 + 3], 0xfc);
    });
  }

  it("arbitrary mode 1366x768@73 round-trips through the DTD", () => {
    const edid = EdidBuilder.build(1366, 768, 73);
    assert.equal(edid.length, 128);
    assert.equal(sum256(edid), 0);
    const dtd = decodeEdidDetailedTiming(edid);
    assert.equal(dtd.width, 1366);
    assert.equal(dtd.height, 768);
    assert.ok(Math.abs(dtd.refreshHz - 73) < 1.5);
  });

  it("presets are exposed and resolvable by several spellings", () => {
    assert.deepEqual(edidPreset("1080p144"), { name: "1080p144", width: 1920, height: 1080, refreshHz: 144 });
    assert.equal(edidPreset("3840x2160@120Hz").refreshHz, 120);
    assert.equal(edidPreset("4K60").height, 2160);
    assert.throws(() => edidPreset("nope-9000"), /unknown EDID preset/);
  });

  it("custom manufacturer/product/serial land in the block", () => {
    const edid = new EdidBuilder({ manufacturerId: "ABC", productCode: 0x1234, serialNumber: 0xdeadbeef }).build(1920, 1080, 60);
    assert.equal(decodeManufacturerId(edid[8]!, edid[9]!), "ABC");
    assert.equal(edid[10]! | (edid[11]! << 8), 0x1234);
    assert.equal((edid[12]! | (edid[13]! << 8) | (edid[14]! << 16) | (edid[15]! << 24)) >>> 0, 0xdeadbeef);
    assert.equal(sum256(edid), 0);
  });

  it("checksum validation detects tampering", () => {
    const edid = new EdidBuilder().build(1920, 1080, 60);
    const tampered = new Uint8Array(edid);
    tampered[40] = (tampered[40]! + 1) & 0xff;
    assert.equal(edidChecksumValid(tampered), false);
    assert.equal(edidChecksumValid(new Uint8Array(10)), false);
    assert.throws(() => computeEdidChecksum(new Uint8Array(10)), /128 bytes/);
  });

  it("rejects out-of-range modes and bad manufacturer ids", () => {
    assert.throws(() => new EdidBuilder().build(0, 1080, 60), /width/);
    assert.throws(() => new EdidBuilder().build(1920, 1080, 999), /refreshHz/);
    assert.throws(() => new EdidBuilder({ manufacturerId: "TOOLONG" }), /manufacturerId/);
    assert.throws(() => new EdidBuilder({ manufacturerId: "Y0Y" }), /manufacturerId/);
  });

  it("CVT-RB timing is internally consistent", () => {
    const t = calculateCvtRbTiming(2560, 1440, 144);
    assert.equal(t.hActive, 2560);
    assert.equal(t.hTotal, t.hActive + t.hBlank);
    assert.equal(t.vTotal, t.vActive + t.vBlank);
    assert.equal(t.hSyncStart, t.hActive + t.hFrontPorch);
    const implied = t.pixelClockHz / (t.hTotal * t.vTotal);
    assert.ok(Math.abs(implied - 144) < 1.5);
  });
});

// ===========================================================================
// DisplayTopologyManager — modes, ChooseType, super-screen
// ===========================================================================

describe("DisplayTopologyManager — modes & super-screen rect", () => {
  it("single -> multi -> super_screen transitions and stitched rect", () => {
    const mgr = new DisplayTopologyManager({ screens: [twoScreens[0]!] });
    assert.equal(mgr.getMode(), "single");
    mgr.addScreen(twoScreens[1]!);
    assert.equal(mgr.getMode(), "multi");
    const rect = mgr.enterSuperScreen();
    assert.equal(mgr.getMode(), "super_screen");
    assert.deepEqual(rect, { x: 0, y: 0, w: 3840, h: 1080 });
    assert.deepEqual(mgr.getSuperScreenRect(), { x: 0, y: 0, w: 3840, h: 1080 });
    mgr.quitSuperScreen();
    assert.equal(mgr.getMode(), "multi");
  });

  it("super rect unions offset screens", () => {
    const mgr = new DisplayTopologyManager({
      screens: [
        { id: "A", rect: { x: -1920, y: 100, w: 1920, h: 1080 }, refreshHz: 60 },
        { id: "B", rect: { x: 0, y: 0, w: 2560, height: 1440 } as never, refreshHz: 60 },
      ],
    });
    const r = mgr.getSuperScreenRect();
    assert.equal(r.x, -1920);
    assert.equal(r.y, 0);
    assert.equal(r.w, 1920 + 2560);
    assert.equal(r.h, 1180);
  });

  it("primary resolution and screen getters", () => {
    const mgr = new DisplayTopologyManager({ screens: twoScreens });
    assert.equal(mgr.getPrimary()?.id, "DP-1");
    assert.equal(mgr.getScreen("HDMI-1")?.dpiScale, 1.5);
    assert.equal(mgr.getScreen("missing"), undefined);
    assert.equal(mgr.physicalScreens().length, 2);
    assert.equal(mgr.listVirtualDisplays().length, 0);
  });
});

describe("ChooseType resolution policy", () => {
  const local: DisplayMode = { width: 1920, height: 1080, refreshHz: 60 };

  it("FOLLOW_REMOTE prefers same aspect rate (exact size, closest refresh)", () => {
    const picked = selectDisplayMode("FOLLOW_REMOTE", { width: 2560, height: 1440, refreshHz: 144 }, MODES, local);
    assert.deepEqual(picked, { width: 2560, height: 1440, refreshHz: 144 });
    // Same 16:9 rate, unlisted refresh -> closest refresh at that size class.
    const near = selectDisplayMode("FOLLOW_REMOTE", { width: 1920, height: 1080, refreshHz: 100 }, MODES, local);
    assert.equal(near.width, 1920);
    assert.equal(near.height, 1080);
  });

  it("FOLLOW_REMOTE falls back to 16:9 for non-16:9 controller sizes", () => {
    // Ultrawide controller, only 16:9 host modes available.
    const picked = selectDisplayMode("FOLLOW_REMOTE", { width: 3440, height: 1440, refreshHz: 144 }, MODES, local);
    assert.equal(picked.width / picked.height, 16 / 9);
    assert.ok(picked.width <= 3840);
  });

  it("FOLLOW_REMOTE degrades through tiers when no 16:9 exists", () => {
    const noWides: DisplayMode[] = [
      { width: 2560, height: 1600, refreshHz: 60 }, // 16:10, 2K-classish tier
      { width: 1280, height: 1024, refreshHz: 60 }, // 5:4
    ];
    const picked = selectDisplayMode("FOLLOW_REMOTE", { width: 3440, height: 1440, refreshHz: 60 }, noWides, local);
    assert.equal(picked.width, 2560); // largest tier first
  });

  it("FOLLOW_LOCAL keeps the host mode; DEFAULT picks local/largest; RESOLUTION honours the pick", () => {
    assert.deepEqual(selectDisplayMode("FOLLOW_LOCAL", { width: 3840, height: 2160, refreshHz: 60 }, MODES, { width: 2560, height: 1440, refreshHz: 60 }), { width: 2560, height: 1440, refreshHz: 60 });
    assert.deepEqual(selectDisplayMode("DEFAULT", null, MODES, local), local);
    assert.deepEqual(
      selectDisplayMode({ type: "RESOLUTION", custom: { width: 2560, height: 1440, refreshHz: 144 } }, null, MODES, local),
      { width: 2560, height: 1440, refreshHz: 144 },
    );
    // Numeric wire enum also works.
    assert.deepEqual(selectDisplayMode(2, null, MODES, { width: 2560, height: 1440, refreshHz: 60 }), { width: 2560, height: 1440, refreshHz: 60 });
  });

  it("never throws on an empty mode list", () => {
    assert.deepEqual(selectDisplayMode("FOLLOW_REMOTE", { width: 1920, height: 1080, refreshHz: 60 }, [], local), { width: 1920, height: 1080, refreshHz: 60 });
    assert.deepEqual(selectDisplayMode("DEFAULT", null, [], local), local);
  });

  it("manager.chooseResolution uses stored policy", () => {
    const mgr = new DisplayTopologyManager({ screens: twoScreens, chooseType: "FOLLOW_REMOTE" });
    const picked = mgr.chooseResolution("DP-1", { width: 3440, height: 1440, refreshHz: 120 });
    assert.equal(picked.width / picked.height, 16 / 9);
  });
});

// ===========================================================================
// Snapshot + restore ladder
// ===========================================================================

describe("DisplayTopologyManager — snapshot & restore ladder", () => {
  it("snapshot is a deep copy; restore returns the host to it", async () => {
    const mgr = new DisplayTopologyManager({ screens: twoScreens });
    const snap = mgr.saveSnapshot();
    assert.equal(snap.paths.length, 2);
    assert.equal(snap.paths[0]!.width, 1920);
    // Mutate topology mid-session (controller resolution applied).
    await mgr.applyMode("DP-1", { width: 1280, height: 720, refreshHz: 60 });
    assert.equal(mgr.getScreen("DP-1")?.rect.w, 1280);
    const res = await mgr.restoreOnDisconnect();
    assert.equal(res.ok, true);
    assert.equal(res.step, "transient");
    assert.equal(mgr.getScreen("DP-1")?.rect.w, 1920);
    assert.equal(mgr.getScreen("DP-1")?.refreshHz, 144);
    assert.deepEqual(res.log.map((e) => e.step), ["transient", "verify"]);
  });

  it("falls through transient -> strict -> verify when transient fails", async () => {
    const seen: string[] = [];
    const backend: OsDisplayBackend = {
      restoreSnapshot: async (_snap, strictness) => {
        seen.push(strictness);
        if (strictness === "transient") throw new Error("CCD 1610 transient refused");
      },
    };
    const mgr = new DisplayTopologyManager({ screens: twoScreens, backend });
    mgr.saveSnapshot();
    await mgr.applyMode("DP-1", { width: 800, height: 600, refreshHz: 60 });
    const res = await mgr.restoreOnDisconnect();
    assert.deepEqual(seen, ["transient", "strict"]);
    assert.equal(res.step, "strict");
    assert.equal(res.ok, true);
    assert.equal(res.verified, true);
    assert.deepEqual(res.log.map((e) => e.step), ["transient", "strict", "verify"]);
    assert.equal(res.log[0]!.ok, false);
    assert.equal(mgr.getScreen("DP-1")?.rect.w, 1920);
  });

  it("guarantees restore via enableAllPhysical even when all backend steps fail", async () => {
    let enableCalls = 0;
    const backend: OsDisplayBackend = {
      restoreSnapshot: async () => { throw new Error("backend down"); },
      enableAllPhysical: async () => { enableCalls++; },
    };
    const mgr = new DisplayTopologyManager({ screens: twoScreens, backend });
    mgr.saveSnapshot();
    await mgr.applyMode("DP-1", { width: 800, height: 600, refreshHz: 60 });
    await mgr.setDpiScale("DP-1", 2);
    const res = await mgr.restoreOnDisconnect();
    assert.equal(res.step, "enableAllPhysical");
    assert.equal(enableCalls, 1);
    assert.equal(res.ok, true);
    assert.equal(res.verified, true);
    // Host resolution AND DPI are back — never stranded.
    assert.equal(mgr.getScreen("DP-1")?.rect.w, 1920);
    assert.equal(mgr.getScreen("DP-1")?.dpiScale, 1);
    assert.ok(res.log.some((e) => e.step === "enableAllPhysical" && e.ok));
  });

  it("restore without a snapshot still enables all physical outputs", async () => {
    let enabled = 0;
    const mgr = new DisplayTopologyManager({
      screens: twoScreens,
      backend: { enableAllPhysical: async () => { enabled++; } },
    });
    const res = await mgr.restoreOnDisconnect();
    assert.equal(res.ok, true);
    assert.equal(enabled, 1);
  });
});

// ===========================================================================
// Virtual display lifecycle + xrandr backend
// ===========================================================================

describe("Virtual displays & LinuxXrandrBackend", () => {
  it("xrandr command builder emits newmode/addmode/setmode argv (no shell)", () => {
    const cmds = buildXrandrCreateVirtualCommands({ width: 2560, height: 1440, refreshHz: 144 }, "VIRTUAL1", { x: 1920, y: 0 });
    assert.equal(cmds.length, 3);
    assert.equal(cmds[0]!.command, "xrandr");
    assert.ok(cmds[0]!.args.includes("--newmode"));
    assert.ok(cmds[0]!.args[1]!.startsWith("YOYO-2560x1440_144"));
    assert.deepEqual(cmds[1]!.args.slice(0, 2), ["--addmode", "VIRTUAL1"]);
    assert.ok(cmds[2]!.args.includes("--mode"));
    assert.ok(cmds[2]!.args.includes("1920x0"));
  });

  it("dry-run backend records commands and creates a virtual Screen with EDID", async () => {
    const backend = new LinuxXrandrBackend({ dryRun: true });
    const mgr = new DisplayTopologyManager({ screens: twoScreens, backend });
    const v = await mgr.createVirtualDisplay({ width: 1920, height: 1080, refreshHz: 144 });
    assert.equal(v.type, "virtual");
    assert.equal(v.rect.w, 1920);
    assert.equal(v.edid?.length, 128);
    assert.equal(edidChecksumValid(v.edid!), true);
    assert.equal(mgr.virtualScreens().length, 1);
    assert.equal(mgr.getMode(), "multi");
    assert.ok(backend.commands.some((c) => c.args.includes("--newmode")));
    assert.ok(backend.commands.every((c) => c.dryRun));

    await mgr.removeVirtualDisplay(v.id);
    assert.equal(mgr.virtualScreens().length, 0);
    assert.ok(backend.commands.some((c) => c.args.includes("--off")));
  });

  it("injectable runner receives argv when dryRun runner is provided", async () => {
    const calls: Array<[string, string[]]> = [];
    const backend = new LinuxXrandrBackend({
      dryRun: false,
      runner: async (cmd, args) => { calls.push([cmd, [...args]]); return { stdout: "", exitCode: 0 }; },
    });
    const v = await backend.createVirtual({ width: 1280, height: 720, refreshHz: 60 });
    assert.equal(v.type, "virtual");
    assert.ok(calls.length >= 3);
    assert.equal(calls[0]![0], "xrandr");
  });

  it("refuses to remove a physical screen as virtual", async () => {
    const mgr = new DisplayTopologyManager({ screens: twoScreens });
    await assert.rejects(() => mgr.removeVirtualDisplay("DP-1"), /physical/);
    await assert.rejects(() => mgr.removeVirtualDisplay("nope"), /unknown screen/);
  });

  it("parseXrandrQuery understands connected outputs + rates", () => {
    const text = [
      "Screen 0: minimum 320 x 200, current 3840 x 1080, maximum 16384 x 16384",
      "DP-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 510mm x 287mm",
      "   1920x1080     144.00*+  60.00",
      "HDMI-1 connected 1920x1080+1920+0 (normal left inverted right x axis y axis) 510mm x 287mm",
      "   1920x1080     60.00*+  50.00",
      "DP-2 disconnected (normal left inverted right x axis y axis)",
    ].join("\n");
    const screens = parseXrandrQuery(text);
    assert.equal(screens.length, 2);
    assert.equal(screens[0]!.id, "DP-1");
    assert.equal(screens[0]!.isPrimary, true);
    assert.equal(screens[0]!.rect.w, 1920);
    assert.equal(screens[1]!.rect.x, 1920);
  });
});

// ===========================================================================
// X11 windows + WINDOW capture + exclusion
// ===========================================================================

describe("X11 window list & single-window capture", () => {
  const windows = [
    { id: "0x1", title: "Editor — main.rs", pid: 111 },
    { id: "0x2", title: "YoYo Privacy Curtain", pid: 222 },
    { id: "0x3", title: "IME Candidate", pid: 333 },
    { id: "0x4", title: "Terminal", pid: 444 },
  ];

  it("parseWmctrlList extracts id/pid/title", () => {
    const parsed = parseWmctrlList("0x03c00007  0 1234 host  My App Title\n0x04 -1 99 host Desktop");
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.id, "0x03c00007");
    assert.equal(parsed[0]!.pid, 1234);
    assert.equal(parsed[0]!.title, "My App Title");
  });

  it("windowCaptureExclusion strips privacy/IME overlays", () => {
    assert.equal(isPrivacyOverlayWindow(windows[1]!), true);
    assert.equal(isPrivacyOverlayWindow(windows[2]!), true);
    assert.equal(isPrivacyOverlayWindow(windows[0]!), false);
    const kept = filterCapturableWindows(windows);
    assert.deepEqual(kept.map((w) => w.id), ["0x1", "0x4"]);
  });

  it("setWindowCapture enters WINDOW mode, falls back to DESKTOP when missing/excluded", async () => {
    const mgr = new DisplayTopologyManager({
      screens: twoScreens,
      backend: { listWindows: async () => windows.map((w) => ({ ...w })) },
    });
    assert.equal(mgr.getCaptureMode(), "DESKTOP");
    const ok = await mgr.setWindowCapture("Terminal");
    assert.equal(ok.mode, CaptureMode_WINDOW);
    assert.equal(ok.fallback, false);
    assert.equal(mgr.getCaptureTarget().window?.id, "0x4");

    const missing = await mgr.setWindowCapture("0xdead");
    assert.equal(missing.fallback, true);
    assert.equal(mgr.getCaptureMode(), "DESKTOP");
    assert.match(mgr.captureFallbackReason ?? "", /window_not_found/);

    const excluded = await mgr.setWindowCapture("YoYo Privacy Curtain");
    assert.equal(excluded.fallback, true);
    assert.match(mgr.captureFallbackReason ?? "", /excluded/);

    mgr.clearWindowCapture();
    assert.equal(mgr.getCaptureMode(), "DESKTOP");
  });
});

// ===========================================================================
// Pointer mapping across heterogeneous DPIs (super-screen)
// ===========================================================================

describe("Pointer mapping — heterogeneous DPI & super-screen", () => {
  it("per-screen mapping scales device px by dpiScale, logical stays continuous", () => {
    const mgr = new DisplayTopologyManager({ screens: twoScreens });
    const a = mgr.mapPointer("DP-1", { x: 960, y: 540 });
    assert.equal(a.logicalX, 960);
    assert.equal(a.deviceX, 960); // dpiScale 1.0
    const b = mgr.mapPointer("HDMI-1", { x: 960, y: 540 });
    assert.equal(b.logicalX, 1920 + 960);
    assert.equal(b.deviceX, (1920 + 960) * 1.5); // dpiScale 1.5
  });

  it("super-screen seam: logical continuous <1px, owning screen flips at the seam", () => {
    const mgr = new DisplayTopologyManager({ screens: twoScreens });
    mgr.enterSuperScreen();
    const left = mgr.mapSuperScreenPointer({ x: 1919, y: 100 });
    const right = mgr.mapSuperScreenPointer({ x: 1920, y: 100 });
    assert.equal(left.screenId, "DP-1");
    assert.equal(right.screenId, "HDMI-1");
    assert.equal(right.logicalX - left.logicalX, 1); // <1px logical jump at seam
    assert.equal(left.dpiScale, 1);
    assert.equal(right.dpiScale, 1.5);
    // Deep inside B (1920-wide at 1.5x): logical 2880 -> device 4320.
    const deep = mgr.mapSuperScreenPointer({ x: 2880, y: 100 });
    assert.equal(deep.screenId, "HDMI-1");
    assert.equal(deep.deviceX, 4320);
  });

  it("non-uniform source/rendered scaling and inverse round-trip", () => {
    const mgr = new DisplayTopologyManager({ screens: twoScreens });
    const opts = {
      sourceFrame: { w: 1920, h: 1080 },
      renderedFrame: { w: 960, h: 1080 }, // x squashed 2:1, y 1:1 (legal non-uniform)
    };
    const m = mgr.mapPointer("DP-1", { x: 480, y: 270 }, opts);
    assert.equal(m.logicalX, 960);
    assert.equal(m.logicalY, 270);
    const back = mgr.hostToViewport("DP-1", { x: m.logicalX, y: m.logicalY }, opts);
    assert.equal(back.x, 480);
    assert.equal(back.y, 270);
    // Device-px inverse through 1.5x screen.
    const dev = mgr.mapPointer("HDMI-1", { x: 100, y: 100 });
    const backDev = mgr.hostToViewport("HDMI-1", { x: dev.deviceX, y: dev.deviceY }, {}, true);
    assert.equal(backDev.x, 100);
    assert.equal(backDev.y, 100);
  });

  it("crop offset shifts the mapping (restored crop)", () => {
    const mgr = new DisplayTopologyManager({ screens: twoScreens });
    const m = mgr.mapPointer("DP-1", { x: 0, y: 0 }, { cropOffset: { x: 100, y: 50 } });
    assert.equal(m.logicalX, 100);
    assert.equal(m.logicalY, 50);
  });
});

// ===========================================================================
// PrivacyCurtainController
// ===========================================================================

describe("PrivacyCurtainController", () => {
  function rig(virtualAvailable: boolean | (() => boolean) = true) {
    const backend = new LinuxXrandrBackend({ dryRun: true });
    const mgr = new DisplayTopologyManager({ screens: twoScreens, backend });
    mgr.saveSnapshot();
    const calls: string[] = [];
    const privacy = new PrivacyCurtainController({
      topology: mgr,
      virtualDisplayAvailable: virtualAvailable,
      backend: {
        hideCursor: async () => { calls.push("hideCursor"); },
        showCursor: async () => { calls.push("showCursor"); },
        hideImeCandidates: async () => { calls.push("hideIme"); },
        showImeCandidates: async () => { calls.push("showIme"); },
      },
    });
    return { backend, mgr, privacy, calls };
  }

  it("normal: capture-excluded overlays per physical screen + cursor/IME hide", async () => {
    const { privacy, calls } = rig();
    const r = await privacy.enter("normal");
    assert.equal(r.effective, "normal");
    const s = privacy.getState();
    assert.equal(s.overlaysShown, 2);
    assert.equal(s.captureExcluded, true);
    assert.equal(s.cursorHidden, true);
    assert.equal(s.imeHidden, true);
    assert.equal(s.physicalBlanked, false);
    assert.ok(calls.includes("hideCursor"));
    await privacy.exit();
    const off = privacy.getState();
    assert.equal(off.effectiveType, "off");
    assert.equal(off.overlaysShown, 0);
    assert.equal(off.cursorHidden, false);
    assert.ok(calls.includes("showCursor"));
  });

  it("exit is idempotent (double exit safe)", async () => {
    const { privacy } = rig();
    await privacy.enter("normal");
    await privacy.exit();
    const again = await privacy.exit();
    assert.equal(again.effectiveType, "off");
  });

  it("enhanced: physical blanked, virtual-only capture, clean exit restores", async () => {
    const { privacy, mgr, backend } = rig(true);
    const r = await privacy.enter("enhanced");
    assert.equal(r.effective, "enhanced");
    assert.equal(r.fallback, false);
    const s = privacy.getState();
    assert.equal(s.physicalBlanked, true);
    assert.ok(s.virtualScreenId);
    assert.equal(s.captureTargetScreenId, s.virtualScreenId);
    assert.equal(mgr.virtualScreens().length, 1);
    assert.ok(backend.commands.some((c) => c.args.includes("--off")));

    await privacy.exit();
    const off = privacy.getState();
    assert.equal(off.effectiveType, "off");
    assert.equal(off.physicalBlanked, false);
    assert.equal(off.virtualScreenId, null);
    assert.equal(mgr.virtualScreens().length, 0);
  });

  it("enhanced falls back to normal (never exposed) when virtual unavailable", async () => {
    const { privacy } = rig(false);
    const r = await privacy.enter("enhanced");
    assert.equal(r.requested, "enhanced");
    assert.equal(r.effective, "normal");
    assert.equal(r.fallback, true);
    assert.match(r.fallbackReason ?? "", /virtual_display_unavailable/);
    const s = privacy.getState();
    assert.ok(s.overlaysShown > 0, "fallback must still cover the glass");
    assert.equal(s.physicalBlanked, false);
  });

  it("enhanced falls back when virtual creation throws", async () => {
    const mgr = new DisplayTopologyManager({
      screens: twoScreens,
      backend: { createVirtual: async () => { throw new Error("no driver"); } },
    });
    const privacy = new PrivacyCurtainController({ topology: mgr, virtualDisplayAvailable: true });
    const r = await privacy.enter("enhanced");
    assert.equal(r.effective, "normal");
    assert.equal(r.fallback, true);
    assert.match(r.fallbackReason ?? "", /no driver/);
  });

  it("session lock hides overlays, unlock restores them", async () => {
    const { privacy } = rig();
    await privacy.enter("normal");
    await privacy.hideForSessionLock();
    assert.equal(privacy.getState().overlaysShown, 0);
    assert.equal(privacy.getState().hiddenForLock, true);
    assert.equal(privacy.getState().effectiveType, "normal");
    await privacy.restoreAfterUnlock();
    assert.equal(privacy.getState().overlaysShown, 2);
  });

  it("blocked reasons (rdp/second-screen) refuse entry", async () => {
    const { privacy } = rig();
    const r = await privacy.enter("enhanced", { blockedReason: "rdp_active" });
    assert.equal(r.ok, false);
    assert.equal(r.blockedReason, "rdp_active");
    assert.equal(privacy.getState().effectiveType, "off");
  });
});

// ===========================================================================
// HealthdWatchdog
// ===========================================================================

describe("HealthdWatchdog", () => {
  it("heartbeats keep sources alive; silence past threshold triggers restart-source", async () => {
    let now = 1_000_000;
    const restarts: string[] = [];
    const wd = new HealthdWatchdog({
      now: () => now,
      unresponsiveAfterMs: 5000,
      onRestart: (src, attempt) => { restarts.push(`${src}#${attempt}`); },
    });
    wd.report("main_loop", 1);
    wd.report("streamer", 1, 10);
    now += 3000;
    let r = await wd.sample();
    assert.deepEqual(r.unresponsive, []);
    now += 3000; // 6s since last beat > 5s threshold
    r = await wd.sample();
    assert.deepEqual(r.unresponsive.sort(), ["main_loop", "streamer"]);
    assert.ok(r.actions.every((a) => a.action === "restart-source"));
    assert.deepEqual(restarts.sort(), ["main_loop#1", "streamer#1"]);
    // Restart grants a grace period: immediate re-sample is healthy.
    r = await wd.sample();
    assert.deepEqual(r.unresponsive, []);
  });

  it("heartbeat exhaustion terminates, starts 60s cooldown and tears down privacy+topology", async () => {
    let now = 5_000_000;
    const backend = new LinuxXrandrBackend({ dryRun: true });
    const mgr = new DisplayTopologyManager({ screens: twoScreens, backend });
    mgr.saveSnapshot();
    let blanked = false;
    const privacy = new PrivacyCurtainController({
      topology: mgr,
      virtualDisplayAvailable: true,
      backend: { blankPhysical: async (_s, b) => { blanked = b; } },
    });
    // Enter enhanced via topology virtual + fake blanking backend on privacy:
    // privacy uses its own backend.blankPhysical for on/off.
    await privacy.enter("enhanced");
    assert.equal(privacy.getState().effectiveType, "enhanced");
    // Mutate topology so restore has something to prove.
    await mgr.applyMode("DP-1", { width: 800, height: 600, refreshHz: 60 });

    const wd = new HealthdWatchdog({
      now: () => now,
      unresponsiveAfterMs: 5000,
      maxReporterRestarts: 1,
      privacyController: privacy,
      topologyManager: mgr,
    });
    wd.report("main_loop", 1);
    wd.report("streamer", 1, 1);

    // attempt 1: restart-source (grace), attempt 2: streamer lag-dump / main terminate...
    now += 6000;
    await wd.sample(); // restart both (#1)
    now += 6000;
    const r = await wd.sample(); // main_loop exhausts -> terminate + teardown
    assert.ok(r.actions.some((a) => a.action === "terminate"));
    await wd.settleTeardown();

    // SURPASSES UU: healthd itself restored the dark-panel state.
    assert.equal(privacy.getState().effectiveType, "off");
    assert.equal(privacy.getState().physicalBlanked, false);
    assert.equal(blanked, false);
    assert.equal(mgr.getScreen("DP-1")?.rect.w, 1920, "topology snapshot restored by watchdog");
    assert.equal(wd.getState().teardownTriggered, true);
    assert.equal(wd.getState().terminated, true);
    // 60s session restart cooldown.
    assert.equal(wd.getState().inCooldown, true);
    assert.equal(wd.restartDelayMs(), 60_000);
    // During cooldown no further restarts fire.
    now += 1000;
    const cooled = await wd.sample();
    assert.equal(cooled.inCooldown, true);
    assert.deepEqual(cooled.actions, []);
  });

  it("crash threshold triggers guaranteed teardown exactly once", async () => {
    let now = 9_000_000;
    let teardowns = 0;
    const wd = new HealthdWatchdog({
      now: () => now,
      crashThreshold: 3,
      onTeardown: async () => { teardowns++; },
    });
    assert.equal(wd.recordCrash(new Error("boom")).thresholdHit, false);
    assert.equal(wd.recordCrash().thresholdHit, false);
    const hit = wd.recordCrash();
    assert.equal(hit.thresholdHit, true);
    assert.ok(hit.teardown);
    await wd.settleTeardown();
    assert.equal(teardowns, 1);
    // Further crashes do not re-run teardown.
    wd.recordCrash();
    await wd.settleTeardown();
    assert.equal(teardowns, 1);
    assert.equal(wd.isInSessionRestartCooldown(), true);
  });

  it("simulateCrash immediately restores enhanced privacy (UU crash gap closed)", async () => {
    const backend = new LinuxXrandrBackend({ dryRun: true });
    const mgr = new DisplayTopologyManager({ screens: twoScreens, backend });
    mgr.saveSnapshot();
    const privacy = new PrivacyCurtainController({ topology: mgr, virtualDisplayAvailable: true });
    await privacy.enter("enhanced");
    assert.equal(privacy.getState().physicalBlanked, true);

    const wd = new HealthdWatchdog({ privacyController: privacy, topologyManager: mgr });
    await wd.simulateCrash(new Error("agent segfault"));
    assert.equal(privacy.getState().effectiveType, "off");
    assert.equal(privacy.getState().physicalBlanked, false);
    assert.equal(mgr.virtualScreens().length, 0);
  });

  it("reports state and resets cleanly after supervised restart", async () => {
    let now = 100;
    const wd = new HealthdWatchdog({ now: () => now, crashThreshold: 1 });
    wd.recordCrash();
    await wd.settleTeardown();
    assert.equal(wd.getState().terminated, true);
    wd.reset();
    const s = wd.getState();
    assert.equal(s.terminated, false);
    assert.equal(s.inCooldown, false);
    assert.equal(s.crashCount, 0);
    wd.report("streamer", 42, 7);
    assert.equal(wd.getState().heartbeats.streamer.lastTick, 42);
    assert.equal(wd.getState().heartbeats.streamer.lastFrameSeq, 7);
  });
});

// ===========================================================================
// Wake-on-LAN — MAC validation + REAL UDP magic packet
// ===========================================================================

describe("WakeOnLanSender", () => {
  it("magic packet is exactly 102 bytes: 6xFF + 16x MAC", () => {
    const p = buildMagicPacket("AA:BB:CC:DD:EE:FF");
    assert.equal(p.length, 102);
    assert.deepEqual([...p.slice(0, 6)], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const mac = [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff];
    for (let i = 0; i < 16; i++) {
      assert.deepEqual([...p.slice(6 + i * 6, 12 + i * 6)], mac, `repetition ${i}`);
    }
  });

  it("accepts colon/dash/dot/bare MAC forms and normalizes", () => {
    assert.equal(normalizeMacAddress("AA-BB-CC-DD-EE-FF"), "aa:bb:cc:dd:ee:ff");
    assert.equal(normalizeMacAddress("aabb.ccdd.eeff"), "aa:bb:cc:dd:ee:ff");
    assert.equal(normalizeMacAddress("AABBCCDDEEFF"), "aa:bb:cc:dd:ee:ff");
    assert.deepEqual([...parseMacAddress("aa:bb:cc:dd:ee:ff")], [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
    assert.equal(validateMacAddress("02:23:45:67:89:ab"), true); // locally-administered unicast (LSB clear)
  });

  it("rejects malformed, all-zero and multicast MACs", () => {
    for (const bad of ["", "AA:BB:CC", "GG:BB:CC:DD:EE:FF", "AA:BB:CC:DD:EE:FF:00", "00:00:00:00:00:00", "01:00:5e:00:00:01", "not-a-mac"]) {
      assert.throws(() => parseMacAddress(bad), /invalid MAC/, bad);
      assert.equal(validateMacAddress(bad), false, bad);
    }
  });

  it("REAL localhost UDP: server receives the byte-exact magic packet", async () => {
    const server = dgram.createSocket("udp4");
    await new Promise<void>((res) => server.bind(0, "127.0.0.1", res));
    const port = (server.address() as { port: number }).port;
    try {
      const received = new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WOL UDP timeout waiting for packet")), 5000);
        server.once("message", (msg) => { clearTimeout(timer); resolve(Buffer.from(msg)); });
      });
      const sender = new WakeOnLanSender({ port });
      const result = await sender.send("AA:BB:CC:DD:EE:FF", { broadcast: "127.0.0.1", innerIp: "127.0.0.1" });
      assert.equal(result.bytesSent, 102);
      assert.equal(result.dryRun, false);
      const packet = await received;
      assert.equal(packet.length, 102);
      assert.deepEqual(packet, buildMagicPacket("AA:BB:CC:DD:EE:FF"));
      assert.deepEqual([...packet.slice(0, 6)], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    } finally {
      server.close();
    }
  });

  it("functional sendMagicPacket also delivers over real UDP", async () => {
    const server = dgram.createSocket("udp4");
    await new Promise<void>((res) => server.bind(0, "127.0.0.1", res));
    const port = (server.address() as { port: number }).port;
    try {
      const received = new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), 5000);
        server.once("message", (msg) => { clearTimeout(timer); resolve(Buffer.from(msg)); });
      });
      await sendMagicPacket({ mac: "00:11:22:33:44:55", innerIp: "127.0.0.1" }, { port, broadcast: "127.0.0.1" });
      const packet = await received;
      assert.equal(packet.length, 102);
      assert.deepEqual([...packet.slice(6, 12)], [0x00, 0x11, 0x22, 0x33, 0x44, 0x55]);
    } finally {
      server.close();
    }
  });

  it("dry-run builds the packet without sending; bad MAC throws before socket use", async () => {
    const sender = new WakeOnLanSender({ dryRun: true });
    const r = await sender.send("AA:BB:CC:DD:EE:FF");
    assert.equal(r.dryRun, true);
    assert.equal(r.bytesSent, 0);
    assert.equal(r.packet.length, 102);
    await assert.rejects(() => sender.send("bogus"), /invalid MAC/);
  });
});

// ===========================================================================
// PowerActionController
// ===========================================================================

describe("PowerActionController", () => {
  it("dry-run by default: commands built, executor untouched", async () => {
    let executed = 0;
    const pc = new PowerActionController({
      platform: "linux",
      executor: async () => { executed++; },
    });
    const r = await pc.execute("REBOOT");
    assert.equal(r.status, "dry-run");
    assert.equal(r.command?.file, "systemctl");
    assert.deepEqual(r.command?.args, ["reboot"]);
    assert.equal(executed, 0);
  });

  it("live destructive actions require confirmation; confirmed ones execute via executor", async () => {
    const seen: string[] = [];
    const pc = new PowerActionController({
      platform: "linux",
      dryRun: false,
      executor: async (a, c) => { seen.push(`${a}:${c.file} ${c.args.join(" ")}`); },
    });
    const refused = await pc.execute("SHUTDOWN");
    assert.equal(refused.status, "failed");
    assert.equal(refused.error, "confirmation_required");
    assert.deepEqual(seen, []);

    const ok = await pc.execute("SHUTDOWN", { confirmed: true });
    assert.equal(ok.status, "executed");
    assert.deepEqual(seen, ["SHUTDOWN:systemctl poweroff"]);

    const lock = await pc.lock();
    assert.equal(lock.status, "executed");
    assert.ok((seen as string[]).some((s) => s.startsWith("LOCK:")));
  });

  it("buildPowerCommand maps every action portably (argv, lowercase accepted)", () => {
    assert.deepEqual(buildPowerCommand("reboot", "linux"), { file: "systemctl", args: ["reboot"] });
    assert.deepEqual(buildPowerCommand("LOCK", "linux"), { file: "loginctl", args: ["lock-session"] });
    assert.deepEqual(buildPowerCommand("SLEEP", "linux"), { file: "systemctl", args: ["suspend"] });
    assert.deepEqual(buildPowerCommand("AUTO_UNLOCK", "linux"), { file: "loginctl", args: ["unlock-session"] });
    assert.deepEqual(buildPowerCommand("SHUTDOWN", "win32"), { file: "shutdown", args: ["/s", "/t", "0"] });
    assert.throws(() => buildPowerCommand("EXPLODE" as never, "linux"), /unknown power action/);
  });

  it("CAD_SAS is honestly unavailable without opt-in / on macOS, sent with opt-in executor", async () => {
    const plain = new PowerActionController({ platform: "linux", dryRun: false, executor: async () => undefined });
    assert.equal(await plain.requestSas(), "unavailable");
    const r = await plain.execute("CAD_SAS");
    assert.equal(r.status, "unavailable");

    const mac = new PowerActionController({ platform: "darwin", dryRun: false, allowSasChord: true, executor: async () => undefined });
    assert.equal(await mac.requestSas(), "unavailable");

    const sent: string[] = [];
    const linux = new PowerActionController({
      platform: "linux", dryRun: false, allowSasChord: true,
      executor: async (a) => { sent.push(a); },
    });
    assert.equal(await linux.requestSas(), "sent");
    assert.deepEqual(sent, ["CAD_SAS"]);
  });

  it("executor failures surface as failed results (never fake success)", async () => {
    const pc = new PowerActionController({
      platform: "linux", dryRun: false,
      executor: async () => { throw new Error("polkit denied"); },
    });
    const r = await pc.execute("LOCK");
    assert.equal(r.status, "failed");
    assert.match(r.error ?? "", /polkit denied/);
    assert.equal(pc.history.length, 1);
    assert.equal(pc.lastResult?.action, "LOCK");
  });
});
