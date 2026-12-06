/**
 * YoYoRemote Protocol — binary media frame codec (YRP v2).
 *
 * The v1 32-byte header stays byte-identical; new frame types ride on the
 * SAME header so v1 peers simply ignore unknown `type` values.
 *
 * Frame layout (header = 32 bytes, big-endian):
 *
 * | Offset | Size | Field      | Description                                   |
 * | ------ | ---- | ---------- | --------------------------------------------- |
 * | 0      | 4    | Magic      | 0x59524D31 ("YRM1")                           |
 * | 4      | 1    | Version    | Protocol version (1)                          |
 * | 5      | 1    | Type       | FrameType (see below)                         |
 * | 6      | 2    | Flags      | bit0 keyframe, bit1 low-latency,              |
 * |        |      |            | bit2 compressed, bit3 encrypted               |
 * | 8      | 4    | Seq        | Monotonic frame sequence number               |
 * | 12     | 4    | Timestamp  | Capture timestamp, ms (wraps at 2^32)         |
 * | 16     | 4    | RoomId     | Owning room id (FNV-1a 32-bit hash)           |
 * | 20     | 4    | Width      | Frame width in pixels (type-specific meaning) |
 * | 24     | 4    | Height     | Frame height in pixels (type-specific meaning)|
 * | 28     | 4    | PayloadLen | Payload length in bytes                       |
 * | 32     | ..   | Payload    | Type-specific payload                         |
 *
 * Payloads by type (all big-endian):
 *  - VIDEO_RGBA (1):   RGBA8888 pixels, len = width*height*4.
 *  - VIDEO_TILE_DIFF (2): dirty-rect tiles:
 *        u16 tileCount, then tileCount x
 *        [u16 x, u16 y, u16 tileW, u16 tileH, u8 codec, u32 dataLen, data]
 *    Header w/h = FULL frame size; tile coords are full-frame pixel coords
 *    clipped to w/h. codec 0 = raw RGBA8888 (dataLen == tileW*tileH*4),
 *    1 = deflate-raw of the tile's rect (encode with zlib.deflateRawSync;
 *    decode accepts both 'deflate' and 'deflate-raw').
 *  - VIDEO_JPEG (3):   raw JPEG bytes (SOI..EOI); w/h = encoded dims.
 *  - VIDEO_H264 (4):   one access unit (Annex-B or AVCC); w/h = dims.
 *  - AUDIO_OPUS (5):   header width = channels (u32@20),
 *                      header height = sampleRateHz (u32@24);
 *                      payload = one Opus packet (<= 1276 B), seq per packet.
 *  - FILE_CHUNK (6):   header u32@20 = transferIdHash (FNV-1a of transferId),
 *                      header u32@24 = chunkSizeMax used;
 *                      payload = [u32 offHi][u32 offLo][u16 flags]
 *                                [sha256 32B if flags bit1][data].
 *                      flags bit0 = last chunk, bit1 = sha256 follows.
 *  - E2EE_WRAPPED (7): header fields stay CLEARTEXT (room/seq/w/h) so the
 *                      relay can route/drop; payload =
 *                      [u8 ver=1][u16 ivLen][iv][u16 tagLen=16][tag][ct];
 *                      ct = encrypted inner YRM1 frame (incl. its header).
 *                      flags.ENCRYPTED set.
 *  - TUNNEL_DATA (8):  TCP-over-room tunnel chunk (uuyc-mux equivalent):
 *                      header u32@20 = tunnelIdHash (FNV-1a of tunnelId),
 *                      header u32@24 = 0;
 *                      payload = [u32 seq][u8 flags][data].
 *                      flags bit0 (TUNNEL_FLAG_FIN) = EOF / stream close.
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";
import { PROTOCOL_VERSION } from "./types.ts";

export const FRAME_MAGIC = 0x59524d31; // "YRM1"
export const HEADER_SIZE = 32;

/** Default capture/diff tile edge in pixels. */
export const TILE_TILE_SIZE = 64;

