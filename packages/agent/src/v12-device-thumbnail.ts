/**
 * YoYoRemote v12 — Device thumbnail publisher (Live Device Wall previews).
 *
 * `DeviceThumbnailPublisher` downscales raw RGBA screen captures to crisp
 * `320×180` preview thumbnails using the compiled C11 SIMD `downscaleRgba`
 * from `packages/native-core/index.ts` (with its byte-identical JS fallback
 * when the `.node` addon is absent), encodes the result as a valid compact
 * **PNG** with zero external dependencies (Node `zlib.deflateSync` + a
 * table-driven CRC32), and publishes it only when the frame actually
 * changed (SHA-256 change detection) and the configurable throttle interval
 * (default 5 s) has elapsed.
 *
 * PNG encoding is deliberately minimal and exact: signature, one `IHDR`
 * (8-bit RGBA, colour type 6), one filtered-`None` `IDAT` (raw scanlines
 * each prefixed with filter byte 0, zlib-wrapped with `deflateSync`), one
 * `IEND`, every chunk CRC-protected. BMP and `data:image/png;base64,…`
 * URL forms are available as one-call variants for the wall UI.
 */

import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { downscaleRgba, isNativeLoaded } from "../../native-core/index.ts";

// ===========================================================================
// Constants & types
// ===========================================================================

export const V12_THUMB_WIDTH = 320;
export const V12_THUMB_HEIGHT = 180;
/** Default publish throttle (ms) — one thumbnail per device per 5 s. */
export const V12_THUMB_DEFAULT_INTERVAL_MS = 5000;

export type ThumbnailFormat = "png" | "bmp";

export interface ThumbnailPublisherOptions {
  /** Output width. Default 320. */
  width?: number;
  /** Output height. Default 180. */
  height?: number;
  /** Minimum ms between publishes. Default 5000; 0 disables throttling. */
  intervalMs?: number;
  /** Default encoding format. Default `"png"`. */
  format?: ThumbnailFormat;
  /** Clock (ms) for throttling; inject a fake in tests. Default `Date.now`. */
  now?: () => number;
  /** Force the pure-JS downscaler even when the native addon is loaded. */
  forceJsFallback?: boolean;
}

export interface PublishedThumbnail {
  /** Encoded image bytes (PNG or BMP per `format`). */
  data: Buffer;
  format: ThumbnailFormat;
  width: number;
  height: number;
  /** SHA-256 (hex) of the *source* RGBA frame — the change-detection key. */
  sourceSha256: string;
  /** SHA-256 (hex) of the downscaled RGBA thumbnail. */
  thumbnailSha256: string;
  /** Downscaled raw RGBA (320×180×4 = 230,400 bytes by default). */
  rgba: Uint8Array;
  sourceWidth: number;
  sourceHeight: number;
  publishedAtMs: number;
  /** Number of `publish()` calls seen so far (including skipped ones). */
  frameIndex: number;
}

export type PublishSkipReason = "unchanged" | "throttled" | null;

export interface ThumbnailPublishResult {
  /** The published thumbnail, or null when this frame was skipped. */
  thumbnail: PublishedThumbnail | null;
  skipped: boolean;
  reason: PublishSkipReason;
  sourceSha256: string;
  thumbnailSha256: string | null;
}

export interface ThumbnailStats {
  framesSeen: number;
  framesPublished: number;
  skippedUnchanged: number;
  skippedThrottled: number;
  lastSourceSha256: string | null;
  lastPublishedAtMs: number | null;
  width: number;
  height: number;
  intervalMs: number;
  nativeLoaded: boolean;
  downscaleBackend: "native" | "js-fallback";
}

// ===========================================================================
// CRC32 (PNG chunk CRC — polynomial 0xEDB88320, reflected)
// ===========================================================================

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(data).copy(out, 8);
  const crcInput = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  out.writeUInt32BE(crc32(crcInput), 8 + data.length);
  return out;
}

/**
 * Encode raw RGBA as a valid PNG: 8-byte signature + IHDR (bit depth 8,
 * colour type 6 = RGBA) + IDAT (`zlib.deflateSync` of filter-None
 * scanlines) + IEND. Zero external dependencies.
 */
