import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as P from "../packages/protocol/src/index.ts";

const ROOM = "room-v9-1";
const DEV = "device-v9-1";

const VALID: Record<string, unknown> = {
  "rtc.ice.config": {
    v: 1, type: "rtc.ice.config",
    iceServers: [
      { urls: ["stun:stun.example.com:3478"] },
      { urls: ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"], username: "yerp-user", credential: "s3cr3t" },
    ],
    iceTransportPolicy: "all", natType: "full_cone", ttlSec: 3600, issuedAt: 1700000000000,
  },
  "rtc.turn.credentials": {
    v: 1, type: "rtc.turn.credentials", username: "1710000000:user", credential: "ephemeral-secret",
    urls: ["turn:turn.example.com:3478"], ttlSec: 86400, expiresAt: 1700086400000, region: "ap-northeast-2",
  },
  "rtc.offer": {
    v: 1, type: "rtc.offer", roomId: ROOM,
    sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
    transportPref: "webrtc_dc", mediaUnordered: true,
  },
  "rtc.answer": {
    v: 1, type: "rtc.answer", roomId: ROOM, sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n",
    acceptedTransport: "quic_dc",
  },
  "rtc.candidate": {
    v: 1, type: "rtc.candidate", roomId: ROOM,
    candidate: "candidate:842163049 1 udp 2122260223 192.168.1.10 54321 typ host",
    sdpMid: "data", sdpMLineIndex: 1, candidateType: "srflx",
  },
  "rtc.state": {
    v: 1, type: "rtc.state", roomId: ROOM, state: "connected", activePath: "p2p_stun",
    selectedPair: { localType: "host", remoteType: "srflx", protocol: "udp", rttMs: 14.5 },
  },
  "rtc.stats": {
    v: 1, type: "rtc.stats", roomId: ROOM, rttMs: 18, jitterMs: 2.5, lossPct: 0.4,
    bitrateKbps: 4500, bytesSent: 123456, bytesReceived: 234567, packetsLost: 3,
    candidateType: "relay", activePath: "turn_relay", timestamp: 1700000001000,
  },
  "rtc.failover": {
    v: 1, type: "rtc.failover", roomId: ROOM, fromPath: "p2p_stun", toPath: "turn_relay",
    reason: "loss_spike", switchoverMs: 120, makeBeforeBreak: true,
  },
  "media.hw.probe": {
    v: 1, type: "media.hw.probe", roomId: ROOM, vendors: ["nvenc", "qsv"], includeDecoders: true,
  },
  "media.hw.report": {
    v: 1, type: "media.hw.report", roomId: ROOM, platform: "linux",
    encoders: [{ vendor: "nvenc", codec: "h264", pixelFormats: ["nv12", "p010"], maxWidth: 3840, maxHeight: 2160, maxFps: 120, hwAccelerated: true, verified: true }],
    decoders: [{ vendor: "vaapi", codec: "av1", pixelFormats: ["nv12"], maxWidth: 7680, maxHeight: 4320, maxFps: 60, hwAccelerated: false, verified: false }],
    checkedAt: 1700000000000,
  },
  "media.pipeline.switch": {
    v: 1, type: "media.pipeline.switch", roomId: ROOM, codec: "av1", encoderVendor: "nvenc",
    chroma: 420, bitDepth: 10, bitrateKbps: 12000, fps: 60, keyframeIntervalSec: 2, zeroLatency: true,
  },
  "media.hdr.config": {
    v: 1, type: "media.hdr.config", roomId: ROOM, enabled: true, transfer: "pq_hdr10",
    colorPrimaries: "bt2020", maxCll: 1000, maxFall: 400, tonemapFallback: true,
  },
  "media.datachannel.config": {
    v: 1, type: "media.datachannel.config", roomId: ROOM, mediaOrdered: false,
    maxRetransmits: 0, fecInterleaveDepth: 8, adaptiveK: true,
  },
  "media.g2g.sample": {
    v: 1, type: "media.g2g.sample", roomId: ROOM, seq: 42,
    captureMs: 4, encodeMs: 3.2, packetizeMs: 0.4, networkMs: 12, dejitterMs: 6,
    decodeMs: 2.8, renderMs: 5, e2eeMs: 0.9, totalMs: 34.3, timestamp: 1700000001000,
  },
  "host.service.status": {
    v: 1, type: "host.service.status", deviceId: DEV, installed: true, running: true,
    serviceManager: "systemd", autoStart: true, version: "9.0.0", uptimeSec: 86400,
  },
  "host.tray.action": { v: 1, type: "host.tray.action", deviceId: DEV, action: "toggle_remote" },
  "host.driver.status": {
    v: 1, type: "host.driver.status", deviceId: DEV, platform: "darwin",
    captureBackend: "screencapturekit", inputBackend: "hidapi", audioBackend: "coreaudio", displayBackend: "metal",
    drivers: [
      { name: "yoyo-virtual-display", kind: "display", available: true, version: "1.2.3" },
      { name: "yoyo-mic", kind: "audio", available: false, detail: "permission denied" },
    ],
  },
  "host.permissions.report": {
    v: 1, type: "host.permissions.report", deviceId: DEV, platform: "darwin",
    screenRecording: "granted", accessibility: "denied", microphone: "unknown", inputDevice: "not_required",
    remediation: ["Open System Settings > Privacy > Accessibility and enable YoYoRemote"],
  },
};

describe("YRP v9 control-plane protocol", () => {
  it("registers exactly the 18 v9 message types and validators", () => {
    assert.equal(P.V9_MESSAGE_TYPES.length, 18);
    assert.equal(Object.keys(P.V9_VALIDATORS).length, 18);
    for (const t of P.V9_MESSAGE_TYPES) {
      assert.ok(P.isV9MessageType(t), t);
      assert.equal(typeof P.V9_VALIDATORS[t], "function", t);
    }
    assert.equal(P.isV9MessageType("rtc.unknown"), false);
    assert.equal(P.isV9MessageType(42), false);
    assert.equal(P.isV9MessageType(undefined), false);
    // v8 types must not leak into the v9 registry (additivity without collision).
    assert.equal(P.isV9MessageType("assist.info"), false);
    assert.equal(P.isV8MessageType("rtc.state"), false);
  });

  it("accepts a valid instance of every v9 message", () => {
    for (const [type, msg] of Object.entries(VALID)) {
      assert.ok(P.isV9ControlMessage(msg), `${type} should validate: ${JSON.stringify(msg)}`);
      assert.ok(P.V9_VALIDATORS[type as P.V9MessageType](msg), type);
    }
  });

  it("exposes per-message is*Msg validators", () => {
    const fns: Record<string, unknown> = {
      "rtc.ice.config": P.isRtcIceConfigMsg,
      "rtc.turn.credentials": P.isRtcTurnCredentialsMsg,
      "rtc.offer": P.isRtcOfferMsg,
      "rtc.answer": P.isRtcAnswerMsg,
      "rtc.candidate": P.isRtcCandidateMsg,
      "rtc.state": P.isRtcStateMsg,
      "rtc.stats": P.isRtcStatsMsg,
      "rtc.failover": P.isRtcFailoverMsg,
      "media.hw.probe": P.isMediaHwProbeMsg,
      "media.hw.report": P.isMediaHwReportMsg,
      "media.pipeline.switch": P.isMediaPipelineSwitchMsg,
      "media.hdr.config": P.isMediaHdrConfigMsg,
      "media.datachannel.config": P.isMediaDataChannelConfigMsg,
      "media.g2g.sample": P.isMediaG2gSampleMsg,
      "host.service.status": P.isHostServiceStatusMsg,
      "host.tray.action": P.isHostTrayActionMsg,
      "host.driver.status": P.isHostDriverStatusMsg,
      "host.permissions.report": P.isHostPermissionsReportMsg,
    };
    for (const [type, fn] of Object.entries(fns)) {
      assert.equal(typeof fn, "function", type);
      assert.ok((fn as (v: unknown) => boolean)(VALID[type]), type);
    }
  });

  it("rejects wrong version, wrong type, and non-objects", () => {
    for (const bad of [null, undefined, 42, "rtc.state", [], {}, true]) {
      assert.equal(P.isV9ControlMessage(bad), false);
    }
    const base = VALID["rtc.state"] as Record<string, unknown>;
    assert.equal(P.isV9ControlMessage({ ...base, v: 2 }), false);
    assert.equal(P.isV9ControlMessage({ ...base, v: "1" }), false);
    assert.equal(P.isV9ControlMessage({ ...base, v: 0 }), false);
    const { v: _drop, ...noV } = base;
    assert.equal(P.isV9ControlMessage(noV), false);
    assert.equal(P.isV9ControlMessage({ ...base, type: "rtc.unknown" }), false);
    assert.equal(P.isV9ControlMessage({ ...base, type: "assist.info" }), false);
    // Cross-type confusion: a valid offer must not pass as an answer.
    assert.equal(P.isRtcAnswerMsg(VALID["rtc.offer"]), false);
    assert.equal(P.isRtcOfferMsg(VALID["rtc.answer"]), false);
  });

  it("validates rtc.ice.config boundaries", () => {
    const ok = VALID["rtc.ice.config"] as Record<string, unknown>;
    assert.ok(P.isRtcIceConfigMsg({ ...ok, iceServers: [], iceTransportPolicy: "relay", natType: "symmetric", ttlSec: 1 }));
    assert.ok(P.isRtcIceConfigMsg({ ...ok, ttlSec: 604800 }));
    assert.equal(P.isRtcIceConfigMsg({ ...ok, ttlSec: 0 }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, ttlSec: 604801 }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, ttlSec: 3600.5 }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, iceTransportPolicy: "prefer_relay" }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, natType: "full-cone" }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, issuedAt: -1 }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, iceServers: [{ urls: [] }] }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, iceServers: [{ urls: ["stun:x"], username: "" }] }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, iceServers: "stun:x" }), false);
    assert.equal(P.isRtcIceConfigMsg({ ...ok, iceServers: Array(65).fill({ urls: ["stun:x"] }) }), false);
  });

  it("validates rtc.turn.credentials", () => {
    const ok = VALID["rtc.turn.credentials"] as Record<string, unknown>;
    assert.equal(P.isRtcTurnCredentialsMsg({ ...ok, username: "" }), false);
    assert.equal(P.isRtcTurnCredentialsMsg({ ...ok, credential: 123 }), false);
    assert.equal(P.isRtcTurnCredentialsMsg({ ...ok, urls: [] }), false);
    assert.equal(P.isRtcTurnCredentialsMsg({ ...ok, expiresAt: -5 }), false);
    assert.equal(P.isRtcTurnCredentialsMsg({ ...ok, region: "" }), false);
    const { region: _r, ...noRegion } = ok;
    assert.equal(P.isRtcTurnCredentialsMsg(noRegion), false);
  });

  it("validates rtc.offer / rtc.answer enums and sdp", () => {
    const offer = VALID["rtc.offer"] as Record<string, unknown>;
    const answer = VALID["rtc.answer"] as Record<string, unknown>;
    for (const tp of ["webrtc_dc", "quic_dc", "ws_relay"]) {
      assert.ok(P.isRtcOfferMsg({ ...offer, transportPref: tp }));
      assert.ok(P.isRtcAnswerMsg({ ...answer, acceptedTransport: tp }));
    }
    assert.equal(P.isRtcOfferMsg({ ...offer, transportPref: "tcp" }), false);
    assert.equal(P.isRtcOfferMsg({ ...offer, sdp: "" }), false);
    assert.equal(P.isRtcOfferMsg({ ...offer, mediaUnordered: "yes" }), false);
    assert.equal(P.isRtcAnswerMsg({ ...answer, acceptedTransport: "udp" }), false);
    assert.equal(P.isRtcAnswerMsg({ ...answer, roomId: "" }), false);
  });

  it("validates rtc.candidate incl. end-of-candidates", () => {
    const ok = VALID["rtc.candidate"] as Record<string, unknown>;
    assert.ok(P.isRtcCandidateMsg({ ...ok, candidate: "" })); // end-of-candidates
    const { candidateType: _ct, ...noCt } = ok;
    assert.ok(P.isRtcCandidateMsg(noCt));
    assert.equal(P.isRtcCandidateMsg({ ...ok, candidateType: "bogus" }), false);
    assert.equal(P.isRtcCandidateMsg({ ...ok, sdpMLineIndex: -1 }), false);
    assert.equal(P.isRtcCandidateMsg({ ...ok, sdpMLineIndex: 65536 }), false);
    assert.equal(P.isRtcCandidateMsg({ ...ok, sdpMLineIndex: 1.5 }), false);
    assert.equal(P.isRtcCandidateMsg({ ...ok, candidate: 7 }), false);
  });

  it("validates rtc.state / selectedPair", () => {
    const ok = VALID["rtc.state"] as Record<string, unknown>;
    for (const s of P.V9_RTC_STATES) assert.ok(P.isRtcStateMsg({ ...ok, state: s }), s);
    for (const p of P.V9_ACTIVE_PATHS) assert.ok(P.isRtcStateMsg({ ...ok, activePath: p }), p);
    const { selectedPair: _sp, ...noPair } = ok;
    assert.ok(P.isRtcStateMsg(noPair));
    assert.equal(P.isRtcStateMsg({ ...ok, state: "connecting" }), false);
    assert.equal(P.isRtcStateMsg({ ...ok, activePath: "direct" }), false);
    assert.equal(P.isRtcStateMsg({ ...ok, selectedPair: { localType: "host", remoteType: "relay", protocol: "udp" } }), false);
    assert.equal(P.isRtcStateMsg({ ...ok, selectedPair: { localType: "bogus", remoteType: "relay", protocol: "udp", rttMs: 1 } }), false);
    assert.equal(P.isRtcStateMsg({ ...ok, selectedPair: { localType: "host", remoteType: "relay", protocol: "udp", rttMs: -1 } }), false);
  });

  it("validates rtc.stats ranges", () => {
    const ok = VALID["rtc.stats"] as Record<string, unknown>;
    assert.ok(P.isRtcStatsMsg({ ...ok, lossPct: 0 }));
    assert.ok(P.isRtcStatsMsg({ ...ok, lossPct: 100 }));
    assert.equal(P.isRtcStatsMsg({ ...ok, lossPct: 100.1 }), false);
    assert.equal(P.isRtcStatsMsg({ ...ok, lossPct: -0.1 }), false);
    assert.equal(P.isRtcStatsMsg({ ...ok, rttMs: NaN }), false);
    assert.equal(P.isRtcStatsMsg({ ...ok, jitterMs: Infinity }), false);
    assert.equal(P.isRtcStatsMsg({ ...ok, bytesSent: -1 }), false);
    assert.equal(P.isRtcStatsMsg({ ...ok, bytesSent: 1.5 }), false);
    assert.equal(P.isRtcStatsMsg({ ...ok, candidateType: "host2" }), false);
    assert.equal(P.isRtcStatsMsg({ ...ok, timestamp: -1 }), false);
  });

  it("validates rtc.failover", () => {
    const ok = VALID["rtc.failover"] as Record<string, unknown>;
    for (const r of P.V9_FAILOVER_REASONS) assert.ok(P.isRtcFailoverMsg({ ...ok, reason: r }), r);
    assert.equal(P.isRtcFailoverMsg({ ...ok, reason: "timeout" }), false);
    assert.equal(P.isRtcFailoverMsg({ ...ok, fromPath: "p2p" }), false);
    assert.equal(P.isRtcFailoverMsg({ ...ok, switchoverMs: -1 }), false);
    assert.equal(P.isRtcFailoverMsg({ ...ok, makeBeforeBreak: 1 }), false);
  });

  it("validates media.hw.probe / media.hw.report", () => {
    const probe = VALID["media.hw.probe"] as Record<string, unknown>;
    assert.ok(P.isMediaHwProbeMsg({ v: 1, type: "media.hw.probe", roomId: ROOM }));
    assert.equal(P.isMediaHwProbeMsg({ ...probe, vendors: ["nvenc", ""] }), false);
    assert.equal(P.isMediaHwProbeMsg({ ...probe, vendors: "nvenc" }), false);
    assert.equal(P.isMediaHwProbeMsg({ ...probe, includeDecoders: "yes" }), false);

    const rep = VALID["media.hw.report"] as Record<string, unknown>;
    assert.ok(P.isMediaHwReportMsg({ ...rep, encoders: [], decoders: [] }));
    assert.equal(P.isMediaHwReportMsg({ ...rep, encoders: [{ vendor: "nvenc", codec: "h264", pixelFormats: ["nv12"], maxWidth: 0, maxHeight: 1080, maxFps: 60, hwAccelerated: true, verified: true }] }), false);
    assert.equal(P.isMediaHwReportMsg({ ...rep, encoders: [{ vendor: "nvenc", codec: "h264", pixelFormats: "nv12", maxWidth: 1920, maxHeight: 1080, maxFps: 60, hwAccelerated: true, verified: true }] }), false);
    assert.equal(P.isMediaHwReportMsg({ ...rep, decoders: [{ vendor: "nvenc", codec: "h264", pixelFormats: [], maxWidth: 1920, maxHeight: 1080, maxFps: 60, hwAccelerated: "yes", verified: true }] }), false);
    assert.equal(P.isMediaHwReportMsg({ ...rep, checkedAt: -1 }), false);
  });

  it("validates media.pipeline.switch enums and numeric enums", () => {
    const ok = VALID["media.pipeline.switch"] as Record<string, unknown>;
    for (const c of P.V9_PIPELINE_CODECS) assert.ok(P.isMediaPipelineSwitchMsg({ ...ok, codec: c }), c);
    for (const v of P.V9_ENCODER_VENDORS) assert.ok(P.isMediaPipelineSwitchMsg({ ...ok, encoderVendor: v }), v);
    assert.ok(P.isMediaPipelineSwitchMsg({ ...ok, chroma: 444, bitDepth: 8 }));
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, codec: "vp9" }), false);
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, encoderVendor: "intel" }), false);
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, chroma: 422 }), false);
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, chroma: "420" }), false);
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, bitDepth: 12 }), false);
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, bitDepth: 16 }), false);
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, bitrateKbps: -1 }), false);
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, fps: 0 - 1 }), false);
    assert.equal(P.isMediaPipelineSwitchMsg({ ...ok, keyframeIntervalSec: 0 }), false);
  });

  it("validates media.hdr.config", () => {
    const ok = VALID["media.hdr.config"] as Record<string, unknown>;
    for (const t of P.V9_HDR_TRANSFERS) assert.ok(P.isMediaHdrConfigMsg({ ...ok, transfer: t }), t);
    for (const cp of P.V9_COLOR_PRIMARIES) assert.ok(P.isMediaHdrConfigMsg({ ...ok, colorPrimaries: cp }), cp);
    const { maxCll: _a, maxFall: _b, tonemapFallback: _c, ...minimal } = ok;
    assert.ok(P.isMediaHdrConfigMsg(minimal));
    assert.equal(P.isMediaHdrConfigMsg({ ...ok, transfer: "dolby_vision" }), false);
    assert.equal(P.isMediaHdrConfigMsg({ ...ok, colorPrimaries: "bt601" }), false);
    assert.equal(P.isMediaHdrConfigMsg({ ...ok, enabled: "true" }), false);
    assert.equal(P.isMediaHdrConfigMsg({ ...ok, maxCll: -1 }), false);
  });

  it("validates media.datachannel.config", () => {
    const ok = VALID["media.datachannel.config"] as Record<string, unknown>;
    assert.ok(P.isMediaDataChannelConfigMsg({ ...ok, maxRetransmits: 0 }));
    assert.ok(P.isMediaDataChannelConfigMsg({ ...ok, maxRetransmits: 255 }));
    assert.equal(P.isMediaDataChannelConfigMsg({ ...ok, maxRetransmits: 256 }), false);
    assert.equal(P.isMediaDataChannelConfigMsg({ ...ok, maxRetransmits: -1 }), false);
    assert.equal(P.isMediaDataChannelConfigMsg({ ...ok, mediaOrdered: 0 }), false);
    assert.equal(P.isMediaDataChannelConfigMsg({ ...ok, fecInterleaveDepth: -1 }), false);
  });

  it("validates media.g2g.sample", () => {
    const ok = VALID["media.g2g.sample"] as Record<string, unknown>;
    assert.ok(P.isMediaG2gSampleMsg({ ...ok, seq: 0, captureMs: 0 }));
    assert.equal(P.isMediaG2gSampleMsg({ ...ok, seq: -1 }), false);
    assert.equal(P.isMediaG2gSampleMsg({ ...ok, seq: 4294967296 }), false);
    assert.equal(P.isMediaG2gSampleMsg({ ...ok, encodeMs: -0.1 }), false);
    assert.equal(P.isMediaG2gSampleMsg({ ...ok, totalMs: NaN }), false);
    const { e2eeMs: _e, ...missing } = ok;
    assert.equal(P.isMediaG2gSampleMsg(missing), false);
  });

  it("validates host.service.status", () => {
    const ok = VALID["host.service.status"] as Record<string, unknown>;
    for (const m of P.V9_SERVICE_MANAGERS) assert.ok(P.isHostServiceStatusMsg({ ...ok, serviceManager: m }), m);
    assert.equal(P.isHostServiceStatusMsg({ ...ok, serviceManager: "cron" }), false);
    assert.equal(P.isHostServiceStatusMsg({ ...ok, installed: "true" }), false);
    assert.equal(P.isHostServiceStatusMsg({ ...ok, version: "" }), false);
    assert.equal(P.isHostServiceStatusMsg({ ...ok, uptimeSec: -1 }), false);
    assert.equal(P.isHostServiceStatusMsg({ ...ok, uptimeSec: 1.5 }), false);
  });

  it("validates host.tray.action", () => {
    const ok = VALID["host.tray.action"] as Record<string, unknown>;
    for (const a of P.V9_TRAY_ACTIONS) assert.ok(P.isHostTrayActionMsg({ ...ok, action: a }), a);
    assert.equal(P.isHostTrayActionMsg({ ...ok, action: "reboot" }), false);
    assert.equal(P.isHostTrayActionMsg({ ...ok, deviceId: "" }), false);
  });

  it("validates host.driver.status", () => {
    const ok = VALID["host.driver.status"] as Record<string, unknown>;
    assert.ok(P.isHostDriverStatusMsg({ ...ok, drivers: [] }));
    assert.equal(P.isHostDriverStatusMsg({ ...ok, captureBackend: "" }), false);
    assert.equal(P.isHostDriverStatusMsg({ ...ok, drivers: [{ name: "x", kind: "display", available: "yes" }] }), false);
    assert.equal(P.isHostDriverStatusMsg({ ...ok, drivers: [{ name: "x" }] }), false);
    const { displayBackend: _d, ...missing } = ok;
    assert.equal(P.isHostDriverStatusMsg(missing), false);
  });

  it("validates host.permissions.report", () => {
    const ok = VALID["host.permissions.report"] as Record<string, unknown>;
    for (const s of P.V9_PERMISSION_STATUSES) {
      assert.ok(P.isHostPermissionsReportMsg({ ...ok, screenRecording: s, accessibility: s, microphone: s, inputDevice: s }), s);
    }
    assert.equal(P.isHostPermissionsReportMsg({ ...ok, screenRecording: "prompt" }), false);
    assert.equal(P.isHostPermissionsReportMsg({ ...ok, microphone: true }), false);
    assert.equal(P.isHostPermissionsReportMsg({ ...ok, remediation: "enable it" }), false);
    assert.equal(P.isHostPermissionsReportMsg({ ...ok, remediation: [42] }), false);
  });

  it("rejects fuzz payloads without throwing", () => {
    const fuzz: unknown[] = [
      { v: 1, type: "rtc.stats", roomId: ROOM, rttMs: { nested: true } },
      { v: 1, type: "rtc.offer", roomId: ROOM, sdp: ["v=0"], transportPref: "webrtc_dc", mediaUnordered: false },
      { v: 1, type: "media.hw.report", roomId: ROOM, platform: "linux", encoders: [null], decoders: [], checkedAt: 1 },
      { v: 1, type: "media.pipeline.switch", roomId: ROOM, codec: "av1", encoderVendor: "nvenc", chroma: [420], bitDepth: 10, bitrateKbps: 1, fps: 60 },
      { v: 1, type: "host.driver.status", deviceId: DEV, platform: "linux", captureBackend: "x", inputBackend: "x", audioBackend: "x", displayBackend: "x", drivers: "none" },
      { v: 1, type: "host.permissions.report", deviceId: DEV, platform: "linux", screenRecording: ["granted"], accessibility: "granted", microphone: "granted", inputDevice: "granted" },
      Object.create(null),
      { v: 1, type: "rtc.state", roomId: ROOM, state: "connected", activePath: "p2p_direct", selectedPair: "udp" },
      { v: 1, type: "rtc.ice.config", iceServers: [{ urls: [42] }], iceTransportPolicy: "all", natType: "open", ttlSec: 60, issuedAt: 0 },
    ];
    for (const f of fuzz) assert.equal(P.isV9ControlMessage(f), false);
    // Circular / hostile getter-less payloads must not throw either.
    const circ: Record<string, unknown> = { v: 1, type: "rtc.state", roomId: ROOM, state: "connected", activePath: "p2p_direct" };
    circ.self = circ;
    assert.ok(P.isV9ControlMessage(circ)); // extra fields ignored, no recursion
  });
});
