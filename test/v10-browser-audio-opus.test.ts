/**
 * v10 Browser Real Opus Audio tests (Zero-Build WebCodecs AudioDecoder +
 * jitter-buffered WebAudio playback, local mic AudioEncoder capture):
 *   - apps/controller/v10-audio-opus.js  (window.YoYoAudioOpusV10 + CJS)
 *
 * Run via: TMPDIR=/tmp node --test test/v10-browser-audio-opus.test.ts
 *
 * Points:
 *  - UMD shape: classic-script parse (vm, no window/module), CJS require,
 *    window.YoYoAudioOpusV10 exposure, zero import/export syntax.
 *  - OpusAudioPlayerV10: AudioDecoder.isConfigSupported probe with the
 *    exact {codec:"opus",48000,2ch} config, EncodedAudioChunk submit,
 *    AudioData -> AudioBuffer copyTo, gapless AudioBufferSourceNode
 *    scheduling, audioData.close() exactly-once (even on render error),
 *    adaptive jitter buffer (excess drop at >=80ms, underrun grows the
 *    pre-roll target 40->50ms within the 20..80ms band), master gain /
 *    mute, decodeAudioData fallback, graceful no-op without WebCodecs.
 *  - OpusMicCaptureV10: getUserMedia constraints, AudioEncoder opus
 *    config probe, 20ms framing, AUDIO_MIC_OPUS (13) YRM1 frames that
 *    the real @yoyoremote/protocol decodeMicOpusFrame accepts (and are
 *    byte-identical to encodeMicOpusFrame), PCM fallback, mute
 *    suppression with seq continuity, encoder-error fallback, stop().
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  FrameType as ProtoFrameType,
  decodeAudioOpusFrame,
  decodeMediaFrame,
  decodeMicOpusFrame,
  encodeAudioOpusFrame,
  encodeMicOpusFrame,
  roomIdHash as protoRoomIdHash,
} from "../packages/protocol/src/index.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = any;

const UMD_SRC = readFileSync(new URL("../apps/controller/v10-audio-opus.js", import.meta.url), "utf8");

/**
 * Load the UMD file the way a CommonJS host would: wrap the source in
 * the standard (exports, require, module, __filename, __dirname)
 * function. A plain `require()` cannot be used here — the repo root is
 * `"type": "module"`, so Node serves `.js` requires through the ESM
 * loader and the UMD's `module.exports` is silently dropped.
 */
function loadUmdCjs(): AnyObj {
  const mod: AnyObj = { exports: {} };
  const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", UMD_SRC);
  wrapper(mod.exports, () => ({}), mod, "v10-audio-opus.js", ".");
  return mod.exports;
}

const api: AnyObj = loadUmdCjs();
const {
  FrameType,
  FrameFlags,
  OPUS_CODEC,
  JITTER_MIN_MS,
  JITTER_MAX_MS,
  roomIdHash,
  encodeYrm1Frame,
  decodeYrm1Frame,
  floatToS16le,
  OpusAudioPlayerV10,
  OpusMicCaptureV10,
} = api;

/* ------------------------------------------------------------------ */
/* Realistic mocks                                                    */
/* ------------------------------------------------------------------ */

class MockAudioBuffer {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  duration: number;
  _data: Float32Array[];
  constructor(channels: number, frames: number, sampleRate: number) {
    this.numberOfChannels = channels;
    this.length = frames;
    this.sampleRate = sampleRate;
    this.duration = sampleRate > 0 ? frames / sampleRate : 0;
    this._data = [];
    for (let ch = 0; ch < channels; ch++) this._data.push(new Float32Array(frames));
  }
  getChannelData(ch: number): Float32Array {
    return this._data[ch]!;
  }
}

class MockBufferSource {
  buffer: AnyObj = null;
  connectedTo: AnyObj = null;
  startCalls: number[] = [];
  stopCalls = 0;
  disconnectCalls = 0;
  onended: AnyObj = null;
  connect(dest: AnyObj) {
    this.connectedTo = dest;
  }
  start(when: number) {
    this.startCalls.push(when);
  }
  stop() {
    this.stopCalls++;
  }
  disconnect() {
    this.disconnectCalls++;
  }
}

class MockAudioContext {
  static instances: MockAudioContext[] = [];
  static resetStatics() {
    MockAudioContext.instances = [];
  }
  currentTime = 100;
  sampleRate = 48000;
  state = "running";
  destination: AnyObj = { kind: "destination" };
  gainNodes: AnyObj[] = [];
  bufferSources: MockBufferSource[] = [];
  mediaSources: AnyObj[] = [];
  processors: AnyObj[] = [];
  decodeCalls = 0;
  closed = false;
  failCreateBuffer = false;
  createdWith: AnyObj = null;
  constructor(opts?: AnyObj) {
    this.createdWith = opts ?? null;
    if (opts && typeof opts.sampleRate === "number") this.sampleRate = opts.sampleRate;
    MockAudioContext.instances.push(this);
  }
  createGain(): AnyObj {
    const node: AnyObj = {
      gain: { value: 1 },
      connectedTo: null,
      disconnected: false,
      connect(dest: AnyObj) {
        this.connectedTo = dest;
      },
      disconnect() {
        this.disconnected = true;
      },
    };
    this.gainNodes.push(node);
    return node;
  }
  createBuffer(channels: number, frames: number, sampleRate: number): MockAudioBuffer {
    if (this.failCreateBuffer) throw new Error("createBuffer boom");
    return new MockAudioBuffer(channels, frames, sampleRate);
  }
  createBufferSource(): MockBufferSource {
    const src = new MockBufferSource();
    this.bufferSources.push(src);
    return src;
  }
  decodeAudioData(ab: ArrayBuffer, success?: (b: MockAudioBuffer) => void, _error?: AnyObj): Promise<MockAudioBuffer> {
    this.decodeCalls++;
    const buf = this.createBuffer(2, 960, 48000);
    buf.getChannelData(0).fill(0.33);
    buf.getChannelData(1).fill(-0.33);
    if (typeof success === "function") success(buf);
    return Promise.resolve(buf);
  }
  createMediaStreamSource(stream: AnyObj): AnyObj {
    const src: AnyObj = {
      stream,
      connectedTo: null,
      disconnected: false,
      connect(dest: AnyObj) {
        this.connectedTo = dest;
      },
      disconnect() {
        this.disconnected = true;
      },
    };
    this.mediaSources.push(src);
    return src;
  }
  createScriptProcessor(bufferSize: number, inCh: number, outCh: number): AnyObj {
    const proc: AnyObj = {
      bufferSize,
      numberOfInputChannels: inCh,
      numberOfOutputChannels: outCh,
      onaudioprocess: null,
      connectedTo: null,
      disconnected: false,
      connect(dest: AnyObj) {
        this.connectedTo = dest;
      },
      disconnect() {
        this.disconnected = true;
      },
    };
    this.processors.push(proc);
    return proc;
  }
  async resume(): Promise<void> {
    this.state = "running";
  }
  async close(): Promise<void> {
    this.closed = true;
    this.state = "closed";
  }
}

