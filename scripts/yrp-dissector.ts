#!/usr/bin/env node
/**
 * YoYoRemote YRP (YRM1) binary packet dissector — Wireshark-grade inspector.
 *
 * Parses the 32-byte big-endian YRM1 header and dissects payloads of ALL 8
 * FrameTypes into a structured `DissectedFrame`, printable as a human summary
 * or as JSON:
 *
 *   node scripts/yrp-dissector.ts --hex <hexstring> [--json]
 *   node scripts/yrp-dissector.ts --file <path> [--json]
 *
 * Header layout (see packages/protocol/src/frame.ts):
 *   0  u32 magic 0x59524D31 "YRM1" | 4 u8 version | 5 u8 type | 6 u16 flags
 *   8  u32 seq    | 12 u32 timestampMs | 16 u32 roomIdHash | 20 u32 width
 *   24 u32 height | 28 u32 payloadLen  | 32 payload..
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Local re-declaration of the wire constants so the dissector stays usable
// standalone (values mirror packages/protocol/src/frame.ts byte-for-byte).
const FRAME_MAGIC = 0x59524d31; // "YRM1"
const HEADER_SIZE = 32;
const PROTOCOL_VERSION = 1;

const FRAME_TYPE_NAMES: Record<number, string> = {
  1: "VIDEO_RGBA",
  2: "VIDEO_TILE_DIFF",
  3: "VIDEO_JPEG",
  4: "VIDEO_H264",
  5: "AUDIO_OPUS",
  6: "FILE_CHUNK",
  7: "E2EE_WRAPPED",
  8: "TUNNEL_DATA",
};

const FRAME_FLAGS: Array<[number, string]> = [
  [1 << 0, "KEYFRAME"],
  [1 << 1, "LOW_LATENCY"],
  [1 << 2, "COMPRESSED"],
  [1 << 3, "ENCRYPTED"],
];

const FILE_CHUNK_FLAG_LAST = 1 << 0;
const FILE_CHUNK_FLAG_SHA256 = 1 << 1;
const E2EE_WIRE_VERSION = 1;

const TILE_CODEC_DEFLATE = 1;

const NAL_TYPE_NAMES: Record<number, string> = {
  1: "SLICE",
  5: "IDR",
  6: "SEI",
  7: "SPS",
  8: "PPS",
  9: "AUD",
};

export interface DissectedFrame {
  valid: boolean;
  error?: string;
  header?: {
    version: number;
    type: number;
    typeName: string;
    flags: number;
    flagNames: string[];
    seq: number;
    timestampMs: number;
    roomIdHashHex: string;
    width: number;
    height: number;
    payloadLen: number;
    totalBytes: number;
  };
  /** Type-specific decoded breakdown; only present on valid frames. */
  details?: Record<string, unknown>;
}

function hex8(n: number): string {
  return "0x" + (n >>> 0).toString(16).padStart(8, "0");
}

function decodeFlags(flags: number): string[] {
  const names: string[] = [];
  for (const [bit, name] of FRAME_FLAGS) {
    if (flags & bit) names.push(name);
  }
  return names;
}

/** Parse the 32-byte header only (magic, version, length sanity). */
function readHeader(buf: Uint8Array) {
  if (buf.length < HEADER_SIZE) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, false) !== FRAME_MAGIC) return null;
  const version = view.getUint8(4);
  if (version !== PROTOCOL_VERSION) return null;
  return {
    version,
    type: view.getUint8(5),
    flags: view.getUint16(6, false),
    seq: view.getUint32(8, false),
    timestampMs: view.getUint32(12, false),
    roomId: view.getUint32(16, false),
    width: view.getUint32(20, false),
    height: view.getUint32(24, false),
    payloadLen: view.getUint32(28, false),
  };
}

