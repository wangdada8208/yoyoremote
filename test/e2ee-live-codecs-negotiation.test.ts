/**
 * Unit tests for E2EE live codec routing, expanded encoder probing &
 * hostEncoderCaps, 10-bit decoder profile negotiation, libx264 ability
 * detection, keyframe-first reset on E2EE hello/rekey, and automatic
 * `media.codec.offer` emission on browser room join.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import {
  FrameType,
  FrameFlags,
  encodeMediaFrame,
  decodeMediaFrame,
} from "@yoyoremote/protocol";
import {
  parseFfmpegEncodersOutput,
  buildHostEncoderCaps,
  profileSupports10Bit,
  hasAnyFfmpegEncoder,
  hasHwH264Encoder,
} from "../packages/agent/src/capabilities.ts";
import { buildControlledAbilityMap } from "../packages/agent/src/ability-map.ts";
import { CodecNegotiator } from "../packages/agent/src/v8-codec-fec.ts";
import { E2eeSession } from "../packages/agent/src/e2ee.ts";

const ROOT = resolve(import.meta.dirname, "..");
const AGENT_INDEX_PATH = resolve(ROOT, "packages/agent/src/index.ts");
const CONTROLLER_APP_PATH = resolve(ROOT, "apps/controller/app.js");
const CONTROLLER_DECODER_PATH = resolve(ROOT, "apps/controller/decoder.js");
const CONTROLLER_WEBCODECS_PATH = resolve(ROOT, "apps/controller/v9-webcodecs.js");

async function waitFor(predicate: () => boolean, timeoutMs = 2000, intervalMs = 5): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.ok(predicate(), `waitFor timed out after ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// 1. Expanded ffmpeg -encoders probing
// ---------------------------------------------------------------------------
describe("1. parseFfmpegEncodersOutput — H.264 / H.265 / AV1 & platform HW encoders", () => {
  it("detects NVENC, VAAPI, VideoToolbox, AMF, QSV, and software encoders", () => {
    const sample = [
      "Encoders:",
      " V..... libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10",
      " V..... h264_nvenc           NVIDIA NVENC H.264 encoder",
      " V..... h264_vaapi           H.264/AVC (VAAPI)",
      " V..... h264_videotoolbox    VideoToolbox H.264 Encoder",
      " V..... h264_amf             AMD AMF H.264 Encoder",
      " V..... h264_qsv             H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (Intel Quick Sync Video)",
      " V..... libx265              libx265 H.265 / HEVC",
      " V..... hevc_nvenc           NVIDIA NVENC hevc encoder",
      " V..... hevc_vaapi           H.265/HEVC (VAAPI)",
      " V..... hevc_videotoolbox    VideoToolbox H.265 Encoder",
      " V..... hevc_amf             AMD AMF HEVC encoder",
      " V..... hevc_qsv             HEVC (Intel Quick Sync Video)",
      " V..... libsvtav1            SVT-AV1(Scalable Video Technology for AV1) encoder",
      " V..... av1_nvenc            NVIDIA NVENC av1 encoder",
      " V..... av1_vaapi            AV1 (VAAPI)",
      " V..... av1_amf              AMD AMF AV1 encoder",
      " V..... av1_qsv              AV1 (Intel Quick Sync Video)",
    ].join("\n");

    const flags = parseFfmpegEncodersOutput(sample);
    assert.equal(flags.libx264, true);
    assert.equal(flags.h264_nvenc, true);
    assert.equal(flags.h264_vaapi, true);
    assert.equal(flags.h264_videotoolbox, true);
    assert.equal(flags.h264_amf, true);
    assert.equal(flags.h264_qsv, true);
    assert.equal(flags.libx265, true);
    assert.equal(flags.hevc_nvenc, true);
    assert.equal(flags.hevc_vaapi, true);
    assert.equal(flags.hevc_videotoolbox, true);
    assert.equal(flags.hevc_amf, true);
    assert.equal(flags.hevc_qsv, true);
    assert.equal(flags.libsvtav1, true);
    assert.equal(flags.av1_nvenc, true);
    assert.equal(flags.av1_vaapi, true);
    assert.equal(flags.av1_amf, true);
    assert.equal(flags.av1_qsv, true);
    assert.equal(flags.preferred, "h264_nvenc");
  });

  it("detects macOS VideoToolbox H.264 + H.265 without NVENC/VAAPI", () => {
    const macSample = [
      " V..... h264_videotoolbox    VideoToolbox H.264 Encoder",
      " V..... hevc_videotoolbox    VideoToolbox H.265 Encoder",
    ].join("\n");
    const flags = parseFfmpegEncodersOutput(macSample);
    assert.equal(flags.h264_videotoolbox, true);
    assert.equal(flags.hevc_videotoolbox, true);
    assert.equal(flags.h264_nvenc, false);
    assert.equal(flags.preferred, "h264_videotoolbox");
    assert.equal(hasHwH264Encoder(flags), true);
    assert.equal(hasAnyFfmpegEncoder(flags), true);
  });

  it("returns all false and preferred=null when output is empty", () => {
    const flags = parseFfmpegEncodersOutput("");
    assert.equal(flags.libx264, false);
    assert.equal(flags.libx265, false);
    assert.equal(flags.libsvtav1, false);
    assert.equal(flags.preferred, null);
    assert.equal(hasAnyFfmpegEncoder(flags), false);
    assert.equal(hasHwH264Encoder(flags), false);
  });
});

// ---------------------------------------------------------------------------
// 2. Expanded hostEncoderCaps & 10-bit negotiation
// ---------------------------------------------------------------------------
describe("2. buildHostEncoderCaps & 10-bit decoder profile negotiation", () => {
  it("advertises H.264, H.265, and AV1 with 8/10-bit depths and accurate hardware flags", () => {
    const flags = parseFfmpegEncodersOutput("libx264 libx265 libsvtav1 hevc_amf av1_qsv");
    const caps = buildHostEncoderCaps(flags);

    const byCodec = new Map(caps.map((c) => [c.codec, c]));
    assert.ok(byCodec.has("tile"));
    assert.ok(byCodec.has("h264"));
    assert.ok(byCodec.has("h265"));
    assert.ok(byCodec.has("av1"));

    const h264 = byCodec.get("h264")!;
    assert.equal(h264.hardware, false);
    assert.equal(h264.impl, "libx264");
    assert.deepEqual(h264.bitDepths, [8, 10]);

    const h265 = byCodec.get("h265")!;
    assert.equal(h265.hardware, true);
    assert.equal(h265.impl, "hevc_amf");
    assert.deepEqual(h265.bitDepths, [8, 10]);
    assert.equal(h265.hdr, true);

    const av1 = byCodec.get("av1")!;
    assert.equal(av1.hardware, true);
    assert.equal(av1.impl, "av1_qsv");
    assert.deepEqual(av1.bitDepths, [8, 10]);
    assert.equal(av1.hdr, true);
  });

  it("advertises macOS VideoToolbox H.264 and H.265 as hardware encoders", () => {
    const flags = parseFfmpegEncodersOutput("h264_videotoolbox hevc_videotoolbox");
    const caps = buildHostEncoderCaps(flags);
    const byCodec = new Map(caps.map((c) => [c.codec, c]));

    assert.equal(byCodec.get("h264")?.hardware, true);
    assert.equal(byCodec.get("h264")?.impl, "h264_videotoolbox");
    assert.deepEqual(byCodec.get("h264")?.bitDepths, [8]);

    assert.equal(byCodec.get("h265")?.hardware, true);
    assert.equal(byCodec.get("h265")?.impl, "hevc_videotoolbox");
    assert.deepEqual(byCodec.get("h265")?.bitDepths, [8, 10]);
    assert.equal(byCodec.get("h265")?.hdr, true);
    assert.equal(byCodec.has("av1"), false);
  });

  it("profileSupports10Bit distinguishes 10-bit profiles from 8-bit profiles", () => {
    assert.equal(profileSupports10Bit("av1", "av01.0.08M.10"), true);
    assert.equal(profileSupports10Bit("av1", "av01.0.08M.08"), false);
    assert.equal(profileSupports10Bit("h265", "hvc1.2.4.L123.B0"), true);
    assert.equal(profileSupports10Bit("h265", "hev1.2.4.L123.B0"), true);
    assert.equal(profileSupports10Bit("h265", "hvc1.1.6.L120.90"), false);
    assert.equal(profileSupports10Bit("h265", "Main10"), true);
    assert.equal(profileSupports10Bit("h264", "avc1.6E0032"), true);
    assert.equal(profileSupports10Bit("h264", "avc1.640032"), false);
    assert.equal(profileSupports10Bit("h264", undefined), false);
  });

  it("CodecNegotiator selects 10-bit H.265/AV1 when host and client both advertise 10-bit", () => {
    const neg = new CodecNegotiator();
    const hostEncoders = buildHostEncoderCaps(
      parseFfmpegEncodersOutput("h264_nvenc hevc_nvenc av1_nvenc libx264 libx265 libsvtav1"),
    );

    const res = neg.negotiate({
      hostEncoders,
      clientDecoders: [
        {
          codec: "h265",
          chroma: ["420", "444"],
          bitDepths: profileSupports10Bit("h265", "hvc1.2.4.L123.B0") ? [8, 10] : [8],
          hdr: true,
          profile: "hvc1.2.4.L123.B0",
        },
      ],
      hardwareProfile: { role: "controlled", platform: "linux", cpuCores: 8, headless: false, hasHwH264: true },
      width: 1920,
      height: 1080,
      fps: 60,
      prefer10Bit: true,
      sourceHdr: true,
      preferHdr: true,
    });

    assert.ok(res);
    assert.equal(res.codec, "h265");
    assert.equal(res.bitDepth, 10);
    assert.equal(res.hdr, true);
    assert.equal(res.encoderHardware, true);
    assert.equal(res.encoderImpl, "hevc_nvenc");
  });
});

// ---------------------------------------------------------------------------
// 3. libx264 ability detection fix
// ---------------------------------------------------------------------------
describe("3. libx264 ability detection in hostAbilityMap", () => {
  it("sets ffmpeg-backed abilities when only libx264 is available", () => {
    const encoders = parseFfmpegEncodersOutput("libx264");
    assert.equal(encoders.libx264, true);
    assert.equal(hasAnyFfmpegEncoder(encoders), true);
    assert.equal(hasHwH264Encoder(encoders), false);

    const abilityMap = buildControlledAbilityMap({
      platform: "linux",
      hasDisplayServer: true,
      hasFfmpeg: Boolean(encoders.libx264 || hasAnyFfmpegEncoder(encoders)),
      hasHwH264: hasHwH264Encoder(encoders),
      hasVirtualDisplay: true,
      hasPty: true,
      hasE2ee: true,
      hasTunnel: true,
      hasRecorder: true,
    });

    assert.equal(abilityMap.abilities.desktop_display?.supported, true);
    assert.equal(abilityMap.abilities.adaptive_bitrate?.supported, true);
    assert.equal(abilityMap.abilities.high_quality_mode?.supported, true);
  });

  it("packages/agent/src/index.ts uses hostCapabilities.encoders.libx264 instead of h264_libx264", () => {
    const agentSrc = readFileSync(AGENT_INDEX_PATH, "utf8");
    assert.equal(agentSrc.includes("h264_libx264"), false, "stale h264_libx264 typo must not exist");
    assert.ok(agentSrc.includes("hostCapabilities.encoders.libx264"), "must check hostCapabilities.encoders.libx264");
  });
});

// ---------------------------------------------------------------------------
// 4. Encrypted live codec routing & keyframe reset on E2EE hello / rekey
// ---------------------------------------------------------------------------
describe("4. Encrypted live codec routing and E2EE keyframe reset", () => {
  it("packages/agent/src/index.ts removes !e2ee guard and resets v10LiveEncoder on e2ee.hello and e2ee.rekey", () => {
    const agentSrc = readFileSync(AGENT_INDEX_PATH, "utf8");

    // Live codec branch must not be gated by !e2ee
    assert.equal(
      /if\s*\(\s*liveCodec\s*&&\s*!e2ee\s*\)/.test(agentSrc),
      false,
      "capture loop must not bypass LiveVideoStreamEncoder when e2ee is active",
    );
    assert.match(agentSrc, /const liveCodec = v10LiveCodecOf\(effectiveCodec\);\s*if \(liveCodec\)/);

    // e2ee.hello triggers keyframe-first cutover on v10LiveEncoder
    const helloIdx = agentSrc.indexOf('case "e2ee.hello":');
    assert.ok(helloIdx !== -1);
    const helloBlock = agentSrc.slice(helloIdx, helloIdx + 900);
    assert.ok(helloBlock.includes('requestActiveEncoderKeyframe("e2ee.hello")'), "e2ee.hello must force keyframe on active encoder");

    // e2ee.rekey triggers keyframe-first cutover on v10LiveEncoder
    const rekeyIdx = agentSrc.indexOf("function handleV8E2eeRekey(");
    assert.ok(rekeyIdx !== -1);
    const rekeyBlock = agentSrc.slice(rekeyIdx, rekeyIdx + 1800);
    assert.ok(rekeyBlock.includes('requestActiveEncoderKeyframe("e2ee.rekey")'), "e2ee.rekey must force keyframe on active encoder");

    // handleV8CodecOffer passes 10-bit capability via profileSupports10Bit
    const offerIdx = agentSrc.indexOf("function handleV8CodecOffer(");
    assert.ok(offerIdx !== -1);
    const offerBlock = agentSrc.slice(offerIdx, offerIdx + 1200);
    assert.ok(offerBlock.includes("profileSupports10Bit("), "handleV8CodecOffer must use profileSupports10Bit");
  });

  it("encrypts and decrypts H.264, H.265, and AV1 frames end-to-end across E2EE hello and rekey", async () => {
    const decoderCode = readFileSync(CONTROLLER_DECODER_PATH, "utf8");
    const sandbox: Record<string, unknown> = {
      window: {},
      crypto: webcrypto,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      Uint8ClampedArray,
      DataView,
      ArrayBuffer,
      btoa: (s: string) => Buffer.from(s, "binary").toString("base64"),
      atob: (s: string) => Buffer.from(s, "base64").toString("binary"),
      console,
      performance,
      setTimeout,
      clearTimeout,
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(decoderCode, sandbox);
    const YoYoDecoder = (sandbox.window as Record<string, any>).YoYoDecoder;
    assert.ok(YoYoDecoder, "YoYoDecoder should load");

    // Browser initiates E2EE hello
    const ctrlE2ee = new YoYoDecoder.E2eeSession();
    const hello = await ctrlE2ee.init();
    assert.ok(hello && hello.pubKey && hello.sessionId);

    // Agent derives shared secret from hello
    const agentE2ee = E2eeSession.fromHello("room-live-e2ee", hello.sessionId, hello.pubKey);
    // Browser completes handshake from agent ack
    const ackOk = await ctrlE2ee.onAck({ pubKey: agentE2ee.publicKeyBase64, sessionId: hello.sessionId });
    assert.equal(ackOk, true, "controller E2EE onAck must succeed");

    const dispatched: Array<{ type: number; codec: string; keyframe: boolean; payloadLen: number }> = [];
    const frameDecoder = new YoYoDecoder.FrameDecoder({
      canvas: null,
      e2ee: ctrlE2ee,
      onVideoCodecFrame: (info: any) => {
        dispatched.push({
          type: info.type,
          codec: info.codec,
          keyframe: Boolean(info.keyframe),
          payloadLen: info.payload ? info.payload.byteLength : 0,
        });
        return true;
      },
    });

    const cases = [
      { type: FrameType.VIDEO_H264, codec: "h264", payload: Buffer.from([0, 0, 0, 1, 0x65, 0xaa, 0xbb]) },
      { type: FrameType.VIDEO_H265, codec: "h265", payload: Buffer.from([0, 0, 0, 1, 0x26, 0x01, 0xcc]) },
      { type: FrameType.VIDEO_AV1, codec: "av1", payload: Buffer.from([0x0a, 0x02, 0x01, 0x02]) },
    ];

    let seq = 1;
    for (const c of cases) {
      const inner = encodeMediaFrame({
        type: c.type,
        payload: c.payload,
        seq,
        timestampMs: seq * 16,
        roomId: "room-live-e2ee",
        width: 1920,
        height: 1080,
        keyframe: true,
        lowLatency: true,
      });
      const wrapped = agentE2ee.wrapYrmFrame(inner, {
        seq,
        timestampMs: seq * 16,
        width: 1920,
        height: 1080,
        keyframe: true,
        lowLatency: true,
      });
      const outer = decodeMediaFrame(wrapped);
      assert.ok(outer);
      assert.equal(outer.type, FrameType.E2EE_WRAPPED);
      assert.ok((outer.flags & FrameFlags.ENCRYPTED) !== 0);

      const ab = wrapped.buffer.slice(wrapped.byteOffset, wrapped.byteOffset + wrapped.byteLength);
      frameDecoder.feed(ab);
      await waitFor(() => dispatched.length === seq);
      seq++;
    }

    assert.equal(dispatched.length, 3);
    assert.equal(dispatched[0].type, FrameType.VIDEO_H264);
    assert.equal(dispatched[0].codec, "H.264·E2EE");
    assert.equal(dispatched[0].payloadLen, cases[0].payload.length);
    assert.equal(dispatched[1].type, FrameType.VIDEO_H265);
    assert.equal(dispatched[1].codec, "H.265·E2EE");
    assert.equal(dispatched[1].payloadLen, cases[1].payload.length);
    assert.equal(dispatched[2].type, FrameType.VIDEO_AV1);
    assert.equal(dispatched[2].codec, "AV1·E2EE");
    assert.equal(dispatched[2].payloadLen, cases[2].payload.length);

    // Rekey both sides to epoch 1 and verify an encrypted H.265 keyframe still decodes
    const saltHex = "0123456789abcdef0123456789abcdef";
    agentE2ee.rekey(1, saltHex);
    await ctrlE2ee.rekey(1, saltHex);

    const rekeyInner = encodeMediaFrame({
      type: FrameType.VIDEO_H265,
      payload: Buffer.from([0, 0, 0, 1, 0x26, 0x01, 0xdd, 0xee]),
      seq: 10,
      timestampMs: 160,
      roomId: "room-live-e2ee",
      width: 1920,
      height: 1080,
      keyframe: true,
      lowLatency: true,
    });
    const rekeyWrapped = agentE2ee.wrapYrmFrame(rekeyInner, {
      seq: 10,
      timestampMs: 160,
      width: 1920,
      height: 1080,
      keyframe: true,
      lowLatency: true,
    });
    frameDecoder.feed(
      rekeyWrapped.buffer.slice(rekeyWrapped.byteOffset, rekeyWrapped.byteOffset + rekeyWrapped.byteLength),
    );
    await waitFor(() => dispatched.length === 4);
    assert.equal(dispatched.length, 4);
    assert.equal(dispatched[3].type, FrameType.VIDEO_H265);
    assert.equal(dispatched[3].codec, "H.265·E2EE");
    assert.equal(dispatched[3].keyframe, true);
    assert.equal(dispatched[3].payloadLen, 8);
  });
});

// ---------------------------------------------------------------------------
// 5. Automatic media.codec.offer emission on browser room join
// ---------------------------------------------------------------------------
describe("5. Automatic media.codec.offer emission on room join in apps/controller/app.js", () => {
  function extractNegotiateHarness(videoDecoderCtor: unknown) {
    const webcodecsSrc = readFileSync(CONTROLLER_WEBCODECS_PATH, "utf8");
    const appSrc = readFileSync(CONTROLLER_APP_PATH, "utf8");

    // Verify initV2SessionTools invokes negotiateV9WebCodecs(roomId)
    const initIdx = appSrc.indexOf("function initV2SessionTools(roomId)");
    assert.ok(initIdx !== -1, "initV2SessionTools must exist in app.js");
    const initSnippet = appSrc.slice(initIdx, initIdx + 4500);
    assert.ok(
      initSnippet.includes("negotiateV9WebCodecs(roomId)"),
      "initV2SessionTools must invoke negotiateV9WebCodecs(roomId)",
    );

    // Extract the negotiateV9WebCodecs function body directly from app.js
    const fnStart = appSrc.indexOf("function negotiateV9WebCodecs(roomId)");
    assert.ok(fnStart !== -1, "negotiateV9WebCodecs must exist in app.js");
    const fnEnd = appSrc.indexOf("\n/** Codec family", fnStart);
    assert.ok(fnEnd !== -1, "negotiateV9WebCodecs boundary must exist");
    const negotiateFnSrc = appSrc.slice(fnStart, fnEnd);

    const sent: any[] = [];
    const state = { roomId: "room-join-1", v9: { webcodecsReport: null as any } };
    const win: Record<string, any> = {};
    const ctx: Record<string, any> = {
      window: win,
      state,
      send: (msg: any) => sent.push(msg),
      Promise,
      Array,
      Object,
      Date,
      Math,
      Number,
      String,
      Boolean,
      RegExp,
      Error,
      console,
      VideoDecoder: videoDecoderCtor,
    };
    ctx.globalThis = ctx;
    if (videoDecoderCtor !== undefined) {
      win.VideoDecoder = videoDecoderCtor;
    }

    vm.runInNewContext(webcodecsSrc, ctx);
    vm.runInNewContext(`${negotiateFnSrc}\nthis.__negotiateV9WebCodecs = negotiateV9WebCodecs;`, ctx);
    return {
      negotiate: ctx.__negotiateV9WebCodecs as (roomId: string) => void,
      sent,
      state,
    };
  }

  it("probes WebCodecs and sends media.codec.offer when codecs are supported", async () => {
    const MockVideoDecoder = {
      async isConfigSupported(cfg: { codec: string }) {
        if (cfg.codec.startsWith("hvc1.1") || cfg.codec.startsWith("avc1.64")) {
          return { supported: true, config: { hardwareAcceleration: "prefer-hardware" } };
        }
        return { supported: false };
      },
    };

    const { negotiate, sent, state } = extractNegotiateHarness(MockVideoDecoder);
    negotiate("room-join-1");

    await waitFor(() => sent.length > 0);
    assert.equal(sent.length, 1);
    const offer = sent[0];
    assert.equal(offer.v, 1);
    assert.equal(offer.type, "media.codec.offer");
    assert.equal(offer.roomId, "room-join-1");
    assert.equal(offer.prefer, "h265");
    assert.equal(offer.codecs.length, 2);
    assert.equal(offer.codecs[0].codec, "h265");
    assert.equal(offer.codecs[1].codec, "h264");
    assert.ok(state.v9.webcodecsReport && state.v9.webcodecsReport.available === true);
  });

  it("omits media.codec.offer when WebCodecs is unavailable or reports no supported codecs", async () => {
    const UnsupportedDecoder = {
      async isConfigSupported() {
        return { supported: false };
      },
    };

    const { negotiate, sent, state } = extractNegotiateHarness(UnsupportedDecoder);
    negotiate("room-join-1");

    await waitFor(() => state.v9.webcodecsReport !== null);
    assert.equal(sent.length, 0, "must not send media.codec.offer when no codecs are supported");

    const absent = extractNegotiateHarness(undefined);
    absent.negotiate("room-join-1");
    await waitFor(() => absent.state.v9.webcodecsReport !== null);
    assert.equal(absent.sent.length, 0, "must not send media.codec.offer when VideoDecoder is absent");
  });
});
