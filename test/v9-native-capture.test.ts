/**
 * v9 native capture engine tests.
 *
 * All platform probes are injected (`run`/`exists`/`env`/`platform`) so the
 * suite is deterministic on any host: Linux Wayland/X11/headless, Windows
 * DXGI/GDI, macOS ScreenCaptureKit/AVFoundation + TCC denial, and the
 * universal synthetic fallback.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AdaptiveCaptureRing,
  NativeCaptureAdapter,
  NativeCaptureManager,
  buildCaptureCommand,
  createNativeCapture,
  detectCaptureBackends,
  normalizeCaptureBackend,
  selectNativeCaptureKind,
} from "../packages/agent/src/v9-native-capture.ts";
import type { ProbeRunner } from "../packages/agent/src/v9-native-capture.ts";
import { isHostDriverStatusMsg } from "../packages/protocol/src/v9-types.ts";

interface FakeHostOpts {
  ffmpeg: boolean;
  devices?: string[];
  gst?: boolean;
  pw?: boolean;
  dxgiHelper?: boolean;
  sckHelper?: boolean;
}

/** Deterministic probe runner simulating a foreign host's tool inventory. */
function fakeRunner(o: FakeHostOpts): ProbeRunner {
  const devices = o.devices ?? [];
  return (cmd, args) => {
    const joined = args.join(" ");
    if (cmd === "ffmpeg" && joined.includes("-devices")) {
      return o.ffmpeg
        ? { ok: true, stdout: `Devices:\n${devices.map((d) => ` ${d} grab device`).join("\n")}\n` }
        : { ok: false, stdout: "" };
    }
    if (cmd === "ffmpeg" && joined.includes("-version")) return { ok: o.ffmpeg };
    if (cmd === "gst-launch-1.0") return { ok: !!o.gst, stdout: o.gst ? "gst-launch-1.0 version 1.24" : "" };
    if (cmd === "pw-cli") return { ok: !!o.pw, stdout: o.pw ? "info ok" : "" };
    if (cmd.includes("dxgi-helper")) return { ok: !!o.dxgiHelper, stdout: o.dxgiHelper ? "probe ok" : "" };
    if (cmd.includes("screencapturekit-helper")) return { ok: !!o.sckHelper, stdout: o.sckHelper ? "probe ok" : "" };
    return { ok: false };
  };
}

const noFiles = () => false;
const frame = (v: number, len = 16) => new Uint8Array(len).fill(v);

// ---------------------------------------------------------------------------
// Backend selection priority
// ---------------------------------------------------------------------------

describe("detectCaptureBackends — Linux", () => {
  it("prefers PipeWire on Wayland over x11grab and kmsgrab", () => {
    const r = detectCaptureBackends({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":0" },
      run: fakeRunner({ ffmpeg: true, devices: ["x11grab", "kmsgrab"], gst: true, pw: true }),
      exists: () => true,
    });
    assert.equal(r.sessionKind, "wayland");
    assert.equal(r.selected, "pipewire");
    assert.equal(r.selectedBackend, "pipewire");
    assert.equal(r.syntheticFallback, false);
    assert.deepEqual(r.availableBackends.slice().sort(), ["kmsgrab", "pipewire", "synthetic", "x11grab"]);
    const pw = r.backends.find((b) => b.kind === "pipewire")!;
    assert.equal(pw.zeroCopy, true);
    assert.equal(pw.tool, "gst-launch-1.0");
  });

  it("falls back to x11grab on X11 when Wayland/PipeWire is absent", () => {
    const r = detectCaptureBackends({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: fakeRunner({ ffmpeg: true, devices: ["x11grab", "kmsgrab"], gst: false, pw: false }),
      exists: () => true,
    });
    assert.equal(r.sessionKind, "x11");
    assert.equal(r.selected, "x11grab");
  });

  it("uses kmsgrab when only DRM/KMS grab is available", () => {
    const r = detectCaptureBackends({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: fakeRunner({ ffmpeg: true, devices: ["kmsgrab"] }),
      exists: (p) => p === "/dev/dri/card0",
    });
    assert.equal(r.selected, "kmsgrab");
    assert.equal(r.backends.find((b) => b.kind === "x11grab")!.available, false);
  });

  it("headless session (no DISPLAY/WAYLAND_DISPLAY, no DRM) falls back to synthetic", () => {
    const r = detectCaptureBackends({
      platform: "linux",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["x11grab", "kmsgrab"], gst: true, pw: true }),
      exists: noFiles,
    });
    assert.equal(r.sessionKind, "headless");
    assert.equal(r.selected, "synthetic");
    assert.equal(r.syntheticFallback, true);
    assert.ok(r.warnings.some((w) => w.includes("headless")));
    assert.ok(r.warnings.some((w) => w.includes("synthetic fallback")));
  });

  it("Wayland without pw-cli/gst does not select pipewire", () => {
    const r = detectCaptureBackends({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      run: fakeRunner({ ffmpeg: true, devices: ["x11grab"], gst: true, pw: false }),
      exists: noFiles,
    });
    assert.equal(r.backends.find((b) => b.kind === "pipewire")!.available, false);
    assert.equal(r.selected, "synthetic");
  });

  it("YOYO_CAPTURE forces a lower-priority backend when available", () => {
    const r = detectCaptureBackends({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":0", YOYO_CAPTURE: "x11" },
      run: fakeRunner({ ffmpeg: true, devices: ["x11grab"], gst: true, pw: true }),
      exists: noFiles,
    });
    assert.equal(r.selected, "x11grab");
  });

  it("forced-but-unavailable backend falls back to synthetic with a warning", () => {
    const r = detectCaptureBackends({
      platform: "linux",
      env: { DISPLAY: ":0", YOYO_CAPTURE: "pipewire" },
      run: fakeRunner({ ffmpeg: true, devices: ["x11grab"] }),
      exists: noFiles,
    });
    assert.equal(r.selected, "synthetic");
    assert.ok(r.warnings.some((w) => w.includes("YOYO_CAPTURE") && w.includes("synthetic fallback")));
  });
});