export const FrameType = {
  VIDEO_RGBA: 1,
  VIDEO_TILE_DIFF: 2,
  VIDEO_JPEG: 3,
  VIDEO_H264: 4,
  AUDIO_OPUS: 5,
  FILE_CHUNK: 6,
  E2EE_WRAPPED: 7,
  TUNNEL_DATA: 8,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export const FrameFlags = {
  KEYFRAME: 1 << 0,
  LOW_LATENCY: 1 << 1,
  COMPRESSED: 1 << 2,
  ENCRYPTED: 1 << 3,
} as const;

/** TUNNEL_DATA payload flags (distinct namespace inside the chunk header). */
export const TunnelFlags = {
  /** bit0: EOF — no more chunks on this tunnel stream. */
  FIN: 1 << 0,
} as const;

/** Alias for the frozen contract name TUNNEL_FLAG_FIN. */
export const TUNNEL_FLAG_FIN = TunnelFlags.FIN;

/** Payload tile compression used inside VIDEO_TILE_DIFF frames. */
export const TileCodec = {
  RAW: 0,
  DEFLATE: 1,
} as const;

export type TileCodecValue = (typeof TileCodec)[keyof typeof TileCodec];

export interface VideoFrameInput {
  seq: number;
  timestampMs: number;
  roomId: string;
  width: number;
  height: number;
  rgba: Uint8Array;
  keyframe?: boolean;
  lowLatency?: boolean;
}

export interface MediaFrameInput {
  type: number;
  payload: Uint8Array;
  seq: number;
  timestampMs: number;
  roomId: string;
  /** Type-specific: frame width for video, channels for AUDIO_OPUS, etc. */
  width: number;
  /** Type-specific: frame height for video, sampleRateHz for AUDIO_OPUS, chunkSizeMax for FILE_CHUNK. */
  height: number;
  keyframe?: boolean;
  lowLatency?: boolean;
  compressed?: boolean;
  encrypted?: boolean;
}

export interface DecodedHeader {
  version: number;
  type: number;
  flags: number;
  seq: number;
  timestampMs: number;
  roomId: number;
  width: number;
  height: number;
  payloadLen: number;
  payloadOffset: number;
}

export interface DecodedMediaFrame extends DecodedHeader {
  payload: Uint8Array;
}

export interface Tile {
  /** Tile top-left X on the full frame surface, in pixels. */
  x: number;
  /** Tile top-left Y on the full frame surface, in pixels. */
  y: number;
  /** Tile width in pixels. */
  w: number;
  /** Tile height in pixels. */
  h: number;
  /** 0 = raw RGBA8888 (data length w*h*4), 1 = deflate-raw of the tile rect. */
  codec: number;
  /** Encoded tile bytes (raw RGBA or deflate stream). */
  data: Uint8Array;
}

export interface TileDiffPayload {
  tiles: Tile[];
}

export interface FileChunkPayload {
  /** Byte offset of this chunk within the file (u64 on wire, split hi/lo). */
  offset: number;
  /** bit0 = last chunk, bit1 = sha256 present. */
  flags: number;
  /** SHA-256 digest (32 bytes) when flags bit1 is set. */
  sha256?: Uint8Array;
  /** Chunk bytes. */
  data: Uint8Array;
}

export interface E2eeWrappedPayload {
  /** AES-GCM init vector. */
  iv: Uint8Array;
  /** AES-GCM auth tag. */
  tag: Uint8Array;
  /** Ciphertext of the inner YRM1 frame. */
  ciphertext: Uint8Array;
}

/** One chunk of a room TCP tunnel (uuyc-mux equivalent). Wire layout:
 *  YRM1 header width = tunnelIdHash(tunnelId), height = 0;
 *  payload = [u32 seq][u8 flags][data]. */
export interface TunnelChunkPayload {
  /** Per-stream monotonically increasing chunk sequence number (u32 on wire). */
  seq: number;
  /** Chunk flags (TUNNEL_FLAG_FIN / TunnelFlags.FIN = bit0 = EOF/close). */
  flags: number;
  /** Chunk bytes (may be empty, e.g. a bare FIN). */
  data: Uint8Array;
}

/** Input for encodeAudioOpusFrame — header width = channels, height = sampleRateHz. */
export interface AudioOpusFrameInput {
  seq: number;
  timestampMs: number;
  roomId: string;
  channels: number;
  sampleRateHz: number;
  opusPacket: Uint8Array;
}

/** Input for encodeH264Frame — header w/h = video dims, payload = one access unit. */
export interface H264FrameInput {
  seq: number;
  timestampMs: number;
  roomId: string;
  width: number;
  height: number;
  nalUnit: Uint8Array;
  keyframe?: boolean;
  lowLatency?: boolean;
}

const FILE_CHUNK_HEADER_LEN = 4 + 4 + 2; // offHi + offLo + flags
const E2EE_WIRE_VERSION = 1;

export const FILE_CHUNK_FLAG_LAST = 1 << 0;
export const FILE_CHUNK_FLAG_SHA256 = 1 << 1;

// ---------------------------------------------------------------------------
// Media frame codec (generic over all FrameTypes, 32-byte YRM1 header)
// ---------------------------------------------------------------------------

/** Encode any media frame: 32-byte YRM1 big-endian header + type-specific payload. */
export function encodeMediaFrame(input: MediaFrameInput): Buffer {
  const { type, payload, width, height } = input;
  if (type === FrameType.VIDEO_RGBA) {
    const expected = width * height * 4;
    if (payload.length !== expected) {
      throw new Error(`rgba length ${payload.length} != ${width}*${height}*4 = ${expected}`);
    }
  }
  if (payload.length > 0xffffffff) {
    throw new Error(`payload too large: ${payload.length}`);
  }
  const buf = Buffer.allocUnsafe(HEADER_SIZE + payload.length);
  buf.writeUInt32BE(FRAME_MAGIC, 0);
  buf.writeUInt8(PROTOCOL_VERSION, 4);
  buf.writeUInt8(type, 5);
  let flags = 0;
  if (input.keyframe) flags |= FrameFlags.KEYFRAME;
  if (input.lowLatency) flags |= FrameFlags.LOW_LATENCY;
  if (input.compressed) flags |= FrameFlags.COMPRESSED;
  if (input.encrypted) flags |= FrameFlags.ENCRYPTED;
  buf.writeUInt16BE(flags, 6);
  buf.writeUInt32BE(input.seq >>> 0, 8);
  buf.writeUInt32BE(input.timestampMs >>> 0, 12);
  buf.writeUInt32BE(roomIdHash(input.roomId), 16);
  buf.writeUInt32BE(width >>> 0, 20);
  buf.writeUInt32BE(height >>> 0, 24);
  buf.writeUInt32BE(payload.length, 28);
  Buffer.from(payload.buffer ?? payload, payload.byteOffset, payload.length).copy(buf, HEADER_SIZE);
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
  const roomId = view.getUint32(16, false);
  const width = view.getUint32(20, false);
  const height = view.getUint32(24, false);
  const payloadLen = view.getUint32(28, false);
  if (buf.length < HEADER_SIZE + payloadLen) return null;
  return { version, type, flags, seq, timestampMs, roomId, width, height, payloadLen, payloadOffset: HEADER_SIZE };
}

/** Decode a full media frame (header + payload) in one call.
 *  Returns null on bad magic/version/truncation. */
export function decodeMediaFrame(buf: Uint8Array): DecodedMediaFrame | null {
  const header = decodeHeader(buf);
  if (!header) return null;
  const payload = buf.subarray(header.payloadOffset, header.payloadOffset + header.payloadLen);
  return { ...header, payload };
}

/** Encode a raw RGBA video frame (v1 convenience wrapper over encodeMediaFrame). */
export function encodeVideoFrame(input: VideoFrameInput): Buffer {
  const { seq, timestampMs, width, height, rgba } = input;
  const expected = width * height * 4;
  if (rgba.length !== expected) {
    throw new Error(`rgba length ${rgba.length} != ${width}*${height}*4 = ${expected}`);
  }
  return encodeMediaFrame({
    type: FrameType.VIDEO_RGBA,
    payload: rgba,
    seq,
    timestampMs,
    roomId: input.roomId,
    width,
    height,
    keyframe: input.keyframe,
    lowLatency: input.lowLatency,
  });
}

// ---------------------------------------------------------------------------
// VIDEO_TILE_DIFF payload codec
// ---------------------------------------------------------------------------

/** Encode dirty-rect tiles into a VIDEO_TILE_DIFF payload:
 *  u16 tileCount, then [x:u16, y:u16, w:u16, h:u16, codec:u8, dataLen:u32, data]*n */
export function encodeTileDiffPayload(input: TileDiffPayload): Buffer {
  const { tiles } = input;
  if (tiles.length > 0xffff) throw new Error(`tile count ${tiles.length} exceeds u16 max`);
  let len = 2;
  for (const t of tiles) {
    validateTile(t);
    len += 13 + t.data.length;
  }
  const buf = Buffer.allocUnsafe(len);
  let off = 0;
  buf.writeUInt16BE(tiles.length, off);
  off += 2;
  for (const t of tiles) {
    buf.writeUInt16BE(t.x, off);
    buf.writeUInt16BE(t.y, off + 2);
    buf.writeUInt16BE(t.w, off + 4);
    buf.writeUInt16BE(t.h, off + 6);
    buf.writeUInt8(t.codec, off + 8);
    buf.writeUInt32BE(t.data.length, off + 9);
    off += 13;
    Buffer.from(t.data.buffer ?? t.data, t.data.byteOffset, t.data.length).copy(buf, off);
    off += t.data.length;
  }
  return buf;
}

/** Decode a VIDEO_TILE_DIFF payload; null when malformed or truncated. */
export function decodeTileDiffPayload(buf: Uint8Array): TileDiffPayload | null {
  if (buf.length < 2) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tileCount = view.getUint16(0, false);
  let off = 2;
  const tiles: Tile[] = [];
  for (let i = 0; i < tileCount; i++) {
    if (buf.length < off + 13) return null;
    const x = view.getUint16(off, false);
    const y = view.getUint16(off + 2, false);
    const w = view.getUint16(off + 4, false);
    const h = view.getUint16(off + 6, false);
    const codec = view.getUint8(off + 8);
    const dataLen = view.getUint32(off + 9, false);
    if (codec !== TileCodec.RAW && codec !== TileCodec.DEFLATE) return null;
    off += 13;
    if (buf.length < off + dataLen) return null;
    tiles.push({ x, y, w, h, codec, data: buf.subarray(off, off + dataLen) });
    off += dataLen;
  }
  return { tiles };
}

/**
 * High-level 64x64 dirty-rect tile diff encoder (with per-tile raw/deflate selection).
 * Compares `cur` against `prev` (RGBA8888, width*height*4) using fast Uint32Array word
 * comparison and returns a wire-ready VIDEO_TILE_DIFF payload buffer.
 */
export function encodeTileDiff(
  prev: Uint8Array | null,
  cur: Uint8Array,
  width: number,
  height: number,
  opts?: { deflate?: boolean; forceKeyframe?: boolean; tileSize?: number },
): Buffer {
  const expected = width * height * 4;
  if (cur.length !== expected) {
    throw new Error(`cur length ${cur.length} != ${width}*${height}*4 = ${expected}`);
  }
  const useDeflate = opts?.deflate ?? true;
  const tileSize = opts?.tileSize ?? TILE_TILE_SIZE;
  const isFull = Boolean(opts?.forceKeyframe) || !prev || prev.length !== expected;

  if (isFull) {
    const data = useDeflate ? deflateRawSync(cur, { level: 1 }) : cur;
    const useZ = useDeflate && data.length < cur.length;
    return encodeTileDiffPayload({
      tiles: [{ x: 0, y: 0, w: width, h: height, codec: useZ ? TileCodec.DEFLATE : TileCodec.RAW, data: useZ ? data : cur }],
    });
  }

  const curBuf = Buffer.from(cur.buffer, cur.byteOffset, cur.byteLength);
  const prevBuf = Buffer.from(prev.buffer, prev.byteOffset, prev.byteLength);

  // Fast-path: native C++ SIMD memcmp for completely identical frames (~0.3ms at 1080p).
  if (curBuf.equals(prevBuf)) {
    return encodeTileDiffPayload({ tiles: [] });
  }

  const tilesX = Math.ceil(width / tileSize);
  const tilesY = Math.ceil(height / tileSize);
  const stride = width * 4;
  const tiles: Tile[] = [];
  let dirtyPixels = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty * tileSize;
    const y1 = Math.min(height, y0 + tileSize);
    const th = y1 - y0;

    // Skip entire clean horizontal band using native C++ memcmp.
    const bandStart = y0 * stride;
    const bandEnd = y1 * stride;
    if (curBuf.compare(prevBuf, bandStart, bandEnd, bandStart, bandEnd) === 0) {
      continue;
    }

    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = tx * tileSize;
      const x1 = Math.min(width, x0 + tileSize);
      const tw = x1 - x0;
      const rowBytes = tw * 4;

      let dirty = false;
      for (let y = y0; y < y1; y++) {
        const off = y * stride + x0 * 4;
        if (curBuf.compare(prevBuf, off, off + rowBytes, off, off + rowBytes) !== 0) {
          dirty = true;
          break;
        }
      }
      if (!dirty) continue;
      dirtyPixels += tw * th;

      const region = new Uint8Array(tw * th * 4);
      for (let y = y0; y < y1; y++) {
        const srcOff = y * stride + x0 * 4;
        region.set(cur.subarray(srcOff, srcOff + rowBytes), (y - y0) * rowBytes);
      }
      if (useDeflate) {
        const z = deflateRawSync(region, { level: 1 });
        if (z.length < region.length) {
          tiles.push({ x: x0, y: y0, w: tw, h: th, codec: TileCodec.DEFLATE, data: z });
        } else {
          tiles.push({ x: x0, y: y0, w: tw, h: th, codec: TileCodec.RAW, data: region });
        }
      } else {
        tiles.push({ x: x0, y: y0, w: tw, h: th, codec: TileCodec.RAW, data: region });
      }
    }
  }

  // If >70% of the frame changed, a single full-frame tile avoids per-tile header overhead.
  if (dirtyPixels > width * height * 0.7) {
    const z = useDeflate ? deflateRawSync(cur, { level: 1 }) : null;
    if (z && z.length < cur.length) {
      return encodeTileDiffPayload({ tiles: [{ x: 0, y: 0, w: width, h: height, codec: TileCodec.DEFLATE, data: z }] });
    }
    return encodeTileDiffPayload({ tiles: [{ x: 0, y: 0, w: width, h: height, codec: TileCodec.RAW, data: cur }] });
  }

  return encodeTileDiffPayload({ tiles });
}

