/**
 * End-to-end & unit tests for HDR and 4:4:4 color negotiation:
 *  1. Server Hub bidirectional relay of `media.color.config` (controller -> agent
 *     and agent -> controller reply, without echoing to sender, while keeping
 *     view-only gating intact).
 *  2. Agent GPU hardware binding (`negotiatorOptionsFromHwSelection` for NVENC,
 *     QSV, AMF, VAAPI, VideoToolbox, Vulkan, and software fallback).
 *  3. Agent codec promotion (`tile`/`h264` -> `h265` on 10-bit HDR or HW 4:4:4),
 *     software fallback on unsupported tuples, and protocol-valid wire reply
 *     emission (`buildV11MediaColorConfigReply` -> `isV11MediaColorConfigMsg`).
 *  4. Agent `packages/agent/src/index.ts` wiring for `v11EnsureSessionEngines`,
 *     `v13KickHwSelection` re-negotiation, and `v11HandleColorConfig` codec switch,
 *     encoder invalidation, keyframe forcing, and reply emission.
 *  5. Controller `routeV11Message` + `FlagshipSessionCapsuleV11.syncColorConfig`
 *     activating WebGL2 HDR, WebCodecs HDR, Perf HUD, and reconciling `chroma444`
 *     and `hdr10` toggles without echo loops.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";
import { Window } from "happy-dom";

import { Store } from "../packages/server/src/store.ts";
import { Auth } from "../packages/server/src/auth.ts";
import { RoomManager as RoomRegistry } from "../packages/server/src/rooms.ts";
import { Hub } from "../packages/server/src/hub.ts";
import {
  isV11ControlMessage,
  isV11MediaColorConfigMsg,
} from "../packages/protocol/src/v11-types.ts";
import {
  ColorPipelineNegotiator,
  negotiatorOptionsFromHwSelection,
  resolveTargetColorCodec,
  negotiateColorConfigWithFallback,
  buildV11MediaColorConfigReply,
} from "../packages/agent/src/v11-chroma444-abr.ts";

// ---------------------------------------------------------------------------
// 1. Server Hub bidirectional relay for media.color.config
// ---------------------------------------------------------------------------

describe("Hub bidirectional media.color.config relay", () => {
  it("relays controller->agent and agent->controller media.color.config without echo and preserves view-only gating", () => {
    const server = http.createServer();
    const store = new Store({ YOYO_DATA_DIR: "memory" });
    const auth = new Auth(store);
    const rooms = new RoomRegistry();
    const hub = new Hub(server, store, auth, rooms);
    try {
      const room = rooms.create("dev-hdr-1", "HDR Host", "alice", "hd");
      const agentSent: Array<Record<string, unknown>> = [];
      const ctrlSent: Array<Record<string, unknown>> = [];
      const viewerSent: Array<Record<string, unknown>> = [];

      const makeMockWs = (sink: Array<Record<string, unknown>>) =>
        ({
          readyState: WebSocket.OPEN,
          OPEN: WebSocket.OPEN,
          bufferedAmount: 0,
          send: (raw: string) => {
            sink.push(JSON.parse(String(raw)));
          },
          close: () => {},
        }) as unknown as WebSocket;

      const agentWs = makeMockWs(agentSent);
      const ctrlWs = makeMockWs(ctrlSent);
      const viewerWs = makeMockWs(viewerSent);

      room.agent = agentWs;
      rooms.addController(room, ctrlWs, "alice");
      rooms.addViewer(room, viewerWs, "bob");

      // Register controller/viewer state maps inside Hub
      const controllersMap = (hub as unknown as { controllers: Map<WebSocket, Record<string, unknown>> }).controllers;
      controllersMap.set(ctrlWs, { username: "alice", role: "controller", roomId: room.id });
      controllersMap.set(viewerWs, { username: "bob", role: "viewer", roomId: room.id });

      const onCtrl = (hub as unknown as { onControllerV11Message: (ws: WebSocket, msg: Record<string, unknown>) => void }).onControllerV11Message.bind(hub);
      const onAgent = (hub as unknown as { onAgentV11Message: (ws: WebSocket, msg: Record<string, unknown>) => void }).onAgentV11Message.bind(hub);

      // (A) Controller -> Agent request
      const reqMsg = {
        v: 1,
        type: "media.color.config",
        roomId: room.id,
        chromaSampling: "444",
        bitDepthMinus8: 2,
        hdr: true,
        colorEncoding: "bt2020",
        fullRange: false,
        pixelFormat: "Y410",
        codec: "h265",
      };
      onCtrl(ctrlWs, reqMsg);
      assert.equal(agentSent.length, 1, "agent must receive controller media.color.config");
      assert.equal(agentSent[0]!.type, "media.color.config");
      assert.equal(agentSent[0]!.hdr, true);
      assert.equal(ctrlSent.length, 0, "controller request must not echo back to controller");

      // (B) Agent -> Controller reply (including hdrMeta)
      const replyMsg = {
        v: 1,
        type: "media.color.config",
        roomId: room.id,
        chromaSampling: "444",
        bitDepthMinus8: 2,
        hdr: true,
        colorEncoding: "bt2020",
        fullRange: false,
        pixelFormat: "Y410",
        codec: "h265",
        hdrMeta: {
          red: { x: 0.708, y: 0.292 },
          green: { x: 0.17, y: 0.797 },
          blue: { x: 0.131, y: 0.046 },
          whitePoint: { x: 0.3127, y: 0.329 },
          luminanceMin: 0.005,
          luminanceMax: 1000,
          maxFullFrameLuminance: 400,
          bitsPerColor: 10,
        },
      };
      assert.equal(isV11ControlMessage(replyMsg), true, "reply must pass protocol validation");
      onAgent(agentWs, replyMsg);
      assert.equal(ctrlSent.length, 1, "active controller must receive agent media.color.config reply");
      assert.equal(ctrlSent[0]!.type, "media.color.config");
      assert.equal(ctrlSent[0]!.codec, "h265");
      assert.equal(ctrlSent[0]!.hdr, true);
      assert.equal(ctrlSent[0]!.chromaSampling, "444");
      assert.equal(agentSent.length, 1, "agent reply must not echo back to agent");

      // (C) View-only controller cannot mutate color config
      const beforeAgentCount = agentSent.length;
      onCtrl(viewerWs, reqMsg);
      assert.equal(agentSent.length, beforeAgentCount, "view-only viewer must not relay media.color.config to agent");
      assert.ok(viewerSent.some((m) => m.code === "VIEW_ONLY"), "view-only viewer receives VIEW_ONLY error");
    } finally {
      store.close();
      server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Agent GPU hardware binding, codec promotion, fallback & wire reply
// ---------------------------------------------------------------------------

describe("Agent GPU color negotiation, codec promotion, and wire reply", () => {
  it("binds ColorPipelineNegotiator to hardware mode and vendor for NVENC, QSV, AMF, VAAPI, VideoToolbox, Vulkan", () => {
    for (const vendor of ["nvenc", "qsv", "amf", "vaapi", "videotoolbox", "vulkan"] as const) {
      const opts = negotiatorOptionsFromHwSelection({ candidate: { vendor, software: false } });
      assert.deepEqual(opts, { mode: "hardware", vendor });
      const neg = new ColorPipelineNegotiator(opts);
      assert.equal(neg.mode, "hardware");
      assert.equal(neg.vendor, vendor);

      const res = negotiateColorConfigWithFallback(
        neg,
        {
          codec: "h264",
          chromaSampling: "420",
          bitDepthMinus8: 2,
          hdr: true,
          colorEncoding: "bt2020",
          fullRange: false,
          pixelFormat: "P010",
        },
        { sessionCodec: "tile" },
      );
      assert.equal(res.fallbackUsed, false, `${vendor} should negotiate 10-bit HDR on promoted h265`);
      assert.equal(res.negotiated.codec, "h265");
      assert.equal(res.negotiated.mode, "hardware");
      assert.equal(res.negotiated.vendor, vendor);
      assert.equal(res.negotiated.hdr, true);
      assert.equal(res.negotiated.bitDepthMinus8, 2);
      assert.equal(res.negotiated.pixelFormat, "P010");
    }

    // Software or null selection preserves software fallback
    assert.deepEqual(negotiatorOptionsFromHwSelection(null), { mode: "software", vendor: "software" });
    assert.deepEqual(
      negotiatorOptionsFromHwSelection({ candidate: { vendor: "software", software: true } }),
      { mode: "software", vendor: "software" },
    );
  });

  it("promotes tile/h264 to h265 for 10-bit HDR and hardware 4:4:4 before negotiation", () => {
    // 10-bit HDR from tile or h264 promotes to h265 in both SW and HW modes
    assert.equal(
      resolveTargetColorCodec({ requestedCodec: "h264", sessionCodec: "tile", chromaSampling: "420", bitDepthMinus8: 2, hdr: true, mode: "software" }),
      "h265",
    );
    assert.equal(
      resolveTargetColorCodec({ requestedCodec: undefined, sessionCodec: "tile", chromaSampling: "420", bitDepthMinus8: 2, hdr: true, mode: "hardware" }),
      "h265",
    );
    // Hardware 4:4:4 with h264 promotes to h265 (avoids h264_requires_420_8bit rejection)
    assert.equal(
      resolveTargetColorCodec({ requestedCodec: "h264", sessionCodec: "h264", chromaSampling: "444", bitDepthMinus8: 0, hdr: false, mode: "hardware" }),
      "h265",
    );
    // Software 8-bit 4:4:4 with h264 stays h264 (libx264 supports 4:4:4 8-bit)
    assert.equal(
      resolveTargetColorCodec({ requestedCodec: "h264", sessionCodec: "tile", chromaSampling: "444", bitDepthMinus8: 0, hdr: false, mode: "software" }),
      "h264",
    );
    // Explicit av1 stays av1
    assert.equal(
      resolveTargetColorCodec({ requestedCodec: "av1", sessionCodec: "tile", chromaSampling: "420", bitDepthMinus8: 2, hdr: true, mode: "hardware" }),
      "av1",
    );
  });

  it("downgrades unsupported tuples on software-only hosts and emits protocol-valid media.color.config replies", () => {
    const swNeg = new ColorPipelineNegotiator({ mode: "software", vendor: "software" });
    // Software AV1 4:4:4 is rejected by ColorPipelineNegotiator -> must fall back cleanly
    const outcome = negotiateColorConfigWithFallback(
      swNeg,
      {
        codec: "av1",
        chromaSampling: "444",
        bitDepthMinus8: 0,
        hdr: false,
        colorEncoding: "bt709",
        fullRange: true,
        pixelFormat: "AYUV",
      },
      { sessionCodec: "tile" },
    );
    assert.equal(outcome.fallbackUsed, true);
    assert.equal(outcome.negotiated.chromaSampling, "420");
    assert.equal(outcome.negotiated.bitDepthMinus8, 0);
    assert.equal(outcome.negotiated.hdr, false);

    const sdrReply = buildV11MediaColorConfigReply("room-sw-1", outcome.negotiated);
    assert.equal(isV11MediaColorConfigMsg(sdrReply), true, "SDR fallback reply must pass isV11MediaColorConfigMsg");
    assert.equal(isV11ControlMessage(sdrReply), true, "SDR fallback reply must pass isV11ControlMessage");

    // HDR10 reply with default hdrMeta converts [x, y] pairs to { x, y } wire objects
    const hwNeg = new ColorPipelineNegotiator({ mode: "hardware", vendor: "nvenc" });
    const hdrOutcome = negotiateColorConfigWithFallback(
      hwNeg,
      {
        codec: "h264",
        chromaSampling: "444",
        bitDepthMinus8: 2,
        hdr: true,
        colorEncoding: "bt2020",
        fullRange: false,
        pixelFormat: "Y410",
      },
      { sessionCodec: "tile" },
    );
    assert.equal(hdrOutcome.fallbackUsed, false);
    assert.equal(hdrOutcome.negotiated.codec, "h265");
    const hdrReply = buildV11MediaColorConfigReply("room-hw-1", hdrOutcome.negotiated);
    assert.equal(isV11MediaColorConfigMsg(hdrReply), true, "HDR10 reply must pass isV11MediaColorConfigMsg");
    assert.equal(isV11ControlMessage(hdrReply), true, "HDR10 reply must pass isV11ControlMessage");
    assert.equal(hdrReply.codec, "h265");
    assert.equal(hdrReply.chromaSampling, "444");
    assert.equal(hdrReply.bitDepthMinus8, 2);
    assert.equal(hdrReply.hdr, true);
    assert.ok(hdrReply.hdrMeta && typeof (hdrReply.hdrMeta as Record<string, { x: number }>).red.x === "number");
  });

  it("packages/agent/src/index.ts wires HW selection binding, re-negotiation, codec switch, encoder invalidation, and reply", () => {
    const src = readFileSync(new URL("../packages/agent/src/index.ts", import.meta.url), "utf8");
    // v11EnsureSessionEngines binds negotiator to v13HwSelection
    assert.match(src, /negotiator:\s*new ColorPipelineNegotiator\(negotiatorOptionsFromHwSelection\(activeHw\)\)/);
    // v13KickHwSelection updates v11.negotiator and re-negotiates pendingColorConfig
    assert.match(src, /engNow\.negotiator\s*=\s*new ColorPipelineNegotiator\(negotiatorOptionsFromHwSelection\(v13HwSelection\)\)/);
    assert.match(src, /v11HandleColorConfig\(engNow\.pendingColorConfig,\s*\{\s*fromHwSelection:\s*true\s*\}\)/);
    // v11HandleColorConfig switches session.codec, stops legacy h264, kicks HW selection, invalidates key, emits reply
    const fnStart = src.indexOf("function v11HandleColorConfig(");
    assert.ok(fnStart !== -1);
    const fnEnd = src.indexOf("\nfunction ", fnStart + 10);
    const fnBody = src.slice(fnStart, fnEnd === -1 ? fnStart + 6000 : fnEnd);
    assert.match(fnBody, /negotiateColorConfigWithFallback\(/);
    assert.match(fnBody, /if \(prevCodec === "h264"\) h264\.stop\(\)/);
    assert.match(fnBody, /session\.codec = neg\.codec/);
    assert.match(fnBody, /v13KickHwSelection\(eng\.roomId,\s*neg\.codec\)/);
    assert.match(fnBody, /requestActiveEncoderKeyframe\("v11-color-config"\)/);
    assert.match(fnBody, /v10LiveEncoderKey = ""/);
    assert.match(fnBody, /send\(buildV11MediaColorConfigReply\(eng\.roomId,\s*neg\)\)/);
  });
});

// ---------------------------------------------------------------------------
// 3. Controller inbound media.color.config & Flagship Capsule reconciliation
// ---------------------------------------------------------------------------

describe("Controller routeV11Message and FlagshipSessionCapsuleV11 color reconciliation", () => {
  function loadCapsuleClass() {
    const src = readFileSync(new URL("../apps/controller/v11-flagship-capsule.js", import.meta.url), "utf8");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod: { exports: Record<string, any> } = { exports: {} };
    const fn = new Function("exports", "require", "module", "__filename", "__dirname", src);
    fn(mod.exports, () => ({}), mod, "v11-flagship-capsule.js", ".");
    return mod.exports.FlagshipSessionCapsuleV11;
  }

  it("syncColorConfig reconciles chroma444, hdr10, and codec state without emitting outbound messages (no echo loop)", () => {
    const FlagshipSessionCapsuleV11 = loadCapsuleClass();
    const win = new Window();
    const doc = win.document;
    const host = doc.createElement("div");
    doc.body.appendChild(host);

    const emitted: Array<Record<string, unknown>> = [];
    const stateChanges: Array<Record<string, unknown>> = [];
    const capsule = new FlagshipSessionCapsuleV11({
      document: doc,
      window: win,
      send: (msg: Record<string, unknown>) => emitted.push(msg),
      onStateChange: (s: Record<string, unknown>) => stateChanges.push(s),
    });
    capsule.mount(host);
    capsule.openPopover("quality");

    // 1. User toggles 4:4:4 and HDR10 -> emits 2 outbound media.color.config requests
    capsule.runAction("quality.chroma444", { enabled: true });
    capsule.runAction("quality.hdr10", { enabled: true });
    assert.equal(emitted.length, 2);
    assert.equal(capsule.getState().chroma444, true);
    assert.equal(capsule.getState().hdr10, true);

    // 2. Agent replies with promoted codec h265 + HDR10 + 4:4:4 -> reconciles without emitting
    capsule.syncColorConfig({
      v: 1,
      type: "media.color.config",
      chromaSampling: "444",
      bitDepthMinus8: 2,
      hdr: true,
      colorEncoding: "bt2020",
      fullRange: false,
      pixelFormat: "Y410",
      codec: "h265",
    });
    assert.equal(emitted.length, 2, "syncColorConfig must NOT emit another media.color.config (echo loop guard)");
    assert.equal(capsule.getState().chroma444, true);
    assert.equal(capsule.getState().hdr10, true);
    assert.equal(capsule.getState().codec, "h265");
    assert.equal(host.querySelector(".yy11-capsule")?.getAttribute("data-chroma444"), "true");
    assert.equal(host.querySelector(".yy11-capsule")?.getAttribute("data-hdr10"), "true");

    // 3. Agent downgrades to 4:2:0 SDR (e.g., unsupported host) -> toggles reconcile back to false without emitting
    capsule.syncColorConfig({
      v: 1,
      type: "media.color.config",
      chromaSampling: "420",
      bitDepthMinus8: 0,
      hdr: false,
      colorEncoding: "bt709",
      fullRange: false,
      pixelFormat: "NV12",
      codec: "h264",
    });
    assert.equal(emitted.length, 2, "downgrade reconciliation must NOT emit another media.color.config");
    assert.equal(capsule.getState().chroma444, false);
    assert.equal(capsule.getState().hdr10, false);
    assert.equal(capsule.getState().codec, "h264");
    assert.equal(host.querySelector(".yy11-capsule")?.getAttribute("data-chroma444"), "false");
    assert.equal(host.querySelector(".yy11-capsule")?.getAttribute("data-hdr10"), "false");

    capsule.unmount();
    win.close();
  });

  it("routeV11Message in apps/controller/app.js activates WebGL2 HDR, WebCodecs HDR, Perf HUD, and capsule syncColorConfig", () => {
    const appSrc = readFileSync(new URL("../apps/controller/app.js", import.meta.url), "utf8");
    // Extract hdrModeFromColorConfig and routeV11Message and execute them against a controlled harness
    const hdrFnMatch = appSrc.match(/function hdrModeFromColorConfig\(msg\)[\s\S]*?\n\}/);
    assert.ok(hdrFnMatch, "hdrModeFromColorConfig must exist in app.js");
    const routeStart = appSrc.indexOf("function routeV11Message(msg)");
    assert.ok(routeStart !== -1, "routeV11Message must exist in app.js");
    const routeEnd = appSrc.indexOf("\nfunction ", routeStart + 10);
    const routeSrc = appSrc.slice(routeStart, routeEnd);

    const FlagshipSessionCapsuleV11 = loadCapsuleClass();
    const emitted: Array<Record<string, unknown>> = [];
    const capsule = new FlagshipSessionCapsuleV11({
      send: (msg: Record<string, unknown>) => emitted.push(msg),
    });

    const glCalls: Array<Record<string, unknown>> = [];
    const wcCalls: Array<Record<string, unknown>> = [];
    const hudMsgs: Array<Record<string, unknown>> = [];
    const telemetryCalls: Array<Record<string, unknown>> = [];
    let exposeCount = 0;

    const state = {
      v9: {
        webcodecs: {
          setHdrConfig: (cfg: Record<string, unknown>) => wcCalls.push(cfg),
        },
      },
      v11: {
        chromaSampling: "420",
        hdrMode: 0,
        lastColorConfig: null as Record<string, unknown> | null,
        perfHud: { handleMessage: (m: Record<string, unknown>) => hudMsgs.push(m) },
        capsule,
      },
    };

    const runner = new Function(
      "state",
      "enableV10WebGl2Renderer",
      "updateV11CapsuleTelemetry",
      "exposeV11State",
      "v11FirstNum",
      `${hdrFnMatch[0]}\n${routeSrc}\nreturn routeV11Message;`,
    );
    const routeV11Message = runner(
      state,
      (opts: Record<string, unknown>) => glCalls.push(opts),
      (t: Record<string, unknown>) => telemetryCalls.push(t),
      () => { exposeCount++; },
      (...vals: unknown[]) => vals.find((v) => typeof v === "number"),
    );

    const inboundHdr = {
      v: 1,
      type: "media.color.config",
      chromaSampling: "444",
      bitDepthMinus8: 2,
      hdr: true,
      colorEncoding: "bt2020",
      fullRange: false,
      pixelFormat: "Y410",
      codec: "h265",
    };
    const handled = routeV11Message(inboundHdr);
    assert.equal(handled, true);
    assert.deepEqual(glCalls, [{ hdrMode: 1 }], "enableV10WebGl2Renderer must be called with hdrMode: 1");
    assert.deepEqual(wcCalls, [
      { enabled: true, transfer: "pq_hdr10", colorPrimaries: "bt2020", fullRange: false, tonemapFallback: true },
    ]);
    assert.equal(hudMsgs.length, 1);
    assert.equal(capsule.getState().chroma444, true);
    assert.equal(capsule.getState().hdr10, true);
    assert.equal(capsule.getState().codec, "h265");
    assert.equal(emitted.length, 0, "inbound media.color.config must never trigger an outbound echo");
    assert.ok(exposeCount >= 1);
    assert.equal(telemetryCalls.length, 1);
    assert.equal(telemetryCalls[0]!.codec, "h265");
  });
});
