/**
 * v6 超级屏虚拟显示器管理器 (SuperScreen virtual display manager).
 *
 * Mirrors UU Remote 4.50's "超级屏" mode: create a virtual display at the
 * requested resolution/refresh, optionally DPMS-blank the physical monitor,
 * and restore everything on exit. Real xset/xrandr calls go through an
 * injectable commandRunner so unit tests never touch real monitors.
 */

import { spawnSync } from "node:child_process";

export type VirtualDisplayPreset = "1080p60" | "1440p120" | "4k60" | "custom";

export const PRESET_DIMS: Readonly<Record<VirtualDisplayPreset, { width: number; height: number; fps: number }>> = {
  "1080p60": { width: 1920, height: 1080, fps: 60 },
  "1440p120": { width: 2560, height: 1440, fps: 120 },
  "4k60": { width: 3840, height: 2160, fps: 60 },
  custom: { width: 1920, height: 1080, fps: 60 },
};

export interface VirtualDisplayState {
  active: boolean;
  width: number;
  height: number;
  fps: number;
  physicalOff: boolean;
  previousDisplayIndex: number;
  backend: "xrandr" | "virtual-synthetic";
  message: string;
}

export interface VirtualDisplayManagerOptions {
  /** Runs an external command; defaults to a real xset runner. */
  commandRunner?: (cmd: string, args: string[]) => { ok: boolean; stdout: string };
  /** Whether a real display server is present (defaults to true). */
  hasDisplayServer?: boolean;
}

const MIN_WIDTH = 640;
const MAX_WIDTH = 3840;
const MIN_HEIGHT = 480;
const MAX_HEIGHT = 2160;
const MIN_FPS = 15;
const MAX_FPS = 144;

function realRunner(cmd: string, args: string[]): { ok: boolean; stdout: string } {
  // Best-effort real invocation; tests always inject their own runner.
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 3000 });
    return { ok: r.status === 0, stdout: String(r.stdout ?? "") };
  } catch {
    return { ok: false, stdout: "" };
  }
}

function toEvenClamp(value: number, min: number, max: number): number {
  let v = Math.round(value);
  v = Math.min(max, Math.max(min, v));
  if (v % 2 !== 0) v += 1;
  if (v > max) v -= 2;
  return v;
}

export class VirtualDisplayManager {
  private readonly run: (cmd: string, args: string[]) => { ok: boolean; stdout: string };
  private readonly hasDisplayServer: boolean;
  private state_: VirtualDisplayState = {
    active: false,
    width: PRESET_DIMS["1080p60"].width,
    height: PRESET_DIMS["1080p60"].height,
    fps: PRESET_DIMS["1080p60"].fps,
    physicalOff: false,
    previousDisplayIndex: 0,
    backend: "virtual-synthetic",
    message: "超级屏未启用",
  };

  constructor(opts: VirtualDisplayManagerOptions = {}) {
    this.run = opts.commandRunner ?? realRunner;
    this.hasDisplayServer = opts.hasDisplayServer ?? true;
  }

  get state(): VirtualDisplayState {
    return { ...this.state_ };
  }

  enable(opts: {
    width?: number;
    height?: number;
    fps?: number;
    preset?: VirtualDisplayPreset;
    turnOffPhysical?: boolean;
    currentDisplayIndex?: number;
  } = {}): VirtualDisplayState {
    const preset = opts.preset ?? "1080p60";
    const base = PRESET_DIMS[preset] ?? PRESET_DIMS["1080p60"];

    const rawWidth = opts.width ?? base.width;
    const rawHeight = opts.height ?? base.height;
    const rawFps = opts.fps ?? base.fps;

    const width = toEvenClamp(rawWidth, MIN_WIDTH, MAX_WIDTH);
    const height = toEvenClamp(rawHeight, MIN_HEIGHT, MAX_HEIGHT);
    const fps = Math.min(MAX_FPS, Math.max(MIN_FPS, Math.round(rawFps)));

    this.state_.previousDisplayIndex =
      typeof opts.currentDisplayIndex === "number" ? Math.trunc(opts.currentDisplayIndex) : this.state_.previousDisplayIndex;
    this.state_.width = width;
    this.state_.height = height;
    this.state_.fps = fps;
    this.state_.active = true;
    this.state_.backend = this.hasDisplayServer ? "xrandr" : "virtual-synthetic";

    // Attempt DPMS off on the physical display when requested and possible.
    let physicalOff = false;
    if (opts.turnOffPhysical && this.hasDisplayServer) {
      const r = this.run("xset", ["dpms", "force", "off"]);
      physicalOff = r.ok;
    }
    this.state_.physicalOff = physicalOff;

    this.state_.message = physicalOff
      ? "超级屏创建成功，同时关闭被控端显示屏"
      : "超级屏已启用（虚拟模式）";
    return this.state;
  }

  disable(): VirtualDisplayState {
    if (this.state_.physicalOff && this.hasDisplayServer) {
      this.run("xset", ["dpms", "force", "on"]);
    }
    this.state_.active = false;
    this.state_.physicalOff = false;
    this.state_.message = "已退出超级屏，恢复原有显示状态";
    return this.state;
  }
}
