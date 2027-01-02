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
 * |        |      |            | bit2 compressed, bit3 encrypted, bit4 droppable|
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
 *  - VIDEO_H265 (9):   one H.265 NAL unit / access unit; w/h = dims.
 *  - VIDEO_AV1 (10):   one AV1 temporal unit (OBU sequence); w/h = dims.
 *  - CURSOR_SHAPE (11): header w/h = cursor dims;
 *                      payload = [u32 shapeId][u16 hotX][u16 hotY]
 *                                [u8 format][u8 systemCursorId][data].
 *                      format 0=rgba (w*h*4 bytes), 1=deflate-rgba
 *                      (deflate-raw of the RGBA rect), 2=hidden (no data),
 *                      3=system (no data, systemCursorId selects the OS cursor).
 *  - MEDIA_FEEDBACK (12): header width = subType, height = extra;
 *                      subType 1=NACK payload=[u16 count][u32 seq]*count,
 *                      2=PLI / 3=FIR payload empty,
 *                      4=FEC_REPAIR payload=[u32 baseSeq][u16 groupSize]
 *                                [u16 repairIdx][parityBytes].
 *  - AUDIO_MIC_OPUS (13): controller->agent microphone audio;
 *                      header width = channels, height = sampleRateHz;
 *                      payload = one Opus packet.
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
  VIDEO_H265: 9,
  VIDEO_AV1: 10,
  CURSOR_SHAPE: 11,
  MEDIA_FEEDBACK: 12,
  AUDIO_MIC_OPUS: 13,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export const FrameFlags = {
  KEYFRAME: 1 << 0,
  LOW_LATENCY: 1 << 1,
  COMPRESSED: 1 << 2,
  ENCRYPTED: 1 << 3,
  DROPPABLE: 1 << 4,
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
  droppable?: boolean;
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
  if (input.droppable) flags |= FrameFlags.DROPPABLE;
  buf.writeUInt16BE(flags, 6);
  buf.writeUInt32BE(input.seq >>> 0, 8);
  buf.writeUInt32BE(input.timestampMs >>> 0, 12);
  buf.writeUInt32BE(roomIdHash(input.roomId), 16);
  buf.writeUInt32BE(width >>> 0, 20);
  buf.writeUInt32BE(height >>> 0, 24);
  buf.writeUInt32BE(payload.length, 28);
  if (Buffer.isBuffer(payload)) payload.copy(buf, HEADER_SIZE);
  else Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(buf, HEADER_SIZE);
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
    if (Buffer.isBuffer(t.data)) {
      t.data.copy(buf, off);
    } else {
      Buffer.from(t.data.buffer, t.data.byteOffset, t.data.byteLength).copy(buf, off);
    }
    off += t.data.length;
  }
  return buf;
}