describe("detectCaptureBackends — Windows", () => {
  it("prefers ddagrab (DXGI helper) over gdigrab", () => {
    const r = detectCaptureBackends({
      platform: "win32",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["gdigrab"], dxgiHelper: true }),
      exists: noFiles,
    });
    assert.equal(r.platform, "windows");
    assert.equal(r.selected, "ddagrab");
    assert.equal(r.backends.find((b) => b.kind === "ddagrab")!.zeroCopy, true);
    assert.equal(r.backends.find((b) => b.kind === "gdigrab")!.available, true);
  });

  it("uses gdigrab when the DXGI helper is missing", () => {
    const r = detectCaptureBackends({
      platform: "windows",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["gdigrab"], dxgiHelper: false }),
      exists: noFiles,
    });
    assert.equal(r.selected, "gdigrab");
  });

  it("synthetic when neither DXGI helper nor ffmpeg gdigrab exists", () => {
    const r = detectCaptureBackends({
      platform: "windows",
      env: {},
      run: fakeRunner({ ffmpeg: false, devices: [] }),
      exists: noFiles,
    });
    assert.equal(r.selected, "synthetic");
    assert.ok(r.availableBackends.includes("synthetic"));
  });
});

describe("detectCaptureBackends — macOS", () => {
  it("prefers screencapturekit over avfoundation", () => {
    const r = detectCaptureBackends({
      platform: "darwin",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["avfoundation"], sckHelper: true }),
      exists: noFiles,
    });
    assert.equal(r.platform, "macos");
    assert.equal(r.selected, "screencapturekit");
    assert.equal(r.backends.find((b) => b.kind === "screencapturekit")!.zeroCopy, true);
  });

  it("uses avfoundation when the SCK helper is missing", () => {
    const r = detectCaptureBackends({
      platform: "darwin",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["avfoundation"], sckHelper: false }),
      exists: noFiles,
    });
    assert.equal(r.selected, "avfoundation");
  });

  it("TCC Screen Recording denied forces synthetic with a remediation warning", () => {
    const r = detectCaptureBackends({
      platform: "darwin",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["avfoundation"], sckHelper: true }),
      exists: noFiles,
      screenRecording: "denied",
    });
    assert.equal(r.selected, "synthetic");
    assert.equal(r.backends.find((b) => b.kind === "screencapturekit")!.available, false);
    assert.equal(r.backends.find((b) => b.kind === "avfoundation")!.available, false);
    assert.ok(r.warnings.some((w) => w.includes("Screen Recording")));
    const reason = r.backends.find((b) => b.kind === "avfoundation")!.reason ?? "";
    assert.ok(reason.includes("System Settings"));
  });
});