export function encodePngRgba(rgba: Uint8Array, width: number, height: number): Buffer {
  if (rgba.length !== width * height * 4) {
    throw new RangeError(
      `encodePngRgba: expected ${width * height * 4} RGBA bytes for ${width}x${height}, got ${rgba.length}`,
    );
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: truecolour with alpha (RGBA)
  ihdr[10] = 0; // compression method
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace method: none

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, rowStart + 1);
  }
  const idat = deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Encode raw RGBA (bottom-origin converted to BMP's bottom-up rows) as a 32-bit BMP. */
export function encodeBmpRgba(rgba: Uint8Array, width: number, height: number): Buffer {
  if (rgba.length !== width * height * 4) {
    throw new RangeError(
      `encodeBmpRgba: expected ${width * height * 4} RGBA bytes for ${width}x${height}, got ${rgba.length}`,
    );
  }
  const pixelBytes = width * height * 4; // 32-bit BMP rows are naturally 4-byte aligned
  const fileSize = 54 + pixelBytes;
  const out = Buffer.alloc(fileSize);
  out.write("BM", 0, "ascii");
  out.writeUInt32LE(fileSize, 2);
  out.writeUInt32LE(54, 10); // pixel data offset (14-byte file header + 40-byte BITMAPINFOHEADER)
  out.writeUInt32LE(40, 14); // BITMAPINFOHEADER size
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22); // positive height = bottom-up
  out.writeUInt16LE(1, 26); // planes
  out.writeUInt16LE(32, 28); // bits per pixel
  out.writeUInt32LE(0, 30); // compression: BI_RGB
  out.writeUInt32LE(pixelBytes, 34);
  out.writeInt32LE(2835, 38); // ~72 DPI horizontal
  out.writeInt32LE(2835, 42); // ~72 DPI vertical
  // BMP stores BGRA bottom-up; source RGBA is top-down.
  for (let y = 0; y < height; y++) {
    const srcRow = y * width * 4;
    const dstRow = 54 + (height - 1 - y) * width * 4;
    for (let x = 0; x < width; x++) {
      const si = srcRow + x * 4;
      const di = dstRow + x * 4;
      out[di] = rgba[si + 2]!; // B
      out[di + 1] = rgba[si + 1]!; // G
      out[di + 2] = rgba[si]!; // R
      out[di + 3] = rgba[si + 3]!; // A
    }
  }
  return out;
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

// ===========================================================================
// DeviceThumbnailPublisher
// ===========================================================================

/**
 * Downscale → SHA-256 change-detect → throttle → PNG/BMP publish loop for
 * live device-wall preview thumbnails. `publish()` is synchronous and
 * returns the published thumbnail (or a skip result with the reason).
 */
export class DeviceThumbnailPublisher {
  readonly width: number;
  readonly height: number;
  readonly intervalMs: number;
  readonly format: ThumbnailFormat;

  private readonly nowFn: () => number;
  private readonly forceJsFallback: boolean;

  private framesSeen = 0;
  private framesPublished = 0;
  private skippedUnchanged = 0;
  private skippedThrottled = 0;
  private lastSourceSha256: string | null = null;
  private lastPublishedAtMs: number | null = null;
  private lastPublished: PublishedThumbnail | null = null;

  constructor(opts: ThumbnailPublisherOptions = {}) {
    this.width = Math.max(1, Math.floor(opts.width ?? V12_THUMB_WIDTH));
    this.height = Math.max(1, Math.floor(opts.height ?? V12_THUMB_HEIGHT));
    this.intervalMs = Math.max(0, opts.intervalMs ?? V12_THUMB_DEFAULT_INTERVAL_MS);
    this.format = opts.format ?? "png";
    this.nowFn = opts.now ?? (() => Date.now());
    this.forceJsFallback = opts.forceJsFallback ?? false;
  }

  get downscaleBackend(): "native" | "js-fallback" {
    return isNativeLoaded && !this.forceJsFallback ? "native" : "js-fallback";
  }

  /** Downscale one RGBA frame to the thumbnail size (C11 SIMD or JS fallback). */
  downscale(rgba: Uint8Array, sourceWidth: number, sourceHeight: number): Uint8Array {
    const expected = sourceWidth * sourceHeight * 4;
    if (rgba.length !== expected) {
      throw new RangeError(
        `DeviceThumbnailPublisher.downscale: expected ${expected} RGBA bytes for ${sourceWidth}x${sourceHeight}, got ${rgba.length}`,
      );
    }
    if (sourceWidth === this.width && sourceHeight === this.height) {
      return new Uint8Array(rgba);
    }
    return downscaleRgba(rgba, sourceWidth, sourceHeight, this.width, this.height);
  }

  /**
   * Offer one raw RGBA screen frame. Returns the published PNG/BMP
   * thumbnail, or `{ skipped: true, reason }` when the source frame is
   * byte-identical to the last published one (SHA-256 match) or the
   * throttle interval has not elapsed. Unchanged frames are checked
   * *before* throttling so a static desktop reports `"unchanged"`.
   */
  publish(
    rgba: Uint8Array,
    sourceWidth: number,
    sourceHeight: number,
    opts: { force?: boolean; format?: ThumbnailFormat } = {},
  ): ThumbnailPublishResult {
    const expected = sourceWidth * sourceHeight * 4;
    if (rgba.length !== expected) {
      throw new RangeError(
        `DeviceThumbnailPublisher.publish: expected ${expected} RGBA bytes for ${sourceWidth}x${sourceHeight}, got ${rgba.length}`,
      );
    }
    const frameIndex = this.framesSeen++;
    const sourceSha256 = sha256Hex(rgba);
    const format = opts.format ?? this.format;

    if (!opts.force && this.lastSourceSha256 !== null && sourceSha256 === this.lastSourceSha256) {
      this.skippedUnchanged++;
      return {
        thumbnail: null,
        skipped: true,
        reason: "unchanged",
        sourceSha256,
        thumbnailSha256: this.lastPublished?.thumbnailSha256 ?? null,
      };
    }

    const nowMs = this.nowFn();
    if (
      !opts.force &&
      this.intervalMs > 0 &&
      this.lastPublishedAtMs !== null &&
      nowMs - this.lastPublishedAtMs < this.intervalMs
    ) {
      this.skippedThrottled++;
      return { thumbnail: null, skipped: true, reason: "throttled", sourceSha256, thumbnailSha256: null };
    }

    const thumbRgba = this.downscale(rgba, sourceWidth, sourceHeight);
    const data =
      format === "bmp"
        ? encodeBmpRgba(thumbRgba, this.width, this.height)
        : encodePngRgba(thumbRgba, this.width, this.height);
    const thumbnail: PublishedThumbnail = {
      data,
      format,
      width: this.width,
      height: this.height,
      sourceSha256,
      thumbnailSha256: sha256Hex(thumbRgba),
      rgba: thumbRgba,
      sourceWidth,
      sourceHeight,
      publishedAtMs: nowMs,
      frameIndex,
    };
    this.lastSourceSha256 = sourceSha256;
    this.lastPublishedAtMs = nowMs;
    this.lastPublished = thumbnail;
    this.framesPublished++;
    return { thumbnail, skipped: false, reason: null, sourceSha256, thumbnailSha256: thumbnail.thumbnailSha256 };
  }

  /** `data:image/png;base64,…` URL for the last published thumbnail (or null). */
  lastDataUrl(): string | null {
    const t = this.lastPublished;
    if (!t) return null;
    const mime = t.format === "bmp" ? "image/bmp" : "image/png";
    return `data:${mime};base64,${t.data.toString("base64")}`;
  }

  getLastPublished(): PublishedThumbnail | null {
    return this.lastPublished;
  }

  /** Forget the change-detection state (next frame always publishes, subject to throttle). */
  resetChangeDetection(): void {
    this.lastSourceSha256 = null;
  }

  getStats(): ThumbnailStats {
    return {
      framesSeen: this.framesSeen,
      framesPublished: this.framesPublished,
      skippedUnchanged: this.skippedUnchanged,
      skippedThrottled: this.skippedThrottled,
      lastSourceSha256: this.lastSourceSha256,
      lastPublishedAtMs: this.lastPublishedAtMs,
      width: this.width,
      height: this.height,
      intervalMs: this.intervalMs,
      nativeLoaded: isNativeLoaded,
      downscaleBackend: this.downscaleBackend,
    };
  }
}

export const V12_IDLE_THUMB_DEFAULT_INTERVAL_MS = 15_000;

export type IdleThumbnailSkipReason =
  | "not_connected"
  | "active_session"
  | "privacy_curtain"
  | "permission_denied"
  | "capture_failed"
  | "invalid_frame";

export interface IdleThumbnailTickResult {
  attempted: boolean;
  published: boolean;
  skippedReason: IdleThumbnailSkipReason | null;
}

export interface IdleThumbnailSchedulerOptions {
  /** Polling interval in ms while idle (default 15s). */
  intervalMs?: number;
  isConnected: () => boolean;
  hasActiveSession: () => boolean;
  isPrivacyCurtainActive: () => boolean;
  captureFrame: () => { rgba: Uint8Array; width: number; height: number } | null;
  publish: (rgba: Uint8Array, width: number, height: number) => void;
  onLog?: (msg: string) => void;
}

const PERMISSION_DENIED_RE = /permission|denied|not permitted|eacces|eperm|unauthorized|screen recording|portal.*cancel|wayland.*denied|kcgerrornotpermitted/i;

export function isCapturePermissionError(err: unknown): boolean {
  if (!err) return false;
  const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  if (code === "EACCES" || code === "EPERM") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return PERMISSION_DENIED_RE.test(msg);
}

/**
 * Low-frequency background timer that publishes device-wall thumbnails while
 * the agent is connected without an active session. Pauses whenever a session
 * is active or the privacy curtain is on, and skips cleanly if OS screen
 * capture permissions are denied (macOS Screen Recording / Wayland portal).
 */
export class IdleThumbnailScheduler {
  readonly intervalMs: number;
  private readonly opts: IdleThumbnailSchedulerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private permissionDenied = false;
  private permissionLogged = false;
  private ticksAttempted = 0;
  private ticksPublished = 0;
  private ticksSkipped = 0;

  constructor(opts: IdleThumbnailSchedulerOptions) {
    this.opts = opts;
    this.intervalMs = Math.max(50, Math.floor(opts.intervalMs ?? V12_IDLE_THUMB_DEFAULT_INTERVAL_MS));
  }

  get running(): boolean {
    return this.timer !== null;
  }

  get isPermissionDenied(): boolean {
    return this.permissionDenied;
  }

  resetPermissionDenied(): void {
    this.permissionDenied = false;
    this.permissionLogged = false;
  }

  tick(): IdleThumbnailTickResult {
    if (!this.opts.isConnected()) {
      this.ticksSkipped++;
      return { attempted: false, published: false, skippedReason: "not_connected" };
    }
    if (this.opts.hasActiveSession()) {
      this.ticksSkipped++;
      return { attempted: false, published: false, skippedReason: "active_session" };
    }
    if (this.opts.isPrivacyCurtainActive()) {
      this.ticksSkipped++;
      return { attempted: false, published: false, skippedReason: "privacy_curtain" };
    }
    if (this.permissionDenied) {
      this.ticksSkipped++;
      return { attempted: false, published: false, skippedReason: "permission_denied" };
    }

    this.ticksAttempted++;
    let frame: { rgba: Uint8Array; width: number; height: number } | null = null;
    try {
      frame = this.opts.captureFrame();
    } catch (err) {
      this.ticksSkipped++;
      if (isCapturePermissionError(err)) {
        this.permissionDenied = true;
        if (!this.permissionLogged) {
          this.permissionLogged = true;
          this.opts.onLog?.(
            `[v12-idle-thumb] screen capture permission denied (${err instanceof Error ? err.message : String(err)}); skipping idle thumbnails`,
          );
        }
        return { attempted: true, published: false, skippedReason: "permission_denied" };
      }
      return { attempted: true, published: false, skippedReason: "capture_failed" };
    }

    if (
      !frame ||
      !frame.rgba ||
      frame.width <= 0 ||
      frame.height <= 0 ||
      frame.rgba.length !== frame.width * frame.height * 4
    ) {
      this.ticksSkipped++;
      return { attempted: true, published: false, skippedReason: "invalid_frame" };
    }

    try {
      this.opts.publish(frame.rgba, frame.width, frame.height);
      this.ticksPublished++;
      return { attempted: true, published: true, skippedReason: null };
    } catch {
      this.ticksSkipped++;
      return { attempted: true, published: false, skippedReason: "capture_failed" };
    }
  }

  start(immediate = false): boolean {
    if (this.timer) return false;
    this.timer = setInterval(() => {
      this.tick();
    }, this.intervalMs);
    if (typeof this.timer === "object" && this.timer !== null && "unref" in this.timer) {
      (this.timer as { unref?: () => void }).unref?.();
    }
    if (immediate) this.tick();
    return true;
  }

  stop(): boolean {
    if (!this.timer) return false;
    clearInterval(this.timer);
    this.timer = null;
    return true;
  }

  getStats() {
    return {
      running: this.running,
      intervalMs: this.intervalMs,
      permissionDenied: this.permissionDenied,
      ticksAttempted: this.ticksAttempted,
      ticksPublished: this.ticksPublished,
      ticksSkipped: this.ticksSkipped,
    };
  }
}

export default DeviceThumbnailPublisher;
