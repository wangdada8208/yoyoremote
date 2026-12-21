/**
 * YoYoRemote v11 — Audio DSP & Routing tests
 * (`packages/agent/src/v11-audio-dsp-routing.ts`).
 *
 * Proves REAL Float32 PCM signal-processing math (960 samples/frame @48kHz):
 * 80 Hz HPF removes DC / 20 Hz hum while passing 1 kHz; NLMS AEC attenuates
 * correlated far-end echo; ANS suppresses sub-floor noise and opens for
 * speech; AGC2 boosts −45 dBFS toward −24 dBFS and its limiter caps
 * +0 dBFS spikes at −1 dBFS; VAD/DTX suppresses silence with comfort-noise
 * keepalives; NetEq fast-accelerates on overrun and PLC-conceals on
 * underrun; host-mute guarantees unmute on disconnect; per-app mixer math.
 *
 * Run via: TMPDIR=/tmp node --test test/v11-audio-dsp-routing.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AudioDspPipeline,
  AudioRoutingManager,
  NetEqJitterController,
  OPUS_PRESETS,
  V11_AUDIO,
  dbToLinear,
  defaultVirtualAudioDevices,
  framePeak,
  frameRms,
  getOpusPreset,
  linearToDb,
  type AudioDeviceInfo,
  type AudioRoutingBackend,
  type OpusProfileName,
} from "../packages/agent/src/v11-audio-dsp-routing.ts";

const FS = 48000;
const N = 960;

/** Continuous-phase sine frame(s): `tone(440, amp, startSample)` fills one 20 ms frame. */
function tone(freqHz: number, amp: number, startSample = 0, n = N): Float32Array {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * (startSample + i)) / FS);
  }
  return out;
}

function dcFrame(value: number, n = N): Float32Array {
  return new Float32Array(n).fill(value);
}

/** Deterministic uniform noise with the requested RMS (seeded LCG). */
function noiseFrame(rms: number, seed: number, n = N): Float32Array {
  let s = seed >>> 0;
  const out = new Float32Array(n);
  const amp = rms * Math.sqrt(3); // uniform[-a,a] has RMS a/sqrt(3)
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = ((s / 4294967296) * 2 - 1) * amp;
  }
  return out;
}

function meanAbs(frame: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += Math.abs(frame[i]!);
  return frame.length ? sum / frame.length : 0;
}