describe("detectCaptureBackends — misc", () => {
  it("unknown platform only offers synthetic", () => {
    const r = detectCaptureBackends({
      platform: "freebsd",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["x11grab", "gdigrab", "avfoundation"] }),
      exists: () => true,
    });
    assert.equal(r.platform, "unknown");
    assert.equal(r.selected, "synthetic");
    assert.deepEqual(r.availableBackends, ["synthetic"]);
  });

  it("reports DPI scale + HDR from opts/env", () => {
    const run = fakeRunner({ ffmpeg: false });
    const a = detectCaptureBackends({ platform: "linux", env: {}, run, exists: noFiles, scaleFactor: 2, hdrCapable: true });
    assert.equal(a.scaleFactor, 2);
    assert.equal(a.hdrCapable, true);
    assert.equal(a.hdr, true);
    const b = detectCaptureBackends({ platform: "linux", env: { YOYO_HDR_CAPABLE: "1", GDK_SCALE: "2" }, run, exists: noFiles });
    assert.equal(b.scaleFactor, 2);
    assert.equal(b.hdrCapable, true);
    const c = detectCaptureBackends({ platform: "linux", env: {}, run, exists: noFiles });
    assert.equal(c.scaleFactor, 1);
    assert.equal(c.hdrCapable, false);
  });

  it("selectNativeCaptureKind mirrors detectCaptureBackends().selected", () => {
    const kind = selectNativeCaptureKind(
      "win32",
      {},
      { run: fakeRunner({ ffmpeg: true, devices: ["gdigrab"] }), exists: noFiles },
    );
    assert.equal(kind, "gdigrab");
  });

  it("real local probe (no injection) returns a sane report with synthetic always available", () => {
    const r = detectCaptureBackends();
    assert.ok(["linux", "windows", "macos", "unknown"].includes(r.platform));
    assert.ok(r.availableBackends.includes("synthetic"));
    assert.ok(r.backends.some((b) => b.kind === r.selected));
    assert.ok(r.scaleFactor > 0);
  });

  it("normalizeCaptureBackend maps evidence aliases", () => {
    assert.equal(normalizeCaptureBackend("x11"), "x11grab");
    assert.equal(normalizeCaptureBackend("wayland"), "pipewire");
    assert.equal(normalizeCaptureBackend("wayland-pipewire"), "pipewire");
    assert.equal(normalizeCaptureBackend("dxgi"), "ddagrab");
    assert.equal(normalizeCaptureBackend("sck"), "screencapturekit");
    assert.equal(normalizeCaptureBackend("screen.capturekit"), "screencapturekit");
    assert.equal(normalizeCaptureBackend("nope"), null);
  });
});

// ---------------------------------------------------------------------------
// buildCaptureCommand
// ---------------------------------------------------------------------------