/** Type-specific payload dissection. Throws Error on malformed payload. */
function dissectPayload(type: number, payload: Uint8Array, width: number, height: number): Record<string, unknown> {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  switch (type) {
    case 1: {
      // VIDEO_RGBA
      const expectedRgbaBytes = width * height * 4;
      return { expectedRgbaBytes, matchesDims: payload.length === expectedRgbaBytes };
    }
    case 2: {
      // VIDEO_TILE_DIFF: u16 tileCount, then [u16 x, u16 y, u16 w, u16 h, u8 codec, u32 dataLen, data]*n.
      // Never crashes on truncated payloads — stops parsing at the first truncation point.
      if (payload.length < 2) throw new Error("VIDEO_TILE_DIFF payload truncated: missing tileCount");
      const tileCount = view.getUint16(0, false);
      let off = 2;
      let rawTiles = 0;
      let deflateTiles = 0;
      let compressedBytes = 0;
      let coveredPixels = 0;
      for (let i = 0; i < tileCount; i++) {
        if (payload.length < off + 13) break; // truncated 13-byte tile header
        const w = view.getUint16(off + 4, false);
        const h = view.getUint16(off + 6, false);
        const codec = view.getUint8(off + 8);
        const dataLen = view.getUint32(off + 9, false);
        if (codec === TILE_CODEC_DEFLATE) {
          deflateTiles++;
          compressedBytes += dataLen;
        } else {
          rawTiles++;
        }
        coveredPixels += w * h;
        off += 13;
        if (payload.length < off + dataLen) break; // truncated tile data
        off += dataLen;
      }
      return { tileCount, rawTiles, deflateTiles, compressedBytes, coveredPixels };
    }
    case 3: {
      // VIDEO_JPEG
      const hasSoiMarker = payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xd8;
      const hasEoiMarker =
        payload.length >= 2 && payload[payload.length - 2] === 0xff && payload[payload.length - 1] === 0xd9;
      return { hasSoiMarker, hasEoiMarker, jpegBytes: payload.length };
    }
    case 4: {
      // VIDEO_H264: split 3-byte / 4-byte Annex-B start codes, decode nal[0] & 0x1f.
      const nalTypes: string[] = [];
      let nalCount = 0;
      let hasSps = false;
      let hasPps = false;
      let hasIdr = false;
      let i = 0;
      while (i + 3 <= payload.length) {
        // Find the next start code at or after i: 00 00 01, or 00 00 00 01.
        let scEnd = -1;
        for (let j = i; j + 3 <= payload.length; j++) {
          if (payload[j] === 0 && payload[j + 1] === 0 && payload[j + 2] === 1) {
            // NAL byte always sits right after the 00 00 01 marker; for a
            // 4-byte start code the leading zero before it is just a
            // trailing zero of the previous NAL, so scEnd stays j + 3.
            scEnd = j + 3;
            break;
          }
        }
        if (scEnd < 0) break;
        // The NAL unit runs until the next start code begins (trim a zero shared
        // with a following 4-byte start code).
        let nalEnd = payload.length;
        for (let j = scEnd; j + 3 <= payload.length; j++) {
          if (payload[j] === 0 && payload[j + 1] === 0 && payload[j + 2] === 1) {
            nalEnd = j > scEnd && payload[j - 1] === 0 ? j - 1 : j;
            break;
          }
        }
        if (nalEnd > scEnd) {
          const nalType = payload[scEnd] & 0x1f;
          nalTypes.push(NAL_TYPE_NAMES[nalType] ?? `TYPE_${nalType}`);
          if (nalType === 7) hasSps = true;
          if (nalType === 8) hasPps = true;
          if (nalType === 5) hasIdr = true;
          nalCount++;
        }
        i = scEnd;
      }
      return { nalCount, nalTypes, hasSps, hasPps, hasIdr };
    }
    case 5: {
      // AUDIO_OPUS: channels live in header width, sampleRateHz in header height.
      return { channels: width, sampleRateHz: height, opusBytes: payload.length };
    }
    case 6: {
      // FILE_CHUNK: [u32 offHi][u32 offLo][u16 flags][sha256 32B if flags bit1][data]
      if (payload.length < 10) throw new Error("FILE_CHUNK payload truncated: missing chunk header");
      const offHi = view.getUint32(0, false);
      const offLo = view.getUint32(4, false);
      const flags = view.getUint16(8, false);
      const hasSha256 = (flags & FILE_CHUNK_FLAG_SHA256) !== 0;
      let off = 10;
      if (hasSha256) {
        if (payload.length < off + 32) throw new Error("FILE_CHUNK payload truncated: missing sha256");
        off += 32;
      }
      return {
        transferIdHashHex: hex8(width),
        offset: offHi * 0x100000000 + offLo,
        flags,
        last: (flags & FILE_CHUNK_FLAG_LAST) !== 0,
        hasSha256,
        dataBytes: payload.length - off,
      };
    }
    case 7: {
      // E2EE_WRAPPED: [u8 ver=1][u16 ivLen][iv][u16 tagLen][tag][ct]
      if (payload.length < 4) throw new Error("E2EE_WRAPPED payload truncated: missing wire version/ivLen");
      const cipherVersion = view.getUint8(0);
      if (cipherVersion !== E2EE_WIRE_VERSION) {
        throw new Error(`E2EE_WRAPPED unsupported cipher version: ${cipherVersion}`);
      }
      const ivLen = view.getUint16(1, false);
      let off = 3 + ivLen;
      if (payload.length < off + 2) throw new Error("E2EE_WRAPPED payload truncated: missing tagLen");
      const tagLen = view.getUint16(off, false);
      off += 2;
      if (payload.length < off + tagLen) throw new Error("E2EE_WRAPPED payload truncated: missing tag bytes");
      off += tagLen;
      return { cipherVersion, ivLen, tagLen, ciphertextBytes: payload.length - off };
    }
    case 8: {
      // TUNNEL_DATA: [u32 seq][u8 flags][data]
      if (payload.length < 5) throw new Error("TUNNEL_DATA payload truncated: missing chunk header");
      const seq = view.getUint32(0, false);
      const flags = view.getUint8(4);
      return {
        tunnelIdHashHex: hex8(width),
        seq,
        fin: (flags & 1) !== 0,
        dataBytes: payload.length - 5,
      };
    }
    default:
      throw new Error(`unknown frame type ${type}`);
  }
}