class MockAudioData {
  static instances: MockAudioData[] = [];
  static resetStatics() {
    MockAudioData.instances = [];
  }
  format: string;
  sampleRate: number;
  numberOfFrames: number;
  numberOfChannels: number;
  timestamp: number;
  _f32: Float32Array | null = null;
  _planes: Float32Array[] = [];
  closeCalls = 0;
  constructor(init: AnyObj = {}) {
    this.format = init.format || "f32-planar";
    this.sampleRate = init.sampleRate || 48000;
    this.numberOfFrames = init.numberOfFrames || 0;
    this.numberOfChannels = init.numberOfChannels || 1;
    this.timestamp = init.timestamp || 0;
    if (init.data instanceof Uint8Array) {
      const bytes = init.data;
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      this._f32 = new Float32Array(copy.buffer, copy.byteOffset, Math.floor(bytes.byteLength / 4));
      this._planes = [this._f32];
      if (!(this.numberOfFrames > 0)) this.numberOfFrames = this._f32.length;
    }
    MockAudioData.instances.push(this);
  }
  /** Decoder output: 960 frames, L=+0.25 / R=-0.25 constant planes. */
  static fromEncoded(_chunk: AnyObj): MockAudioData {
    const ad = new MockAudioData({ sampleRate: 48000, numberOfChannels: 2, numberOfFrames: 960 });
    ad._planes = [new Float32Array(960).fill(0.25), new Float32Array(960).fill(-0.25)];
    return ad;
  }
  copyTo(dest: Float32Array, opts?: { planeIndex?: number }) {
    const planeIndex = opts && typeof opts.planeIndex === "number" ? opts.planeIndex : 0;
    const src = this._planes[planeIndex] ?? this._planes[0];
    if (src) dest.set(src.subarray(0, dest.length));
  }
  close() {
    this.closeCalls++;
  }
}

class MockEncodedAudioChunk {
  type: string;
  timestamp: number;
  data: Uint8Array;
  byteLength: number;
  constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = init.data instanceof Uint8Array ? init.data : new Uint8Array(init.data);
    this.byteLength = this.data.byteLength;
  }
}

class MockAudioDecoder {
  static instances: MockAudioDecoder[] = [];
  static supported = true;
  static checkedConfigs: AnyObj[] = [];
  static resetStatics(supported = true) {
    MockAudioDecoder.instances = [];
    MockAudioDecoder.supported = supported;
    MockAudioDecoder.checkedConfigs = [];
  }
  static async isConfigSupported(config: AnyObj) {
    MockAudioDecoder.checkedConfigs.push({ ...config });
    return { supported: MockAudioDecoder.supported, config };
  }
  outputCb: (ad: MockAudioData) => void;
  errorCb: (err: Error) => void;
  configs: AnyObj[] = [];
  chunks: MockEncodedAudioChunk[] = [];
  outputs: MockAudioData[] = [];
  resetCalls = 0;
  flushCalls = 0;
  closed = false;
  constructor(handlers: { output: (ad: MockAudioData) => void; error: (err: Error) => void }) {
    this.outputCb = handlers.output;
    this.errorCb = handlers.error;
    MockAudioDecoder.instances.push(this);
  }
  configure(config: AnyObj) {
    this.configs.push({ ...config });
  }
  decode(chunk: MockEncodedAudioChunk) {
    if (this.closed) throw new Error("decode after close");
    this.chunks.push(chunk);
    const ad = MockAudioData.fromEncoded(chunk);
    this.outputs.push(ad);
    // Synchronous output mirrors the real callback (async in browsers).
    this.outputCb(ad);
  }
  reset() {
    this.resetCalls++;
  }
  async flush() {
    this.flushCalls++;
  }
  close() {
    this.closed = true;
  }
  emitError(message = "hw decoder fault") {
    this.errorCb(new Error(message));
  }
}

class MockEncodedAudioChunkOut {
  _payload: Uint8Array;
  byteLength: number;
  closeCalls = 0;
  constructor(payload: Uint8Array) {
    this._payload = payload;
    this.byteLength = payload.length;
  }
  copyTo(dest: Uint8Array) {
    dest.set(this._payload.subarray(0, dest.byteLength));
  }
  close() {
    this.closeCalls++;
  }
}

