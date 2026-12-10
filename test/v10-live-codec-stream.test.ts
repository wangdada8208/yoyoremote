/**
 * v10 live multi-codec streaming — REAL ffmpeg 9.0.2 end-to-end.
 *
 * Pushes real 640x360 animated RGBA frames through LiveVideoStreamEncoder
 * (persistent `ffmpeg -f rawvideo … pipe:1`) for H.264 / H.265 / AV1 and
 * verifies clean WebCodecs-ready keyframe framing via the YRP dissector:
 *   H.264 keyframe AU: SPS(7)+PPS(8)+IDR(5),  dissectFrame VIDEO_H264
 *   H.265 keyframe AU: VPS(32)+SPS(33)+PPS(34)+IDR(20), VIDEO_H265
 *   AV1   keyframe AU: Sequence Header OBU,    dissectFrame VIDEO_AV1
 * plus H.264 -> H.265 hot-switching with zero leaked ffmpeg processes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import {
  LiveVideoStreamEncoder,
  AnnexBFrameSplitter,
  HevcAnnexBFrameSplitter,
  IvfAv1FrameSplitter,
  buildLiveFfmpegArgs,
  ffmpegEncoderForLive,
  av1HasSequenceHeader,
  type LiveEncodedFrame,
} from "../packages/agent/src/v10-live-codec-stream.ts";
import { dissectFrame } from "../scripts/yrp-dissector.ts";
import { FrameType, decodeMediaFrame } from "@yoyoremote/protocol";

const W = 640;
const H = 360;
const FPS = 30;
const ROOM = "v10-live-codec-room";

/** Deterministic animated 640x360 RGBA frame (moving gradients + box). */
function makeRgbaFrame(i: number): Uint8Array {
  const buf = new Uint8Array(W * H * 4);
  const bx = (i * 23) % (W - 80);
  const by = (i * 11) % (H - 60);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      buf[o] = (x + i * 7) & 0xff;
      buf[o + 1] = (y + i * 3) & 0xff;
      buf[o + 2] = ((x ^ y) + i * 11) & 0xff;
      buf[o + 3] = 0xff;
    }
  }
  for (let y = by; y < by + 60; y++) {
    for (let x = bx; x < bx + 80; x++) {
      const o = (y * W + x) * 4;
      buf[o] = 255; buf[o + 1] = 200; buf[o + 2] = 0; buf[o + 3] = 255;
    }
  }
  return buf;
}
const FRAMES = Array.from({ length: 24 }, (_, i) => makeRgbaFrame(i));

function ffmpegVersion(): string {
  try {
    return execSync("ffmpeg -hide_banner -version", { encoding: "utf8", timeout: 5000 }).split("\n")[0]!;
  } catch {
    return "";
  }
}

function liveFfmpegPids(): number[] {
  try {
    // Match only real ffmpeg binaries (argv[0] basename), never the
    // `bash -c pgrep …` wrapper whose command line merely mentions ffmpeg.
    const out = execSync(
      "pgrep -x ffmpeg || true",
      { encoding: "utf8", timeout: 5000 },
    );
    return out.split("\n").filter(Boolean).map((l) => parseInt(l, 10)).filter(Number.isFinite);
  } catch {
    return [];
  }
}

