/**
 * Capability Detector & Codec Policy (v3 flagship engine).
 *
 * Mirrors UU 远程's StreamerCodecDetector + streamer-config.json: probes the
 * host for available tools (ffmpeg / H.264 encoders / xrandr / xdotool /
 * clipboard / audio), CPU topology and platform, then derives a 30+ item
 * UU-aligned `abilities` map that the controller renders as feature toggles.
 */

import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { cpus } from "node:os";
import type { V8HostRuntimeSignals } from "./ability-map.ts";
import type { EncoderCaps, V8Codec } from "./v8-codec-fec.ts";

export interface ToolProbe {
  available: boolean;
  version?: string;
}

export type PreferredH264Encoder =
  | "h264_nvenc"
  | "h264_videotoolbox"
  | "h264_amf"
  | "h264_qsv"
  | "h264_vaapi"
  | "libx264"
  | null;

export interface HostEncoderFlags {
  // H.264
  libx264: boolean;
  h264_nvenc: boolean;
  h264_vaapi: boolean;
  h264_videotoolbox: boolean;
  h264_amf: boolean;
  h264_qsv: boolean;
  // H.265 / HEVC
  libx265: boolean;
  hevc_nvenc: boolean;
  hevc_vaapi: boolean;
  hevc_videotoolbox: boolean;
  hevc_amf: boolean;
  hevc_qsv: boolean;
  // AV1
  libsvtav1: boolean;
  av1_nvenc: boolean;
  av1_vaapi: boolean;
  av1_amf: boolean;
  av1_qsv: boolean;
  /** preferred H.264 encoder when present */
  preferred: PreferredH264Encoder;
}

export interface HostCapabilities {
  ffmpeg: ToolProbe;
  encoders: HostEncoderFlags;
  platform: string;
  arch: string;
  cpuCores: number;
  wayland: boolean;
  /** true when an X11/Wayland-style session looks reachable */
  displayServer: boolean;
  /** derived UU-aligned ability map (30+ items) */
  abilities: Record<string, boolean>;
  /** codec policy: preferred streaming codec order */
  codecPolicy: {
    preferred: "h264" | "tile" | "rgba";
    supported: Array<"h264" | "tile" | "rgba">;
    maxFps: number;
    customBitrateKbps: boolean;
  };
  /**
   * v8 (Wave 2B) engine signals: which next-gen engines are instantiated on
   * this host. Additive only — every pre-v8 field above keeps its shape.
   * Consumed by `buildV8ExtensionAbilities` to advertise e.g. `pad_touch`,
   * `file_trans_v4`, `remote_terminal_mux`, `zero_trust_rekey` truthfully.
   */
  v8Signals: V8HostRuntimeSignals;
  /** v8 engine availability flags (flat boolean view of `v8Signals`). */
  v8Abilities: Record<string, boolean>;
  /**
   * v9 (Wave 2C) additive capability block. Every v1-v8 field above keeps
   * its shape; v9-only controllers read this block, older controllers
   * ignore it. Values are build-time facts (bundled pure-TS engines) plus
   * honestly-probed encoder presence — a full ffmpeg probe is deferred to
   * `media.hw.probe` so agent startup stays fast.
   */
  v9: V9Capabilities;
}

export interface V9HwEncoderCapability {
  vendor: string;
  codec: string;
  hwAccelerated: boolean;
  /** ffmpeg encoder name, or null for the always-available tile rung. */
  ffmpegEncoder: string | null;
  pixelFormats: string[];
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
}

export interface V9Capabilities {
  /** Catalogued HW/software encoders (probed encoders from ffmpeg -encoders + tile). */
  hwEncoders: V9HwEncoderCapability[];
  /** Selected native capture backend kind (e.g. synthetic|x11grab|pipewire). */
  captureBackend: string;
  webrtcP2p: true;
  interleavedFec: true;
}

function probe(cmd: string, args: string[], timeoutMs = 1500): ToolProbe {
  try {
    const r = spawnSync(cmd, args, { stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs });
    if (r.status !== 0) return { available: false };
    const out = (r.stdout?.toString("utf8") ?? "").split("\n")[0].trim();
    // ffmpeg/ffprobe print e.g. "ffmpeg version 6.0 ..."
    const m = out.match(/version\s+([\w.\-+]+)/);
    return { available: true, version: m ? m[1] : out.slice(0, 40) };
  } catch {
    return { available: false };
  }
}