/**
 * High-level dirty-rect tile diff decoder: patches `surface` in place (or allocates one)
 * from a VIDEO_TILE_DIFF payload and returns the updated RGBA8888 surface.
 */
export function decodeTileDiff(
  payload: Uint8Array,
  surface: Uint8Array | null,
  width: number,
  height: number,
): Uint8Array | null {
  const parsed = decodeTileDiffPayload(payload);
  if (!parsed) return null;
  const expected = width * height * 4;
  const out = surface && surface.length === expected ? surface : new Uint8Array(expected);

  for (const t of parsed.tiles) {
    const raw = t.codec === TileCodec.DEFLATE ? new Uint8Array(inflateRawSync(t.data)) : t.data;
    if (raw.length !== t.w * t.h * 4) return null;
    if (t.x === 0 && t.y === 0 && t.w === width && t.h === height) {
      out.set(raw);
      continue;
    }
    const rowBytes = t.w * 4;
    for (let row = 0; row < t.h; row++) {
      const dstY = t.y + row;
      if (dstY >= height) break;
      const copyW = Math.min(t.w, width - t.x);
      if (copyW <= 0) continue;
      const srcOff = row * rowBytes;
      const dstOff = (dstY * width + t.x) * 4;
      out.set(raw.subarray(srcOff, srcOff + copyW * 4), dstOff);
    }
  }
  return out;
}

