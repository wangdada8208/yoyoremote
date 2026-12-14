/**
 * YoYoRemote v10 — Real libopus Node-API wrapper.
 *
 * Loads the compiled native addon at `build/yoyo_opus.node`
 * (built from `src/opus_bridge.c`, which dlopen()s the system
 * `libopus.so.0` — no `-dev` headers needed). If the addon is missing,
 * `buildOpusAddon()` compiles it on demand with gcc against the running
 * Node's headers.
 *
 * Exposes:
 *   - `buildOpusAddon()`  compile `src/opus_bridge.c` -> `build/yoyo_opus.node`
 *   - `loadOpusAddon()`   load (building if needed) + cache the addon
 *   - `isNativeOpusAvailable()` / `getNativeOpusVersion()`
 *   - `NativeOpusEncoder` / `NativeOpusDecoder` clean classes with
 *     `encodeFrame` / `decodeFrame`, `destroy()` / `close()`, and
 *     `Symbol.dispose` support.
 *
 * Ultra-low-delay defaults: 48 kHz, stereo-capable,
 * `OPUS_APPLICATION_RESTRICTED_LOWDELAY (2051)`, 32 kbps — a 20 ms
 * (960-sample) stereo frame encodes in well under a millisecond.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

/** OPUS_APPLICATION_VOIP */
export const OPUS_APPLICATION_VOIP = 2048;
/** OPUS_APPLICATION_AUDIO */
export const OPUS_APPLICATION_AUDIO = 2049;
/** OPUS_APPLICATION_RESTRICTED_LOWDELAY (default — lowest latency) */
export const OPUS_APPLICATION_RESTRICTED_LOWDELAY = 2051;

export interface NativeOpusAddon {
  isAvailable(): boolean;
  getVersion(): string | null;
  getLoadError?: () => string;
  createEncoder(sampleRate: number, channels: number, bitrateKbps: number, application?: number): unknown;
  encodeFrame(encoder: unknown, pcm: Buffer | Uint8Array | Int16Array, frameSamples?: number): Buffer;
  destroyEncoder(encoder: unknown): boolean;
  createDecoder(sampleRate: number, channels: number): unknown;
  decodeFrame(
    decoder: unknown,
    packet: Buffer | Uint8Array | null,
    frameSamples: number,
    decodeFec?: boolean,
  ): Buffer;
  destroyDecoder(decoder: unknown): boolean;
}

export interface BuildOpusAddonOptions {
  /** Override the gcc binary (default: "gcc"). */
  gcc?: string;
  /** Override the Node include directory (default: detected from process.execPath). */
  includeDir?: string;
  /** Force a rebuild even if `build/yoyo_opus.node` already exists. */
  force?: boolean;
  /** Directory the `.node` is written to (default: `<pkg>/build`). */
  buildDir?: string;
  /** Source `.c` file (default: `<pkg>/src/opus_bridge.c`). */
  sourcePath?: string;
}

export interface NativeOpusEncoderOptions {
  sampleRate?: number;
  channels?: number;
  bitrateKbps?: number;
  application?: number;
}

export interface NativeOpusDecoderOptions {
  sampleRate?: number;
  channels?: number;
}

const PKG_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BUILD_DIR = join(PKG_DIR, "build");
const DEFAULT_SOURCE = join(PKG_DIR, "src", "opus_bridge.c");
const ADDON_NAME = "yoyo_opus.node";

/**
 * Locate the Node headers for the *running* Node binary so the addon is
 * built against the exact ABI it will be loaded into:
 * `<node-root>/include/node`.
 */
export function findNodeIncludeDir(): string {
  const candidates = [
    // <root>/bin/node -> <root>/include/node
    join(dirname(process.execPath), "..", "include", "node"),
    // <root>/lib/node_modules/... style layouts
    join(dirname(process.execPath), "..", "include"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "node_api.h"))) return dir;
  }
  return candidates[0];
}

function addonNodeArchFlags(): string[] {
  // Node addons must not link libnode on Linux; symbols resolve at load.
  return [];
}

/**
 * Compile `src/opus_bridge.c` -> `build/yoyo_opus.node` with
 * `gcc -O3 -fPIC -shared -I<noderoot>/include/node -D NAPI_VERSION=8 ... -ldl`.
 *
 * Idempotent: a no-op (returns the existing path) when the addon already
 * exists and is newer than the source, unless `force` is set.
 */