describe("buildCaptureCommand", () => {
  it("x11grab: exact ffmpeg argv with fps, cursor, offset, crop and pix_fmt", () => {
    const c = buildCaptureCommand("x11grab", {
      width: 1920, height: 1080, fps: 60, display: ":0", cursor: true,
      displayOffset: { x: 100, y: 50 }, pixelFormat: "rgba",
      crop: { x: 10, y: 20, width: 640, height: 360 },
    });
    assert.equal(c.cmd, "ffmpeg");
    assert.equal(c.shell, false);
    assert.deepEqual(c.args, [
      "-hide_banner", "-loglevel", "error", "-fflags", "nobuffer",
      "-f", "x11grab", "-framerate", "60", "-draw_mouse", "1",
      "-video_size", "1920x1080", "-i", ":0+100,50",
      "-vf", "crop=640:360:10:20,format=rgba",
      "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
    ]);
    assert.equal(c.width, 640);
    assert.equal(c.height, 360);
    assert.equal(c.fps, 60);
    assert.equal(c.cursor, true);
    assert.deepEqual(c.crop, { x: 10, y: 20, width: 640, height: 360 });
  });

  it("x11grab defaults: 1280x720@30, cursor off, :0", () => {
    const c = buildCaptureCommand("x11", {});
    assert.equal(c.backend, "x11grab");
    assert.ok(c.args.includes("1280x720"));
    assert.ok(c.args.includes("30"));
    assert.ok(c.args.includes(":0"));
    assert.equal(c.args[c.args.indexOf("-draw_mouse") + 1], "0");
  });

  it("gdigrab: desktop input with offset_x/offset_y and draw_mouse", () => {
    const c = buildCaptureCommand("gdigrab", {
      width: 2560, height: 1440, fps: 120, cursor: false,
      offsetX: 2560, offsetY: 0, pixelFormat: "bgra",
    });
    assert.equal(c.cmd, "ffmpeg");
    assert.ok(c.args.includes("gdigrab"));
    assert.equal(c.args[c.args.indexOf("-offset_x") + 1], "2560");
    assert.equal(c.args[c.args.indexOf("-offset_y") + 1], "0");
    assert.ok(c.args.includes("desktop"));
    assert.equal(c.pixelFormat, "bgra");
    assert.equal(c.fps, 120);
  });

  it("avfoundation: <idx>:none input with capture_cursor", () => {
    const c = buildCaptureCommand("avfoundation", { width: 1920, height: 1080, fps: 60, cursor: true });
    assert.ok(c.args.includes("avfoundation"));
    assert.ok(c.args.includes("1:none"));
    assert.equal(c.args[c.args.indexOf("-capture_cursor") + 1], "1");
    assert.equal(c.args[c.args.indexOf("-video_size") + 1], "1920x1080");
  });

  it("pipewire: gst-launch pipewiresrc caps carry format/size/framerate; crop via videocrop", () => {
    const c = buildCaptureCommand("pipewire", {
      width: 1920, height: 1080, fps: 60, cursor: true, nodeId: "42",
      fullWidth: 1920, fullHeight: 1080,
      crop: { x: 100, y: 50, width: 1280, height: 720 },
    });
    assert.equal(c.cmd, "gst-launch-1.0");
    assert.ok(c.args.some((a) => a.includes("pipewiresrc path=42")));
    assert.ok(c.args.some((a) => a.includes("do-timestamp=true")));
    assert.ok(c.args.includes("show-cursor=true"));
    assert.ok(c.args.some((a) => a.includes("videocrop left=100 top=50 right=540 bottom=310")));
    assert.ok(c.args.some((a) => a.includes("video/x-raw,format=RGBA,width=1280,height=720,framerate=60/1")));
    assert.equal(c.args[c.args.length - 1], "fdsink fd=1");
    assert.equal(c.width, 1280);
    assert.equal(c.zeroCopy, true);
  });

  it("pipewire without crop/cursor emits no videocrop/show-cursor and uses display offset as crop", () => {
    const plain = buildCaptureCommand("wayland", { width: 800, height: 600, fps: 30 });
    assert.ok(!plain.args.some((a) => a.includes("videocrop")));
    assert.ok(!plain.args.some((a) => a.includes("show-cursor")));
    assert.ok(plain.args.some((a) => a.includes("format=RGBA,width=800,height=600,framerate=30/1")));
    assert.ok(plain.args.some((a) => a.includes("pipewiresrc path=0")));

    const off = buildCaptureCommand("pipewire", { displayOffset: { x: 40, y: 30 } });
    assert.ok(off.args.some((a) => a.includes("videocrop left=40 top=30")));
  });

  it("kmsgrab: DRM device + hwdownload, connector/plane passthrough, cursor reported false", () => {
    const c = buildCaptureCommand("kmsgrab", {
      fps: 60, driDevice: "/dev/dri/card1", connectorId: 77, planeId: 5, cursor: true,
    });
    assert.ok(c.args.includes("kmsgrab"));
    assert.equal(c.args[c.args.indexOf("-device") + 1], "/dev/dri/card1");
    assert.equal(c.args[c.args.indexOf("-connector_id") + 1], "77");
    assert.equal(c.args[c.args.indexOf("-plane_id") + 1], "5");
    assert.ok(c.args.some((a) => a.includes("hwdownload,format=rgba")));
    assert.equal(c.cursor, false);
  });

  it("ddagrab: helper argv with fps/size/format/cursor/crop/offset", () => {
    const c = buildCaptureCommand("dxgi", {
      width: 2560, height: 1440, fps: 144, cursor: true, pixelFormat: "bgra",
      displayOffset: { x: 2560, y: 0 }, crop: { x: 0, y: 0, width: 1920, height: 1080 },
      dxgiHelperPath: "C:\\yoyo\\yoyo-dxgi-helper.exe",
    });
    assert.equal(c.cmd, "C:\\yoyo\\yoyo-dxgi-helper.exe");
    assert.equal(c.args[c.args.indexOf("--fps") + 1], "144");
    assert.equal(c.args[c.args.indexOf("--width") + 1], "2560");
    assert.ok(c.args.includes("--cursor=true"));
    assert.equal(c.args[c.args.indexOf("--crop") + 1], "0,0,1920,1080");
    assert.equal(c.args[c.args.indexOf("--offset-x") + 1], "2560");
    assert.equal(c.args[c.args.length - 1], "--stdout");
    assert.equal(c.width, 1920);
    assert.equal(c.zeroCopy, true);
  });

  it("screencapturekit: helper argv with captures-audio=false and display", () => {
    const c = buildCaptureCommand("sck", {
      width: 3024, height: 1964, fps: 60, cursor: false, display: "1",
    });
    assert.equal(c.backend, "screencapturekit");
    assert.ok(c.cmd.includes("screencapturekit-helper"));
    assert.ok(c.args.includes("--captures-audio=false"));
    assert.ok(c.args.includes("--cursor=false"));
    assert.equal(c.args[c.args.indexOf("--display") + 1], "1");
  });

  it("synthetic: no child process tool, geometry-only argv", () => {
    const c = buildCaptureCommand("synthetic", { width: 640, height: 480, fps: 15 });
    assert.equal(c.cmd, "synthetic");
    assert.equal(c.tool, "synthetic");
    assert.equal(c.zeroCopy, false);
    assert.deepEqual(c.args, ["--width", "640", "--height", "480", "--fps", "15"]);
  });

  it("rejects unknown backends and invalid geometry/fps", () => {
    assert.throws(() => buildCaptureCommand("vnc", {}), RangeError);
    assert.throws(() => buildCaptureCommand("auto", {}), RangeError);
    assert.throws(() => buildCaptureCommand("x11grab", { fps: 0 }), RangeError);
    assert.throws(() => buildCaptureCommand("x11grab", { fps: 500 }), RangeError);
    assert.throws(() => buildCaptureCommand("x11grab", { width: 0 }), RangeError);
    assert.throws(() => buildCaptureCommand("x11grab", { crop: { x: -1, y: 0, width: 10, height: 10 } }), RangeError);
    assert.throws(() => buildCaptureCommand("x11grab", { crop: { width: 0, height: 10 } }), RangeError);
  });
});