function validateTile(t: Tile): void {
  const u16 = (v: number): boolean => Number.isInteger(v) && v >= 0 && v <= 0xffff;
  if (!u16(t.x) || !u16(t.y) || !u16(t.w) || !u16(t.h)) {
    throw new Error(`tile out of u16 range: x=${t.x} y=${t.y} w=${t.w} h=${t.h}`);
  }
  if (t.codec !== TileCodec.RAW && t.codec !== TileCodec.DEFLATE) {
    throw new Error(`unknown tile codec: ${t.codec}`);
  }
  if (t.codec === TileCodec.RAW && t.data.length !== t.w * t.h * 4) {
    throw new Error(`raw tile data length ${t.data.length} != ${t.w}*${t.h}*4`);
  }
}

// ---------------------------------------------------------------------------
// FILE_CHUNK payload codec
// ---------------------------------------------------------------------------

/** Encode FILE_CHUNK payload: [u32 offHi][u32 offLo][u16 flags][sha256?][data].
 *  YRM1 header carries width = transferIdHash, height = chunkSizeMax. */
export function encodeFileChunkPayload(input: FileChunkPayload): Buffer {
  const { offset, flags, sha256, data } = input;
  const hasSha = (flags & FILE_CHUNK_FLAG_SHA256) !== 0;
  if (hasSha && (!sha256 || sha256.length !== 32)) {
    throw new Error("FILE_CHUNK_FLAG_SHA256 set but sha256 (32 bytes) missing");
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > 0xffffffffffff) {
    throw new Error(`offset ${offset} out of u48 range`);
  }
  const shaLen = hasSha ? 32 : 0;
  const buf = Buffer.allocUnsafe(FILE_CHUNK_HEADER_LEN + shaLen + data.length);
  buf.writeUInt32BE(Math.floor(offset / 0x100000000) >>> 0, 0); // offHi
  buf.writeUInt32BE(offset >>> 0, 4); // offLo
  buf.writeUInt16BE(flags & 0xffff, 8);
  if (hasSha) Buffer.from(sha256!).copy(buf, FILE_CHUNK_HEADER_LEN);
  Buffer.from(data.buffer ?? data, data.byteOffset, data.length).copy(buf, FILE_CHUNK_HEADER_LEN + shaLen);
  return buf;
}

