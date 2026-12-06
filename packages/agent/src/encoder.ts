/**
 * Agent media encoder — delegates wire formatting to @yoyoremote/protocol
 * (YRM1 32-byte header + SIMD-accelerated 64x64 dirty-rect tile diff + deflate).
 */
import {
  encodeMediaFrame,
  encodeTileDiff,
  encodeVideoFrame,
  FrameType,
} from "@yoyoremote/protocol";

export class TileDiffEncoder {
  private width = 0;
  private height = 0;
  private prev: Uint8Array | null = null;
  private forceFull = true;
  private framesSinceKey = 0;

  reset(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.prev = null;
    this.forceFull = true;
    this.framesSinceKey = 0;
  }

  forceKeyframe(): void {
    this.forceFull = true;
  }

  encodeFrame(opts: {
    rgba: Uint8Array;
    width: number;
    height: number;
    seq: number;
    timestampMs: number;
    roomId: string;
    codec: "tile" | "rgba";
    deflate?: boolean;
    lowLatency?: boolean;
    keyframeEvery?: number;
  }): { buf: Buffer; keyframe: boolean } {
    const { rgba, width, height, seq, timestampMs, roomId, codec } = opts;
    if (width !== this.width || height !== this.height) {
      this.reset(width, height);
    }
    const keyEvery = opts.keyframeEvery ?? 60;
    const isKey = this.forceFull || this.prev === null || this.framesSinceKey >= keyEvery;
    this.forceFull = false;

    if (codec === "rgba") {
      this.prev = new Uint8Array(rgba);
      this.framesSinceKey = isKey ? 0 : this.framesSinceKey + 1;
      return {
        keyframe: isKey,
        buf: encodeVideoFrame({
          seq,
          timestampMs,
          roomId,
          width,
          height,
          rgba,
          keyframe: isKey,
          lowLatency: opts.lowLatency,
        }),
      };
    }

    const deflate = opts.deflate ?? true;
    const payload = encodeTileDiff(isKey ? null : this.prev, rgba, width, height, {
      deflate,
      forceKeyframe: isKey,
    });
    this.prev = new Uint8Array(rgba);
    this.framesSinceKey = isKey ? 0 : this.framesSinceKey + 1;

    return {
      keyframe: isKey,
      buf: encodeMediaFrame({
        type: FrameType.VIDEO_TILE_DIFF,
        payload,
        seq,
        timestampMs,
        roomId,
        width,
        height,
        keyframe: isKey,
        lowLatency: opts.lowLatency,
        compressed: deflate,
      }),
    };
  }
}
