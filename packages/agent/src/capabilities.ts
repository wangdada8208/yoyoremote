/**
 * Capability Detector & Codec Policy (v3 flagship engine).
 *
 * Mirrors UU 远程's StreamerCodecDetector + streamer-config.json: probes the
 * host for available tools (ffmpeg / H.264 encoders / xrandr / xdotool /
 * clipboard / audio), CPU topology and platform, then derives a 30+ item
 * UU-aligned `abilities` map that the controller renders as feature toggles.
 */

import { spawnSync } from "node:child_process";
import { cpus } from "node:os";

export interface ToolProbe {
  available: boolean;
  version?: string;
}

export interface HostCapabilities {
  /** detected external tools */
  tools: {
    ffmpeg: ToolProbe;
    encoders: {
      libx264: boolean;
      h264_nvenc: boolean;
      h264_vaapi: boolean;
      /** preferred encoder when present */
      preferred: "h264_nvenc" | "h264_vaapi" | "libx264" | null;
    };
    xrandr: ToolProbe;
    xdotool: ToolProbe;
    wl_copy: ToolProbe;
    xclip: ToolProbe;
    parec: ToolProbe;
    pactl: ToolProbe;
  };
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

function probeEncoders(ffmpeg: boolean): { list: Record<string, boolean>; preferred: string | null } {
  const found: Record<string, boolean> = { libx264: false, h264_nvenc: false, h264_vaapi: false };
  if (!ffmpeg) return { list: found, preferred: null };
  try {
    // `ffmpeg -encoders` lists all; hardware encoders appear even without a GPU
    // attached at probe time. Treat "listed" as "available"; the real encoder
    // pipeline degrades gracefully if it fails to open.
    const r = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 });
    const out = r.stdout?.toString("utf8") ?? "";
    for (const enc of ["libx264", "h264_nvenc", "h264_vaapi"] as const) {
      found[enc] = new RegExp(`\\b${enc}\\b`).test(out);
    }
  } catch {
    /* encoder probe failed */
  }
  const preferred = found.h264_nvenc ? "h264_nvenc" : found.h264_vaapi ? "h264_vaapi" : found.libx264 ? "libx264" : null;
  return { list: found, preferred };
}

function detectWayland(): boolean {
  if (process.platform !== "linux") return false;
  if (process.env.WAYLAND_DISPLAY) return true;
  try {
    const r = spawnSync("sh", ["-c", 'loginctl show-session "$XDG_SESSION_ID" -p Type --value 2>/dev/null'], {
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

  const h264 = enc.list.libx264 || enc.list.h264_nvenc || enc.list.h264_vaapi;
  const clipboard = wlCopy.available || xclip.available;
  const audio = parec.available || pactl.available;

  const abilities: Record<string, boolean> = {
    // --- core streaming ---
    h264_stream: h264,
    h264_hw_nvenc: enc.list.h264_nvenc,
    h264_hw_vaapi: enc.list.h264_vaapi,
    h264_software: enc.list.libx264,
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
    codec_hw_accel: enc.list.h264_nvenc || enc.list.h264_vaapi,
  };

  const policyPreferred = ffmpeg.available && h264 ? "h264" : "tile";
  const supported: Array<"h264" | "tile" | "rgba"> =
    policyPreferred === "h264" ? ["h264", "tile", "rgba"] : ["tile", "rgba"];

  return {
    ffmpeg: { available: ffmpeg.available, version: ffmpeg.version },
    encoders: {
      libx264: enc.list.libx264,
      h264_nvenc: enc.list.h264_nvenc,
      h264_vaapi: enc.list.h264_vaapi,
      preferred: enc.preferred as "h264_nvenc" | "h264_vaapi" | "libx264" | null,
    },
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
  };
}

/** Quick single-tool probe used elsewhere in the agent. */
export function hasTool(cmd: string): boolean {
  try {
    const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: ["ignore", "pipe", "ignore"], timeout: 1000 });
    return r.status === 0 && (r.stdout?.toString("utf8") ?? "").trim().length > 0;
  } catch {
    return false;
  }
}

/** Compact one-line digest for logs (avoid dumping the whole abilities map). */
export function capabilitiesDigest(c: HostCapabilities): string {
  const on = Object.entries(c.abilities).filter(([, v]) => v).length;
  return `platform=${c.platform}/${c.arch} cores=${c.cpuCores} ffmpeg=${c.ffmpeg.available ? "yes" : "no"} h264=${c.encoders.preferred ?? "none"} clipboard=${c.abilities.remote_clipboard_v3} audio=${c.abilities.audio_capture_system} abilities=${on}/${Object.keys(c.abilities).length}`;
}