/** Decode FILE_CHUNK payload; null when truncated. */
export function decodeFileChunkPayload(buf: Uint8Array): FileChunkPayload | null {
  if (buf.length < FILE_CHUNK_HEADER_LEN) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const offHi = view.getUint32(0, false);
  const offLo = view.getUint32(4, false);
  const flags = view.getUint16(8, false);
  const hasSha = (flags & FILE_CHUNK_FLAG_SHA256) !== 0;
  let off = FILE_CHUNK_HEADER_LEN;
  let sha256: Uint8Array | undefined;
  if (hasSha) {
    if (buf.length < off + 32) return null;
    sha256 = buf.subarray(off, off + 32);
    off += 32;
  }
  const offset = offHi * 0x100000000 + offLo;
  return { offset, flags, sha256, data: buf.subarray(off) };
}

/** Extract transferIdHash (header.width) + chunkSizeMax (header.height) from a
 *  decoded FILE_CHUNK frame header, and parse its payload. */
export function decodeFileChunkFrame(frame: DecodedMediaFrame): {
  transferIdHash: number;
  chunkSizeMax: number;
  chunk: FileChunkPayload;
} | null {
  if (frame.type !== FrameType.FILE_CHUNK) return null;
  const chunk = decodeFileChunkPayload(frame.payload);
  if (!chunk) return null;
  return { transferIdHash: frame.width, chunkSizeMax: frame.height, chunk };
}