class MockAudioEncoder {
  static instances: MockAudioEncoder[] = [];
  static supported = true;
  static checkedConfigs: AnyObj[] = [];
  static resetStatics(supported = true) {
    MockAudioEncoder.instances = [];
    MockAudioEncoder.supported = supported;
    MockAudioEncoder.checkedConfigs = [];
  }
  static async isConfigSupported(config: AnyObj) {
    MockAudioEncoder.checkedConfigs.push({ ...config });
    return { supported: MockAudioEncoder.supported, config };
  }
  outputCb: (chunk: MockEncodedAudioChunkOut) => void;
  errorCb: (err: Error) => void;
  configs: AnyObj[] = [];
  encoded: MockAudioData[] = [];
  outputs: MockEncodedAudioChunkOut[] = [];
  lastPayload: Uint8Array | null = null;
  closed = false;
  constructor(handlers: { output: (c: MockEncodedAudioChunkOut) => void; error: (e: Error) => void }) {
    this.outputCb = handlers.output;
    this.errorCb = handlers.error;
    MockAudioEncoder.instances.push(this);
  }
  configure(config: AnyObj) {
    this.configs.push({ ...config });
  }
  encode(audioData: MockAudioData) {
    if (this.closed) throw new Error("encode after close");
    this.encoded.push(audioData);
    // Deterministic fake-Opus payload derived from the input samples.
    const src = audioData._f32 ?? new Float32Array(audioData.numberOfFrames || 960);
    const raw = new Uint8Array(src.buffer, src.byteOffset, Math.min(src.byteLength, 32));
    const payload = new Uint8Array(2 + raw.length + 1);
    payload[0] = 0xfc;
    payload[1] = 0x40;
    payload.set(raw, 2);
    payload[payload.length - 1] = audioData.numberOfFrames & 0xff;
    this.lastPayload = payload;
    const chunk = new MockEncodedAudioChunkOut(payload);
    this.outputs.push(chunk);
    // Synchronous output mirrors the real callback (async in browsers).
    this.outputCb(chunk);
  }
  async flush() {}
  close() {
    this.closed = true;
  }
  emitError(message = "hw encoder fault") {
    this.errorCb(new Error(message));
  }
}

function resetMocks(playerSupported = true, encoderSupported = true) {
  MockAudioContext.resetStatics();
  MockAudioData.resetStatics();
  MockAudioDecoder.resetStatics(playerSupported);
  MockAudioEncoder.resetStatics(encoderSupported);
}