/** Decode a VIDEO_TILE_DIFF payload; null when malformed or truncated. */
export function decodeTileDiffPayload(buf: Uint8Array): TileDiffPayload | null {
  if (buf.length < 2) return null;
  const tileCount = (buf[0]! << 8) | buf[1]!;
  let off = 2;
  const tiles: Tile[] = [];
  for (let i = 0; i < tileCount; i++) {
    if (buf.length < off + 13) return null;
    const x = (buf[off]! << 8) | buf[off + 1]!;
    const y = (buf[off + 2]! << 8) | buf[off + 3]!;
    const w = (buf[off + 4]! << 8) | buf[off + 5]!;
    const h = (buf[off + 6]! << 8) | buf[off + 7]!;
    const codec = buf[off + 8]!;
    const dataLen = ((buf[off + 9]! << 24) | (buf[off + 10]! << 16) | (buf[off + 11]! << 8) | buf[off + 12]!) >>> 0;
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

  const curBuf = Buffer.isBuffer(cur) ? cur : Buffer.from(cur.buffer, cur.byteOffset, cur.byteLength);
  const prevBuf = Buffer.isBuffer(prev) ? prev : Buffer.from(prev!.buffer, prev!.byteOffset, prev!.byteLength);

  // Fast-path: native memcmp for completely identical frames (~0.3ms at 1080p).
  if (curBuf.equals(prevBuf)) {
    return encodeTileDiffPayload({ tiles: [] });
  }

  const tilesX = Math.ceil(width / tileSize);
  const tilesY = Math.ceil(height / tileSize);
  const stride = width * 4;

  // Pass 1 — collect dirty rects only (flat number lists, ZERO per-tile
  // buffer allocations). Band-level memcmp skips clean horizontal bands.
  // Inside a dirty band, tiles are scanned segment-by-segment in frame
  // order (cache-friendly): a Uint32 word-OR scan when both frames are
  // 4-byte aligned, else native per-row memcmp. Both flag exactly the
  // tiles whose pixels differ, so the emitted rects are identical either way.
  const useU32 = cur.byteOffset % 4 === 0 && prev!.byteOffset % 4 === 0;
  const cur32 = useU32 ? new Uint32Array(cur.buffer, cur.byteOffset, cur.byteLength / 4) : null;
  const prev32 = useU32 ? new Uint32Array(prev!.buffer, prev!.byteOffset, prev!.byteLength / 4) : null;
  const bandDirty = new Uint8Array(Math.max(0, tilesX));
  const rx: number[] = [];
  const ry: number[] = [];
  const rw: number[] = [];
  const rh: number[] = [];
  let dirtyPixels = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty * tileSize;
    const y1 = Math.min(height, y0 + tileSize);
    const th = y1 - y0;

    const bandStart = y0 * stride;
    const bandEnd = y1 * stride;
    if (curBuf.compare(prevBuf, bandStart, bandEnd, bandStart, bandEnd) === 0) {
      continue;
    }

    if (cur32 && prev32) {
      bandDirty.fill(0);
      let remaining = tilesX;
      for (let y = y0; y < y1; y++) {
        const rowBase = y * width;
        for (let tx = 0; tx < tilesX; tx++) {
          if (bandDirty[tx]) continue;
          const x0 = tx * tileSize;
          const tw = Math.min(tileSize, width - x0);
          let i = rowBase + x0;
          const end = i + tw;
          let acc = 0;
          while (i + 8 <= end) {
            acc |= cur32[i] ^ prev32[i];
            acc |= cur32[i + 1] ^ prev32[i + 1];
            acc |= cur32[i + 2] ^ prev32[i + 2];
            acc |= cur32[i + 3] ^ prev32[i + 3];
            acc |= cur32[i + 4] ^ prev32[i + 4];
            acc |= cur32[i + 5] ^ prev32[i + 5];
            acc |= cur32[i + 6] ^ prev32[i + 6];
            acc |= cur32[i + 7] ^ prev32[i + 7];
            i += 8;
          }
          while (i < end) {
            acc |= cur32[i] ^ prev32[i];
            i++;
          }
          if (acc !== 0) {
            bandDirty[tx] = 1;
            remaining--;
          }
        }
        if (remaining === 0) break;
      }
      for (let tx = 0; tx < tilesX; tx++) {
        if (!bandDirty[tx]) continue;
        const x0 = tx * tileSize;
        const tw = Math.min(width, x0 + tileSize) - x0;
        dirtyPixels += tw * th;
        rx.push(x0);
        ry.push(y0);
        rw.push(tw);
        rh.push(th);
      }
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
      rx.push(x0);
      ry.push(y0);
      rw.push(tw);
      rh.push(th);
    }
  }

  const tileCount = rx.length;
  if (tileCount === 0) {
    return encodeTileDiffPayload({ tiles: [] });
  }

  // If >70% of the frame changed, a single full-frame tile avoids per-tile header overhead.
  if (dirtyPixels > width * height * 0.7) {
    const z = useDeflate ? deflateRawSync(cur, { level: 1 }) : null;
    if (z && z.length < cur.length) {
      return encodeTileDiffPayload({ tiles: [{ x: 0, y: 0, w: width, h: height, codec: TileCodec.DEFLATE, data: z }] });
    }
    return encodeTileDiffPayload({ tiles: [{ x: 0, y: 0, w: width, h: height, codec: TileCodec.RAW, data: cur }] });
  }

  // Pass 2 (deflate only) — decide raw-vs-deflate per tile reusing ONE
  // scratch region buffer instead of allocating a fresh region per tile.
  // Raw tiles keep codec=RAW and are copied straight from `cur` in pass 3,
  // so no intermediate tile bytes are ever materialized for them.
  let codecs: Uint8Array | null = null;
  let compressed: (Buffer | null)[] | null = null;
  let total = 2;
  if (useDeflate) {
    codecs = new Uint8Array(tileCount);
    compressed = new Array<Buffer | null>(tileCount).fill(null);
    const maxTileBytes = Math.min(tileSize, width) * Math.min(tileSize, height) * 4;
    const scratch = Buffer.allocUnsafe(maxTileBytes);
    for (let i = 0; i < tileCount; i++) {
      const x0 = rx[i]!;
      const y0 = ry[i]!;
      const tw = rw[i]!;
      const th = rh[i]!;
      const rowBytes = tw * 4;
      const rawLen = rowBytes * th;
      if (tw === width) {
        curBuf.copy(scratch, 0, y0 * stride, (y0 + th) * stride);
      } else {
        for (let y = y0; y < y0 + th; y++) {
          const srcOff = y * stride + x0 * 4;
          curBuf.copy(scratch, (y - y0) * rowBytes, srcOff, srcOff + rowBytes);
        }
      }
      const z = deflateRawSync(scratch.subarray(0, rawLen), { level: 1 });
      if (z.length < rawLen) {
        codecs[i] = TileCodec.DEFLATE;
        compressed[i] = z;
        total += 13 + z.length;
      } else {
        total += 13 + rawLen;
      }
    }
  } else {
    for (let i = 0; i < tileCount; i++) {
      total += 13 + rw[i]! * rh[i]! * 4;
    }
  }

  // Pass 3 — ONE output allocation (headerSize 2 + sum(13 + dataLen));
  // tile rows are copied directly from `cur` (one copy when the tile spans
  // the full frame width), never via an intermediate per-tile region.
  const buf = Buffer.allocUnsafe(total);
  buf.writeUInt16BE(tileCount, 0);
  let off = 2;
  for (let i = 0; i < tileCount; i++) {
    const x0 = rx[i]!;
    const y0 = ry[i]!;
    const tw = rw[i]!;
    const th = rh[i]!;
    const rowBytes = tw * 4;
    const rawLen = rowBytes * th;
    const z = compressed ? compressed[i]! : null;
    const dataLen = z ? z.length : rawLen;
    buf.writeUInt16BE(x0, off);
    buf.writeUInt16BE(y0, off + 2);
    buf.writeUInt16BE(tw, off + 4);
    buf.writeUInt16BE(th, off + 6);
    buf.writeUInt8(codecs ? codecs[i]! : TileCodec.RAW, off + 8);
    buf.writeUInt32BE(dataLen, off + 9);
    off += 13;
    if (z) {
      z.copy(buf, off);
      off += dataLen;
    } else if (tw === width) {
      curBuf.copy(buf, off, y0 * stride, (y0 + th) * stride);
      off += rawLen;
    } else {
      for (let y = y0; y < y0 + th; y++) {
        const srcOff = y * stride + x0 * 4;
        curBuf.copy(buf, off, srcOff, srcOff + rowBytes);
        off += rowBytes;
      }
    }
  }
  return buf;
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
  const outBuf = Buffer.isBuffer(out) ? out : Buffer.from(out.buffer, out.byteOffset, out.byteLength);
  const stride = width * 4;

  for (const t of parsed.tiles) {
    const rawLen = t.w * t.h * 4;
    let srcBuf: Buffer;
    if (t.codec === TileCodec.DEFLATE) {
      // inflateRawSync already returns a Buffer — use it directly instead
      // of wrapping it in `new Uint8Array(...)`, which would copy it again.
      let inflated: Buffer;
      try {
        inflated = inflateRawSync(t.data);
      } catch {
        return null;
      }
      if (inflated.length !== rawLen) return null;
      srcBuf = inflated;
    } else {
      if (t.data.length !== rawLen) return null;
      srcBuf = Buffer.isBuffer(t.data) ? t.data : Buffer.from(t.data.buffer, t.data.byteOffset, t.data.byteLength);
    }

    const copyW = Math.min(t.w, width - t.x);
    if (copyW <= 0) continue;
    const rows = Math.min(t.h, height - t.y);
    if (rows <= 0) continue;
    const rowBytes = t.w * 4;
    const copyBytes = copyW * 4;

    // Full-width tile rows are contiguous in both source and surface:
    // patch them with ONE copy (also covers the exact full-frame tile).
    if (t.x === 0 && t.w === width) {
      srcBuf.copy(outBuf, t.y * stride, 0, rows * rowBytes);
      continue;
    }
    for (let row = 0; row < rows; row++) {
      const srcOff = row * rowBytes;
      const dstOff = (t.y + row) * stride + t.x * 4;
      srcBuf.copy(outBuf, dstOff, srcOff, srcOff + copyBytes);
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

export const MAX_FILE_CHUNK_OFFSET = 0xffffffffffff;

/** Decode FILE_CHUNK payload; null when truncated or offset exceeds u48 safe range. */
export function decodeFileChunkPayload(buf: Uint8Array): FileChunkPayload | null {
  if (buf.length < FILE_CHUNK_HEADER_LEN) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const offHi = view.getUint32(0, false);
  const offLo = view.getUint32(4, false);
  const offset = offHi * 0x100000000 + offLo;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_FILE_CHUNK_OFFSET) {
    return null;
  }
  const flags = view.getUint16(8, false);
  const hasSha = (flags & FILE_CHUNK_FLAG_SHA256) !== 0;
  let off = FILE_CHUNK_HEADER_LEN;
  let sha256: Uint8Array | undefined;
  if (hasSha) {
    if (buf.length < off + 32) return null;
    sha256 = buf.subarray(off, off + 32);
    off += 32;
  }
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
  if (tag.length > 0xffff) throw new Error("tag too long");
  const buf = Buffer.allocUnsafe(1 + 2 + iv.length + 2 + tag.length + ciphertext.length);
  let off = 0;
  buf.writeUInt8(E2EE_WIRE_VERSION, off);
  off += 1;
  buf.writeUInt16BE(iv.length, off);
  off += 2;
  buf.set(iv, off);
  off += iv.length;
  buf.writeUInt16BE(tag.length, off);
  off += 2;
  buf.set(tag, off);
  off += tag.length;
  buf.set(ciphertext, off);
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

// ---------------------------------------------------------------------------
// YRP v8 media frame codecs (VIDEO_H265 / VIDEO_AV1 / CURSOR_SHAPE /
// MEDIA_FEEDBACK / AUDIO_MIC_OPUS) — additive over the frozen v1 header.
// ---------------------------------------------------------------------------

/** CURSOR_SHAPE payload format byte (payload offset 8). */
export const CursorFormat = {
  RGBA: 0,
  DEFLATE_RGBA: 1,
  HIDDEN: 2,
  SYSTEM: 3,
} as const;

export type CursorFormatValue = (typeof CursorFormat)[keyof typeof CursorFormat];

/** MEDIA_FEEDBACK sub-types (header width = kind, height = extra). */
export const MediaFeedbackKind = {
  NACK: 1,
  PLI: 2,
  FIR: 3,
  FEC_REPAIR: 4,
} as const;

export type MediaFeedbackKindValue = (typeof MediaFeedbackKind)[keyof typeof MediaFeedbackKind];

/** Input for encodeH265Frame — header w/h = video dims, payload = one NAL unit / access unit. */
export interface H265FrameInput {
  seq: number;
  timestampMs: number;
  roomId: string;
  width: number;
  height: number;
  nalUnit: Uint8Array;
  keyframe?: boolean;
  lowLatency?: boolean;
}

/** Input for encodeAv1Frame — header w/h = video dims, payload = one AV1 temporal unit (OBU sequence). */
export interface Av1FrameInput {
  seq: number;
  timestampMs: number;
  roomId: string;
  width: number;
  height: number;
  /** AV1 temporal unit bytes (one or more OBUs). */
  obu: Uint8Array;
  keyframe?: boolean;
  lowLatency?: boolean;
}

/** Input for encodeCursorShapeFrame — header w/h = cursor dims (= cursorW/cursorH). */
export interface CursorShapeFrameInput {
  seq: number;
  timestampMs: number;
  roomId: string;
  cursorW: number;
  cursorH: number;
  shapeId: number;
  hotX: number;
  hotY: number;
  /** CursorFormat value (0=rgba, 1=deflate-rgba, 2=hidden, 3=system). */
  format: number;
  /** OS system cursor id (format === CursorFormat.SYSTEM); u8 on wire. */
  systemCursorId?: number;
  /** RGBA8888 bytes (RGBA) or deflate-raw bytes (DEFLATE_RGBA); must be empty for HIDDEN/SYSTEM. */
  pixels?: Uint8Array;
}

export interface DecodedCursorShape {
  width: number;
  height: number;
  shapeId: number;
  hotX: number;
  hotY: number;
  format: number;
  systemCursorId: number;
  data: Uint8Array;
}

/** Input for encodeMediaFeedbackFrame — header width = kind, height = extra. */
export interface MediaFeedbackFrameInput {
  seq: number;
  timestampMs: number;
  roomId: string;
  /** MediaFeedbackKind value (1=NACK, 2=PLI, 3=FIR, 4=FEC_REPAIR). */
  kind: number;
  /** Header height (kind-specific extra, e.g. PLI/FIR picture id). Defaults to 0. */
  extra?: number;
  /** NACK: missing frame seqs to retransmit (1..1024 entries). */
  seqs?: number[];
  /** FEC_REPAIR: base seq of the protected group (u32). */
  baseSeq?: number;
  /** FEC_REPAIR: number of source frames in the group (u16, 1..65535). */
  groupSize?: number;
  /** FEC_REPAIR: index of this repair frame within the group (u16). */
  repairIdx?: number;
  /** FEC_REPAIR: parity bytes (non-empty). */
  parity?: Uint8Array;
}

export interface DecodedMediaFeedback {
  kind: number;
  extra: number;
  seqs?: number[];
  baseSeq?: number;
  groupSize?: number;
  repairIdx?: number;
  parity?: Uint8Array;
}

/** Input for encodeMicOpusFrame — header width = channels, height = sampleRateHz. */
export interface MicOpusFrameInput {
  seq: number;
  timestampMs: number;
  roomId: string;
  channels: number;
  sampleRateHz: number;
  opusPacket: Uint8Array;
}

const CURSOR_SHAPE_PREFIX_LEN = 4 + 2 + 2 + 1 + 1; // shapeId + hotX + hotY + format + systemCursorId
const MEDIA_FEEDBACK_NACK_MAX = 1024;
const OPUS_SAMPLE_RATES: ReadonlySet<number> = new Set([8000, 12000, 16000, 24000, 48000]);

// ---------------------------------------------------------------------------
// VIDEO_H265 / VIDEO_AV1 frame codecs
// ---------------------------------------------------------------------------

/** Encode one H265 NAL unit / access unit: header w/h = video dims. */
export function encodeH265Frame(input: H265FrameInput): Buffer {
  if (input.nalUnit.length === 0) throw new Error("H265 nalUnit must not be empty");
  return encodeMediaFrame({
    type: FrameType.VIDEO_H265,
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

/** Decode one H265 frame; null when the frame is not VIDEO_H265. */
export function decodeH265Frame(frame: DecodedMediaFrame): {
  width: number;
  height: number;
  nalUnit: Uint8Array;
} | null {
  if (frame.type !== FrameType.VIDEO_H265) return null;
  return { width: frame.width, height: frame.height, nalUnit: frame.payload };
}

/** Encode one AV1 temporal unit: header w/h = video dims. */
export function encodeAv1Frame(input: Av1FrameInput): Buffer {
  if (input.obu.length === 0) throw new Error("AV1 obu must not be empty");
  return encodeMediaFrame({
    type: FrameType.VIDEO_AV1,
    payload: input.obu,
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    width: input.width,
    height: input.height,
    keyframe: input.keyframe,
    lowLatency: input.lowLatency,
  });
}

/** Decode one AV1 frame; null when the frame is not VIDEO_AV1. */
export function decodeAv1Frame(frame: DecodedMediaFrame): {
  width: number;
  height: number;
  obu: Uint8Array;
} | null {
  if (frame.type !== FrameType.VIDEO_AV1) return null;
  return { width: frame.width, height: frame.height, obu: frame.payload };
}

// ---------------------------------------------------------------------------
// CURSOR_SHAPE frame codec
// ---------------------------------------------------------------------------

/** Encode a cursor shape update: header w/h = cursor dims, payload =
 *  [u32 shapeId][u16 hotX][u16 hotY][u8 format][u8 systemCursorId][data].
 *  Throws on format/dimension/pixel-length mismatches (RGBA expects exactly
 *  cursorW*cursorH*4 bytes; DEFLATE_RGBA must inflate to that size;
 *  HIDDEN/SYSTEM must carry no pixel bytes). */
export function encodeCursorShapeFrame(input: CursorShapeFrameInput): Buffer {
  const { cursorW, cursorH, shapeId, hotX, hotY, format } = input;
  const pixels = input.pixels ?? new Uint8Array(0);
  const systemCursorId = input.systemCursorId ?? 0;
  const isU32 = (v: number): boolean => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
  const isU16 = (v: number): boolean => Number.isInteger(v) && v >= 0 && v <= 0xffff;
  if (!isU32(shapeId)) throw new Error(`cursor shapeId ${shapeId} out of u32 range`);
  if (!isU16(hotX) || !isU16(hotY)) throw new Error(`cursor hotspot out of u16 range: hotX=${hotX} hotY=${hotY}`);
  if (!Number.isInteger(systemCursorId) || systemCursorId < 0 || systemCursorId > 0xff) {
    throw new Error(`cursor systemCursorId ${systemCursorId} out of u8 range`);
  }
  switch (format) {
    case CursorFormat.RGBA: {
      if (cursorW < 1 || cursorH < 1) throw new Error(`RGBA cursor dims must be >= 1: ${cursorW}x${cursorH}`);
      if (pixels.length !== cursorW * cursorH * 4) {
        throw new Error(`RGBA cursor pixels ${pixels.length} != ${cursorW}*${cursorH}*4 = ${cursorW * cursorH * 4}`);
      }
      break;
    }
    case CursorFormat.DEFLATE_RGBA: {
      if (cursorW < 1 || cursorH < 1) throw new Error(`DEFLATE_RGBA cursor dims must be >= 1: ${cursorW}x${cursorH}`);
      if (pixels.length === 0) throw new Error("DEFLATE_RGBA cursor pixels must not be empty");
      let rawLen = -1;
      try {
        rawLen = inflateRawSync(pixels).length;
      } catch {
        throw new Error("DEFLATE_RGBA cursor pixels are not a valid deflate-raw stream");
      }
      if (rawLen !== cursorW * cursorH * 4) {
        throw new Error(`DEFLATE_RGBA cursor inflates to ${rawLen} bytes != ${cursorW}*${cursorH}*4`);
      }
      break;
    }
    case CursorFormat.HIDDEN:
    case CursorFormat.SYSTEM: {
      if (pixels.length !== 0) {
        throw new Error(`cursor format ${format} must carry no pixel bytes, got ${pixels.length}`);
      }
      break;
    }
    default:
      throw new Error(`unknown cursor format: ${format}`);
  }
  const payload = Buffer.allocUnsafe(CURSOR_SHAPE_PREFIX_LEN + pixels.length);
  payload.writeUInt32BE(shapeId >>> 0, 0);
  payload.writeUInt16BE(hotX, 4);
  payload.writeUInt16BE(hotY, 6);
  payload.writeUInt8(format, 8);
  payload.writeUInt8(systemCursorId, 9);
  Buffer.from(pixels.buffer ?? pixels, pixels.byteOffset, pixels.length).copy(payload, CURSOR_SHAPE_PREFIX_LEN);
  return encodeMediaFrame({
    type: FrameType.CURSOR_SHAPE,
    payload,
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    width: cursorW,
    height: cursorH,
  });
}

/** Decode a CURSOR_SHAPE frame; null when the frame is not CURSOR_SHAPE or
 *  its payload is truncated/malformed (bad format byte, RGBA length mismatch,
 *  invalid deflate stream, or trailing bytes on HIDDEN/SYSTEM). */
export function decodeCursorShapeFrame(frame: DecodedMediaFrame): DecodedCursorShape | null {
  if (frame.type !== FrameType.CURSOR_SHAPE) return null;
  const p = frame.payload;
  if (p.length < CURSOR_SHAPE_PREFIX_LEN) return null;
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const shapeId = view.getUint32(0, false);
  const hotX = view.getUint16(4, false);
  const hotY = view.getUint16(6, false);
  const format = view.getUint8(8);
  const systemCursorId = view.getUint8(9);
  if (
    format !== CursorFormat.RGBA &&
    format !== CursorFormat.DEFLATE_RGBA &&
    format !== CursorFormat.HIDDEN &&
    format !== CursorFormat.SYSTEM
  ) {
    return null;
  }
  const data = p.subarray(CURSOR_SHAPE_PREFIX_LEN);
  const w = frame.width;
  const h = frame.height;
  if (format === CursorFormat.RGBA) {
    if (w < 1 || h < 1 || data.length !== w * h * 4) return null;
  } else if (format === CursorFormat.DEFLATE_RGBA) {
    if (w < 1 || h < 1 || data.length === 0) return null;
    try {
      if (inflateRawSync(data).length !== w * h * 4) return null;
    } catch {
      return null;
    }
  } else if (data.length !== 0) {
    return null; // HIDDEN / SYSTEM carry no pixel bytes.
  }
  return { width: w, height: h, shapeId, hotX, hotY, format, systemCursorId, data };
}

// ---------------------------------------------------------------------------
// MEDIA_FEEDBACK frame codec (NACK / PLI / FIR / FEC_REPAIR)
// ---------------------------------------------------------------------------

/** Encode a media feedback frame: header width = kind, height = extra.
 *  NACK payload = [u16 count][u32 seq]*count (1..1024 seqs);
 *  PLI/FIR payload is empty; FEC_REPAIR payload =
 *  [u32 baseSeq][u16 groupSize][u16 repairIdx][parityBytes]. */
export function encodeMediaFeedbackFrame(input: MediaFeedbackFrameInput): Buffer {
  const { kind } = input;
  const extra = input.extra ?? 0;
  if (!Number.isInteger(extra) || extra < 0 || extra > 0xffffffff) {
    throw new Error(`media feedback extra ${extra} out of u32 range`);
  }
  let payload: Buffer;
  switch (kind) {
    case MediaFeedbackKind.NACK: {
      const seqs = input.seqs ?? [];
      if (seqs.length < 1 || seqs.length > MEDIA_FEEDBACK_NACK_MAX) {
        throw new Error(`NACK seq count ${seqs.length} out of range 1..${MEDIA_FEEDBACK_NACK_MAX}`);
      }
      payload = Buffer.allocUnsafe(2 + seqs.length * 4);
      payload.writeUInt16BE(seqs.length, 0);
      for (let i = 0; i < seqs.length; i++) {
        const s = seqs[i]!;
        if (!Number.isInteger(s) || s < 0 || s > 0xffffffff) {
          throw new Error(`NACK seq ${s} out of u32 range`);
        }
        payload.writeUInt32BE(s, 2 + i * 4);
      }
      break;
    }
    case MediaFeedbackKind.PLI:
    case MediaFeedbackKind.FIR:
      payload = Buffer.alloc(0);
      break;
    case MediaFeedbackKind.FEC_REPAIR: {
      const { baseSeq, groupSize, repairIdx, parity } = input;
      if (baseSeq === undefined || !Number.isInteger(baseSeq) || baseSeq < 0 || baseSeq > 0xffffffff) {
        throw new Error(`FEC_REPAIR baseSeq ${baseSeq} out of u32 range`);
      }
      if (groupSize === undefined || !Number.isInteger(groupSize) || groupSize < 1 || groupSize > 0xffff) {
        throw new Error(`FEC_REPAIR groupSize ${groupSize} out of range 1..65535`);
      }
      if (repairIdx === undefined || !Number.isInteger(repairIdx) || repairIdx < 0 || repairIdx > 0xffff) {
        throw new Error(`FEC_REPAIR repairIdx ${repairIdx} out of u16 range`);
      }
      if (!parity || parity.length === 0) throw new Error("FEC_REPAIR parity must not be empty");
      payload = Buffer.allocUnsafe(8 + parity.length);
      payload.writeUInt32BE(baseSeq, 0);
      payload.writeUInt16BE(groupSize, 4);
      payload.writeUInt16BE(repairIdx, 6);
      Buffer.from(parity.buffer ?? parity, parity.byteOffset, parity.length).copy(payload, 8);
      break;
    }
    default:
      throw new Error(`unknown media feedback kind: ${kind}`);
  }
  return encodeMediaFrame({
    type: FrameType.MEDIA_FEEDBACK,
    payload,
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    width: kind,
    height: extra,
  });
}

/** Decode a MEDIA_FEEDBACK frame; null when the frame is not MEDIA_FEEDBACK
 *  or its payload is truncated/malformed (unknown kind, NACK count/length
 *  mismatch, non-empty PLI/FIR payload, or short FEC_REPAIR payload). */
export function decodeMediaFeedbackFrame(frame: DecodedMediaFrame): DecodedMediaFeedback | null {
  if (frame.type !== FrameType.MEDIA_FEEDBACK) return null;
  const kind = frame.width;
  const extra = frame.height;
  const p = frame.payload;
  switch (kind) {
    case MediaFeedbackKind.NACK: {
      if (p.length < 2) return null;
      const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
      const count = view.getUint16(0, false);
      if (count < 1 || count > MEDIA_FEEDBACK_NACK_MAX) return null;
      if (p.length !== 2 + count * 4) return null;
      const seqs: number[] = [];
      for (let i = 0; i < count; i++) seqs.push(view.getUint32(2 + i * 4, false));
      return { kind, extra, seqs };
    }
    case MediaFeedbackKind.PLI:
    case MediaFeedbackKind.FIR:
      if (p.length !== 0) return null;
      return { kind, extra };
    case MediaFeedbackKind.FEC_REPAIR: {
      if (p.length < 9) return null;
      const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
      const baseSeq = view.getUint32(0, false);
      const groupSize = view.getUint16(4, false);
      const repairIdx = view.getUint16(6, false);
      if (groupSize < 1) return null;
      return { kind, extra, baseSeq, groupSize, repairIdx, parity: p.subarray(8) };
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// AUDIO_MIC_OPUS frame codec (controller -> agent microphone)
// ---------------------------------------------------------------------------

/** Encode one microphone Opus packet: header width = channels (u32@20),
 *  height = sampleRateHz (u32@24; must be an Opus rate), payload = packet. */
export function encodeMicOpusFrame(input: MicOpusFrameInput): Buffer {
  if (!Number.isInteger(input.channels) || input.channels < 1 || input.channels > 8) {
    throw new Error(`mic channels ${input.channels} out of range 1..8`);
  }
  if (!OPUS_SAMPLE_RATES.has(input.sampleRateHz)) {
    throw new Error(`mic sampleRateHz ${input.sampleRateHz} is not an Opus rate (8000/12000/16000/24000/48000)`);
  }
  if (input.opusPacket.length === 0) throw new Error("mic opusPacket must not be empty");
  return encodeMediaFrame({
    type: FrameType.AUDIO_MIC_OPUS,
    payload: input.opusPacket,
    seq: input.seq,
    timestampMs: input.timestampMs,
    roomId: input.roomId,
    width: input.channels,
    height: input.sampleRateHz,
  });
}

/** Decode one microphone Opus packet; null when the frame is not AUDIO_MIC_OPUS. */
export function decodeMicOpusFrame(frame: DecodedMediaFrame): {
  channels: number;
  sampleRateHz: number;
  opusPacket: Uint8Array;
} | null {
  if (frame.type !== FrameType.AUDIO_MIC_OPUS) return null;
  return {
    channels: frame.width,
    sampleRateHz: frame.height,
    opusPacket: frame.payload,
  };
}