// ---------------------------------------------------------------------------
// E2EE_WRAPPED payload codec
// ---------------------------------------------------------------------------

/** Encode an E2EE_WRAPPED payload: [u8 ver=1][u16 ivLen][iv][u16 tagLen][tag][ct]. */
export function encodeE2eeWrappedPayload(input: E2eeWrappedPayload): Buffer {
  const { iv, tag, ciphertext } = input;
  if (iv.length > 0xffff) throw new Error("iv too long");
  const buf = Buffer.allocUnsafe(1 + 2 + iv.length + 2 + tag.length + ciphertext.length);
  let off = 0;
  buf.writeUInt8(E2EE_WIRE_VERSION, off);
  off += 1;
  buf.writeUInt16BE(iv.length, off);
  off += 2;
  Buffer.from(iv).copy(buf, off);
  off += iv.length;
  buf.writeUInt16BE(tag.length, off);
  off += 2;
  Buffer.from(tag).copy(buf, off);
  off += tag.length;
  Buffer.from(ciphertext).copy(buf, off);
  return buf;
}

/** Decode an E2EE_WRAPPED payload; null when malformed or truncated. */
export function decodeE2eeWrappedPayload(buf: Uint8Array): E2eeWrappedPayload | null {
  if (buf.length < 4) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint8(0) !== E2EE_WIRE_VERSION) return null;
  let off = 1;
  const ivLen = view.getUint16(off, false);
  off += 2;
  if (buf.length < off + ivLen + 2) return null;
  const iv = buf.subarray(off, off + ivLen);
  off += ivLen;
  const tagLen = view.getUint16(off, false);
  off += 2;
  if (buf.length < off + tagLen) return null;
  const tag = buf.subarray(off, off + tagLen);
  off += tagLen;
  const ciphertext = buf.subarray(off);
  return { iv, tag, ciphertext };
}