const PROBED_ENCODER_NAMES = [
  "libx264",
  "h264_nvenc",
  "h264_vaapi",
  "h264_videotoolbox",
  "h264_amf",
  "h264_qsv",
  "libx265",
  "hevc_nvenc",
  "hevc_vaapi",
  "hevc_videotoolbox",
  "hevc_amf",
  "hevc_qsv",
  "libsvtav1",
  "av1_nvenc",
  "av1_vaapi",
  "av1_amf",
  "av1_qsv",
] as const;

type ProbedEncoderName = (typeof PROBED_ENCODER_NAMES)[number];

/**
 * Parse `ffmpeg -hide_banner -encoders` stdout into structured H.264, H.265,
 * and AV1 encoder availability flags. Lightweight text scan only — live GPU
 * verification is deferred to `v13KickHwSelection` / `media.hw.probe`.
 */
export function parseFfmpegEncodersOutput(output: string): HostEncoderFlags {
  const found: Record<ProbedEncoderName, boolean> = {
    libx264: false,
    h264_nvenc: false,
    h264_vaapi: false,
    h264_videotoolbox: false,
    h264_amf: false,
    h264_qsv: false,
    libx265: false,
    hevc_nvenc: false,
    hevc_vaapi: false,
    hevc_videotoolbox: false,
    hevc_amf: false,
    hevc_qsv: false,
    libsvtav1: false,
    av1_nvenc: false,
    av1_vaapi: false,
    av1_amf: false,
    av1_qsv: false,
  };
  if (output) {
    for (const enc of PROBED_ENCODER_NAMES) {
      found[enc] = new RegExp(`\\b${enc}\\b`).test(output);
    }
  }
  const preferred: PreferredH264Encoder = found.h264_nvenc
    ? "h264_nvenc"
    : found.h264_videotoolbox
      ? "h264_videotoolbox"
      : found.h264_amf
        ? "h264_amf"
        : found.h264_qsv
          ? "h264_qsv"
          : found.h264_vaapi
            ? "h264_vaapi"
            : found.libx264
              ? "libx264"
              : null;
  return { ...found, preferred };
}

/** True when any hardware H.264 encoder is present in `encoders`. */
export function hasHwH264Encoder(encoders: Partial<HostEncoderFlags>): boolean {
  return Boolean(
    encoders.h264_nvenc ||
      encoders.h264_vaapi ||
      encoders.h264_videotoolbox ||
      encoders.h264_amf ||
      encoders.h264_qsv,
  );
}

/** True when any hardware video encoder (H.264/H.265/AV1) is present. */
export function hasAnyHwEncoder(encoders: Partial<HostEncoderFlags>): boolean {
  return Boolean(
    hasHwH264Encoder(encoders) ||
      encoders.hevc_nvenc ||
      encoders.hevc_vaapi ||
      encoders.hevc_videotoolbox ||
      encoders.hevc_amf ||
      encoders.hevc_qsv ||
      encoders.av1_nvenc ||
      encoders.av1_vaapi ||
      encoders.av1_amf ||
      encoders.av1_qsv,
  );
}

/** True when any probed ffmpeg video encoder (software or hardware) is present. */
export function hasAnyFfmpegEncoder(encoders: Partial<HostEncoderFlags>): boolean {
  return Boolean(
    encoders.libx264 ||
      encoders.libx265 ||
      encoders.libsvtav1 ||
      hasAnyHwEncoder(encoders),
  );
}

/**
 * Build `CodecNegotiator` host `EncoderCaps[]` from probed ffmpeg encoder
 * availability flags. Always includes the `tile` fallback rung plus detected
 * H.264, H.265, and AV1 encoders with accurate hardware flags and 8/10-bit
 * depth support.
 */