// ---------------------------------------------------------------------------
// AdaptiveCaptureRing
// ---------------------------------------------------------------------------

describe("AdaptiveCaptureRing", () => {
  it("triple-buffer drops oldest unread frames (latest-frame-wins, never blocks)", () => {
    const ring = new AdaptiveCaptureRing({ capacity: 3, width: 4, height: 4 });
    for (let i = 1; i <= 5; i++) ring.push(frame(i));
    const s = ring.stats();
    assert.equal(s.size, 3);
    assert.equal(s.bufferedFrames, 3);
    assert.equal(s.droppedFrames, 2);
    assert.equal(s.pushedFrames, 5);
    assert.equal(ring.peekLatest()!.seq, 5);
    assert.deepEqual([...ring.snapshot().map((f) => f.seq)], [3, 4, 5]);

    const taken = ring.takeLatest()!;
    assert.equal(taken.seq, 5);
    assert.equal(taken.data[0], 5);
    assert.equal(ring.size, 0);
    // Superseded intermediates count as dropped.
    assert.equal(ring.stats().droppedFrames, 4);
    assert.equal(ring.stats().takenFrames, 1);
    assert.equal(ring.takeLatest(), undefined);
  });

  it("double-buffer capacity 2 keeps only the two newest", () => {
    const ring = new AdaptiveCaptureRing({ capacity: 2 });
    ring.push(frame(1));
    ring.push(frame(2));
    ring.push(frame(3));
    assert.equal(ring.stats().droppedFrames, 1);
    assert.equal(ring.peek()![0], 3);
    const t = ring.take();
    assert.equal(t!.seq, 3);
    assert.equal(ring.stats().takenFrames, 1);
  });

  it("tracks captureMs (last/avg/max/total) from push metadata", () => {
    const ring = new AdaptiveCaptureRing({ capacity: 3 });
    ring.push(frame(1), { captureMs: 2, timestampMs: 1000 });
    ring.push(frame(2), { captureMs: 6, timestampMs: 1016 });
    ring.push({ data: frame(3), captureMs: 4, timestampMs: 1032 });
    const s = ring.stats();
    assert.equal(s.lastCaptureMs, 4);
    assert.equal(s.captureMs, 4);
    assert.equal(s.maxCaptureMs, 6);
    assert.equal(s.totalCaptureMs, 12);
    assert.equal(s.avgCaptureMs, 4);
    assert.ok(s.estimatedFps > 0);
  });

  it("stores frames zero-copy (same buffer reference) with monotonic seq", () => {
    const ring = new AdaptiveCaptureRing({ capacity: 3 });
    const buf = frame(9);
    const stored = ring.push(buf);
    assert.equal(stored.data, buf);
    assert.equal(stored.seq, 1);
    assert.equal(ring.push(frame(10)).seq, 2);
    ring.push({ data: frame(11), seq: 100 });
    assert.equal(ring.push(frame(12)).seq, 101);
    void stored;
  });

  it("carries DPI scale + HDR metadata and updates them at runtime", () => {
    const ring = new AdaptiveCaptureRing({ capacity: 3, scaleFactor: 2, hdrCapable: true });
    const f1 = ring.push(frame(1));
    assert.equal(f1.scaleFactor, 2);
    assert.equal(f1.hdrCapable, true);
    ring.setScaleFactor(1.5);
    ring.setHdrCapable(false);
    const f2 = ring.push(frame(2));
    assert.equal(f2.scaleFactor, 1.5);
    assert.equal(f2.hdrCapable, false);
    const s = ring.stats();
    assert.equal(s.scaleFactor, 1.5);
    assert.equal(s.dpiScaleFactor, 1.5);
    assert.equal(s.hdrCapable, false);
    assert.throws(() => ring.setScaleFactor(0), RangeError);
  });

  it("resize clears stale frames; constructor validates capacity", () => {
    const ring = new AdaptiveCaptureRing({ capacity: 3, width: 100, height: 100 });
    ring.push(frame(1));
    ring.resize(640, 480);
    assert.equal(ring.size, 0);
    assert.equal(ring.width, 640);
    const f = ring.push(frame(2));
    assert.equal(f.width, 640);
    assert.equal(f.height, 480);
    assert.throws(() => new AdaptiveCaptureRing({ capacity: 0 }), RangeError);
    assert.throws(() => new AdaptiveCaptureRing({ capacity: 99 }), RangeError);
    assert.throws(() => new AdaptiveCaptureRing({ capacity: 2.5 }), RangeError);
  });

  it("takeLatest on empty ring returns undefined (encoder polls, never stalls)", () => {
    const ring = new AdaptiveCaptureRing({ capacity: 3 });
    assert.equal(ring.takeLatest(), undefined);
    assert.equal(ring.peekLatest(), undefined);
    assert.equal(ring.peek(), undefined);
    assert.equal(ring.stats().droppedFrames, 0);
  });
});