/** Stable 32-bit FNV-1a hash of a transfer id (same algorithm as roomIdHash). */
export function transferIdHash(transferId: string): number {
  return roomIdHash(transferId);
}

/** Stable 32-bit hash of a room id string (FNV-1a). */
export function roomIdHash(roomId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < roomId.length; i++) {
    h ^= roomId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Stable 32-bit FNV-1a hash of a tunnel id (same algorithm as roomIdHash). */
export function tunnelIdHash(tunnelId: string): number {
  return roomIdHash(tunnelId);
}

// ---------------------------------------------------------------------------
// TUNNEL_DATA payload codec (uuyc-mux equivalent)
// ---------------------------------------------------------------------------

/** Encode a TUNNEL_DATA payload: [u32 seq][u8 flags][data].
 *  Pair with encodeMediaFrame(type = FrameType.TUNNEL_DATA,
 *  width = tunnelIdHash(tunnelId), height = 0). */
export function encodeTunnelChunkPayload(input: TunnelChunkPayload): Buffer {
  const { seq, flags, data } = input;
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) {
    throw new Error(`tunnel chunk seq ${seq} out of u32 range`);
  }
  const flagsU8 = flags & 0xff;
  const buf = Buffer.allocUnsafe(5 + data.length);
  buf.writeUInt32BE(seq, 0);
  buf.writeUInt8(flagsU8, 4);
  Buffer.from(data.buffer ?? data, data.byteOffset, data.length).copy(buf, 5);
  return buf;
}

/** Decode a TUNNEL_DATA payload; null when truncated (< 5 bytes). */
export function decodeTunnelChunkPayload(buf: Uint8Array): TunnelChunkPayload | null {
  if (buf.length < 5) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const seq = view.getUint32(0, false);
  const flags = view.getUint8(4);
  return { seq, flags, data: buf.subarray(5) };
}

/** Extract tunnelIdHash (frame.width) from a decoded TUNNEL_DATA frame
 *  header and parse its payload. Returns null when the frame is not
 *  TUNNEL_DATA or its payload is malformed/truncated. */
export function decodeTunnelFrame(frame: DecodedMediaFrame): {
  tunnelIdHash: number;
  chunk: TunnelChunkPayload;
} | null {
  if (frame.type !== FrameType.TUNNEL_DATA) return null;
  const chunk = decodeTunnelChunkPayload(frame.payload);
  if (!chunk) return null;
  return { tunnelIdHash: frame.width, chunk };
}

// ---------------------------------------------------------------------------
// AUDIO_OPUS frame codec
// ---------------------------------------------------------------------------

/** Encode one Opus audio packet: header width = channels (u32@20),
 *  height = sampleRateHz (u32@24), payload = one Opus packet. */
export function encodeAudioOpusFrame(input: AudioOpusFrameInput): Buffer {
  return encodeMediaFrame({
    type: FrameType.AUDIO_OPUS,
    payload: input.opusPacket,
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    width: input.channels,
    height: input.sampleRateHz,
  });
}

/** Decode one Opus audio packet; null when the frame is not AUDIO_OPUS. */
export function decodeAudioOpusFrame(frame: DecodedMediaFrame): {
  channels: number;
  sampleRateHz: number;
  opusPacket: Uint8Array;
} | null {
  if (frame.type !== FrameType.AUDIO_OPUS) return null;
  return {
    channels: frame.width,
    sampleRateHz: frame.height,
    opusPacket: frame.payload,
  };
}

// ---------------------------------------------------------------------------
// H264 frame codec
// ---------------------------------------------------------------------------

/** Encode one H264 access unit (Annex-B or AVCC): header w/h = video dims,
 *  payload = one NAL unit / access unit. */
export function encodeH264Frame(input: H264FrameInput): Buffer {
  return encodeMediaFrame({
    type: FrameType.VIDEO_H264,
    payload: input.nalUnit,
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    width: input.width,
    height: input.height,
    keyframe: input.keyframe,
    lowLatency: input.lowLatency,
  });
}
