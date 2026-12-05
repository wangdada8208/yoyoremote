/**
 * YoYoRemote Protocol — binary media frame codec.
 *
 * Frame layout (header = 32 bytes, big-endian):
 *
 * | Offset | Size | Field      | Description                                  |
 * | ------ | ---- | ---------- | -------------------------------------------- |
 * | 0      | 4    | Magic      | 0x59524D31 ("YRM1")                          |
 * | 4      | 1    | Version    | Protocol version (1)                         |
 * | 5      | 1    | Type       | 1 = RGBA video frame                         |
 * | 6      | 2    | Flags      | bit0 keyframe, bit1 low-latency              |
 * | 8      | 4    | Seq        | Monotonic frame sequence number              |
 * | 12     | 4    | Timestamp  | Capture timestamp, ms (wraps at 2^32)        |
 * | 16     | 4    | SessionId  | Owning session id                            |
 * | 20     | 4    | Width      | Frame width in pixels                        |
 * | 24     | 4    | Height     | Frame height in pixels                       |
 * | 28     | 4    | PayloadLen | Payload length in bytes (= w*h*4 for RGBA)   |
 * | 32     | ..   | Payload    | RGBA pixel data                              |
 */

import { PROTOCOL_VERSION } from "./types.ts";

export const FRAME_MAGIC = 0x59524d31; // "YRM1"
export const HEADER_SIZE = 32;

export const FrameType = {
  VIDEO_RGBA: 1,
} as const;

export const FrameFlags = {
  KEYFRAME: 1 << 0,
  LOW_LATENCY: 1 << 1,
} as const;

export interface VideoFrameInput {
  seq: number;
  timestampMs: number;
  sessionId: string;
  width: number;
  height: number;
  rgba: Uint8Array;
  keyframe?: boolean;
  lowLatency?: boolean;
}

export interface DecodedHeader {
  version: number;
  type: number;
  flags: number;
  seq: number;
  timestampMs: number;
  sessionId: number;
  width: number;
  height: number;
  payloadLen: number;
  payloadOffset: number;
}

/** Encode a video frame into a single binary buffer ready for WebSocket send. */
export function encodeVideoFrame(input: VideoFrameInput): Buffer {
  const { seq, timestampMs, width, height, rgba } = input;
  const expected = width * height * 4;
  if (rgba.length !== expected) {
    throw new Error(`rgba length ${rgba.length} != ${width}*${height}*4 = ${expected}`);
  }
  const buf = Buffer.allocUnsafe(HEADER_SIZE + expected);
  buf.writeUInt32BE(FRAME_MAGIC, 0);
  buf.writeUInt8(PROTOCOL_VERSION, 4);
  buf.writeUInt8(FrameType.VIDEO_RGBA, 5);
  let flags = 0;
  if (input.keyframe) flags |= FrameFlags.KEYFRAME;
  if (input.lowLatency) flags |= FrameFlags.LOW_LATENCY;
  buf.writeUInt16BE(flags, 6);
  buf.writeUInt32BE(seq >>> 0, 8);
  buf.writeUInt32BE(timestampMs >>> 0, 12);
  buf.writeUInt32BE(sessionIdHash(input.sessionId), 16);
  buf.writeUInt32BE(width, 20);
  buf.writeUInt32BE(height, 24);
  buf.writeUInt32BE(expected, 28);
  Buffer.from(rgba.buffer, rgba.byteOffset, rgba.length).copy(buf, HEADER_SIZE);
  return buf;
}

/** Parse the header of a binary frame. Returns null when the buffer is invalid.
 *  Accepts any Uint8Array (Buffer or plain typed array). */
export function decodeHeader(buf: Uint8Array): DecodedHeader | null {
  if (buf.length < HEADER_SIZE) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, false) !== FRAME_MAGIC) return null;
  const version = view.getUint8(4);
  if (version !== PROTOCOL_VERSION) return null;
  const type = view.getUint8(5);
  const flags = view.getUint16(6, false);
  const seq = view.getUint32(8, false);
  const timestampMs = view.getUint32(12, false);
  const sessionId = view.getUint32(16, false);
  const width = view.getUint32(20, false);
  const height = view.getUint32(24, false);
  const payloadLen = view.getUint32(28, false);
  if (buf.length < HEADER_SIZE + payloadLen) return null;
  return { version, type, flags, seq, timestampMs, sessionId, width, height, payloadLen, payloadOffset: HEADER_SIZE };
}

/** Stable 32-bit hash of a session id string (FNV-1a). */
export function sessionIdHash(sessionId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < sessionId.length; i++) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}