export function buildOpusAddon(opts: BuildOpusAddonOptions = {}): string {
  const buildDir = opts.buildDir ?? DEFAULT_BUILD_DIR;
  const sourcePath = opts.sourcePath ?? DEFAULT_SOURCE;
  const outPath = join(buildDir, ADDON_NAME);
  const gcc = opts.gcc ?? process.env.CC ?? "gcc";
  const includeDir = opts.includeDir ?? findNodeIncludeDir();

  if (!opts.force && existsSync(outPath)) {
    try {
      const srcMtime = existsSync(sourcePath) ? statSync(sourcePath).mtimeMs : 0;
      if (statSync(outPath).mtimeMs >= srcMtime) return outPath;
    } catch {
      return outPath;
    }
  }

  if (!existsSync(sourcePath)) {
    throw new Error(`opus_bridge.c not found at ${sourcePath}`);
  }
  if (!existsSync(join(includeDir, "node_api.h"))) {
    throw new Error(
      `node_api.h not found in ${includeDir} — cannot build the native opus addon`,
    );
  }
  mkdirSync(buildDir, { recursive: true });

  const args = [
    "-O3",
    "-fPIC",
    "-shared",
    "-std=c11",
    "-Wall",
    "-Wextra",
    `-I${includeDir}`,
    "-DNAPI_VERSION=8",
    "-DNODE_GYP_MODULE_NAME=yoyo_opus",
    sourcePath,
    "-o",
    outPath,
    ...addonNodeArchFlags(),
    // dlopen/dlsym for the runtime libopus load; harmless on newer glibc.
    "-ldl",
  ];

  const result = spawnSync(gcc, args, { encoding: "utf8", timeout: 120_000 });
  if (result.error) {
    throw new Error(`failed to run ${gcc}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `gcc failed to build yoyo_opus.node (exit ${result.status}):\n${result.stderr ?? ""}`,
    );
  }
  return outPath;
}

let cachedAddon: NativeOpusAddon | null = null;
let cachedAddonPath: string | null = null;

/**
 * Load (building first if necessary) the native opus addon.
 * Throws only if the addon cannot be built/loaded; use
 * `isNativeOpusAvailable()` for a non-throwing probe.
 */
export function loadOpusAddon(opts: BuildOpusAddonOptions & { build?: boolean } = {}): NativeOpusAddon {
  if (cachedAddon) return cachedAddon;
  const shouldBuild = opts.build ?? true;
  let addonPath = join(opts.buildDir ?? DEFAULT_BUILD_DIR, ADDON_NAME);
  const envOpus = process.env.YOYO_NATIVE_DIR ? join(process.env.YOYO_NATIVE_DIR, ADDON_NAME) : null;
  if (envOpus && existsSync(envOpus)) addonPath = envOpus;
  else if (shouldBuild || !existsSync(addonPath)) {
    addonPath = buildOpusAddon(opts);
  }
  const mod = require(addonPath) as NativeOpusAddon;
  cachedAddon = mod;
  cachedAddonPath = addonPath;
  return mod;
}

/** Non-throwing availability probe (false when libopus/addon is missing). */
export function isNativeOpusAvailable(opts: BuildOpusAddonOptions & { build?: boolean } = {}): boolean {
  try {
    return loadOpusAddon(opts).isAvailable() === true;
  } catch {
    return false;
  }
}

/** Real libopus version string (e.g. "libopus 1.4"), or null if unavailable. */
export function getNativeOpusVersion(opts: BuildOpusAddonOptions & { build?: boolean } = {}): string | null {
  try {
    const version = loadOpusAddon(opts).getVersion();
    return typeof version === "string" && version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

export function getOpusAddonPath(): string | null {
  return cachedAddonPath;
}

/**
 * Real libopus encoder over the native addon.
 *
 * ```ts
 * const enc = new NativeOpusEncoder({ sampleRate: 48000, channels: 2, bitrateKbps: 32 });
 * const packet: Buffer = enc.encodeFrame(pcmInt16Buffer); // 20 ms stereo frame
 * enc.destroy();
 * ```
 */
export class NativeOpusEncoder {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitrateKbps: number;
  private readonly addon: NativeOpusAddon;
  private handle: unknown;
  private destroyed = false;
  /** Frames encoded through this encoder. */
  framesEncoded = 0;
  /** Total bytes of Opus packets produced. */
  bytesEncoded = 0;

  constructor(opts: NativeOpusEncoderOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 48000;
    this.channels = opts.channels ?? 2;
    this.bitrateKbps = opts.bitrateKbps ?? 32;
    this.addon = loadOpusAddon();
    if (!this.addon.isAvailable()) {
      throw new Error(
        `native libopus is not available${this.addon.getLoadError?.() ? `: ${this.addon.getLoadError!()}` : ""}`,
      );
    }
    this.handle = this.addon.createEncoder(
      this.sampleRate,
      this.channels,
      this.bitrateKbps,
      opts.application ?? OPUS_APPLICATION_RESTRICTED_LOWDELAY,
    );
  }

  /** Encode one PCM frame. `pcm` is s16le; defaults to a full 20 ms frame. */
  encodeFrame(pcm: Buffer | Uint8Array | Int16Array, frameSamples?: number): Buffer {
    if (this.destroyed) throw new Error("NativeOpusEncoder has been destroyed");
    const samples = frameSamples ?? pcm.length / 2 / this.channels;
    const packet = this.addon.encodeFrame(this.handle, pcm as Buffer, Math.round(samples));
    this.framesEncoded++;
    this.bytesEncoded += packet.length;
    return packet;
  }

  /** Alias matching libopus naming. */
  encode(pcm: Buffer | Uint8Array | Int16Array, frameSamples?: number): Buffer {
    return this.encodeFrame(pcm, frameSamples);
  }

  destroy(): boolean {
    if (this.destroyed) return false;
    this.destroyed = true;
    const ok = this.addon.destroyEncoder(this.handle);
    this.handle = null;
    return ok;
  }

  close(): void {
    this.destroy();
  }

  [Symbol.dispose](): void {
    this.destroy();
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }
}

/**
 * Real libopus decoder over the native addon. `decodeFrame(null, samples)`
 * performs packet-loss concealment (PLC) — the decoder synthesizes a
 * frame from its state, exactly like a lost network packet.
 */
export class NativeOpusDecoder {
  readonly sampleRate: number;
  readonly channels: number;
  private readonly addon: NativeOpusAddon;
  private handle: unknown;
  private destroyed = false;
  /** Frames decoded (including PLC frames). */
  framesDecoded = 0;
  /** PLC frames synthesized via `decodeFrame(null, …)`. */
  plcFrames = 0;

  constructor(opts: NativeOpusDecoderOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 48000;
    this.channels = opts.channels ?? 2;
    this.addon = loadOpusAddon();
    if (!this.addon.isAvailable()) {
      throw new Error(
        `native libopus is not available${this.addon.getLoadError?.() ? `: ${this.addon.getLoadError!()}` : ""}`,
      );
    }
    this.handle = this.addon.createDecoder(this.sampleRate, this.channels);
  }

  /**
   * Decode one Opus packet to s16le PCM (`frameSamples` per channel).
   * Pass `packet === null` for packet-loss concealment.
   */
  decodeFrame(
    packet: Buffer | Uint8Array | null,
    frameSamples: number,
    opts: { decodeFec?: boolean } = {},
  ): Buffer {
    if (this.destroyed) throw new Error("NativeOpusDecoder has been destroyed");
    if (packet === null) this.plcFrames++;
    const pcm = this.addon.decodeFrame(
      this.handle,
      packet as Buffer | null,
      Math.round(frameSamples),
      opts.decodeFec ?? false,
    );
    this.framesDecoded++;
    return pcm;
  }

  decode(packet: Buffer | Uint8Array | null, frameSamples: number, opts?: { decodeFec?: boolean }): Buffer {
    return this.decodeFrame(packet, frameSamples, opts);
  }

  /** Packet-loss concealment: synthesize `frameSamples` from decoder state. */
  plc(frameSamples: number): Buffer {
    return this.decodeFrame(null, frameSamples);
  }

  destroy(): boolean {
    if (this.destroyed) return false;
    this.destroyed = true;
    const ok = this.addon.destroyDecoder(this.handle);
    this.handle = null;
    return ok;
  }

  close(): void {
    this.destroy();
  }

  [Symbol.dispose](): void {
    this.destroy();
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }
}

export default {
  buildOpusAddon,
  loadOpusAddon,
  isNativeOpusAvailable,
  getNativeOpusVersion,
  NativeOpusEncoder,
  NativeOpusDecoder,
  OPUS_APPLICATION_VOIP,
  OPUS_APPLICATION_AUDIO,
  OPUS_APPLICATION_RESTRICTED_LOWDELAY,
};