/** Dissect one YRM1 binary frame into a structured result (never throws). */
export function dissectFrame(buf: Buffer | Uint8Array): DissectedFrame {
  try {
    const header = readHeader(buf);
    if (!header) {
      if (buf.length < HEADER_SIZE) {
        return { valid: false, error: `buffer too short for YRM1 header: ${buf.length} < ${HEADER_SIZE} bytes` };
      }
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const magic = view.getUint32(0, false);
      if (magic !== FRAME_MAGIC) {
        return { valid: false, error: `bad magic: 0x${(magic >>> 0).toString(16)} (expected 0x59524d31 "YRM1")` };
      }
      return { valid: false, error: `unsupported protocol version: ${view.getUint8(4)} (expected ${PROTOCOL_VERSION})` };
    }

    const payload = buf.subarray(HEADER_SIZE, HEADER_SIZE + header.payloadLen);
    if (payload.length < header.payloadLen) {
      return {
        valid: false,
        error: `payload truncated: header declares ${header.payloadLen} bytes, buffer has ${payload.length}`,
      };
    }

    const typeName = FRAME_TYPE_NAMES[header.type] ?? `UNKNOWN_${header.type}`;
    const details = dissectPayload(header.type, payload, header.width, header.height);

    return {
      valid: true,
      header: {
        version: header.version,
        type: header.type,
        typeName,
        flags: header.flags,
        flagNames: decodeFlags(header.flags),
        seq: header.seq,
        timestampMs: header.timestampMs,
        roomIdHashHex: hex8(header.roomId),
        width: header.width,
        height: header.height,
        payloadLen: header.payloadLen,
        totalBytes: buf.length,
      },
      details,
    };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Format a dissection as a concise human-readable summary block. */
export function formatDissection(d: DissectedFrame): string {
  if (!d.valid) {
    return `INVALID FRAME: ${d.error ?? "unknown error"}`;
  }
  const h = d.header!;
  const flags = h.flagNames.length > 0 ? h.flagNames.join("|") : "none";
  const lines: string[] = [
    `YRM1 v${h.version} ${h.typeName} (type=${h.type}) seq=${h.seq} ts=${h.timestampMs}ms ` +
      `room=${h.roomIdHashHex} flags=0x${h.flags.toString(16).padStart(4, "0")}[${flags}]`,
    `dims=${h.width}x${h.height} payload=${h.payloadLen}B total=${h.totalBytes}B`,
  ];
  if (d.details) {
    for (const [key, value] of Object.entries(d.details)) {
      const rendered = Array.isArray(value) ? value.join(",") : String(value);
      lines.push(`  ${key}: ${rendered}`);
    }
  }
  return lines.join("\n");
}

function main(argv: string[]): number {
  let hex: string | undefined;
  let file: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") json = true;
    else if (arg === "--hex") hex = argv[++i];
    else if (arg === "--file") file = argv[++i];
    else {
      console.error(`Unknown argument: ${arg}`);
      console.error("Usage: yrp-dissector --hex <hexstring> [--json] | --file <path> [--json]");
      return 2;
    }
  }

  let buf: Buffer;
  try {
    if (hex !== undefined) {
      buf = Buffer.from(hex, "hex");
    } else if (file !== undefined) {
      buf = readFileSync(file);
    } else {
      console.error("Missing input: provide --hex <hexstring> or --file <path>");
      return 2;
    }
  } catch (err) {
    console.error(`Failed to read input: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const result = dissectFrame(buf);
  console.log(json ? JSON.stringify(result, null, 2) : formatDissection(result));
  return result.valid ? 0 : 1;
}

const invokedDirectly =
  typeof process !== "undefined" &&
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}