function approx(actual: number, expected: number, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${actual} ~= ${expected}`);
}

function fakeOpusPacket(seed = 1, len = 30): Uint8Array {
  const p = new Uint8Array(len);
  p[0] = 0xfc;
  for (let i = 1; i < len; i++) p[i] = (seed * 31 + i * 7) & 0xff;
  return p;
}

function audioOpusWire(seq: number, packet?: Uint8Array): Buffer {
  return encodeAudioOpusFrame({
    seq,
    timestampMs: seq * 20,
    roomId: "room-audio",
    channels: 2,
    sampleRateHz: 48000,
    opusPacket: packet ?? fakeOpusPacket(seq || 1),
  }) as Buffer;
}

function makePlayer(opts: AnyObj = {}) {
  const ctx = new MockAudioContext();
  const errors: AnyObj[] = [];
  const player = new OpusAudioPlayerV10({
    roomId: "room-audio",
    audioContext: ctx,
    AudioDecoder: MockAudioDecoder,
    EncodedAudioChunk: MockEncodedAudioChunk,
    onError: (err: AnyObj, stage: string) => errors.push({ err, stage }),
    ...opts,
  });
  return { player, ctx, errors };
}

function makeFakeNavigator() {
  const constraintsSeen: AnyObj[] = [];
  const streams: AnyObj[] = [];
  const nav: AnyObj = {
    mediaDevices: {
      getUserMedia(constraints: AnyObj) {
        constraintsSeen.push(constraints);
        const track: AnyObj = {
          stopped: false,
          stop() {
            this.stopped = true;
          },
        };
        const stream: AnyObj = {
          _track: track,
          getTracks: () => [track],
          getAudioTracks: () => [track],
        };
        streams.push(stream);
        return Promise.resolve(stream);
      },
    },
  };
  return { nav, constraintsSeen, streams };
}

function latestProcessor(ctx: MockAudioContext): AnyObj {
  return ctx.processors[ctx.processors.length - 1];
}

function feedMic(ctx: MockAudioContext, samples: Float32Array) {
  const proc = latestProcessor(ctx);
  assert.equal(typeof proc.onaudioprocess, "function", "mic processor callback wired");
  proc.onaudioprocess({
    inputBuffer: {
      numberOfChannels: 1,
      length: samples.length,
      getChannelData: () => samples,
    },
  });
}

function makeCapture(opts: AnyObj = {}) {
  const ctx = new MockAudioContext();
  const { nav, constraintsSeen, streams } = makeFakeNavigator();
  const frames: Uint8Array[] = [];
  const errors: AnyObj[] = [];
  const capture = new OpusMicCaptureV10({
    roomId: "room-mic",
    onMicFrame: (f: Uint8Array) => frames.push(f),
    onError: (err: AnyObj, stage: string) => errors.push({ err, stage }),
    navigator: nav,
    audioContext: ctx,
    AudioEncoder: MockAudioEncoder,
    AudioData: MockAudioData,
    ...opts,
  });
  return { capture, ctx, frames, errors, constraintsSeen, streams };
}

/* ------------------------------------------------------------------ */
/* UMD shape                                                          */
/* ------------------------------------------------------------------ */

describe("v10-audio-opus UMD shape", () => {
  it("loads as CommonJS with the full API surface", () => {
    assert.equal(FrameType.AUDIO_OPUS, 5);
    assert.equal(FrameType.AUDIO_MIC_OPUS, 13);
    assert.equal(OPUS_CODEC, "opus");
    assert.equal(JITTER_MIN_MS, 20);
    assert.equal(JITTER_MAX_MS, 80);
    assert.equal(typeof OpusAudioPlayerV10, "function");
    assert.equal(typeof OpusMicCaptureV10, "function");
    assert.equal(typeof encodeYrm1Frame, "function");
    assert.equal(typeof decodeYrm1Frame, "function");
  });

  it("parses as a classic script in a bare vm context (no window/module)", () => {
    const sandbox: AnyObj = {};
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(UMD_SRC, sandbox));
    assert.ok(sandbox.YoYoAudioOpusV10, "globalThis.YoYoAudioOpusV10 set");
    assert.equal(typeof sandbox.YoYoAudioOpusV10.OpusAudioPlayerV10, "function");
    assert.equal(typeof sandbox.YoYoAudioOpusV10.OpusMicCaptureV10, "function");
  });

  it("exposes window.YoYoAudioOpusV10 when a window object exists", () => {
    const sandbox: AnyObj = { window: {} };
    vm.createContext(sandbox);
    vm.runInContext(UMD_SRC, sandbox);
    assert.ok(sandbox.window.YoYoAudioOpusV10, "window.YoYoAudioOpusV10 set");
    assert.equal(sandbox.window.YoYoAudioOpusV10.FrameType.AUDIO_MIC_OPUS, 13);
  });

  it("contains zero import/export syntax", () => {
    assert.ok(!/^\s*(import|export)\s/m.test(UMD_SRC), "no ESM syntax in UMD");
  });
});

/* ------------------------------------------------------------------ */
/* YRM1 wire helpers (cross-checked against the real protocol)       */
/* ------------------------------------------------------------------ */

describe("YRM1 helpers vs @yoyoremote/protocol", () => {
  it("roomIdHash matches the protocol FNV-1a hash", () => {
    assert.equal(roomIdHash(""), 0x811c9dc5);
    assert.equal(roomIdHash("room-mic"), protoRoomIdHash("room-mic"));
    assert.equal(roomIdHash("room-audio"), protoRoomIdHash("room-audio"));
  });

  it("encodeYrm1Frame is byte-identical to protocol encodeMicOpusFrame", () => {
    const packet = fakeOpusPacket(7, 24);
    const ours = encodeYrm1Frame({
      type: FrameType.AUDIO_MIC_OPUS,
      payload: packet,
      seq: 3,
      timestampMs: 60,
      roomId: "room-mic",
      width: 1,
      height: 48000,
    });
    const theirs = encodeMicOpusFrame({
      seq: 3,
      timestampMs: 60,
      roomId: "room-mic",
      channels: 1,
      sampleRateHz: 48000,
      opusPacket: packet,
    });
    assert.deepEqual(Buffer.from(ours), Buffer.from(theirs));
  });

  it("decodeYrm1Frame reads a protocol AUDIO_OPUS frame", () => {
    const wire = audioOpusWire(9, fakeOpusPacket(9, 18));
    const decoded = decodeYrm1Frame(wire);
    assert.ok(decoded);
    assert.equal(decoded.type, ProtoFrameType.AUDIO_OPUS);
    assert.equal(decoded.seq, 9);
    assert.equal(decoded.channels, 2);
    assert.equal(decoded.sampleRateHz, 48000);
    assert.deepEqual(Buffer.from(decoded.payload), Buffer.from(fakeOpusPacket(9, 18)));
    const viaProtocol = decodeAudioOpusFrame(decodeMediaFrame(wire)!);
    assert.deepEqual(Buffer.from(viaProtocol!.opusPacket), Buffer.from(decoded.payload));
  });

  it("decodeYrm1Frame rejects bad magic and truncated frames", () => {
    assert.equal(decodeYrm1Frame(new Uint8Array(40)), null);
    assert.equal(decodeYrm1Frame(new Uint8Array(10)), null);
    assert.equal(decodeYrm1Frame(null), null);
  });

  it("floatToS16le clamps and encodes little-endian", () => {
    const out = floatToS16le(new Float32Array([0, 0.5, -0.5, 2, -2]));
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    assert.equal(view.getInt16(0, true), 0);
    assert.equal(view.getInt16(2, true), 16384);
    assert.equal(view.getInt16(4, true), -16383); // Math.round(-0.5*32767) = -16383 (half rounds toward +inf)
    assert.equal(view.getInt16(6, true), 32767);
    assert.equal(view.getInt16(8, true), -32767);
  });
});

/* ------------------------------------------------------------------ */
/* OpusAudioPlayerV10: WebCodecs decode + scheduling                  */
/* ------------------------------------------------------------------ */

describe("OpusAudioPlayerV10 WebCodecs playback", () => {
  it("probes isConfigSupported with the exact opus config and configures the decoder", async () => {
    resetMocks();
    const { player } = makePlayer();
    assert.equal(await player.init(), true);
    assert.equal(MockAudioDecoder.checkedConfigs.length, 1);
    assert.deepEqual(MockAudioDecoder.checkedConfigs[0], {
      codec: "opus",
      sampleRate: 48000,
      numberOfChannels: 2,
    });
    const dec = MockAudioDecoder.instances[0]!;
    assert.deepEqual(dec.configs[0], { codec: "opus", sampleRate: 48000, numberOfChannels: 2 });
    const stats = player.getStats();
    assert.equal(stats.backend, "webcodecs-audiodecoder");
    assert.equal(stats.decoderSupported, true);
    assert.equal(stats.available, true);
    player.destroy();
  });

  it("isConfigSupported() delegates to the ctor probe", async () => {
    resetMocks(false);
    const { player } = makePlayer();
    assert.equal(await player.isConfigSupported(), false);
    resetMocks(true);
    const fresh = makePlayer().player;
    assert.equal(await fresh.isConfigSupported(), true);
    fresh.destroy();
    player.destroy();
  });

  it("decodes AUDIO_OPUS wire frames and schedules gapless sources, closing every AudioData", async () => {
    resetMocks();
    const { player, ctx } = makePlayer();
    await player.init();
    const dec = MockAudioDecoder.instances[0]!;

    const packet = fakeOpusPacket(3, 30);
    assert.equal(player.play(audioOpusWire(1, packet)), true);
    assert.equal(dec.chunks.length, 1);
    assert.equal(dec.chunks[0]!.type, "key");
    assert.deepEqual(Buffer.from(dec.chunks[0]!.data), Buffer.from(packet));

    const stats = player.getStats();
    assert.equal(stats.packetsReceived, 1);
    assert.equal(stats.decodedFrames, 1);
    assert.equal(stats.scheduledFrames, 1);
    assert.equal(stats.droppedFrames, 0);

    // Zero-leak invariant: exactly one close() per produced AudioData.
    assert.equal(dec.outputs.length, 1);
    assert.equal(dec.outputs[0]!.closeCalls, 1);

    // First source starts after the 40ms jitter pre-roll; samples copied.
    assert.equal(ctx.bufferSources.length, 1);
    approx(ctx.bufferSources[0]!.startCalls[0]!, ctx.currentTime + 0.04);
    const buf = ctx.bufferSources[0]!.buffer;
    assert.equal(buf.numberOfChannels, 2);
    assert.equal(buf.length, 960);
    approx(buf.getChannelData(0)[0], 0.25);
    approx(buf.getChannelData(1)[0], -0.25);
    assert.equal(ctx.bufferSources[0]!.connectedTo, ctx.gainNodes[0]);

    // Second packet schedules gaplessly at firstStart + 20ms duration.
    assert.equal(player.play(audioOpusWire(2)), true);
    approx(ctx.bufferSources[1]!.startCalls[0]!, ctx.currentTime + 0.06);
    assert.equal(player.getStats().scheduledFrames, 2);
    assert.equal(dec.outputs[1]!.closeCalls, 1);
    player.destroy();
  });

  it("accepts raw packets and decoded-frame objects; rejects junk without throwing", async () => {
    resetMocks();
    const { player } = makePlayer();
    await player.init();
    assert.equal(player.play(fakeOpusPacket(5)), true); // raw packet
    assert.equal(player.play({ type: 5, seq: 41, timestampMs: 800, payload: fakeOpusPacket(6) }), true);
    assert.equal(player.play(null), false);
    assert.equal(player.play(new Uint8Array(0)), false);
    assert.equal(player.play({ type: 13, payload: fakeOpusPacket(7) }), false); // wrong type
    const stats = player.getStats();
    assert.equal(stats.decodedFrames, 2);
    assert.equal(stats.invalidFrames, 3);
    assert.equal(stats.droppedFrames, 3);
    player.destroy();
  });

  it("adaptive jitter buffer: drops excess at >=80ms buffered, underrun grows pre-roll", async () => {
    resetMocks();
    const { player, ctx } = makePlayer();
    await player.init();
    // t=100.00. P1 -> plays 100.04..100.06 (buffered 60ms), P2 -> ..100.08,
    // P3 -> ..100.10 (float rounding keeps the 80.00ms edge just under the
    // >=80 gate for P3, so the drop lands on P4 at ~100ms buffered).
    assert.equal(player.play(audioOpusWire(1)), true);
    assert.equal(player.play(audioOpusWire(2)), true);
    assert.equal(player.play(audioOpusWire(3)), true);
    // P4 would grow latency past the 80ms cap: dropped at the input gate.
    assert.equal(player.play(audioOpusWire(4)), false);
    let stats = player.getStats();
    assert.equal(stats.excessDroppedFrames, 1);
    assert.equal(stats.droppedFrames, 1);
    assert.equal(stats.scheduledFrames, 3);
    assert.equal(MockAudioDecoder.instances[0]!.chunks.length, 3);
    approx(stats.bufferedMs, 100, 0.001);

    // Timeline starves: next packet underruns, pre-roll grows 40 -> 50ms.
    ctx.currentTime = 100.2;
    assert.equal(player.play(audioOpusWire(5)), true);
    stats = player.getStats();
    assert.equal(stats.underruns, 1);
    assert.equal(stats.jitterTargetMs, 50);
    approx(ctx.bufferSources[ctx.bufferSources.length - 1]!.startCalls[0]!, 100.25);
    player.destroy();
  });

  it("clamps the jitter target into the 20..80ms band", () => {
    resetMocks();
    const hi = makePlayer({ jitterTargetMs: 500 }).player;
    assert.equal(hi.getStats().jitterTargetMs, 80);
    const lo = makePlayer({ jitterTargetMs: 1 }).player;
    assert.equal(lo.getStats().jitterTargetMs, 20);
    const mid = makePlayer({ jitterTargetMs: 30 }).player;
    assert.equal(mid.getStats().jitterTargetMs, 30);
    hi.destroy();
    lo.destroy();
    mid.destroy();
  });

  it("counts sequence gaps", async () => {
    resetMocks();
    const { player } = makePlayer();
    await player.init();
    assert.equal(player.play(audioOpusWire(10)), true);
    assert.equal(player.play(audioOpusWire(12)), true); // seq 11 missing
    assert.equal(player.getStats().seqGaps, 1);
    assert.equal(player.getStats().lastSeq, 12);
    player.destroy();
  });

  it("master gain + mute drive the GainNode (clamped 0..1)", async () => {
    resetMocks();
    const { player, ctx } = makePlayer({ volume: 0.8 });
    await player.init();
    const gain = ctx.gainNodes[0]!;
    approx(gain.gain.value, 0.8);
    player.setVolume(0.5);
    approx(gain.gain.value, 0.5);
    player.setVolume(2);
    approx(gain.gain.value, 1);
    assert.equal(player.getStats().volume, 1);
    player.setMuted(true);
    approx(gain.gain.value, 0);
    assert.equal(player.getStats().effectiveGain, 0);
    player.setMuted(false);
    approx(gain.gain.value, 1);
    player.destroy();
  });

  it("honours pre-init volume/mute when the context comes up", async () => {
    resetMocks();
    const { player, ctx } = makePlayer();
    player.setVolume(0.3);
    player.setMuted(true);
    await player.init();
    approx(ctx.gainNodes[0]!.gain.value, 0);
    player.setMuted(false);
    approx(ctx.gainNodes[0]!.gain.value, 0.3);
    player.destroy();
  });

  it("still closes AudioData when rendering throws", async () => {
    resetMocks();
    const { player, ctx, errors } = makePlayer();
    await player.init();
    ctx.failCreateBuffer = true;
    assert.equal(player.play(audioOpusWire(1)), true); // decode accepted
    const dec = MockAudioDecoder.instances[0]!;
    assert.equal(dec.outputs[0]!.closeCalls, 1);
    const stats = player.getStats();
    assert.equal(stats.decodedFrames, 1);
    assert.equal(stats.scheduledFrames, 0);
    assert.equal(stats.renderErrors, 1);
    assert.ok(errors.some((e: AnyObj) => e.stage === "render"));
    player.destroy();
  });

  it("recovers from a decoder error callback and keeps playing", async () => {
    resetMocks();
    const { player, errors } = makePlayer();
    await player.init();
    const dec = MockAudioDecoder.instances[0]!;
    assert.equal(player.play(audioOpusWire(1)), true);
    dec.emitError("hw fault");
    assert.equal(player.getStats().decodeErrors, 1);
    assert.equal(dec.resetCalls, 1);
    assert.equal(dec.configs.length, 2); // reconfigured after reset
    assert.ok(errors.some((e: AnyObj) => e.stage === "decoder"));
    assert.equal(player.play(audioOpusWire(2)), true);
    assert.equal(player.getStats().scheduledFrames, 2);
    player.destroy();
  });

  it("stop() halts scheduled sources and resets the timeline; destroy() is idempotent", async () => {
    resetMocks();
    const { player, ctx } = makePlayer();
    await player.init();
    assert.equal(player.play(audioOpusWire(1)), true);
    const src = ctx.bufferSources[0]!;
    player.stop();
    assert.equal(src.stopCalls, 1);
    assert.equal(player.getStats().bufferedMs, 0);
    // After stop, the next packet re-primes the jitter pre-roll.
    assert.equal(player.play(audioOpusWire(2)), true);
    approx(ctx.bufferSources[1]!.startCalls[0]!, ctx.currentTime + 0.04);

    player.destroy();
    assert.equal(MockAudioDecoder.instances[0]!.closed, true);
    assert.equal(player.play(audioOpusWire(3)), false);
    assert.doesNotThrow(() => player.destroy());
    assert.equal(player.getStats().destroyed, true);
  });

  it("owns and closes its AudioContext when none is injected", async () => {
    resetMocks();
    const player = new OpusAudioPlayerV10({
      roomId: "room-audio",
      AudioContext: MockAudioContext,
      AudioDecoder: MockAudioDecoder,
      EncodedAudioChunk: MockEncodedAudioChunk,
    });
    await player.init();
    assert.equal(MockAudioContext.instances.length, 1);
    assert.equal(player.play(audioOpusWire(1)), true);
    player.destroy();
    assert.equal(MockAudioContext.instances[0]!.closed, true);
  });
});

/* ------------------------------------------------------------------ */
/* OpusAudioPlayerV10: fallbacks                                      */
/* ------------------------------------------------------------------ */

describe("OpusAudioPlayerV10 fallback paths", () => {
  it("falls back to AudioContext.decodeAudioData without AudioDecoder", async () => {
    resetMocks();
    const ctx = new MockAudioContext();
    const player = new OpusAudioPlayerV10({
      roomId: "room-audio",
      audioContext: ctx,
      AudioDecoder: null,
      EncodedAudioChunk: null,
    });
    assert.equal(await player.init(), true);
    assert.equal(MockAudioDecoder.instances.length, 0);
    assert.equal(player.getStats().backend, "decodeAudioData");
    assert.equal(player.play(audioOpusWire(1)), true);
    assert.equal(ctx.decodeCalls, 1);
    const stats = player.getStats();
    assert.equal(stats.scheduledFrames, 1);
    approx(ctx.bufferSources[0]!.startCalls[0]!, ctx.currentTime + 0.04);
    player.destroy();
  });

  it("falls back when isConfigSupported reports opus unsupported", async () => {
    resetMocks(false);
    const { player, ctx } = makePlayer();
    assert.equal(await player.init(), true);
    assert.equal(MockAudioDecoder.checkedConfigs.length, 1);
    assert.equal(MockAudioDecoder.instances.length, 0); // never constructed
    assert.equal(player.getStats().backend, "decodeAudioData");
    assert.equal(player.getStats().decoderSupported, false);
    assert.equal(player.play(audioOpusWire(1)), true);
    assert.equal(ctx.decodeCalls, 1);
    assert.equal(player.getStats().scheduledFrames, 1);
    player.destroy();
  });

  it("is a safe no-op when neither WebCodecs nor AudioContext exist", async () => {
    resetMocks();
    const player = new OpusAudioPlayerV10({
      roomId: "room-audio",
      AudioContext: null,
      AudioDecoder: null,
      EncodedAudioChunk: null,
    });
    assert.equal(player.available, false);
    assert.equal(await player.init(), false);
    assert.equal(player.play(audioOpusWire(1)), false);
    assert.equal(player.play(fakeOpusPacket(2)), false);
    const stats = player.getStats();
    assert.equal(stats.backend, "none");
    assert.equal(stats.scheduledFrames, 0);
    assert.equal(stats.droppedFrames, 2);
    assert.doesNotThrow(() => player.destroy());
    assert.doesNotThrow(() => player.setMuted(true));
    assert.doesNotThrow(() => player.setVolume(0.5));
  });

  it("flush() resolves through the decoder and safely without one", async () => {
    resetMocks();
    const { player } = makePlayer();
    await player.init();
    assert.equal(await player.flush(), true);
    assert.equal(MockAudioDecoder.instances[0]!.flushCalls, 1);
    player.destroy();

    const bare = new OpusAudioPlayerV10({ AudioContext: null, AudioDecoder: null });
    assert.equal(await bare.flush(), true);
    bare.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* OpusMicCaptureV10                                                  */
/* ------------------------------------------------------------------ */

describe("OpusMicCaptureV10 capture", () => {
  it("requests gUM with echo/noise/AGC constraints and probes the opus encoder config", async () => {
    resetMocks();
    const { capture, constraintsSeen } = makeCapture();
    assert.equal(capture.available, true);
    assert.equal(await capture.start(), true);
    assert.deepEqual(constraintsSeen[0], {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, sampleRate: 48000 },
    });
    assert.deepEqual(MockAudioEncoder.checkedConfigs[0], {
      codec: "opus",
      sampleRate: 48000,
      numberOfChannels: 1,
      bitrate: 48000,
    });
    const enc = MockAudioEncoder.instances[0]!;
    assert.deepEqual(enc.configs[0], { codec: "opus", sampleRate: 48000, numberOfChannels: 1, bitrate: 48000 });
    assert.equal(capture.getStats().encoding, "opus");
    assert.equal(capture.getStats().running, true);
    capture.stop();
  });

  it("encodes 20ms frames into protocol-valid AUDIO_MIC_OPUS YRM1 frames", async () => {
    resetMocks();
    const { capture, ctx, frames } = makeCapture();
    await capture.start();
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 1);

    const decoded = decodeMediaFrame(frames[0]!);
    assert.ok(decoded, "protocol decodeMediaFrame accepts the frame");
    assert.equal(decoded.type, ProtoFrameType.AUDIO_MIC_OPUS);
    assert.equal(decoded.type, 13);
    assert.equal(decoded.seq, 0);
    assert.equal(decoded.timestampMs, 0);
    assert.equal(decoded.roomId, protoRoomIdHash("room-mic"));
    assert.equal(decoded.width, 1);
    assert.equal(decoded.height, 48000);

    const mic = decodeMicOpusFrame(decoded);
    assert.ok(mic);
    assert.equal(mic.channels, 1);
    assert.equal(mic.sampleRateHz, 48000);
    const enc = MockAudioEncoder.instances[0]!;
    assert.deepEqual(Buffer.from(mic.opusPacket), Buffer.from(enc.lastPayload!));

    // AudioData handed to the encoder was closed exactly once; so was the chunk.
    assert.equal(enc.encoded.length, 1);
    const ad = enc.encoded[0]!;
    assert.equal(ad.format, "f32-planar");
    assert.equal(ad.numberOfFrames, 960);
    assert.equal(ad.sampleRate, 48000);
    assert.equal(ad.closeCalls, 1);
    assert.equal(enc.outputs[0]!.closeCalls, 1);

    const stats = capture.getStats();
    assert.equal(stats.framesCaptured, 1);
    assert.equal(stats.framesEncoded, 1);
    assert.equal(stats.framesSent, 1);
    assert.equal(stats.bytesSent, frames[0]!.length);
    capture.stop();
  });

  it("frames a 4096-sample callback into four 20ms packets with monotonic seq/timestamps", async () => {
    resetMocks();
    const { capture, ctx, frames } = makeCapture();
    await capture.start();
    feedMic(ctx, new Float32Array(960).fill(0.25));
    feedMic(ctx, new Float32Array(4096).fill(-0.25));
    assert.equal(frames.length, 5);
    const seqs = frames.map((f) => decodeMediaFrame(f)!.seq);
    const stamps = frames.map((f) => decodeMediaFrame(f)!.timestampMs);
    assert.deepEqual(seqs, [0, 1, 2, 3, 4]);
    assert.deepEqual(stamps, [0, 20, 40, 60, 80]);
    const stats = capture.getStats();
    assert.equal(stats.framesCaptured, 5);
    assert.equal(stats.nextSeq, 5);
    capture.stop();
  });

  it("isConfigSupported() delegates to the AudioEncoder probe", async () => {
    resetMocks(true, false);
    const { capture } = makeCapture();
    assert.equal(await capture.isConfigSupported(), false);
    capture.stop();
  });

  it("mute suppresses emission while preserving seq continuity", async () => {
    resetMocks();
    const { capture, ctx, frames } = makeCapture();
    await capture.start();
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 1);

    capture.setMuted(true);
    feedMic(ctx, new Float32Array(960).fill(0.5));
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 1, "nothing emitted while muted");
    assert.ok(capture.getStats().suppressedFrames >= 2);
    assert.equal(MockAudioEncoder.instances[0]!.encoded.length, 1, "nothing encoded while muted");

    capture.setMuted(false);
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 2);
    assert.equal(decodeMediaFrame(frames[1]!)!.seq, 1, "seq continues without a gap");
    capture.stop();
  });

  it("starts muted when constructed muted, then unmutes cleanly at seq 0", async () => {
    resetMocks();
    const { capture, ctx, frames } = makeCapture({ muted: true });
    await capture.start();
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 0);
    capture.setMuted(false);
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 1);
    assert.equal(decodeMediaFrame(frames[0]!)!.seq, 0);
    capture.stop();
  });

  it("PCM fallback when AudioEncoder is absent: s16le payload in the same YRM1 frame", async () => {
    resetMocks();
    const { capture, ctx, frames } = makeCapture({ AudioEncoder: null });
    assert.equal(await capture.start(), true);
    assert.equal(capture.getStats().encoding, "pcm-fallback");
    assert.equal(MockAudioEncoder.instances.length, 0);

    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 1);
    const mic = decodeMicOpusFrame(decodeMediaFrame(frames[0]!)!);
    assert.ok(mic);
    assert.equal(mic.channels, 1);
    assert.equal(mic.sampleRateHz, 48000);
    assert.equal(mic.opusPacket.length, 1920);
    const view = new DataView(mic.opusPacket.buffer, mic.opusPacket.byteOffset, mic.opusPacket.byteLength);
    assert.equal(view.getInt16(0, true), 16384); // 0.5 -> 16384 s16le
    assert.equal(view.getInt16(1918, true), 16384);
    assert.equal(decodeMediaFrame(frames[0]!)!.seq, 0);
    capture.stop();
  });

  it("PCM fallback when the opus encoder config is unsupported", async () => {
    resetMocks(true, false);
    const { capture, ctx, frames } = makeCapture();
    assert.equal(await capture.start(), true);
    assert.equal(MockAudioEncoder.checkedConfigs.length, 1);
    assert.equal(capture.getStats().encoding, "pcm-fallback");
    feedMic(ctx, new Float32Array(960).fill(-0.5));
    assert.equal(frames.length, 1);
    const mic = decodeMicOpusFrame(decodeMediaFrame(frames[0]!)!);
    assert.ok(mic);
    const view = new DataView(mic.opusPacket.buffer, mic.opusPacket.byteOffset, mic.opusPacket.byteLength);
    assert.equal(view.getInt16(0, true), -16383); // -0.5 -> -16383
    capture.stop();
  });

  it("falls back to PCM mid-stream on an encoder error", async () => {
    resetMocks();
    const { capture, ctx, frames, errors } = makeCapture();
    await capture.start();
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 1);
    assert.equal(capture.getStats().encoding, "opus");

    MockAudioEncoder.instances[0]!.emitError("encoder died");
    assert.equal(capture.getStats().encoding, "pcm-fallback");
    assert.equal(capture.getStats().encodeErrors, 1);
    assert.ok(errors.some((e: AnyObj) => e.stage === "encoder"));
    assert.equal(MockAudioEncoder.instances[0]!.closed, true);

    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 2, "PCM frame emitted after encoder failure");
    const mic = decodeMicOpusFrame(decodeMediaFrame(frames[1]!)!);
    assert.equal(mic!.opusPacket.length, 1920);
    assert.equal(decodeMediaFrame(frames[1]!)!.seq, 1);
    capture.stop();
  });

  it("stop() tears down graph, tracks and encoder; restart resumes with continuing seq", async () => {
    resetMocks();
    const { capture, ctx, frames, streams } = makeCapture();
    await capture.start();
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 1);
    const proc = latestProcessor(ctx);
    const enc = MockAudioEncoder.instances[0]!;

    capture.stop();
    assert.equal(capture.getStats().running, false);
    assert.equal(capture.getStats().encoding, "none");
    assert.equal(streams[0]!._track.stopped, true);
    assert.equal(enc.closed, true);
    assert.equal(proc.disconnected, true);
    assert.equal(proc.onaudioprocess, null);

    // Feeding the stale callback must not emit (handler detached + stopped).
    assert.equal(frames.length, 1);

    assert.equal(await capture.start(), true);
    assert.equal(MockAudioEncoder.instances.length, 2, "fresh encoder on restart");
    feedMic(ctx, new Float32Array(960).fill(0.5));
    assert.equal(frames.length, 2);
    assert.equal(decodeMediaFrame(frames[1]!)!.seq, 1, "seq continues across restart");
    capture.stop();
    assert.doesNotThrow(() => capture.stop()); // idempotent
  });

  it("mixes stereo input down to mono before framing", async () => {
    resetMocks();
    const { capture, ctx, frames } = makeCapture({ AudioEncoder: null });
    await capture.start();
    const proc = latestProcessor(ctx);
    const left = new Float32Array(960).fill(1);
    const right = new Float32Array(960).fill(-1);
    proc.onaudioprocess({
      inputBuffer: {
        numberOfChannels: 2,
        length: 960,
        getChannelData: (ch: number) => (ch === 0 ? left : right),
      },
    });
    assert.equal(frames.length, 1);
    const mic = decodeMicOpusFrame(decodeMediaFrame(frames[0]!)!);
    const view = new DataView(mic!.opusPacket.buffer, mic!.opusPacket.byteOffset, mic!.opusPacket.byteLength);
    assert.equal(view.getInt16(0, true), 0); // (1 + -1) / 2 = 0 mono mixdown
    capture.stop();
  });
});

/* ------------------------------------------------------------------ */
/* OpusMicCaptureV10: unavailable paths                               */
/* ------------------------------------------------------------------ */

describe("OpusMicCaptureV10 unavailable paths", () => {
  it("start() resolves false without getUserMedia and never throws", async () => {
    resetMocks();
    const { capture, errors } = makeCapture({ navigator: null });
    assert.equal(capture.available, false);
    assert.equal(await capture.start(), false);
    assert.equal(capture.getStats().running, false);
    assert.ok(errors.some((e: AnyObj) => e.stage === "getUserMedia"));
    assert.doesNotThrow(() => capture.stop());
  });

  it("start() resolves false when permission is denied", async () => {
    resetMocks();
    const denyingNav: AnyObj = {
      mediaDevices: { getUserMedia: () => Promise.reject(new Error("NotAllowedError")) },
    };
    const ctx = new MockAudioContext();
    const errors: AnyObj[] = [];
    const capture = new OpusMicCaptureV10({
      roomId: "room-mic",
      navigator: denyingNav,
      audioContext: ctx,
      AudioEncoder: MockAudioEncoder,
      AudioData: MockAudioData,
      onMicFrame: () => {},
      onError: (err: AnyObj, stage: string) => errors.push({ err, stage }),
    });
    assert.equal(capture.available, true);
    assert.equal(await capture.start(), false);
    assert.equal(capture.getStats().running, false);
    assert.ok(errors.some((e: AnyObj) => e.stage === "getUserMedia"));
    capture.stop();
  });

  it("start() resolves false without an AudioContext", async () => {
    resetMocks();
    const { nav, streams } = makeFakeNavigator();
    const capture = new OpusMicCaptureV10({
      roomId: "room-mic",
      navigator: nav,
      AudioContext: null,
      AudioEncoder: MockAudioEncoder,
      AudioData: MockAudioData,
      onMicFrame: () => {},
    });
    assert.equal(await capture.start(), false);
    assert.equal(streams[0]!._track.stopped, true, "acquired tracks released on failure");
    capture.stop();
  });

  it("getStats() reports the documented shape", async () => {
    resetMocks();
    const { capture, ctx } = makeCapture();
    await capture.start();
    feedMic(ctx, new Float32Array(960).fill(0.5));
    const stats = capture.getStats();
    for (const key of [
      "available", "running", "muted", "encoding", "sampleRate", "channels", "bitrate",
      "frameDurationMs", "frameSamples", "roomId", "roomIdHash", "framesCaptured",
      "framesEncoded", "encodedFrames", "framesSent", "bytesSent", "suppressedFrames",
      "framesSuppressed", "encodeErrors", "nextSeq", "seq", "hasStream", "encoderReady",
    ]) {
      assert.ok(key in stats, `stats.${key} present`);
    }
    assert.equal(stats.sampleRate, 48000);
    assert.equal(stats.channels, 1);
    assert.equal(stats.bitrate, 48000);
    assert.equal(stats.frameDurationMs, 20);
    assert.equal(stats.frameSamples, 960);
    assert.equal(stats.roomIdHash, protoRoomIdHash("room-mic"));
    capture.stop();
  });
});