async function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what} after ${timeoutMs}ms`);
}

async function collectThrough(
  codec: "h264" | "h265" | "av1",
  pushCount: number,
  wantAtLeast: number,
): Promise<LiveEncodedFrame[]> {
  const frames: LiveEncodedFrame[] = [];
  const enc = new LiveVideoStreamEncoder({ codec, width: W, height: H, fps: FPS, roomId: ROOM });
  enc.onFrame((f) => frames.push(f));
  try {
    for (let i = 0; i < pushCount; i++) enc.pushRgbaFrame(FRAMES[i % FRAMES.length]!);
    assert.ok(enc.pid && enc.pid > 0, `${codec}: ffmpeg child spawned (pid=${enc.pid})`);
    // Streaming proof: frames arrive BEFORE stop() closes stdin.
    await waitFor(() => frames.length >= wantAtLeast, 15000, `${codec} streaming frames`);
    assert.equal(enc.stats.codec, codec);
  } finally {
    await enc.stop();
  }
  // Tail AU flushed on stop.
  await waitFor(() => frames.length >= wantAtLeast, 3000, `${codec} tail flush`);
  assert.equal(enc.stats.running, false);
  assert.equal(enc.pid, null, `${codec}: ffmpeg child reaped after stop`);
  return frames;
}

test("ffmpeg present with libx264/libx265/libsvtav1", () => {
  const v = ffmpegVersion();
  assert.match(v, /ffmpeg version \d+\./, `expected ffmpeg version, got: ${v}`);
  const encs = execSync("ffmpeg -hide_banner -encoders 2>/dev/null | grep -E 'libx264|libx265|libsvtav1'", {
    encoding: "utf8", timeout: 5000,
  });
  assert.match(encs, /libx264/);
  assert.match(encs, /libx265/);
  assert.match(encs, /libsvtav1/);
});

test("buildLiveFfmpegArgs: persistent rawvideo pipe args per codec + HW vendor mapping", () => {
  const h264 = buildLiveFfmpegArgs({ codec: "h264", vendor: "software", width: W, height: H, fps: FPS, bitrateKbps: 2500, gop: 30 });
  assert.ok(h264.includes("libx264"));
  assert.ok(h264.join(" ").includes("-f rawvideo -pix_fmt rgba -s 640x360 -r 30 -i pipe:0"));
  assert.ok(h264.join(" ").includes("-f h264 pipe:1"));
  assert.ok(h264.join(" ").includes("repeat-headers=1"));
  const h265 = buildLiveFfmpegArgs({ codec: "h265", vendor: "software", width: W, height: H, fps: FPS, bitrateKbps: 2500, gop: 30 });
  assert.ok(h265.includes("libx265"));
  assert.ok(h265.join(" ").includes("-f hevc pipe:1"));
  assert.ok(h265.join(" ").includes("keyint=30"));
  const av1 = buildLiveFfmpegArgs({ codec: "av1", vendor: "software", width: W, height: H, fps: FPS, bitrateKbps: 2500, gop: 30 });
  assert.ok(av1.includes("libsvtav1"));
  assert.ok(av1.join(" ").includes("-f ivf pipe:1"));
  // HW vendor selection (arg shape only — no GPU required to build args)
  assert.equal(ffmpegEncoderForLive("h264", "nvenc"), "h264_nvenc");
  assert.equal(ffmpegEncoderForLive("h264", "vaapi"), "h264_vaapi");
  assert.equal(ffmpegEncoderForLive("h264", "qsv"), "h264_qsv");
  assert.equal(ffmpegEncoderForLive("h264", "vulkan"), "h264_vulkan");
  assert.equal(ffmpegEncoderForLive("h265", "nvenc"), "hevc_nvenc");
  assert.equal(ffmpegEncoderForLive("av1", "nvenc"), "av1_nvenc");
});

test("REAL H.264 (libx264): >=5 Annex-B frames, first AU SPS+PPS+IDR, dissectFrame VIDEO_H264", { timeout: 60000 }, async () => {
  const frames = await collectThrough("h264", 12, 5);
  assert.ok(frames.length >= 5, `expected >=5 H.264 frames, got ${frames.length}`);
  for (const f of frames) assert.equal(f.codec, "h264");
  const first = frames[0]!;
  assert.equal(first.keyframe, true, "first H.264 AU must be keyframe");
  // YRM1 envelope
  const decoded = decodeMediaFrame(first.frame);
  assert.ok(decoded);
  assert.equal(decoded.type, FrameType.VIDEO_H264);
  assert.equal(decoded.width, W);
  assert.equal(decoded.height, H);
  // Dissector: SPS(7)+PPS(8)+IDR(5) bundled in ONE keyframe AU.
  const d = dissectFrame(first.frame);
  assert.equal(d.valid, true, `dissectFrame H264 invalid: ${d.error}`);
  assert.equal(d.header!.typeName, "VIDEO_H264");
  const det = d.details as { nalTypes: string[]; hasSps: boolean; hasPps: boolean; hasIdr: boolean };
  assert.equal(det.hasSps, true, `keyframe AU missing SPS: ${det.nalTypes}`);
  assert.equal(det.hasPps, true, `keyframe AU missing PPS: ${det.nalTypes}`);
  assert.equal(det.hasIdr, true, `keyframe AU missing IDR: ${det.nalTypes}`);
  assert.ok(det.nalTypes.indexOf("SPS") < det.nalTypes.indexOf("IDR"));
  assert.ok(det.nalTypes.indexOf("PPS") < det.nalTypes.indexOf("IDR"));
  // Every AU dissects valid; non-key AUs carry a slice NAL.
  for (const f of frames) {
    const dd = dissectFrame(f.frame);
    assert.equal(dd.valid, true, `H264 AU seq=${f.seq} invalid: ${dd.error}`);
    assert.ok((dd.details as { nalCount: number }).nalCount >= 1);
  }
});

test("REAL H.265 (libx265): >=5 Annex-B frames, keyframe VPS+SPS+PPS+IDR, dissectFrame VIDEO_H265", { timeout: 60000 }, async () => {
  const frames = await collectThrough("h265", 12, 5);
  assert.ok(frames.length >= 5, `expected >=5 H.265 frames, got ${frames.length}`);
  for (const f of frames) assert.equal(f.codec, "h265");
  const first = frames[0]!;
  assert.equal(first.keyframe, true, "first H.265 AU must be keyframe");
  const decoded = decodeMediaFrame(first.frame);
  assert.ok(decoded);
  assert.equal(decoded.type, FrameType.VIDEO_H265);
  const d = dissectFrame(first.frame);
  assert.equal(d.valid, true, `dissectFrame H265 invalid: ${d.error}`);
  assert.equal(d.header!.typeName, "VIDEO_H265");
  const det = d.details as { nalTypes: string[]; hasVps: boolean; hasSps: boolean; hasPps: boolean; hasIdr: boolean };
  assert.equal(det.hasVps, true, `keyframe AU missing VPS(32): ${det.nalTypes}`);
  assert.equal(det.hasSps, true, `keyframe AU missing SPS(33): ${det.nalTypes}`);
  assert.equal(det.hasPps, true, `keyframe AU missing PPS(34): ${det.nalTypes}`);
  assert.equal(det.hasIdr, true, `keyframe AU missing IDR(19/20): ${det.nalTypes}`);
  assert.ok(det.nalTypes.indexOf("VPS") < det.nalTypes.indexOf("PPS"));
  for (const f of frames) {
    const dd = dissectFrame(f.frame);
    assert.equal(dd.valid, true, `H265 AU seq=${f.seq} invalid: ${dd.error}`);
  }
});

test("REAL AV1 (libsvtav1): >=3 OBU frames, keyframe has Sequence Header, dissectFrame VIDEO_AV1", { timeout: 90000 }, async () => {
  // SVT-AV1 preset 12 has pipeline depth (lookahead): push a full burst so
  // >=3 temporal units emerge before stdin closes (verified: 24 pushes ->
  // 17 IVF frames pre-close on this ffmpeg build).
  const frames = await collectThrough("av1", 24, 3);
  assert.ok(frames.length >= 3, `expected >=3 AV1 frames, got ${frames.length}`);
  for (const f of frames) assert.equal(f.codec, "av1");
  const first = frames[0]!;
  assert.equal(first.keyframe, true, "first AV1 TU must be keyframe");
  assert.equal(av1HasSequenceHeader(first.data), true, "first AV1 TU missing Sequence Header OBU");
  const decoded = decodeMediaFrame(first.frame);
  assert.ok(decoded);
  assert.equal(decoded.type, FrameType.VIDEO_AV1);
  const d = dissectFrame(first.frame);
  assert.equal(d.valid, true, `dissectFrame AV1 invalid: ${d.error}`);
  assert.equal(d.header!.typeName, "VIDEO_AV1");
  const det = d.details as { obuTypes: string[]; hasSequenceHeader: boolean; obuCount: number };
  assert.equal(det.hasSequenceHeader, true, `AV1 keyframe missing Sequence Header: ${det.obuTypes}`);
  assert.ok(det.obuCount >= 2, `AV1 keyframe should carry TD/SH/FRAME OBUs, got ${det.obuTypes}`);
  for (const f of frames) {
    const dd = dissectFrame(f.frame);
    assert.equal(dd.valid, true, `AV1 TU seq=${f.seq} invalid: ${dd.error}`);
  }
});

test("codec hot-switch H.264 -> H.265 cleanly, tail flush, zero leaked ffmpeg processes", { timeout: 90000 }, async () => {
  const ownedPids: number[] = [];
  const frames: LiveEncodedFrame[] = [];
  const enc = new LiveVideoStreamEncoder({ codec: "h264", width: W, height: H, fps: FPS, roomId: ROOM });
  enc.onFrame((f) => frames.push(f));
  try {
    for (let i = 0; i < 8; i++) enc.pushRgbaFrame(FRAMES[i]!);
    await waitFor(() => frames.length >= 3, 15000, "h264 pre-switch frames");
    const h264pid = enc.pid;
    assert.ok(h264pid);
    ownedPids.push(h264pid);
    const nH264 = frames.length;

    await enc.switchCodec("h265");
    assert.equal(enc.currentCodec, "h265");
    const pid2 = enc.pid;
    assert.ok(pid2 && pid2 !== h264pid, `new ffmpeg pid after switch (old=${h264pid} new=${pid2})`);
    ownedPids.push(pid2);

    for (let i = 8; i < 18; i++) enc.pushRgbaFrame(FRAMES[i % FRAMES.length]!);
    await waitFor(() => frames.filter((f) => f.codec === "h265").length >= 3, 20000, "h265 post-switch frames");

    const h265frames = frames.filter((f) => f.codec === "h265");
    assert.ok(h265frames.length >= 3);
    assert.ok(frames.slice(0, nH264).every((f) => f.codec === "h264"));
    // First H.265 AU after switch is a bundled VPS+SPS+PPS+IDR keyframe.
    const first265 = h265frames[0]!;
    assert.equal(first265.keyframe, true);
    const d = dissectFrame(first265.frame);
    assert.equal(d.valid, true);
    const det = d.details as { hasVps: boolean; hasSps: boolean; hasPps: boolean; hasIdr: boolean };
    assert.deepEqual([det.hasVps, det.hasSps, det.hasPps, det.hasIdr], [true, true, true, true],
      `post-switch H265 keyframe framing incomplete: ${JSON.stringify(det)}`);
  } finally {
    await enc.stop();
  }
  assert.equal(enc.pid, null);
  // Give the OS a beat to reap, then assert no leaks vs. baseline.
  await new Promise((r) => setTimeout(r, 300));
  const after = liveFfmpegPids().filter((p) => ownedPids.includes(p));
  assert.deepEqual(after, [], `leaked ffmpeg processes: ${after}`);
});

test("splitters stream correctly across arbitrary chunk boundaries (unit)", () => {
  // H.264: SPS+PPS+SEI+IDR then P slice, fed 7 bytes at a time.
  const sei = Buffer.from([0, 0, 0, 1, 0x06, 1, 2, 3]);
  const idr = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x65]), Buffer.alloc(64, 0x41)]);
  const pSlice = Buffer.concat([Buffer.from([0, 0, 1, 0x41]), Buffer.alloc(32, 0x42)]);
  const sps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x67]), Buffer.alloc(8, 0x10)]);
  const pps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x68]), Buffer.alloc(4, 0x20)]);
  const whole = Buffer.concat([sps, pps, sei, idr, pSlice]);
  const sp = new AnnexBFrameSplitter("h264");
  const out: { keyframe: boolean; nalTypes: number[] }[] = [];
  for (let i = 0; i < whole.length; i += 7) out.push(...sp.push(whole.subarray(i, i + 7)));
  const tail = sp.flush();
  if (tail) out.push(tail);
  assert.equal(out.length, 2, `expected 2 AUs, got ${out.length} (${JSON.stringify(out.map((o) => o.nalTypes))})`);
  assert.equal(out[0]!.keyframe, true);
  assert.deepEqual(out[0]!.nalTypes, [7, 8, 6, 5]);
  assert.deepEqual(out[1]!.nalTypes, [1]);

  // H.265 splitter sanity via HEVC headers (VPS 0x40, SPS 0x42, PPS 0x44, IDR 0x28)
  const hsp = new HevcAnnexBFrameSplitter();
  const vps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x40, 0x01]), Buffer.alloc(6, 1)]);
  const hsps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x42, 0x01]), Buffer.alloc(6, 2)]);
  const hpps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x44, 0x01]), Buffer.alloc(4, 3)]);
  const hidr = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x28, 0x01]), Buffer.alloc(16, 4)]);
  const hp = Buffer.concat([Buffer.from([0, 0, 1, 0x02, 0x01]), Buffer.alloc(8, 5)]);
  const hpushed = hsp.push(Buffer.concat([vps, hsps, hpps, hidr, hp]));
  const htail = hsp.flush();
  const hAll = [...hpushed, ...(htail ? [htail] : [])];
  assert.equal(hAll.length, 2);
  assert.equal(hAll[0]!.keyframe, true);
  assert.deepEqual(hAll[0]!.nalTypes, [32, 33, 34, 20]);

  // IVF splitter: header + 2 frames (first with Sequence Header OBU type 1: 0x12... )
  const ivf = new IvfAv1FrameSplitter();
  const header = Buffer.alloc(32);
  header.write("DKIF", 0, "ascii");
  // TD OBU: 0x12, size 0. SH OBU: header 0x12? No — type 1 with size flag
  // is (1<<3)|(1<<1) = 0x0A, then LEB128 size, then payload.
  const framePayload = Buffer.from([0x12, 0x00, 0x0a, 0x02, 0xaa, 0xbb]);
  const fh = Buffer.alloc(12);
  fh.writeUInt32LE(framePayload.length, 0);
  const iout = ivf.push(Buffer.concat([header, fh, framePayload]));
  assert.equal(iout.length, 1);
  assert.equal(iout[0]!.keyframe, true);
  assert.equal(av1HasSequenceHeader(framePayload), true);
});

test("pushRgbaFrame validates size; stop() is idempotent with no process", { timeout: 30000 }, async () => {
  const enc = new LiveVideoStreamEncoder({ codec: "h264", width: W, height: H, fps: FPS, roomId: ROOM });
  assert.throws(() => enc.pushRgbaFrame(new Uint8Array(10)), /expected 921600/);
  await enc.stop();
  await enc.stop(); // idempotent
  assert.equal(enc.pid, null);
  assert.equal(enc.stats.running, false);
});