function near(actual: number, expected: number, tol: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} ±${tol}, got ${actual}`,
  );
}

// ===========================================================================
// Constants & Opus presets
// ===========================================================================

describe("v11 audio constants & Opus presets", () => {
  it("pins 48 kHz / 20 ms / 960 samples and the evidence §4.1 values", () => {
    assert.equal(V11_AUDIO.sampleRateHz, 48000);
    assert.equal(V11_AUDIO.frameMs, 20);
    assert.equal(V11_AUDIO.frameSamples, 960);
    assert.equal(V11_AUDIO.jitterBuffer.minDelayMs, 20);
    assert.equal(V11_AUDIO.jitterBuffer.targetDelayMs, 40);
    assert.equal(V11_AUDIO.apm.agc2.targetLevelDbfs, -24);
  });

  it("desktop_music: 96 kbps stereo, FEC on, DTX off, 20 ms", () => {
    const p = OPUS_PRESETS.desktop_music;
    assert.equal(p.bitrateKbps, 96);
    assert.equal(p.channels, 2);
    assert.equal(p.fec, true);
    assert.equal(p.dtx, false);
    assert.equal(p.frameMs, 20);
  });

  it("voice_chat: 32 kbps mono, FEC on, DTX on, 20 ms", () => {
    const p = OPUS_PRESETS.voice_chat;
    assert.equal(p.bitrateKbps, 32);
    assert.equal(p.channels, 1);
    assert.equal(p.fec, true);
    assert.equal(p.dtx, true);
    assert.equal(p.frameMs, 20);
  });

  it("getOpusPreset returns a defensive copy and rejects unknown names", () => {
    const a = getOpusPreset("voice_chat");
    a.bitrateKbps = 999;
    assert.equal(getOpusPreset("voice_chat").bitrateKbps, 32);
    assert.throws(() => getOpusPreset("loud" as OpusProfileName), RangeError);
  });
});

// ===========================================================================
// HPF — 80 Hz high-pass
// ===========================================================================

describe("AudioDspPipeline HPF (80 Hz)", () => {
  const hpfOnly = () =>
    new AudioDspPipeline({ hpfEnabled: true, aecEnabled: false, ansEnabled: false, agcEnabled: false, vadEnabled: false, dtxEnabled: false });

  it("removes a DC offset after settling", () => {
    const dsp = hpfOnly();
    let last: Float32Array = new Float32Array(N);
    for (let f = 0; f < 20; f++) last = dsp.processFrame(dcFrame(0.5));
    assert.ok(frameRms(last) < 0.005, `DC residual RMS ${frameRms(last)} should be < 0.005`);
    assert.ok(meanAbs(last) < 0.005, `DC residual mean ${meanAbs(last)} should be < 0.005`);
  });

  it("attenuates 20 Hz hum by >16 dB while passing a 1 kHz tone near-unity", () => {
    const hum = hpfOnly();
    let humLast: Float32Array = new Float32Array(N);
    for (let f = 0; f < 20; f++) humLast = hum.processFrame(tone(20, 0.5, f * N));
    const humInRms = 0.5 / Math.SQRT2;
    const humAttenDb = linearToDb(frameRms(humLast) / humInRms);
    assert.ok(humAttenDb < -16, `20 Hz attenuation ${humAttenDb.toFixed(1)} dB should be < -16 dB`);

    const pass = hpfOnly();
    let passLast: Float32Array = new Float32Array(N);
    for (let f = 0; f < 10; f++) passLast = pass.processFrame(tone(1000, 0.4, f * N));
    const ratio = frameRms(passLast) / (0.4 / Math.SQRT2);
    assert.ok(ratio > 0.9 && ratio < 1.1, `1 kHz pass ratio ${ratio.toFixed(3)} should be ~1`);
  });

  it("recovers the tone from DC + tone (rumble) input", () => {
    const dsp = hpfOnly();
    let last: Float32Array = new Float32Array(N);
    for (let f = 0; f < 15; f++) {
      const frame = tone(1000, 0.3, f * N);
      for (let i = 0; i < frame.length; i++) frame[i]! += 0.4; // +DC offset
      last = dsp.processFrame(frame);
    }
    near(frameRms(last), 0.3 / Math.SQRT2, 0.03, "DC+tone output RMS");
    assert.ok(Math.abs(last.reduce((a, b) => a + b, 0) / N) < 0.01, "output mean should be ~0");
  });

  it("rejects malformed frame lengths", () => {
    const dsp = hpfOnly();
    assert.throws(() => dsp.processFrame(new Float32Array(0)), RangeError);
    const stereo = new AudioDspPipeline({ channels: 2, hpfEnabled: false, aecEnabled: false, ansEnabled: false, agcEnabled: false, vadEnabled: false, dtxEnabled: false });
    assert.throws(() => stereo.processFrame(new Float32Array(N + 1)), RangeError);
  });
});

// ===========================================================================
// ANS — adaptive noise gate / spectral floor
// ===========================================================================

describe("AudioDspPipeline ANS (adaptive noise gate)", () => {
  const ansOnly = () =>
    new AudioDspPipeline({ hpfEnabled: false, aecEnabled: false, ansEnabled: true, agcEnabled: false, vadEnabled: false, dtxEnabled: false });

  it("tracks the noise floor and attenuates sub-floor frames", () => {
    const dsp = ansOnly();
    const noiseRms = 0.002; // ≈ −54 dBFS
    for (let f = 0; f < 30; f++) dsp.processFrame(noiseFrame(noiseRms, 1000 + f));
    const stats = dsp.getStats();
    assert.ok(
      stats.noiseFloorDbfs > -62 && stats.noiseFloorDbfs < -46,
      `noise floor ${stats.noiseFloorDbfs.toFixed(1)} dBFS should bracket −54 dBFS`,
    );

    const probe = noiseFrame(noiseRms, 7777);
    const out = dsp.processFrame(probe);
    const ratio = frameRms(out) / frameRms(probe);
    assert.ok(ratio < 0.45, `sub-floor attenuation ratio ${ratio.toFixed(3)} should be < 0.45`);
  });

  it("opens for above-floor speech (440 Hz tone passes after training)", () => {
    const dsp = ansOnly();
    for (let f = 0; f < 30; f++) dsp.processFrame(noiseFrame(0.002, 2000 + f));
    const t1 = tone(440, 0.2, 0);
    const out1 = dsp.processFrame(t1);
    const out2 = dsp.processFrame(tone(440, 0.2, N));
    const inRms = frameRms(t1);
    assert.ok(frameRms(out1) / inRms > 0.35, `first speech frame ratio ${frameRms(out1) / inRms}`);
    assert.ok(frameRms(out2) / inRms > 0.85, `settled speech ratio ${frameRms(out2) / inRms} should be ~1`);
    assert.ok(Number.isFinite(frameRms(out2)));
  });

  it("opening is click-free (bounded sample-to-sample step at burst onset)", () => {
    const dsp = ansOnly();
    for (let f = 0; f < 30; f++) dsp.processFrame(noiseFrame(0.002, 3000 + f));
    const burst = tone(440, 0.2, 0);
    const out = dsp.processFrame(burst);
    let maxInStep = 0;
    let maxOutStep = 0;
    for (let i = 1; i < N; i++) {
      maxInStep = Math.max(maxInStep, Math.abs(burst[i]! - burst[i - 1]!));
      maxOutStep = Math.max(maxOutStep, Math.abs(out[i]! - out[i - 1]!));
    }
    assert.ok(maxOutStep <= maxInStep * 1.5 + 1e-9, `out step ${maxOutStep} vs in step ${maxInStep}`);
  });
});

// ===========================================================================
// AGC2 — gain toward −24 dBFS + peak limiter at −1 dBFS
// ===========================================================================

describe("AudioDspPipeline AGC2 + limiter", () => {
  const agcOnly = (opts = {}) =>
    new AudioDspPipeline({ hpfEnabled: false, aecEnabled: false, ansEnabled: false, agcEnabled: true, vadEnabled: false, dtxEnabled: false, ...opts });

  it("boosts quiet −45 dBFS speech toward −24 dBFS", () => {
    const dsp = agcOnly();
    const amp = dbToLinear(-45) * Math.SQRT2;
    let last: Float32Array = new Float32Array(N);
    for (let f = 0; f < 12; f++) last = dsp.processFrame(tone(440, amp, f * N));
    const outDb = linearToDb(frameRms(last));
    assert.ok(outDb > -29 && outDb < -19, `boosted level ${outDb.toFixed(1)} dBFS should approach −24`);
    assert.ok(dsp.getStats().currentGainDb > 12, `gain ${dsp.getStats().currentGainDb} dB should exceed +12 dB`);
  });

  it("AGC target is configurable (−18 dBFS)", () => {
    const dsp = agcOnly({ agcTargetLevelDbfs: -18, agcMaxGainDb: 30 });
    const amp = dbToLinear(-45) * Math.SQRT2;
    let last: Float32Array = new Float32Array(N);
    for (let f = 0; f < 12; f++) last = dsp.processFrame(tone(440, amp, f * N));
    const outDb = linearToDb(frameRms(last));
    assert.ok(outDb > -21 && outDb < -15, `level ${outDb.toFixed(1)} dBFS should approach −18`);
    dsp.setAgcTargetLevelDbfs(-30);
    assert.equal(dsp.getAgcTargetLevelDbfs(), -30);
  });

  it("limits loud +0 dBFS tones to the −1 dBFS ceiling", () => {
    const dsp = agcOnly();
    let last: Float32Array = new Float32Array(N);
    for (let f = 0; f < 8; f++) last = dsp.processFrame(tone(440, 1.0, f * N));
    const ceiling = dbToLinear(-1);
    assert.ok(framePeak(last) <= ceiling + 1e-6, `peak ${framePeak(last)} should be ≤ ${ceiling}`);
  });

  it("limiter caps isolated +0 dBFS spikes riding on quiet speech (first frame)", () => {
    const dsp = agcOnly();
    const ceiling = dbToLinear(-1);
    for (let trial = 0; trial < 3; trial++) {
      const frame = tone(440, 0.01, trial * N);
      frame[200] = 1.0; frame[201] = -1.0; // +0 dBFS spikes: negligible RMS, huge peak -> limiter must engage
      const out = dsp.processFrame(frame);
      assert.ok(framePeak(out) <= ceiling + 1e-6, `spike trial ${trial}: peak ${framePeak(out)} > ceiling ${ceiling}`);
    }
    assert.ok(dsp.getStats().limiterHits >= 1, "limiter should have engaged");
  });

  it("does not amplify digital silence into audibility beyond the max-gain cap", () => {
    const dsp = agcOnly();
    const out = dsp.processFrame(new Float32Array(N));
    assert.equal(frameRms(out), 0);
  });
});

// ===========================================================================
// VAD + DTX
// ===========================================================================

describe("AudioDspPipeline VAD + DTX", () => {
  const vadOnly = () =>
    new AudioDspPipeline({ hpfEnabled: false, aecEnabled: false, ansEnabled: false, agcEnabled: false, vadEnabled: true, dtxEnabled: true });

  it("detects a 440 Hz tone as speech and sends every frame", () => {
    const dsp = vadOnly();
    for (let f = 0; f < 5; f++) {
      const r = dsp.process(tone(440, 0.2, f * N));
      assert.equal(r.rawSpeech, true, `frame ${f} rawSpeech`);
      assert.equal(r.vadActive, true);
      assert.equal(r.isSpeech, true);
      assert.equal(r.sent, true);
      assert.equal(r.dtxSuppressed, false);
    }
    assert.equal(dsp.getStats().speechFrames, 5);
  });

  it("classifies low-level white noise as non-speech (energy + ZCR)", () => {
    const dsp = vadOnly();
    const r = dsp.process(noiseFrame(0.01, 4242));
    assert.equal(r.rawSpeech, false, "white noise frame should not be speech");
  });

  it("DTX suppresses silence frames and emits periodic comfort-noise keepalives", () => {
    const dsp = vadOnly();
    const results = [];
    for (let f = 0; f < 60; f++) results.push(dsp.process(new Float32Array(N)));
    const sent = results.filter((r) => r.sent);
    const suppressed = results.filter((r) => r.dtxSuppressed);
    // Keepalive every 25 suppressed frames: frames 25 and 50 (1-indexed) are sent.
    assert.equal(sent.length, 2, `expected 2 keepalives in 60 silence frames, got ${sent.length}`);
    assert.equal(suppressed.length, 58);
    for (const r of suppressed) assert.equal(frameRms(r.frame), 0, "suppressed frames are silent");
    for (const r of sent) {
      assert.equal(r.comfortNoise, true);
      const cnRms = frameRms(r.frame);
      assert.ok(cnRms > 0.0002 && cnRms < 0.01, `comfort noise RMS ${cnRms} should be tiny but nonzero`);
    }
    const stats = dsp.getStats();
    assert.equal(stats.dtxSuppressedFrames, 58);
    assert.equal(stats.comfortNoiseFrames, 2);
  });

  it("hangover keeps VAD active briefly after speech, then releases into DTX", () => {
    const dsp = vadOnly();
    for (let f = 0; f < 3; f++) dsp.process(tone(440, 0.2, f * N));
    const tail1 = dsp.process(new Float32Array(N));
    assert.equal(tail1.vadActive, true, "first post-speech frame should be hangover-active");
    let releasedAt = -1;
    for (let f = 1; f < 30; f++) {
      const r = dsp.process(new Float32Array(N));
      if (!r.vadActive && releasedAt < 0) releasedAt = f;
    }
    assert.ok(releasedAt > 0 && releasedAt <= 12, `VAD released after ${releasedAt} silence frames (hangover 180 ms ≈ 9)`);
  });

  it("speech after DTX silence resumes sending immediately", () => {
    const dsp = vadOnly();
    for (let f = 0; f < 10; f++) dsp.process(new Float32Array(N));
    const r = dsp.process(tone(440, 0.2, 0));
    assert.equal(r.sent, true);
    assert.equal(r.dtxSuppressed, false);
    assert.equal(r.vadActive, true);
  });
});

// ===========================================================================
// AEC — NLMS echo cancellation
// ===========================================================================

describe("AudioDspPipeline AEC (NLMS)", () => {
  /** farAt(globalSample) — a continuous 440 Hz far-end tone. */
  const farAt = (g: number) => 0.5 * Math.sin((2 * Math.PI * 440 * g) / FS);

  function echoFrame(startSample: number): Float32Array {
    const out = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const g = startSample + i;
      const delayed1 = g - 37 >= 0 ? farAt(g - 37) : 0;
      const delayed2 = g - 90 >= 0 ? farAt(g - 90) : 0;
      out[i] = 0.6 * delayed1 + 0.15 * delayed2; // two-tap echo path
    }
    return out;
  }

  function farFrame(startSample: number): Float32Array {
    const out = new Float32Array(N);
    for (let i = 0; i < N; i++) out[i] = farAt(startSample + i);
    return out;
  }

  const aecOnly = (enabled = true) =>
    new AudioDspPipeline({ hpfEnabled: false, aecEnabled: enabled, ansEnabled: false, agcEnabled: false, vadEnabled: false, dtxEnabled: false });

  it("attenuates correlated far-end echo (ERLE > 10 dB after convergence)", () => {
    const dsp = aecOnly(true);
    let lastOut: Float32Array = new Float32Array(N);
    let lastMic: Float32Array = new Float32Array(N);
    for (let f = 0; f < 40; f++) {
      lastMic = echoFrame(f * N);
      lastOut = dsp.processFrame(lastMic, farFrame(f * N));
    }
    const erleFrameDb = 10 * Math.log10((frameRms(lastMic) ** 2) / (frameRms(lastOut) ** 2));
    assert.ok(erleFrameDb > 10, `frame ERLE ${erleFrameDb.toFixed(1)} dB should exceed 10 dB`);
    assert.ok(dsp.getStats().erleDb > 8, `cumulative ERLE ${dsp.getStats().erleDb.toFixed(1)} dB`);
    assert.ok(dsp.getStats().echoPathDelayMs > 0, "echo path delay should be estimated");
  });

  it("control: with AEC off the same echo passes through untouched", () => {
    const dsp = aecOnly(false);
    let lastOut: Float32Array = new Float32Array(N);
    let lastMic: Float32Array = new Float32Array(N);
    for (let f = 0; f < 5; f++) {
      lastMic = echoFrame(f * N);
      lastOut = dsp.processFrame(lastMic, farFrame(f * N));
    }
    near(frameRms(lastOut), frameRms(lastMic), 1e-6, "AEC-off echo RMS");
  });

  it("consumes a queued far-end reference (setFarEndReference / analyzeReverseStream)", () => {
    const dsp = aecOnly(true);
    for (let f = 0; f < 40; f++) {
      dsp.analyzeReverseStream(farFrame(f * N));
      dsp.processFrame(echoFrame(f * N));
    }
    const out = dsp.processFrame(echoFrame(40 * N), farFrame(40 * N));
    const mic = echoFrame(40 * N);
    assert.ok(
      frameRms(out) < frameRms(mic) * 0.4,
      `queued-ref AEC output RMS ${frameRms(out)} should be < 40% of echo ${frameRms(mic)}`,
    );
  });

  it("leaves near-end speech untouched when no far-end reference is present", () => {
    const dsp = aecOnly(true);
    const frame = tone(440, 0.3, 0);
    const out = dsp.processFrame(frame); // no far-end supplied
    near(frameRms(out), frameRms(frame), 1e-6, "no-ref speech RMS");
    const silent = dsp.processFrame(tone(440, 0.3, N), new Float32Array(N));
    near(frameRms(silent), frameRms(tone(440, 0.3, N)), 1e-6, "silent-ref speech RMS");
  });

  it("rejects a far-end reference of the wrong length", () => {
    const dsp = aecOnly(true);
    assert.throws(() => dsp.processFrame(tone(440, 0.3, 0), new Float32Array(480)), RangeError);
  });
});

// ===========================================================================
// Full pipeline integration
// ===========================================================================

describe("AudioDspPipeline full chain (defaults)", () => {
  it("quiet speech after noise training is lifted toward −24 dBFS and sent", () => {
    const dsp = new AudioDspPipeline(); // everything on
    for (let f = 0; f < 12; f++) dsp.processFrame(noiseFrame(0.001, 5000 + f));
    const amp = dbToLinear(-45) * Math.SQRT2;
    let last = dsp.process(tone(440, amp, 0));
    for (let f = 1; f < 15; f++) last = dsp.process(tone(440, amp, f * N));
    assert.equal(last.vadActive, true);
    assert.equal(last.sent, true);
    const outDb = linearToDb(frameRms(last.frame));
    assert.ok(outDb > -33, `full-chain quiet speech level ${outDb.toFixed(1)} dBFS should be boosted well above −45`);
  });

  it("loud full-chain tones never exceed the −1 dBFS ceiling on the wire", () => {
    const dsp = new AudioDspPipeline();
    const ceiling = dbToLinear(-1);
    for (let f = 0; f < 10; f++) {
      const r = dsp.process(tone(440, 1.0, f * N));
      assert.ok(framePeak(r.frame) <= ceiling + 1e-6, `frame ${f} peak ${framePeak(r.frame)}`);
    }
  });

  it("stereo frames (2ch × 960) process with per-channel HPF", () => {
    const dsp = new AudioDspPipeline({ channels: 2, aecEnabled: false, ansEnabled: false, agcEnabled: false, vadEnabled: false, dtxEnabled: false });
    const frame = new Float32Array(N * 2);
    for (let f = 0; f < 15; f++) {
      for (let n = 0; n < N; n++) {
        const v = 0.4 + 0.3 * Math.sin((2 * Math.PI * 1000 * (f * N + n)) / FS);
        frame[n * 2] = v;
        frame[n * 2 + 1] = v;
      }
      var out = dsp.processFrame(frame);
    }
    assert.equal(out!.length, N * 2);
    near(frameRms(out!), 0.3 / Math.SQRT2, 0.03, "stereo DC+tone output RMS");
  });

  it("reset() restores pristine state", () => {
    const dsp = new AudioDspPipeline({ hpfEnabled: false, aecEnabled: false, ansEnabled: false, vadEnabled: false, dtxEnabled: false });
    for (let f = 0; f < 6; f++) dsp.processFrame(tone(440, 0.01, f * N));
    assert.ok(dsp.getStats().currentGainDb !== 0 || dsp.getStats().framesProcessed === 6);
    dsp.reset();
    const stats = dsp.getStats();
    assert.equal(stats.framesProcessed, 0);
    assert.equal(stats.currentGainDb, 0);
  });
});

// ===========================================================================
// NetEqJitterController
// ===========================================================================

describe("NetEqJitterController", () => {
  const constFrame = (v: number) => new Float32Array(N).fill(v);

  it("preserves packet order and emits queued frames", () => {
    const jb = new NetEqJitterController({ targetDelayMs: 20 });
    jb.pushPacket({ frame: constFrame(0.1), seq: 0 });
    jb.pushPacket({ frame: constFrame(0.2), seq: 1 });
    jb.pushPacket({ frame: constFrame(0.3), seq: 2 });
    const a = jb.pull();
    const b = jb.pull();
    assert.equal(a.seq, 0);
    assert.equal(b.seq, 1);
    near(frameRms(a.frame), 0.1, 1e-6, "first frame RMS");
    assert.equal(jb.stats().emittedCount, 2);
  });

  it("fast_accelerate shrinks an overrun buffer back to target on pull", () => {
    const jb = new NetEqJitterController({ targetDelayMs: 40 }); // target = 2 frames
    for (let s = 0; s < 6; s++) jb.pushPacket({ frame: constFrame(0.1 * (s + 1)), seq: s });
    const r = jb.pull();
    assert.equal(r.mode, "fast_accelerate");
    assert.equal(r.playbackRate, 1.05);
    assert.equal(r.droppedFrames, 4); // 6 queued -> dropped to target(2) -> emitted 1
    assert.equal(r.seq, 4); // oldest 4 dropped
    assert.equal(jb.stats().fastAccelerateEvents, 1);
    assert.equal(jb.stats().droppedFrames, 4);
  });

  it("expand mode when the buffer sits below target", () => {
    const jb = new NetEqJitterController({ targetDelayMs: 40 });
    jb.pushPacket({ frame: constFrame(0.25), seq: 0 });
    const r = jb.pull();
    assert.equal(r.mode, "expand");
    assert.equal(r.playbackRate, 0.97);
    assert.equal(r.concealed, false);
    near(frameRms(r.frame), 0.25, 1e-6, "expand still emits the real frame");
    assert.equal(jb.stats().expandEvents, 1);
  });

  it("underrun PLC concealment: faded repeat of last frame, decaying streak", () => {
    const jb = new NetEqJitterController({ targetDelayMs: 20 });
    jb.pushPacket({ frame: tone(440, 0.4, 0), seq: 0 });
    const played = jb.pull();
    const plc1 = jb.pull();
    assert.equal(plc1.mode, "plc");
    assert.equal(plc1.concealed, true);
    assert.equal(plc1.plc, true);
    assert.ok(frameRms(plc1.frame) > 0, "PLC frame copies last audio");
    assert.ok(frameRms(plc1.frame) < frameRms(played.frame), "PLC frame is faded vs played");
    const plc2 = jb.pull();
    assert.ok(frameRms(plc2.frame) < frameRms(plc1.frame), "concealment streak decays");
    const stats = jb.stats();
    assert.ok(stats.concealmentEvents >= 2);
    assert.equal(stats.underruns, 2);
    assert.equal(stats.plcEvents, 2);
  });

  it("cold underrun (no history) emits silence PLC without throwing", () => {
    const jb = new NetEqJitterController({});
    const r = jb.pull();
    assert.equal(r.mode, "plc");
    assert.equal(frameRms(r.frame), 0);
    assert.equal(r.frame.length, N);
  });

  it("drops duplicate and late packets by sequence", () => {
    const jb = new NetEqJitterController({ targetDelayMs: 20 });
    assert.equal(jb.pushPacket({ frame: constFrame(0.1), seq: 5 }).action, "buffered");
    assert.equal(jb.pushPacket({ frame: constFrame(0.1), seq: 5 }).action, "dropped_duplicate");
    jb.pull(); // emitted seq 5, expected now 6
    assert.equal(jb.pushPacket({ frame: constFrame(0.1), seq: 5 }).action, "dropped_duplicate");
    assert.equal(jb.pushPacket({ frame: constFrame(0.1), seq: 3 }).action, "dropped_late");
    const stats = jb.stats();
    assert.equal(stats.duplicatePackets, 2);
    assert.equal(stats.latePackets, 1);
  });

  it("counts missing packets from sequence gaps", () => {
    const jb = new NetEqJitterController({ targetDelayMs: 20 });
    jb.pushPacket({ frame: constFrame(0.1), seq: 0 });
    jb.pushPacket({ frame: constFrame(0.1), seq: 3 }); // gap: 1, 2 missing
    assert.equal(jb.stats().missingPackets, 2);
    assert.ok(jb.stats().currentPacketLossRate > 0);
  });

  it("overrun at maxPackets flushes the oldest frame", () => {
    const jb = new NetEqJitterController({ maxPackets: 3, targetDelayMs: 20 });
    jb.pushPacket({ frame: constFrame(0.1), seq: 0 });
    jb.pushPacket({ frame: constFrame(0.2), seq: 1 });
    jb.pushPacket({ frame: constFrame(0.3), seq: 2 });
    const r = jb.pushPacket({ frame: constFrame(0.4), seq: 3 });
    assert.equal(r.action, "flushed_oldest");
    assert.equal(r.bufferedFrames, 3);
    assert.ok(jb.stats().flushes >= 1);
    assert.equal(jb.pull().seq, 1); // seq 0 was flushed
  });

  it("smart-flushes stale packets after a >200 ms timestamp gap", () => {
    const jb = new NetEqJitterController({ targetDelayMs: 20 });
    jb.pushPacket({ frame: constFrame(0.1), seq: 0, timestampMs: 0 });
    jb.pushPacket({ frame: constFrame(0.1), seq: 1, timestampMs: 20 });
    const r = jb.pushPacket({ frame: constFrame(0.1), seq: 2, timestampMs: 520 });
    assert.equal(r.bufferedFrames, 1);
    assert.equal(jb.stats().flushes, 1);
  });

  it("adaptive target stays inside the 20–40 ms band under jitter", () => {
    const jb = new NetEqJitterController({});
    let ts = 0;
    let now = 0;
    for (let s = 0; s < 30; s++) {
      jb.pushPacket({ frame: constFrame(0.1), seq: s, timestampMs: ts }, now);
      ts += 20;
      now += s % 2 === 0 ? 55 : 5; // alternating arrival jitter
    }
    const target = jb.updateTargetDelayFromJitter();
    assert.ok(target >= 20 && target <= 40, `target ${target} ms must stay in [20,40]`);
    assert.equal(jb.stats().targetDelayMs, target);
    assert.ok(jb.stats().avgJitterMs > 0, "jitter estimator should see the injected jitter");
  });

  it("clock-drift estimator: +1000 ppm then EMA toward −1000 ppm", () => {
    const jb = new NetEqJitterController({});
    const ppm1 = jb.updateDriftEstimate(48000, 48048); // played 0.1% fast
    near(ppm1, 1000, 1, "first drift estimate");
    const ppm2 = jb.updateDriftEstimate(48000, 47952);
    near(ppm2, 400, 1, "EMA drift estimate (0.7*1000 + 0.3*−1000)");
    const ppm3 = jb.reportClockSamples(96000, 96048);
    near(ppm3, 500, 0.5, "cumulative played-vs-written drift");
    assert.throws(() => jb.updateDriftEstimate(0, 10), RangeError);
  });

  it("tracks written/played sample counters", () => {
    const jb = new NetEqJitterController({ targetDelayMs: 20 });
    jb.push(constFrame(0.1));
    jb.push(constFrame(0.1));
    jb.pull();
    jb.pull(); // underrun PLC still counts as played
    const stats = jb.stats();
    assert.equal(stats.writtenSamples, 2 * N);
    assert.equal(stats.playedSamples, 2 * N);
  });
});

// ===========================================================================
// AudioRoutingManager — devices, hot-switch retry, host-mute, mixer, Opus
// ===========================================================================

function makeDevice(id: string, flow: "render" | "capture", opts: Partial<AudioDeviceInfo> = {}): AudioDeviceInfo {
  return {
    id,
    flow,
    friendlyName: opts.friendlyName ?? id,
    isVirtual: opts.isVirtual ?? false,
    isDefaultForRole: opts.isDefaultForRole ?? { console: false, multimedia: false, communications: false },
    supports48k16: opts.supports48k16 ?? true,
    volumeControl: opts.volumeControl ?? true,
    minVolume: 0,
    maxVolume: 255,
  };
}

const PHYS_SPK = "physical-speakers";
const PHYS_MIC = "physical-microphone";
const VIRT_SPK = "yoyoremote-virtual-speakers";
const VIRT_MIC = "yoyoremote-virtual-microphone";

function routingDevices(): AudioDeviceInfo[] {
  return [
    makeDevice(PHYS_SPK, "render", {
      friendlyName: "Physical Speakers",
      isDefaultForRole: { console: true, multimedia: true, communications: false },
    }),
    makeDevice("hdmi-output", "render", { friendlyName: "HDMI Output" }),
    makeDevice(PHYS_MIC, "capture", {
      friendlyName: "Physical Microphone",
      isDefaultForRole: { console: false, multimedia: false, communications: true },
    }),
    ...defaultVirtualAudioDevices(),
  ];
}

/** Fake host backend: records every call, with injectable failures. */
class FakeBackend implements AudioRoutingBackend {
  defaults = new Map<string, string>();
  setDefaultCalls: Array<[string, string, string]> = [];
  volumeCalls: Array<[string, number, boolean]> = [];
  substitutionCalls: Array<[boolean, string, string]> = [];
  failNextSetDefaults = 0;
  alwaysFailSetDefaults = false;
  throwOnVolume = false;
  throwOnSetDefault = false;

  constructor() {
    this.defaults.set("render:console", PHYS_SPK);
    this.defaults.set("render:multimedia", PHYS_SPK);
    this.defaults.set("capture:communications", PHYS_MIC);
  }

  getDefaultDeviceId(flow: string, role: string): string | null {
    return this.defaults.get(`${flow}:${role}`) ?? null;
  }

  setDefaultDeviceId(flow: "render" | "capture", role: string, deviceId: string): boolean {
    this.setDefaultCalls.push([flow, role, deviceId]);
    if (this.throwOnSetDefault) throw new Error("backend set-default exploded");
    if (this.alwaysFailSetDefaults) return false;
    if (this.failNextSetDefaults > 0) {
      this.failNextSetDefaults--;
      return false;
    }
    this.defaults.set(`${flow}:${role}`, deviceId);
    return true;
  }

  setChannelVolume(deviceId: string, volume01: number, muted: boolean): boolean {
    this.volumeCalls.push([deviceId, volume01, muted]);
    if (this.throwOnVolume) throw new Error("backend volume exploded");
    return true;
  }

  setCaptureSubstitution(enabled: boolean, virtualRenderId: string, virtualCaptureId: string): boolean {
    this.substitutionCalls.push([enabled, virtualRenderId, virtualCaptureId]);
    return true;
  }
}

describe("AudioRoutingManager device hot-switch (3-retry)", () => {
  it("succeeds after transient failures within 3 attempts", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    backend.failNextSetDefaults = 2;
    const res = mgr.switchDefaultDevice("render", "console", "hdmi-output");
    assert.equal(res.success, true);
    assert.equal(res.attempts, 3);
    assert.equal(backend.setDefaultCalls.length, 3);
    assert.equal(backend.defaults.get("render:console"), "hdmi-output");
    assert.equal(mgr.getStats().switchSuccesses, 1);
  });

  it("gives up after exactly 3 attempts and keeps the old binding on persistent failure", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    backend.alwaysFailSetDefaults = true;
    const res = mgr.switchDefaultDevice("render", "console", "hdmi-output");
    assert.equal(res.success, false);
    assert.equal(res.attempts, 3);
    assert.equal(backend.setDefaultCalls.length, 3);
    assert.equal(backend.defaults.get("render:console"), PHYS_SPK);
    assert.equal(mgr.getStats().switchFailures, 1);
    assert.ok(mgr.getStats().lastError);
  });

  it("follows OS default changes, and skips unchanged bindings", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    const skip = mgr.handleDefaultChanged("render", "console", PHYS_SPK);
    assert.equal(skip.action, "skipped_unchanged");
    assert.equal(skip.attempts, 0);
    const follow = mgr.handleDefaultChanged("render", "console", "hdmi-output");
    assert.equal(follow.action, "followed_default");
    assert.equal(backend.defaults.get("render:console"), "hdmi-output");
  });

  it("endpoint volume/mute reach the backend and local state, with clamping", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    assert.equal(mgr.setSpeakerVolume(0.4, true), true);
    assert.deepEqual(backend.volumeCalls.at(-1), [PHYS_SPK, 0.4, true]);
    assert.equal(mgr.getRoutingState().speakerVolume, 0.4);
    assert.equal(mgr.getRoutingState().speakerMuted, true);
    mgr.setSpeakerVolume(7); // clamps to 1
    assert.equal(mgr.getRoutingState().speakerVolume, 1);
    mgr.setMicMuted(true);
    assert.equal(mgr.getRoutingState().micMuted, true);
    assert.deepEqual(backend.volumeCalls.at(-1), [PHYS_MIC, 1, true]);
  });

  it("capability-gates volume on devices without volumeControl", () => {
    const devices = routingDevices();
    devices.push(makeDevice("spk-no-vol", "render", { volumeControl: false }));
    const mgr = new AudioRoutingManager({ devices });
    mgr.setRouting({ playoutDeviceId: "spk-no-vol" });
    const ok = mgr.setSpeakerVolume(0.5);
    assert.equal(ok, false);
    assert.equal(mgr.getStats().unsupportedVolumeChanges, 1);
    assert.equal(mgr.getRoutingState().speakerVolume, 0.5); // local state still tracks intent
  });
});

describe("AudioRoutingManager host-mute privacy audio (被控端静音)", () => {
  it("engages virtual-sink substitution, mutes physical speakers, restores on disable", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    mgr.setSpeakerVolume(0.7);

    const state = mgr.enableHostMute();
    assert.equal(state, "muted");
    assert.equal(mgr.isHostMuted(), true);
    assert.deepEqual(backend.substitutionCalls.at(-1), [true, VIRT_SPK, VIRT_MIC]);
    assert.equal(backend.defaults.get("render:console"), VIRT_SPK);
    assert.equal(backend.defaults.get("render:multimedia"), VIRT_SPK);
    assert.equal(backend.defaults.get("capture:communications"), VIRT_MIC);
    assert.deepEqual(backend.volumeCalls.at(-1), [PHYS_SPK, 0.7, true]);
    assert.equal(mgr.getRoutingState().playoutToVirtualMic, true);
    const snap = mgr.getHostMuteSnapshot();
    assert.equal(snap?.physicalRenderId, PHYS_SPK);
    assert.equal(snap?.speakerVolume, 0.7);

    // Re-asserting while muted is idempotent.
    assert.equal(mgr.enableHostMute(), "muted");

    mgr.disableHostMute();
    assert.equal(mgr.getHostMuteState(), "off");
    assert.equal(mgr.isHostMuted(), false);
    assert.equal(backend.defaults.get("render:console"), PHYS_SPK);
    assert.equal(backend.defaults.get("capture:communications"), PHYS_MIC);
    assert.deepEqual(backend.volumeCalls.at(-1), [PHYS_SPK, 0.7, false]); // unmuted + volume restored
    assert.deepEqual(backend.substitutionCalls.at(-1), [false, VIRT_SPK, VIRT_MIC]);
    assert.equal(mgr.getHostMuteSnapshot(), null);
    assert.equal(mgr.getRoutingState().speakerMuted, false);
  });

  it("handleDisconnect restores defaults and unmutes the physical speaker", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    mgr.enableHostMute();
    assert.deepEqual(backend.volumeCalls.at(-1), [PHYS_SPK, 1, true]); // muted by host-mute

    const res = mgr.handleDisconnect();
    assert.equal(res.restored, true);
    assert.equal(mgr.getHostMuteState(), "off");
    assert.deepEqual(backend.volumeCalls.at(-1), [PHYS_SPK, 1, false]); // guaranteed unmute
    assert.equal(backend.defaults.get("render:console"), PHYS_SPK);

    // Idempotent: a second disconnect is a harmless no-op.
    const res2 = mgr.handleDisconnect();
    assert.equal(res2.restored, true);
    assert.equal(mgr.getStats().disconnectCleanups, 2);
  });

  it("handleDisconnect NEVER throws even when the backend explodes mid-cleanup", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    mgr.enableHostMute();

    backend.throwOnSetDefault = true;
    backend.throwOnVolume = true;
    const volumeCallsBefore = backend.volumeCalls.length;
    let res: ReturnType<AudioRoutingManager["handleDisconnect"]> | undefined;
    assert.doesNotThrow(() => {
      res = mgr.handleDisconnect();
    });
    assert.equal(mgr.getHostMuteState(), "off");
    assert.equal(mgr.isHostMuted(), false);
    assert.equal(mgr.getHostMuteSnapshot(), null);
    assert.ok(res!.errors.length > 0, "backend failures are reported, not thrown");
    assert.ok(
      backend.volumeCalls.length > volumeCallsBefore,
      "an unmute attempt must reach the backend even under failure",
    );
    assert.ok(
      backend.volumeCalls.some(([id, , muted]) => id === PHYS_SPK && muted === false),
      "unmute (muted=false) was attempted for the physical speaker",
    );
  });

  it("engagement failure lands in error state with snapshot retained; disconnect then cleans up", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    backend.alwaysFailSetDefaults = true;
    assert.throws(() => mgr.enableHostMute(), /enableHostMute failed/);
    assert.equal(mgr.getHostMuteState(), "error");
    assert.ok(mgr.getHostMuteSnapshot(), "snapshot retained for guaranteed cleanup");
    // Physical speaker mute step still ran (volume backend is healthy).
    assert.ok(backend.volumeCalls.some(([id, , muted]) => id === PHYS_SPK && muted === true));

    backend.alwaysFailSetDefaults = false;
    const res = mgr.handleDisconnect();
    assert.equal(res.restored, true);
    assert.equal(mgr.getHostMuteState(), "off");
    assert.ok(backend.volumeCalls.some(([id, , muted]) => id === PHYS_SPK && muted === false));
  });

  it("privacy re-assertion: OS flipping the default back to physical speakers is reverted to the virtual sink", () => {
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({ backend, devices: routingDevices() });
    mgr.enableHostMute();
    // Someone/something flips the OS default to the physical speakers.
    backend.defaults.set("render:console", PHYS_SPK);
    const res = mgr.handleDefaultChanged("render", "console", PHYS_SPK);
    assert.equal(res.action, "reasserted_virtual");
    assert.equal(backend.defaults.get("render:console"), VIRT_SPK);
    mgr.handleDisconnect();
  });

  it("records an auditable transition log", () => {
    const mgr = new AudioRoutingManager({ devices: routingDevices(), now: () => 1234 });
    mgr.enableHostMute();
    mgr.disableHostMute();
    const log = mgr.getTransitionLog();
    assert.ok(log.length >= 3);
    assert.deepEqual(
      log.map((t) => t.to),
      ["engaging", "muted", "restoring", "off"],
    );
    assert.equal(log[0]!.atMs, 1234);
  });

  it("optional disconnect-signal registration wires handleDisconnect", () => {
    let handler: (() => void) | null = null;
    const backend = new FakeBackend();
    const mgr = new AudioRoutingManager({
      backend,
      devices: routingDevices(),
      onDisconnectRegister: (h) => { handler = h; },
    });
    mgr.enableHostMute();
    handler!();
    assert.equal(mgr.getHostMuteState(), "off");
    assert.deepEqual(backend.volumeCalls.at(-1), [PHYS_SPK, 1, false]);
  });
});

describe("AudioRoutingManager per-app mixer (surpasses UU Remote)", () => {
  it("per-app volume + mute shape the mix; desktop master scales everything", () => {
    const mgr = new AudioRoutingManager({ devices: routingDevices() });
    mgr.upsertAppChannel("game", { volume: 0.5 });
    mgr.upsertAppChannel("voice", { volume: 1, muted: true });
    const game = constSamples(0.4);
    const voice = constSamples(0.4);

    let mix = mgr.mixFrames(new Map([["game", game], ["voice", voice]]));
    near(mix[0]!, 0.2, 1e-6, "muted app contributes silence");

    mgr.setAppMuted("voice", false);
    mgr.setAppVolume("voice", 0.25);
    mix = mgr.mixFrames(new Map([["game", game], ["voice", voice]]));
    near(mix[0]!, 0.3, 1e-6, "0.4*0.5 + 0.4*0.25");

    mgr.setDesktopMasterVolume(0.5);
    mix = mgr.mixFrames(new Map([["game", game], ["voice", voice]]));
    near(mix[0]!, 0.15, 1e-6, "desktop master 0.5 scales the sum");

    mgr.setDesktopMasterMuted(true);
    mix = mgr.mixFrames(new Map([["game", game]]));
    near(mix[0]!, 0, 1e-9, "muted desktop master silences the bus");
  });

  it("per-channel (left/right) gains and pan apply to stereo app audio", () => {
    const mgr = new AudioRoutingManager({ devices: routingDevices() });
    mgr.upsertAppChannel("music", { volume: 1, leftVolume: 0.5, rightVolume: 0.25 });
    const stereo = new Float32Array([0.8, 0.8, 0.8, 0.8]);
    const mix = mgr.mixFrames({ music: stereo }, 2);
    near(mix[0]!, 0.4, 1e-6, "left channel gain");
    near(mix[1]!, 0.2, 1e-6, "right channel gain");

    mgr.upsertAppChannel("panned", { volume: 1, pan: -1 });
    const panned = mgr.applyAppGain(new Float32Array([0.5, 0.5]), "panned", 2);
    near(panned[0]!, 0.5, 1e-6, "hard-left pan keeps left");
    near(panned[1]!, 0, 1e-6, "hard-left pan silences right");
  });

  it("applyAppGain honours mute and clamping; unknown apps pass at unity × master", () => {
    const mgr = new AudioRoutingManager({ devices: routingDevices() });
    mgr.upsertAppChannel("game", { volume: 0.5, muted: true });
    assert.equal(frameRms(mgr.applyAppGain(constSamples(0.3), "game")), 0);
    mgr.setAppMuted("game", false);
    near(mgr.applyAppGain(constSamples(0.3), "game")[0]!, 0.15, 1e-6, "unmuted app gain");
    near(mgr.applyAppGain(constSamples(0.3), "never-registered")[0]!, 0.3, 1e-6, "unknown app unity");
    mgr.setAppVolume("game", 42);
    assert.equal(mgr.getAppChannel("game")!.volume, 1); // clamped 0..1
    assert.equal(mgr.removeAppChannel("game"), true);
    assert.equal(mgr.getAppChannel("game"), null);
  });

  it("mixer hard-clamps over-unity sums and counts clipped samples", () => {
    const mgr = new AudioRoutingManager({ devices: routingDevices() });
    mgr.upsertAppChannel("a", { volume: 1 });
    mgr.upsertAppChannel("b", { volume: 1 });
    const mix = mgr.mixFrames(new Map([["a", constSamples(0.8, 4)], ["b", constSamples(0.8, 4)]]));
    assert.equal(mix[0], 1);
    assert.ok(mgr.getStats().clippedMixerSamples >= 4);
  });
});

function constSamples(v: number, n = N): Float32Array {
  return new Float32Array(n).fill(v);
}

describe("AudioRoutingManager Opus profiles & signalling", () => {
  it("setOpusProfile switches presets and emits opus-config messages", () => {
    const messages: unknown[] = [];
    const mgr = new AudioRoutingManager({
      devices: routingDevices(),
      onMessage: (m) => messages.push(m),
    });
    const preset = mgr.setOpusProfile("desktop_music");
    assert.equal(preset.bitrateKbps, 96);
    assert.equal(preset.channels, 2);
    assert.equal(mgr.getOpusProfileName(), "desktop_music");
    const voice = mgr.setOpusProfile("voice_chat");
    assert.equal(voice.bitrateKbps, 32);
    assert.equal(voice.dtx, true);
    assert.ok(messages.some((m) => (m as { t: string }).t === "opus-config"));
    assert.throws(() => mgr.setOpusProfile("ultra" as OpusProfileName), RangeError);
  });

  it("emits devices and set-volume signalling messages", () => {
    const seen: string[] = [];
    const mgr = new AudioRoutingManager({
      devices: routingDevices(),
      onMessage: (m) => seen.push(m.t),
    });
    mgr.registerDevices(routingDevices());
    mgr.setSpeakerMuted(true);
    mgr.setMicVolume(0.3);
    assert.ok(seen.includes("devices"));
    assert.ok(seen.includes("set-volume"));
  });

  it("buildStatsMessage wraps APM + jitter stats", () => {
    const mgr = new AudioRoutingManager({ devices: routingDevices() });
    const dsp = new AudioDspPipeline({ hpfEnabled: false, aecEnabled: false, ansEnabled: false, agcEnabled: false, vadEnabled: false, dtxEnabled: false });
    dsp.processFrame(tone(440, 0.2, 0));
    const jb = new NetEqJitterController({});
    const msg = mgr.buildStatsMessage(dsp.getStats(), jb.stats());
    assert.equal(msg.t, "stats");
    if (msg.t === "stats") {
      assert.equal(msg.jitter.targetDelayMs, 40);
      assert.equal((msg.apm as unknown as { framesProcessed: number }).framesProcessed, 1);
    }
  });
});