// ---------------------------------------------------------------------------
// NativeCaptureManager + adapter
// ---------------------------------------------------------------------------

describe("NativeCaptureManager", () => {
  const linuxWayland = {
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-1" },
    run: fakeRunner({ ffmpeg: true, devices: ["x11grab"], gst: true, pw: true }),
    exists: noFiles,
    width: 1920, height: 1080, fps: 60,
  };

  it("start() detects, builds the command and emits a valid host.driver.status", () => {
    const seen: unknown[] = [];
    const m = new NativeCaptureManager({
      ...linuxWayland,
      deviceId: "host-42",
      onStatus: (msg) => seen.push(msg),
    });
    const msg = m.start();
    assert.equal(seen.length, 1);
    assert.equal(seen[0], msg);
    assert.ok(isHostDriverStatusMsg(msg));
    assert.equal(msg.type, "host.driver.status");
    assert.equal(msg.v, 1);
    assert.equal(msg.deviceId, "host-42");
    assert.equal(msg.platform, "linux");
    assert.equal(msg.captureBackend, "pipewire");
    assert.ok(msg.inputBackend.length > 0);
    assert.ok(msg.audioBackend.length > 0);
    assert.ok(msg.displayBackend.length > 0);
    const pw = msg.drivers.find((d) => d.name === "pipewire")!;
    assert.equal(pw.kind, "capture");
    assert.equal(pw.available, true);
    assert.ok((pw.detail ?? "").includes("zeroCopy=true"));
    assert.equal(msg.drivers.find((d) => d.name === "synthetic")!.available, true);
    assert.equal(m.command!.backend, "pipewire");
    assert.equal(m.command!.fps, 60);
    assert.equal(m.backend, "pipewire");
  });

  it("ingest + grabFrame round-trips the latest frame with ring drop accounting", () => {
    const m = new NativeCaptureManager(linuxWayland);
    m.start();
    m.ingest(frame(1), { captureMs: 1 });
    m.ingest(frame(2), { captureMs: 3 });
    m.ingest(frame(3), { captureMs: 2 });
    m.ingest(frame(4), { captureMs: 5 });
    const data = m.grabFrame()!;
    assert.equal(data[0], 4);
    const s = m.stats();
    assert.equal(s.backend, "pipewire");
    assert.equal(s.droppedFrames, 3); // 1 evicted at capacity + 2 superseded on take
    assert.equal(s.maxCaptureMs, 5);
    assert.equal(m.grabFrame(), null);
  });

  it("headless Linux manager selects synthetic and the adapter renders real synthetic frames", () => {
    const adapter = new NativeCaptureAdapter({
      platform: "linux",
      env: {},
      run: fakeRunner({ ffmpeg: false, devices: [] }),
      exists: noFiles,
    });
    assert.equal(adapter.kind, "synthetic");
    const f = adapter.grab();
    assert.equal(f.length, adapter.width * adapter.height * 4);
    adapter.setState({ mouseX: 10, mouseY: 10, mouseDown: true, typed: "hi", scrollY: 0 });
    const f2 = adapter.grab();
    assert.equal(f2.length, f.length);
    assert.ok(adapter.manager.stats().pushedFrames >= 2);
    adapter.close();
  });

  it("real-backend adapter throws a warmup error until the first frame is ingested", () => {
    const adapter = new NativeCaptureAdapter(linuxWayland);
    assert.equal(adapter.kind, "pipewire");
    assert.throws(() => adapter.grab(), /warmup/);
    adapter.manager.ingest(frame(7));
    assert.equal(adapter.grab()[0], 7);
    adapter.close();
  });

  it("DPI/HDR updates flow into stats and re-emitted driver status", () => {
    const seen: string[] = [];
    const m = new NativeCaptureManager({
      platform: "win32",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["gdigrab"] }),
      exists: noFiles,
      scaleFactor: 1.25,
    });
    m.on("host.driver.status", (msg) => seen.push(msg.drivers[0]?.detail ?? ""));
    m.start();
    assert.equal(m.stats().scaleFactor, 1.25);
    m.setScaleFactor(2);
    assert.equal(m.stats().scaleFactor, 2);
    assert.equal(m.stats().dpiScaleFactor, 2);
    assert.ok(seen.some((d) => d.includes("scale=2")));
    m.setHdrCapable(true);
    assert.equal(m.stats().hdrCapable, true);
    assert.ok(seen.some((d) => d.includes("hdr=true")));
    const f = m.ingest(frame(1));
    assert.equal(f.scaleFactor, 2);
    assert.equal(f.hdrCapable, true);
  });

  it("createNativeCapture returns manager/report/command/ring wired together", () => {
    const { manager, report, command, ring } = createNativeCapture({
      platform: "darwin",
      env: {},
      run: fakeRunner({ ffmpeg: true, devices: ["avfoundation"], sckHelper: true }),
      exists: noFiles,
      width: 1920, height: 1080, fps: 30,
    });
    assert.equal(report.selected, "screencapturekit");
    assert.equal(command.backend, "screencapturekit");
    assert.equal(manager.command, command);
    assert.equal(manager.ring, ring);
    manager.ingest(frame(3));
    assert.equal(manager.grabFrame()![0], 3);
    manager.close();
    assert.equal(ring.size, 0);
  });

  it("Windows manager without any real backend reports synthetic in host.driver.status", () => {
    const m = new NativeCaptureManager({
      platform: "windows",
      env: {},
      run: fakeRunner({ ffmpeg: false, devices: [] }),
      exists: noFiles,
    });
    const msg = m.start();
    assert.ok(isHostDriverStatusMsg(msg));
    assert.equal(msg.captureBackend, "synthetic");
    assert.equal(msg.platform, "windows");
    assert.equal(m.command!.backend, "synthetic");
  });
});