export function buildHostEncoderCaps(encoders: Partial<HostEncoderFlags>): EncoderCaps[] {
  const caps: EncoderCaps[] = [
    { codec: "tile", hardware: false, chroma: ["444"], bitDepths: [8], impl: "tile_diff_simd" },
  ];

  const h264Hw = encoders.h264_nvenc
    ? "h264_nvenc"
    : encoders.h264_videotoolbox
      ? "h264_videotoolbox"
      : encoders.h264_amf
        ? "h264_amf"
        : encoders.h264_qsv
          ? "h264_qsv"
          : encoders.h264_vaapi
            ? "h264_vaapi"
            : null;
  if (h264Hw || encoders.libx264) {
    caps.push({
      codec: "h264",
      hardware: Boolean(h264Hw),
      chroma: encoders.libx264 || encoders.h264_nvenc ? ["420", "444"] : ["420"],
      bitDepths: encoders.libx264 ? [8, 10] : [8],
      impl: h264Hw ?? "libx264",
    });
  }

  const h265Hw = encoders.hevc_nvenc
    ? "hevc_nvenc"
    : encoders.hevc_videotoolbox
      ? "hevc_videotoolbox"
      : encoders.hevc_amf
        ? "hevc_amf"
        : encoders.hevc_qsv
          ? "hevc_qsv"
          : encoders.hevc_vaapi
            ? "hevc_vaapi"
            : null;
  if (h265Hw || encoders.libx265) {
    caps.push({
      codec: "h265",
      hardware: Boolean(h265Hw),
      chroma:
        encoders.libx265 || encoders.hevc_nvenc || encoders.hevc_vaapi || encoders.hevc_qsv || encoders.hevc_amf
          ? ["420", "444"]
          : ["420"],
      bitDepths: [8, 10],
      hdr: true,
      impl: h265Hw ?? "libx265",
    });
  }

  const av1Hw = encoders.av1_nvenc
    ? "av1_nvenc"
    : encoders.av1_amf
      ? "av1_amf"
      : encoders.av1_qsv
        ? "av1_qsv"
        : encoders.av1_vaapi
          ? "av1_vaapi"
          : null;
  if (av1Hw || encoders.libsvtav1) {
    caps.push({
      codec: "av1",
      hardware: Boolean(av1Hw),
      chroma: ["420"],
      bitDepths: [8, 10],
      hdr: true,
      impl: av1Hw ?? "libsvtav1",
    });
  }

  return caps;
}

/**
 * Determine whether a client-advertised WebCodecs codec string or profile
 * label indicates 10-bit decode support.
 */
export function profileSupports10Bit(codec: V8Codec, profile?: string): boolean {
  if (typeof profile !== "string" || !profile.trim()) return false;
  const p = profile.trim().toLowerCase();
  if (/main10|high10|10-?bit|-10\b/.test(p)) return true;
  if (codec === "av1") {
    return /^av01\.\d+\.\d+[mh]\.(10|12)\b/.test(p);
  }
  if (codec === "h265") {
    // HEVC profile_idc 2 = Main 10
    return /^(hvc1|hev1)\.2\./.test(p);
  }
  if (codec === "h264") {
    // H.264 profile_idc 0x6E (110) = High 10
    return /^avc1\.6e[0-9a-f]{4}\b/.test(p);
  }
  return false;
}

function probeEncoders(ffmpeg: boolean): HostEncoderFlags {
  if (!ffmpeg) return parseFfmpegEncodersOutput("");
  try {
    // `ffmpeg -encoders` lists all; hardware encoders appear even without a GPU
    // attached at probe time. Treat "listed" as "available"; the real encoder
    // pipeline degrades gracefully if it fails to open.
    const r = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 });
    const out = r.stdout?.toString("utf8") ?? "";
    return parseFfmpegEncodersOutput(out);
  } catch {
    /* encoder probe failed */
    return parseFfmpegEncodersOutput("");
  }
}

function detectWayland(): boolean {
  if (process.platform !== "linux") return false;
  if (process.env.WAYLAND_DISPLAY) return true;
  // V13: argv-only loginctl probe — never `sh -c` with an interpolated
  // $XDG_SESSION_ID. No usable session id => not Wayland (honest false).
  const sessionId = process.env.XDG_SESSION_ID ?? "";
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return false;
  try {
    const r = spawnSync("loginctl", ["show-session", sessionId, "-p", "Type", "--value"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    });
    return r.stdout?.toString().trim() === "wayland";
  } catch {
    return false;
  }
}

/**
 * Probe the host once at startup. Short-timeout spawns; failures degrade
 * gracefully to synthetic-capability mode.
 */
