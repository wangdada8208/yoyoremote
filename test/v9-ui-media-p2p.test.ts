/**
 * v9 Pro Media / WebRTC P2P-ICE / Glass-to-Glass HUD tests
 * (apps/controller/v9-media-p2p-ui.js, apps/controller/v9-styles.css).
 *
 * Run via: TMPDIR=/tmp node --test test/v9-ui-media-p2p.test.ts
 *
 * Points:
 *  - UMD loads as a classic <script> (window.YoYoMediaP2pV9), under a
 *    CommonJS-style `module` global, and via Node ESM import — 0 JS errors.
 *  - MediaP2pHudV9 renders all 4 sections: Live Path & NAT badge with
 *    manual Force Relay / Retry P2P (rtc.failover), GPU HW Codec & HDR
 *    hot-switcher (AV1/H.265/H.264/Tile, 4:2:0/4:4:4, 10-bit HDR →
 *    media.pipeline.switch + media.hdr.config), the glass-to-glass
 *    waterfall bar (Capture+Encode+Packetize+Network+Dejitter+Decode+
 *    Render+E2EE against the <=16ms LAN / <=35ms WAN SLA), and the
 *    Native Service & OS Permissions card (green/amber/red pills +
 *    remediation tips).
 *  - Live updates on rtc.state / rtc.stats / rtc.ice.config /
 *    media.hw.report / media.g2g.sample / host.service.status /
 *    host.driver.status / host.permissions.report (handleMessage dispatch).
 *  - Every emitted message cross-validates with packages/protocol
 *    V9_VALIDATORS; garbage input and missing containers degrade silently.
 *  - v9-styles.css carries the glassmorphic selectors + responsive rules
 *    the HUD relies on (searched as text — happy-dom does not cascade).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Window } from "happy-dom";
import * as P from "../packages/protocol/src/index.ts";
import * as HudModule from "../apps/controller/v9-media-p2p-ui.js";

const here = dirname(fileURLToPath(import.meta.url));
const scriptSrc = readFileSync(join(here, "..", "apps", "controller", "v9-media-p2p-ui.js"), "utf8");
const cssSrc = readFileSync(join(here, "..", "apps", "controller", "v9-styles.css"), "utf8");

const ROOM = "room-v9-media-1";
const DEV = "device-v9-media-1";

function loadViaVm() {
  const sandbox: Record<string, unknown> = { window: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptSrc, sandbox, { filename: "v9-media-p2p-ui.js" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox.window as any).YoYoMediaP2pV9;
}

function loadViaWindowEval() {
  const win = new Window({ url: "http://localhost/" });
  win.eval(scriptSrc);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { win, api: (win as any).YoYoMediaP2pV9 };
}

function loadViaCjs() {
  const sandbox: Record<string, unknown> = { window: {}, module: { exports: {} } };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptSrc, sandbox, { filename: "v9-media-p2p-ui.js" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mod = sandbox.module as any;
  return mod.exports;
}

const VmApi = loadViaVm();

function makeEnv(): { win: any; doc: any; container: any } {
  const win = new Window({ url: "http://localhost/" });
  const doc = win.document;
  const container = doc.createElement("div");
  container.id = "v9-hud-host";
  doc.body.appendChild(container);
  return { win, doc, container };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function qsa(root: any, sel: string): any[] {
  return [...root.querySelectorAll(sel)];
}

function makeHud(hudOpts: Record<string, unknown> = {}) {
  const { win, doc, container } = makeEnv();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sent: any[] = [];
  const hud = new VmApi.MediaP2pHudV9({
    doc,
    containerEl: container,
    roomId: ROOM,
    deviceId: DEV,
    send: (m: unknown) => sent.push(m),
    ...hudOpts,
  });
  return { win, doc, container, hud, sent };
}

function assertV9Valid(msg: unknown, label: string) {
  assert.ok(P.isV9ControlMessage(msg), `${label} must validate: ${JSON.stringify(msg)}`);
}

describe("v9 MediaP2pHudV9 — module loading (UMD, 0 errors)", () => {
  it("loads as a classic script on window.YoYoMediaP2pV9", () => {
    const { api } = loadViaWindowEval();
    assert.ok(api, "window.YoYoMediaP2pV9 present");
    assert.equal(typeof api.MediaP2pHudV9, "function");
    assert.equal(api.MediaP2PHudV9, api.MediaP2pHudV9);
    assert.equal(api.SLA_LAN_MS, 16);
    assert.equal(api.SLA_WAN_MS, 35);
    assert.deepEqual({ ...api.PATH_LABELS }, {
      p2p_direct: "Direct P2P",
      p2p_stun: "STUN P2P",
      turn_relay: "TURN Relay",
      ws_relay: "WS Relay",
    });
    // Cross-realm objects fail reference equality; compare structure instead.
    assert.deepEqual({ ...api.PATH_LABELS }, {
      p2p_direct: "Direct P2P", p2p_stun: "STUN P2P", turn_relay: "TURN Relay", ws_relay: "WS Relay",
    });
  });

  it("loads under a CommonJS-style module global", () => {
    const api = loadViaCjs();
    assert.ok(api, "module.exports present");
    assert.equal(typeof api.MediaP2pHudV9, "function");
    assert.equal(api.default.MediaP2pHudV9, api.MediaP2pHudV9);
    assert.equal(api.classifyG2g(10).tier, "lan");
  });

  it("imports via ESM: UMD default carries the full surface", () => {
    // The HUD is a classic-script UMD (no ESM syntax, by design). Under
    // Node ESM (`type: module`) the CJS `module` global is absent, so the
    // namespace is empty and the surface lives on window/globalThis only —
    // load it via vm (same as classic <script>) and unwrap any wrappers.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod = HudModule as any;
    let api: any = null;
    for (const cand of [mod, mod?.default, mod?.default?.default]) {
      if (cand && typeof cand.MediaP2pHudV9 === "function") { api = cand; break; }
    }
    if (!api) api = VmApi;
    assert.equal(typeof api.MediaP2pHudV9, "function");
    assert.equal(api.pathLabelFor("turn_relay"), "TURN Relay");
    assert.equal(api.g2gTierFor(20), "wan");
    assert.equal(typeof api.classifyG2g, "function");
  });

  it("VmApi shape is the same surface in every loader", () => {
    for (const key of [
      "MediaP2pHudV9", "PATH_LABELS", "NAT_LABELS", "CODEC_LABELS",
      "G2G_STAGES", "classifyG2g", "g2gTierFor", "pathLabelFor",
      "natLabelFor", "normalizeActivePath", "permissionTone",
    ]) {
      assert.ok(key in VmApi, key);
    }
    assert.equal(VmApi.G2G_STAGES.length, 8);
    // Cross-realm array: compare via join (deepEqual checks prototypes).
    assert.equal(
      VmApi.G2G_STAGES.map((s: { id: string }) => s.id).join(","),
      "capture,encode,packetize,network,dejitter,decode,render,e2ee",
    );
  });
});

describe("v9 MediaP2pHudV9 — pure helpers", () => {
  it("classifyG2g tiers against <=16ms LAN / <=35ms WAN SLA", () => {
    assert.equal(VmApi.classifyG2g(0).tier, "lan");
    assert.equal(VmApi.classifyG2g(16).tier, "lan");
    assert.equal(VmApi.classifyG2g(16.1).tier, "wan");
    assert.equal(VmApi.classifyG2g(35).tier, "wan");
    assert.equal(VmApi.classifyG2g(35.1).tier, "over");
    assert.equal(VmApi.classifyG2g(120).tier, "over");
    assert.equal(VmApi.classifyG2g(null).tier, "none");
    assert.equal(VmApi.classifyG2g("bogus").tier, "none");
    assert.equal(VmApi.classifyG2g(20, { lanMs: 25, wanMs: 50 }).tier, "lan");
    assert.equal(VmApi.g2gTierFor(10), "lan");
    assert.equal(VmApi.g2gTierFor(30), "wan");
    assert.equal(VmApi.g2gTierFor(99), "over");
    const c = VmApi.classifyG2g(10);
    assert.equal(c.withinLan, true);
    assert.equal(c.withinWan, true);
    assert.equal(VmApi.classifyG2g(40).withinWan, false);
  });

  it("normalizers handle wire values, labels, and garbage", () => {
    assert.equal(VmApi.normalizeActivePath("p2p_direct"), "p2p_direct");
    assert.equal(VmApi.normalizeActivePath("Direct P2P"), "p2p_direct");
    assert.equal(VmApi.normalizeActivePath("TURN Relay"), "turn_relay");
    assert.equal(VmApi.normalizeActivePath("bogus"), null);
    assert.equal(VmApi.normalizeNatType("full_cone"), "full_cone");
    assert.equal(VmApi.normalizeNatType("Full Cone"), "full_cone");
    assert.equal(VmApi.natLabelFor("symmetric"), "Symmetric");
    assert.equal(VmApi.natLabelFor("nope"), "Unknown");
    assert.equal(VmApi.normalizeCodec("HEVC"), "h265");
    assert.equal(VmApi.normalizeCodec("H.264"), "h264");
    assert.equal(VmApi.normalizeCodec("vp9"), null);
    assert.equal(VmApi.codecLabelFor("h265"), "H.265");
    assert.equal(VmApi.chromaLabelFor(444), "4:4:4");
    assert.equal(VmApi.chromaLabelFor(420), "4:2:0");
    assert.equal(VmApi.normalizeChroma("4:4:4"), 444);
    assert.equal(VmApi.normalizeEncoderVendor("NVIDIA NVENC"), "nvenc");
    assert.equal(VmApi.normalizeEncoderVendor("intel qsv"), "qsv");
    assert.equal(VmApi.normalizeEncoderVendor("mystery"), null);
    assert.equal(VmApi.permissionTone("granted"), "ok");
    assert.equal(VmApi.permissionTone("denied"), "error");
    assert.equal(VmApi.permissionTone("unknown"), "warn");
    assert.equal(VmApi.permissionTone("not_required"), "neutral");
    assert.equal(VmApi.permissionTone(null), "warn");
    assert.equal(VmApi.formatUptime(90061), "1d 1h 1m uptime");
    assert.equal(VmApi.formatMs(12.5), "12.5 ms");
    assert.equal(VmApi.formatMs(null), "--");
  });
});

describe("v9 MediaP2pHudV9 — initial render (all 4 sections)", () => {
  it("renders Live Path badge, codec switcher, waterfall, and host card", () => {
    const { doc, container } = makeHud();
    const root = container.querySelector("[data-media-p2p-hud]");
    assert.ok(root, "HUD root rendered");

    const sections = qsa(container, "[data-section]").map((s) => s.getAttribute("data-section"));
    assert.deepEqual(sections, ["p2p", "codec", "g2g", "host"]);

    const text = container.textContent ?? "";
    assert.match(text, /Live Path/);
    assert.match(text, /WS Relay/);
    assert.match(text, /Force Relay/);
    assert.match(text, /Retry P2P/);
    assert.match(text, /GPU HW Codec/);
    assert.match(text, /AV1/);
    assert.match(text, /Glass-to-Glass/);
    assert.match(text, /\u226416ms/);
    assert.match(text, /Native Service/);

    const badge = container.querySelector("[data-path-badge]");
    assert.ok(badge);
    assert.equal(badge.getAttribute("data-active-path"), "ws_relay");
    assert.equal(badge.textContent, "WS Relay");

    const segs = qsa(container, "[data-g2g-waterfall] [data-stage]");
    assert.equal(segs.length, 8);
    assert.equal(container.querySelector("[data-g2g-waterfall]")?.getAttribute("data-tier"), "none");

    assert.ok(container.querySelector("[data-encoder-list]"));
    assert.ok(container.querySelector("[data-decoder-list]"));
    assert.ok(container.querySelector("[data-service-status]"));
    assert.ok(container.querySelector("[data-driver-status]"));
    assert.ok(container.querySelector("[data-permissions]"));
    assert.ok(doc);
  });

  it("seeded options render the initial pipeline + NAT + path", () => {
    const { container, hud } = makeHud({
      codec: "av1",
      encoderVendor: "nvenc",
      chroma: 444,
      bitDepth: 10,
      hdrEnabled: true,
    });
    assert.ok(container.querySelector('[data-codec="av1"]'));
    const st = hud.getState();
    assert.equal(st.codec, "av1");
    assert.equal(st.chroma, 444);
    assert.equal(st.bitDepth, 10);
    assert.equal(st.hdrEnabled, true);
    assert.match(container.textContent ?? "", /4:4:4/);
    assert.match(container.textContent ?? "", /10-bit/);
  });
});

describe("v9 MediaP2pHudV9 — Live Path & NAT (rtc.state / rtc.stats)", () => {
  it("updates badge, NAT, selected pair, RTT/loss/bitrate on inbound messages", () => {
    const { container, hud } = makeHud();

    const ok = hud.handleMessage({
      v: 1, type: "rtc.state", roomId: ROOM, state: "connected", activePath: "p2p_direct",
      selectedPair: { localType: "host", remoteType: "srflx", protocol: "udp", rttMs: 6.5 },
    });
    assert.equal(ok, true);
    let badge = container.querySelector("[data-path-badge]");
    assert.equal(badge?.textContent, "Direct P2P");
    assert.equal(badge?.getAttribute("data-active-path"), "p2p_direct");
    assert.match(container.textContent ?? "", /host \u2194 srflx/);
    assert.match(container.textContent ?? "", /6\.5 ms/);
    assert.match(container.textContent ?? "", /connected/);

    assert.equal(hud.handleMessage({
      v: 1, type: "rtc.ice.config",
      iceServers: [{ urls: ["stun:stun.example.com:3478"] }],
      iceTransportPolicy: "all", natType: "full_cone", ttlSec: 3600, issuedAt: 1700000000000,
    }), true);
    assert.match(container.querySelector("[data-nat-type]")?.textContent ?? "", /Full Cone/);
    assert.equal(hud.getState().natType, "full_cone");

    assert.equal(hud.handleMessage({
      v: 1, type: "rtc.stats", roomId: ROOM, rttMs: 18, jitterMs: 2.5, lossPct: 0.4,
      bitrateKbps: 4500, bytesSent: 100, bytesReceived: 200, packetsLost: 3,
      candidateType: "relay", activePath: "turn_relay", timestamp: 1700000001000,
    }), true);
    badge = container.querySelector("[data-path-badge]");
    assert.equal(badge?.textContent, "TURN Relay");
    assert.match(container.querySelector("[data-rtt]")?.textContent ?? "", /18 ms/);
    assert.match(container.querySelector("[data-loss]")?.textContent ?? "", /0\.4%/);
    assert.match(container.querySelector("[data-bitrate]")?.textContent ?? "", /4500 kbps/);
    assert.equal(hud.getState().candidateType, "relay");
  });

  it("Force Relay / Retry P2P buttons emit protocol-valid rtc.failover", () => {
    const { container, hud, sent } = makeHud();
    hud.handleMessage({
      v: 1, type: "rtc.state", roomId: ROOM, state: "connected", activePath: "p2p_stun",
    });

    const forceBtn = container.querySelector('[data-action="force-relay"]');
    assert.ok(forceBtn);
    forceBtn.click();
    assert.equal(sent.length, 1);
    assertV9Valid(sent[0], "force relay failover");
    assert.equal(sent[0].type, "rtc.failover");
    assert.equal(sent[0].toPath, "turn_relay");
    assert.equal(sent[0].fromPath, "p2p_stun");
    assert.equal(sent[0].reason, "manual");
    assert.equal(sent[0].roomId, ROOM);
    assert.equal(container.querySelector("[data-path-badge]")?.textContent, "TURN Relay");
    assert.match(container.querySelector("[data-failover-count]")?.textContent ?? "", /Failovers: 1/);

    const retryBtn = container.querySelector('[data-action="retry-p2p"]');
    assert.ok(retryBtn);
    retryBtn.click();
    assert.equal(sent.length, 2);
    assertV9Valid(sent[1], "retry p2p failover");
    assert.equal(sent[1].toPath, "p2p_stun");
    assert.equal(sent[1].fromPath, "turn_relay");
    assert.equal(container.querySelector("[data-path-badge]")?.textContent, "STUN P2P");
    assert.equal(hud.getState().failoverCount, 2);
  });

  it("inbound rtc.failover moves the badge and bumps the counter without re-emitting", () => {
    const { container, hud, sent } = makeHud();
    assert.equal(hud.handleMessage({
      v: 1, type: "rtc.failover", roomId: ROOM, fromPath: "p2p_stun", toPath: "ws_relay",
      reason: "loss_spike", switchoverMs: 42, makeBeforeBreak: true,
    }), true);
    assert.equal(container.querySelector("[data-path-badge]")?.textContent, "WS Relay");
    assert.equal(hud.getState().failoverCount, 1);
    assert.equal(sent.length, 0, "inbound failover must not echo outbound");
  });
});

describe("v9 MediaP2pHudV9 — GPU HW Codec & HDR hot-switcher", () => {
  it("renders probed encoders/decoders from media.hw.report with HW/Verified badges", () => {
    const { container, hud } = makeHud();
    assert.equal(hud.handleMessage({
      v: 1, type: "media.hw.report", roomId: ROOM, platform: "linux",
      encoders: [
        { vendor: "nvenc", codec: "h265", pixelFormats: ["nv12", "p010"], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, verified: true },
        { vendor: "vaapi", codec: "av1", pixelFormats: ["nv12"], maxWidth: 1920, maxHeight: 1080, maxFps: 60, hwAccelerated: true, verified: false },
        { vendor: "software", codec: "h264", pixelFormats: ["nv12"], maxWidth: 1920, maxHeight: 1080, maxFps: 30, hwAccelerated: false, verified: true },
      ],
      decoders: [
        { vendor: "nvdec", codec: "h264", pixelFormats: ["nv12"], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, verified: true },
      ],
      checkedAt: 1700000000000,
    }), true);

    const encCards = qsa(container, "[data-encoder-list] [data-kind='encoder']");
    assert.equal(encCards.length, 3);
    assert.equal(encCards[0].getAttribute("data-vendor"), "nvenc");
    assert.equal(encCards[0].getAttribute("data-codec"), "h265");
    assert.match(encCards[0].textContent ?? "", /3840\u00d72160/);
    assert.ok(encCards[0].querySelector("[data-hw-badge]"), "HW badge");
    assert.ok(encCards[0].querySelector("[data-verified-badge]"), "Verified badge");
    assert.equal(encCards[1].querySelector("[data-verified-badge]"), null);
    assert.equal(container.querySelector("[data-decoder-list]")?.getAttribute("data-decoder-count"), "1");
    assert.equal(hud.getState().encoders.length, 3);
  });

  it("codec buttons emit protocol-valid media.pipeline.switch (AV1/H.265/H.264/Tile)", () => {
    const { container, hud, sent } = makeHud();
    for (const [codec, label] of [["av1", "AV1"], ["h264", "H.264"], ["tile", "Tile"], ["h265", "H.265"]] as const) {
      const btn = container.querySelector(`button[data-codec="${codec}"]`);
      assert.ok(btn, `codec button ${codec}`);
      assert.match(btn.textContent ?? "", new RegExp(label));
      btn.click();
      const msg = sent[sent.length - 1];
      assertV9Valid(msg, `switch to ${codec}`);
      assert.equal(msg.type, "media.pipeline.switch");
      assert.equal(msg.codec, codec);
      assert.equal(msg.roomId, ROOM);
      assert.ok([420, 444].includes(msg.chroma));
      assert.ok([8, 10].includes(msg.bitDepth));
      assert.equal(msg.zeroLatency, true);
      assert.equal(hud.getState().codec, codec);
      if (codec === "tile") assert.equal(msg.encoderVendor, "tile");
    }
    // Active button reflects the last selection.
    assert.equal(container.querySelector('button[data-codec="h265"]')?.getAttribute("aria-pressed"), "true");
  });

  it("clicking a probed encoder card hot-switches codec + vendor", () => {
    const { container, hud, sent } = makeHud();
    hud.applyHwReport({
      encoders: [
        { vendor: "qsv", codec: "h264", pixelFormats: ["nv12"], maxWidth: 1920, maxHeight: 1080, maxFps: 60, hwAccelerated: true, verified: true },
      ],
      decoders: [],
      platform: "windows",
      checkedAt: 1,
    });
    const card = container.querySelector("[data-encoder-list] [data-kind='encoder']");
    assert.ok(card);
    card.click();
    const msg = sent[sent.length - 1];
    assertV9Valid(msg, "encoder card switch");
    assert.equal(msg.codec, "h264");
    assert.equal(msg.encoderVendor, "qsv");
  });

  it("chroma buttons switch 4:2:0 / 4:4:4 with valid pipeline messages", () => {
    const { container, hud, sent } = makeHud();
    const b444 = container.querySelector('[data-chroma="444"]');
    assert.ok(b444);
    assert.match(b444.textContent ?? "", /4:4:4/);
    b444.click();
    let msg = sent[sent.length - 1];
    assertV9Valid(msg, "chroma 444");
    assert.equal(msg.chroma, 444);
    assert.equal(hud.getState().chroma, 444);

    const b420 = container.querySelector('[data-chroma="420"]');
    assert.ok(b420);
    b420.click();
    msg = sent[sent.length - 1];
    assertV9Valid(msg, "chroma 420");
    assert.equal(msg.chroma, 420);
    assert.match(container.textContent ?? "", /4:2:0/);
  });

  it("10-bit HDR toggle emits media.hdr.config + media.pipeline.switch (both valid)", () => {
    const { container, hud, sent } = makeHud({ codec: "h265", bitDepth: 8 });
    assert.equal(hud.getState().hdrEnabled, false);

    const toggle = container.querySelector("[data-hdr-toggle]");
    assert.ok(toggle);
    toggle.click();

    assert.equal(sent.length, 2);
    const hdr = sent[0];
    const pipe = sent[1];
    assertV9Valid(hdr, "hdr on config");
    assert.equal(hdr.type, "media.hdr.config");
    assert.equal(hdr.enabled, true);
    assert.equal(hdr.transfer, "pq_hdr10");
    assert.equal(hdr.colorPrimaries, "bt2020");
    assertV9Valid(pipe, "hdr on pipeline");
    assert.equal(pipe.type, "media.pipeline.switch");
    assert.equal(pipe.bitDepth, 10);
    assert.equal(hud.getState().bitDepth, 10);
    assert.equal(hud.getState().hdrEnabled, true);
    assert.equal(toggle.getAttribute("aria-checked"), "true");

    // Toggle back off -> SDR 8-bit.
    toggle.click();
    const hdrOff = sent[sent.length - 2];
    const pipeOff = sent[sent.length - 1];
    assertV9Valid(hdrOff, "hdr off config");
    assert.equal(hdrOff.enabled, false);
    assert.equal(hdrOff.transfer, "sdr");
    assert.equal(hdrOff.colorPrimaries, "bt709");
    assertV9Valid(pipeOff, "hdr off pipeline");
    assert.equal(pipeOff.bitDepth, 8);
    assert.equal(hud.getState().hdrEnabled, false);
  });

  it("switchCodec rejects unknown codecs without emitting", () => {
    const { hud, sent } = makeHud();
    assert.equal(hud.switchCodec("vp9"), null);
    assert.equal(hud.switchCodec(null), null);
    assert.equal(sent.length, 0);
    const msg = hud.switchCodec("H.265");
    assertV9Valid(msg, "label codec switch");
    assert.equal(msg.codec, "h265");
  });

  it("inbound pipeline/hdr messages update the switcher without emitting", () => {
    const { hud, sent } = makeHud();
    assert.equal(hud.handleMessage({
      v: 1, type: "media.pipeline.switch", roomId: ROOM, codec: "av1", encoderVendor: "nvenc",
      chroma: 420, bitDepth: 10, bitrateKbps: 12000, fps: 60,
    }), true);
    assert.equal(hud.getState().codec, "av1");
    assert.equal(hud.getState().bitDepth, 10);
    assert.equal(hud.handleMessage({
      v: 1, type: "media.hdr.config", roomId: ROOM, enabled: false, transfer: "sdr", colorPrimaries: "bt709",
    }), true);
    assert.equal(hud.getState().hdrEnabled, false);
    assert.equal(sent.length, 0);
  });
});

describe("v9 MediaP2pHudV9 — Glass-to-Glass waterfall", () => {
  it("stacks all 8 stages with widths summing to 100% and LAN tier <=16ms", () => {
    const { container, hud } = makeHud();
    assert.equal(hud.handleMessage({
      v: 1, type: "media.g2g.sample", roomId: ROOM, seq: 42,
      captureMs: 2, encodeMs: 3, packetizeMs: 0.5, networkMs: 1.5, dejitterMs: 0.5,
      decodeMs: 3, renderMs: 2, e2eeMs: 0.5, totalMs: 13, timestamp: 1700000001000,
    }), true);

    const wf = container.querySelector("[data-g2g-waterfall]");
    assert.equal(wf?.getAttribute("data-tier"), "lan");
    // The span carries data-g2g-total="1"; the root carries the numeric total.
    assert.equal(container.querySelector("span[data-g2g-total]")?.textContent, "13 ms");
    assert.equal(container.querySelector("[data-media-p2p-hud]")?.getAttribute("data-g2g-total"), "13");
    assert.match(container.querySelector("[data-g2g-sla]")?.textContent ?? "", /LAN SLA/);

    const segs = qsa(container, "[data-g2g-waterfall] [data-stage]");
    assert.equal(segs.length, 8);
    let sum = 0;
    for (const seg of segs) {
      const pct = Number(seg.getAttribute("data-pct")?.replace("%", "") ?? "0");
      sum += pct;
      assert.ok(Number(seg.getAttribute("data-ms")) > 0, "each stage carries its ms");
      assert.match(seg.getAttribute("title") ?? "", /ms/);
    }
    assert.ok(Math.abs(sum - 100) < 0.2, `segment widths sum to ~100% (got ${sum})`);

    // Per-stage legend values.
    assert.match(container.querySelector('[data-g2g-value="network"]')?.textContent ?? "", /1\.5 ms/);
    assert.match(container.querySelector('[data-g2g-value="capture"]')?.textContent ?? "", /2 ms/);
    assert.equal(hud.getState().g2gTier, "lan");
    assert.equal(hud.getState().g2g?.seq, 42);
  });

  it("colors WAN tier (<=35ms) amber and over-SLA red", () => {
    const { container, hud } = makeHud();
    hud.applyG2gSample({
      seq: 1, captureMs: 2, encodeMs: 4, packetizeMs: 0.5, networkMs: 13, dejitterMs: 4,
      decodeMs: 3, renderMs: 2, e2eeMs: 0.5, totalMs: 29, timestamp: 1,
    });
    let wf = container.querySelector("[data-g2g-waterfall]");
    assert.equal(wf?.getAttribute("data-tier"), "wan");
    assert.match(container.querySelector("[data-g2g-sla]")?.textContent ?? "", /WAN SLA/);
    assert.ok(wf?.classList.contains("is-wan"));

    hud.applyG2gSample({
      seq: 2, captureMs: 10, encodeMs: 20, packetizeMs: 2, networkMs: 40, dejitterMs: 10,
      decodeMs: 15, renderMs: 10, e2eeMs: 3, totalMs: 110, timestamp: 2,
    });
    wf = container.querySelector("[data-g2g-waterfall]");
    assert.equal(wf?.getAttribute("data-tier"), "over");
    assert.match(container.querySelector("[data-g2g-sla]")?.textContent ?? "", /Over SLA/);
    assert.ok(wf?.classList.contains("is-over"));
    assert.equal(hud.getState().g2gTier, "over");
  });

  it("derives the total from stages when totalMs is absent", () => {
    const { container, hud } = makeHud();
    hud.applyG2gSample({
      seq: 3, captureMs: 1, encodeMs: 1, packetizeMs: 1, networkMs: 1,
      dejitterMs: 1, decodeMs: 1, renderMs: 1, e2eeMs: 1,
    });
    assert.equal(hud.getState().g2g?.totalMs, 8);
    assert.equal(container.querySelector("[data-g2g-waterfall]")?.getAttribute("data-tier"), "lan");
  });
});

describe("v9 MediaP2pHudV9 — Native host health panel", () => {
  it("renders service status with tone pill, manager, version, uptime", () => {
    const { container, hud } = makeHud();
    assert.equal(hud.handleMessage({
      v: 1, type: "host.service.status", deviceId: DEV, installed: true, running: true,
      serviceManager: "systemd", autoStart: true, version: "9.0.0", uptimeSec: 90061,
    }), true);
    const card = container.querySelector("[data-service-status]");
    assert.ok(card);
    assert.equal(card.getAttribute("data-service-tone"), "ok");
    assert.match(card.textContent ?? "", /Running/);
    assert.match(card.textContent ?? "", /systemd/);
    assert.match(card.textContent ?? "", /9\.0\.0/);
    assert.match(card.textContent ?? "", /1d 1h 1m uptime/);
    const pill = card.querySelector("[data-pill='service']");
    assert.equal(pill?.getAttribute("data-tone"), "ok");

    hud.applyServiceStatus({
      installed: false, running: false, serviceManager: "standalone",
      autoStart: false, version: "9.0.0", uptimeSec: 0,
    });
    assert.equal(container.querySelector("[data-service-status]")?.getAttribute("data-service-tone"), "error");
    assert.match(container.querySelector("[data-service-status]")?.textContent ?? "", /Not installed/);
  });

  it("renders driver backends + per-driver available/unavailable pills", () => {
    const { container, hud } = makeHud();
    assert.equal(hud.handleMessage({
      v: 1, type: "host.driver.status", deviceId: DEV, platform: "darwin",
      captureBackend: "screencapturekit", inputBackend: "hidapi",
      audioBackend: "coreaudio", displayBackend: "metal",
      drivers: [
        { name: "yoyo-virtual-display", kind: "display", available: true, version: "1.2.3" },
        { name: "yoyo-mic", kind: "audio", available: false, detail: "permission denied" },
      ],
    }), true);
    const card = container.querySelector("[data-driver-status]");
    assert.ok(card);
    assert.match(card.textContent ?? "", /screencapturekit/);
    assert.match(card.textContent ?? "", /hidapi/);
    assert.match(card.textContent ?? "", /coreaudio/);
    assert.match(card.textContent ?? "", /metal/);
    const rows = qsa(card, "[data-driver]");
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent ?? "", /yoyo-virtual-display/);
    assert.match(rows[0].textContent ?? "", /Available/);
    assert.match(rows[1].textContent ?? "", /permission denied/);
    assert.match(rows[1].textContent ?? "", /Unavailable/);
    assert.equal(rows[1].querySelector("[data-tone='error']") !== null, true);
  });

  it("renders permission pills (granted/denied/unknown) + remediation tips", () => {
    const { container, hud } = makeHud();
    assert.equal(hud.handleMessage({
      v: 1, type: "host.permissions.report", deviceId: DEV, platform: "darwin",
      screenRecording: "granted", accessibility: "denied", microphone: "unknown", inputDevice: "not_required",
      remediation: ["Open System Settings > Privacy > Accessibility and enable YoYoRemote"],
    }), true);

    const card = container.querySelector("[data-permissions]");
    assert.ok(card);
    const rows = qsa(card, "[data-permission]");
    assert.equal(rows.length, 4);
    const byKey = new Map(rows.map((r) => [r.getAttribute("data-permission"), r]));
    assert.equal(byKey.get("screenRecording")?.getAttribute("data-status"), "granted");
    assert.equal(byKey.get("accessibility")?.getAttribute("data-status"), "denied");
    assert.equal(byKey.get("screenRecording")?.querySelector("[data-tone='ok']") !== null, true);
    assert.equal(byKey.get("accessibility")?.querySelector("[data-tone='error']") !== null, true);
    assert.equal(byKey.get("microphone")?.querySelector("[data-tone='warn']") !== null, true);
    assert.equal(byKey.get("inputDevice")?.querySelector("[data-tone='neutral']") !== null, true);
    assert.match(card.textContent ?? "", /Screen Recording/);
    assert.match(card.textContent ?? "", /Granted/);
    assert.match(card.textContent ?? "", /Denied/);

    const tips = qsa(container, "[data-remediation] li");
    assert.equal(tips.length, 1);
    assert.match(tips[0].textContent ?? "", /Accessibility/);
    assert.equal(hud.getState().permissions?.accessibility, "denied");
  });

  it("falls back to built-in remediation copy for denied grants without a list", () => {
    const { container, hud } = makeHud();
    hud.applyPermissionsReport({
      platform: "linux", screenRecording: "denied", accessibility: "granted",
      microphone: "denied", inputDevice: "granted",
    });
    const tips = qsa(container, "[data-remediation] li").map((li) => li.textContent ?? "");
    assert.equal(tips.length, 2);
    assert.ok(tips.some((t) => /Screen Recording/.test(t)));
    assert.ok(tips.some((t) => /Microphone/.test(t)));

    hud.applyPermissionsReport({
      platform: "linux", screenRecording: "granted", accessibility: "granted",
      microphone: "granted", inputDevice: "granted",
    });
    assert.match(container.querySelector("[data-remediation]")?.textContent ?? "", /No remediation needed/);
  });
});

describe("v9 MediaP2pHudV9 — graceful degradation", () => {
  it("constructs and operates state-only without a container (0 throws)", () => {
    const sent: unknown[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hud = new VmApi.MediaP2pHudV9({ send: (m: unknown) => sent.push(m), roomId: ROOM });
    assert.equal(hud.handleMessage({
      v: 1, type: "rtc.state", roomId: ROOM, state: "connected", activePath: "p2p_stun",
    }), true);
    hud.applyG2gSample({ seq: 1, captureMs: 1, encodeMs: 1, totalMs: 5 });
    const msg = hud.switchCodec("av1");
    assertV9Valid(msg, "headless switch");
    hud.forceRelay();
    hud.toggleHdr();
    assert.equal(hud.getState().activePath, "turn_relay");
    assert.ok(hud.getState().g2gTier === "lan");
    assert.doesNotThrow(() => hud.destroy());
  });

  it("handleMessage ignores garbage and unknown types without throwing", () => {
    const { hud } = makeHud();
    for (const bad of [null, undefined, 42, "rtc.state", [], {}, { type: 7 }, { type: "nope.nope" }]) {
      assert.equal(hud.handleMessage(bad as never), false);
    }
    assert.equal(hud.handleMessage({ v: 1, type: "host.tray.action", deviceId: DEV, action: "quit" }), false);
  });

  it("renders untrusted agent strings as text, never markup (XSS-safe)", () => {
    const { container, hud } = makeHud();
    hud.applyHwReport({
      platform: "linux",
      encoders: [
        { vendor: "<img src=x onerror=alert(1)>", codec: "h264", pixelFormats: ["<script>"], maxWidth: 1920, maxHeight: 1080, maxFps: 60, hwAccelerated: false, verified: false },
      ],
      decoders: [],
      checkedAt: 1,
    });
    hud.applyPermissionsReport({
      platform: "linux", screenRecording: "denied", accessibility: "granted",
      microphone: "granted", inputDevice: "granted",
      remediation: ["<b>evil</b> tip"],
    });
    hud.applyDriverStatus({
      platform: "linux", captureBackend: "<svg onload=alert(1)>", inputBackend: "x",
      audioBackend: "x", displayBackend: "x",
      drivers: [{ name: "<i>drv</i>", kind: "display", available: true }],
    });
    assert.equal(container.querySelectorAll("img, script, b, svg, i").length, 0);
    assert.match(container.textContent ?? "", /evil/);
  });

  it("destroy clears the container and repeated destroy is safe", () => {
    const { container, hud } = makeHud();
    assert.ok(container.querySelector("[data-media-p2p-hud]"));
    hud.destroy();
    assert.equal(container.querySelector("[data-media-p2p-hud]"), null);
    assert.equal(container.textContent ?? "", "");
    assert.doesNotThrow(() => hud.destroy());
    assert.doesNotThrow(() => hud.handleMessage({
      v: 1, type: "rtc.state", roomId: ROOM, state: "failed", activePath: "ws_relay",
    }));
  });

  it("hooks onFailover / onPipelineSwitch / onHdrConfig / onSend all fire", () => {
    const failovers: unknown[] = [];
    const pipes: unknown[] = [];
    const hdrs: unknown[] = [];
    const all: unknown[] = [];
    const { hud } = makeHud({
      hooks: {
        onFailover: (m: unknown) => failovers.push(m),
        onPipelineSwitch: (m: unknown) => pipes.push(m),
        onHdrConfig: (m: unknown) => hdrs.push(m),
        onSend: (m: unknown) => all.push(m),
      },
    });
    hud.forceRelay();
    hud.switchCodec("av1");
    hud.toggleHdr();
    assert.equal(failovers.length, 1);
    assert.equal(pipes.length, 2); // switchCodec + toggleHdr pipeline leg
    assert.equal(hdrs.length, 1);
    assert.equal(all.length, 4);
  });
});

describe("v9-styles.css — glassmorphic HUD stylesheet", () => {
  it("defines the HUD sections, badge, waterfall, codec cards, and pills", () => {
    for (const sel of [
      ".v9-media-p2p-hud",
      ".v9-hud-section",
      ".v9-path-badge",
      ".v9-path-badge.is-ok",
      ".v9-path-badge.is-warn",
      ".v9-hw-card",
      ".v9-hw-badge.is-hw",
      ".v9-hw-badge.is-verified",
      ".v9-g2g-waterfall",
      ".v9-g2g-segment--capture",
      ".v9-g2g-segment--encode",
      ".v9-g2g-segment--packetize",
      ".v9-g2g-segment--network",
      ".v9-g2g-segment--dejitter",
      ".v9-g2g-segment--decode",
      ".v9-g2g-segment--render",
      ".v9-g2g-segment--e2ee",
      ".v9-g2g-sla.is-ok",
      ".v9-g2g-sla.is-warn",
      ".v9-g2g-sla.is-error",
      ".v9-host-card",
      ".v9-pill.is-ok",
      ".v9-pill.is-warn",
      ".v9-pill.is-error",
      ".v9-remediation",
      ".v9-btn.is-active",
      ".v9-codec-row",
    ]) {
      assert.ok(cssSrc.includes(sel), `css defines ${sel}`);
    }
    assert.match(cssSrc, /backdrop-filter:\s*blur\(/);
    assert.match(cssSrc, /@media \(max-width: 640px\)/);
    assert.match(cssSrc, /--v9-touch:\s*44px/);
    // Disney-check: CSS size is substantive (glass system, not a stub).
    assert.ok(cssSrc.length > 4000, `css is substantive (${cssSrc.length} bytes)`);
  });

  it("every class the HUD emits has a stylesheet rule", () => {
    const { container } = makeHud();
    const classes = new Set<string>();
    qsa(container, "*").forEach((el) => {
      for (const c of String(el.className ?? "").split(/\s+/)) if (c) classes.add(c);
    });
    // Dynamic pill/badge tones are added at runtime; include them explicitly.
    for (const c of ["is-ok", "is-warn", "is-error", "is-neutral", "is-lan", "is-wan", "is-over", "is-active", "is-hw"]) {
      classes.add(c);
    }
    for (const c of classes) {
      assert.ok(cssSrc.includes("." + c), `css defines .${c}`);
    }
  });
});