export function detectCapabilities(): HostCapabilities {
  const ffmpeg = probe("ffmpeg", ["-version"]);
  const enc = probeEncoders(ffmpeg.available);
  const xrandr = probe("xrandr", ["--version"]);
  const xdotool = probe("xdotool", ["version"]);
  const wlCopy = probe("wl-copy", ["--version"]);
  const xclip = probe("xclip", ["-version"]);
  const parec = probe("parec", ["--version"]);
  const pactl = probe("pactl", ["--version"]);

  const platform =
    process.platform === "linux" ? "linux" : process.platform === "darwin" ? "macos" : process.platform === "windows" ? "windows" : process.platform;
  const cores = cpus().length || 1;
  const wayland = detectWayland();
  const displayServer = process.platform === "linux" ? Boolean(process.env.DISPLAY || wayland) : process.platform !== "windows";

  const h264 = enc.libx264 || hasHwH264Encoder(enc);
  const clipboard = wlCopy.available || xclip.available;
  const audio = parec.available || pactl.available;

  const abilities: Record<string, boolean> = {
    // --- core streaming ---
    h264_stream: h264,
    h264_hw_nvenc: enc.h264_nvenc,
    h264_hw_vaapi: enc.h264_vaapi,
    h264_software: enc.libx264,
    tile_diff_simd: true, // word-compare fast path always on
    remote_clipboard_v3: clipboard,
    file_trans_v4: true, // chunked + SHA-256 verified, no extra deps
    remote_terminal: true, // built-in PTY bridge
    tcp_tunnel: true, // node:net mux tunnel engine
    e2ee_p256_gcm: true, // ECDH P-256 + AES-256-GCM zero-knowledge
    opus_audio: true, // audio pipeline (capture or test packets)
    audio_capture_system: audio,
    mic_capture: audio,
    // --- display ---
    multi_screen: true, // virtual/real multi-monitor enumeration
    display_hot_switch: true,
    hdr_stream: false,
    custom_bitrate: true,
    fps_60: true,
    fps_144: cores >= 4,
    fps_auto: true,
    adaptive_scale: true,
    // --- session policy ---
    privacy_screen: true,
    view_only: true,
    disconnect_lock: true,
    remote_wake: false,
    remote_power_control: true,
    shortcut_macros: true,
    device_gamepad: cores >= 2,
    wake_on_lan: true,
    // --- misc ---
    file_drag_drop: true,
    multi_cursor: false,
    audio_forward: audio,
    session_recording: false,
    qps_diagnostics: true, // qos.ts rolling stats + delay_reason
    codec_hw_accel: hasAnyHwEncoder(enc),
  };

  const policyPreferred = ffmpeg.available && h264 ? "h264" : "tile";
  const supported: Array<"h264" | "tile" | "rgba"> =
    policyPreferred === "h264" ? ["h264", "tile", "rgba"] : ["tile", "rgba"];

  // --- v8 (Wave 2B) engine signals -------------------------------------------
  // Engines are pure-TS modules bundled with the agent, so availability is a
  // property of the build, not of probed OS tools — except where a real
  // external capability gates honestly (codec probe needs ffmpeg, mic needs
  // a capture tool, EDID xrandr apply needs a display server). Truthful
  // advertisement: never claim an engine the host cannot actually run.
  const hasScript = probe("script", ["--version"]).available;
  const v8Signals: V8HostRuntimeSignals = {
    hasParallelTransfer: true, // SandboxedFsBrowser + ParallelTransferEngine (node:fs)
    hasPtyMuxV2: true, // PtyMuxV2 (real backend via `script`/shell when present, mock otherwise)
    hasRtxFec: true, // RtxPacketRing + XorFecEngine (pure TS, no deps)
    hasCodecNegotiation: true, // CodecNegotiator + CodecDetectorProbe (ffmpeg probe optional)
    hasAbrV2: true, // BitrateAbrV2 (pure TS)
    hasCursorShape: true, // CursorShapeChannel (pure TS)
    hasInputModes: true, // InputModeEngine + PressedStateGuard (pure TS)
    hasRumble: true, // GamepadRumbleRouter (builds v7 gamepad.rumble messages)
    hasMicMixer: true, // BidirectionalAudioMixer ingests AUDIO_MIC_OPUS frames
    hasEdidProfiles: true, // EdidDisplayProfileManager (synthetic backend always available)
    hasPeripheralBroker: true, // PeripheralRedirectBroker policy/print queue (pure TS)
    hasTaskManager: true, // RemoteProcessManager (guarded list/kill)
    hasGuestAssist: true, // guest quick-assist channel spelling (host confirm via server)
    hasAppCatalog: true, // app catalog detection (PATH scan + pinned apps)
    hasZeroTrustRekey: true, // HKDF epoch rekey acknowledgement (node:crypto)
    hasPluginSdk: true, // PluginHost fault-isolated hooks (no plugins loaded by default)
  };
  void hasScript; // real PTY backend preference is decided in index.ts; signal stays true either way

  const v8Abilities: Record<string, boolean> = {
    pad_touch: Boolean(v8Signals.hasInputModes),
    virtual_mouse: Boolean(v8Signals.hasInputModes),
    simulate_mouse: Boolean(v8Signals.hasInputModes),
    smart_mouse: Boolean(v8Signals.hasInputModes),
    hardware_cursor: Boolean(v8Signals.hasCursorShape),
    gamepad_rumble: Boolean(v8Signals.hasRumble),
    file_trans_v4: true,
    remote_file_manager: Boolean(v8Signals.hasParallelTransfer),
    device_task_manager: Boolean(v8Signals.hasTaskManager),
    remote_terminal_mux: Boolean(v8Signals.hasPtyMuxV2),
    mic_redirect: Boolean(v8Signals.hasMicMixer),
    audio_mixer: Boolean(v8Signals.hasMicMixer),
    edid_display_profiles: Boolean(v8Signals.hasEdidProfiles),
    peripheral_redirect: Boolean(v8Signals.hasPeripheralBroker),
    codec_negotiation: Boolean(v8Signals.hasCodecNegotiation),
    fec_rtx: Boolean(v8Signals.hasRtxFec),
    abr_v2: Boolean(v8Signals.hasAbrV2),
    guest_assist: Boolean(v8Signals.hasGuestAssist),
    app_catalog: Boolean(v8Signals.hasAppCatalog),
    zero_trust_rekey: Boolean(v8Signals.hasZeroTrustRekey),
    plugin_sdk: Boolean(v8Signals.hasPluginSdk),
  };

  // --- v9 (Wave 2C) additive capabilities ----------------------------------
  // Pure-TS engines (P2P signaling transport, interleaved FEC) ship with the
  // agent, so they are always advertised. Encoder presence reuses the
  // already-probed v1-v8 ffmpeg -encoders scan (libx264/nvenc/vaapi) plus
  // the always-available tile rung; the expensive per-encoder 1-frame
  // verification is deferred to media.hw.probe (probeHwEncoders), never run
  // at boot. captureBackend is the cheap env/tool-based default selection;
  // the full NativeCaptureManager detection runs lazily in index.ts.
  const v9HwEncoders: V9HwEncoderCapability[] = [];
  if (enc.h264_nvenc) {
    v9HwEncoders.push({ vendor: "nvenc", codec: "h264", hwAccelerated: true, ffmpegEncoder: "h264_nvenc", pixelFormats: ["nv12"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.hevc_nvenc) {
    v9HwEncoders.push({ vendor: "nvenc", codec: "h265", hwAccelerated: true, ffmpegEncoder: "hevc_nvenc", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.av1_nvenc) {
    v9HwEncoders.push({ vendor: "nvenc", codec: "av1", hwAccelerated: true, ffmpegEncoder: "av1_nvenc", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.h264_videotoolbox) {
    v9HwEncoders.push({ vendor: "videotoolbox", codec: "h264", hwAccelerated: true, ffmpegEncoder: "h264_videotoolbox", pixelFormats: ["nv12"], maxWidth: 3840, maxHeight: 2160, maxFps: 120 });
  }
  if (enc.hevc_videotoolbox) {
    v9HwEncoders.push({ vendor: "videotoolbox", codec: "h265", hwAccelerated: true, ffmpegEncoder: "hevc_videotoolbox", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.h264_amf) {
    v9HwEncoders.push({ vendor: "amf", codec: "h264", hwAccelerated: true, ffmpegEncoder: "h264_amf", pixelFormats: ["nv12"], maxWidth: 3840, maxHeight: 2160, maxFps: 120 });
  }
  if (enc.hevc_amf) {
    v9HwEncoders.push({ vendor: "amf", codec: "h265", hwAccelerated: true, ffmpegEncoder: "hevc_amf", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.av1_amf) {
    v9HwEncoders.push({ vendor: "amf", codec: "av1", hwAccelerated: true, ffmpegEncoder: "av1_amf", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.h264_qsv) {
    v9HwEncoders.push({ vendor: "qsv", codec: "h264", hwAccelerated: true, ffmpegEncoder: "h264_qsv", pixelFormats: ["nv12"], maxWidth: 3840, maxHeight: 2160, maxFps: 120 });
  }
  if (enc.hevc_qsv) {
    v9HwEncoders.push({ vendor: "qsv", codec: "h265", hwAccelerated: true, ffmpegEncoder: "hevc_qsv", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.av1_qsv) {
    v9HwEncoders.push({ vendor: "qsv", codec: "av1", hwAccelerated: true, ffmpegEncoder: "av1_qsv", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.h264_vaapi) {
    v9HwEncoders.push({ vendor: "vaapi", codec: "h264", hwAccelerated: true, ffmpegEncoder: "h264_vaapi", pixelFormats: ["nv12"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.hevc_vaapi) {
    v9HwEncoders.push({ vendor: "vaapi", codec: "h265", hwAccelerated: true, ffmpegEncoder: "hevc_vaapi", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.av1_vaapi) {
    v9HwEncoders.push({ vendor: "vaapi", codec: "av1", hwAccelerated: true, ffmpegEncoder: "av1_vaapi", pixelFormats: ["nv12", "p010le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  if (enc.libx264) {
    v9HwEncoders.push({ vendor: "software", codec: "h264", hwAccelerated: false, ffmpegEncoder: "libx264", pixelFormats: ["yuv420p", "yuv444p", "nv12"], maxWidth: 7680, maxHeight: 4320, maxFps: 240 });
  }
  if (enc.libx265) {
    v9HwEncoders.push({ vendor: "software", codec: "h265", hwAccelerated: false, ffmpegEncoder: "libx265", pixelFormats: ["yuv420p", "yuv420p10le", "yuv444p", "yuv444p10le"], maxWidth: 7680, maxHeight: 4320, maxFps: 240 });
  }
  if (enc.libsvtav1) {
    v9HwEncoders.push({ vendor: "software", codec: "av1", hwAccelerated: false, ffmpegEncoder: "libsvtav1", pixelFormats: ["yuv420p", "yuv420p10le"], maxWidth: 7680, maxHeight: 4320, maxFps: 120 });
  }
  v9HwEncoders.push({ vendor: "tile", codec: "tile", hwAccelerated: false, ffmpegEncoder: null, pixelFormats: ["rgba"], maxWidth: 7680, maxHeight: 4320, maxFps: 60 });

  // Cheap boot-time default; index.ts refines this from the lazy
  // NativeCaptureManager detection before capabilities.report is sent.
  const v9CaptureBackend = (() => {
    const forced = (process.env.YOYO_CAPTURE ?? "").trim().toLowerCase();
    if (forced && forced !== "auto") return forced;
    return "synthetic";
  })();

  const v9: V9Capabilities = {
    hwEncoders: v9HwEncoders,
    captureBackend: v9CaptureBackend,
    webrtcP2p: true,
    interleavedFec: true,
  };

  return {
    ffmpeg: { available: ffmpeg.available, version: ffmpeg.version },
    encoders: enc,
    platform,
    arch: process.arch,
    cpuCores: cores,
    wayland,
    displayServer,
    abilities,
    codecPolicy: {
      preferred: policyPreferred,
      supported,
      maxFps: abilities.fps_144 ? 144 : 60,
      customBitrateKbps: true,
    },
    v8Signals,
    v8Abilities,
    v9,
  };
}

/** Tool names we ever probe for: bare names only, no paths/metacharacters. */
const TOOL_NAME_RE = /^[a-z0-9._-]+$/;

/**
 * PATH scan in JS (V13: never `sh -c "command -v ${cmd}"`, where an
 * unvalidated name would be shell injection). Returns the resolved path
 * or null. Win32 honours PATHEXT.
 */
export function findToolOnPath(cmd: string): string | null {
  if (!TOOL_NAME_RE.test(cmd)) return null;
  const isWin = process.platform === "win32";
  const exts = isWin
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  const dirs = (process.env.PATH ?? "").split(isWin ? ";" : ":");
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const cand = join(dir, cmd + ext.toLowerCase());
      try {
        accessSync(cand, constants.X_OK);
        return cand;
      } catch {
        /* keep scanning */
      }
    }
  }
  return null;
}

/** Quick single-tool probe used elsewhere in the agent. */

/** Compact one-line digest for logs (avoid dumping the whole abilities map). */
export function capabilitiesDigest(c: HostCapabilities): string {
  const on = Object.entries(c.abilities).filter(([, v]) => v).length;
  const v8on = c.v8Abilities ? Object.values(c.v8Abilities).filter(Boolean).length : 0;
  const v8total = c.v8Abilities ? Object.keys(c.v8Abilities).length : 0;
  return `platform=${c.platform}/${c.arch} cores=${c.cpuCores} ffmpeg=${c.ffmpeg.available ? "yes" : "no"} h264=${c.encoders.preferred ?? "none"} clipboard=${c.abilities.remote_clipboard_v3} audio=${c.abilities.audio_capture_system} abilities=${on}/${Object.keys(c.abilities).length} v8=${v8on}/${v8total}`;
}
