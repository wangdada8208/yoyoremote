#!/usr/bin/env node
/**
 * YoYoRemote v13 — original brand icon generator (zero external deps).
 *
 * Writes, under apps/desktop-shell/build/:
 *   icon.png            1024x1024 RGBA PNG (Linux / electron-builder default)
 *   icon.ico            multi-size PNG-in-ICO (Windows: 16,24,32,48,64,128,256)
 *   icon.icns.png       1024x1024 macOS source PNG (iconutil input on the Mac)
 *   tray-icon.png       32x32 tray PNG
 *   tray-icon@2x.png    64x64 tray PNG (HiDPI)
 *   icon.svg            matching vector source (documentation / web reuse)
 * Generated binaries ARE committed (apps/desktop-shell/build/) so a plain
 * checkout can package without running this script; CI re-runs it anyway.
 *
 * The mark is an original geometric "yoyo": a rounded-square tile (deep
 * navy) holding a bright ring with a hub dot and a vertical string slot —
 * evoking a yoyo seen face-on. No third-party or UU artwork is used.
 *
 * PNG encoding is hand-rolled on node:zlib (stored-free deflate via
 * zlib.deflateSync + manual chunk CRCs), so this script needs nothing
 * beyond Node >= 18. Cross-platform: no shell commands, node:path only.
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/* ------------------------------------------------------------------ */
/* CRC32 (PNG chunks)                                                  */
/* ------------------------------------------------------------------ */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------------ */
/* PNG writer: 8-bit RGBA, filter byte 0 per scanline                  */
/* ------------------------------------------------------------------ */
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Encode an RGBA pixel buffer ({width,height,data:Uint8Array}) as PNG. */
export function encodePng({ width, height, data }) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  // compression/filter/interlace stay 0
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: None
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/* ------------------------------------------------------------------ */
/* The YoYo mark (original geometric design)                           */
/* ------------------------------------------------------------------ */
export const MARK = Object.freeze({
  tile: [13, 27, 54], // deep navy tile #0D1B36
  tileEdge: [22, 44, 82],
  ring: [56, 189, 248], // sky #38BDF8
  ringInner: [14, 116, 233], // azure #0E74E9
  hub: [240, 249, 255], // near-white #F0F9FF
  string: [125, 211, 252], // pale sky
});

function alphaOver(dst, srgb, a) {
  // dst is [r,g,b] ints; srgb source colour; a in 0..1 coverage.
  dst[0] = Math.round(dst[0] * (1 - a) + srgb[0] * a);
  dst[1] = Math.round(dst[1] * (1 - a) + srgb[1] * a);
  dst[2] = Math.round(dst[2] * (1 - a) + srgb[2] * a);
}

/**
 * Render the mark at `size`x`size`. Returns {width,height,data(RGBA)}.
 * Geometry (in unit space, origin top-left of the square):
 *  - full-bleed rounded tile (radius 0.22), subtle vertical shade
 *  - outer ring centred (0.5,0.54) r=0.30, width 0.13 (sky->azure gradient
 *    by angle, approximated by blending the two ring colours on y)
 *  - hub disc r=0.085 near-white at centre
 *  - string slot: vertical capsule from y=0.10..0.30 at x=0.5, plus a
 *    thin line from hub up to the tile top — reads as a yoyo string.
 * Anti-aliasing: 4x supersampling per pixel.
 */
export function renderMark(size) {
  const SS = 4;
  const data = new Uint8Array(size * size * 4);
  const tileR = 0.22;
  const cx = 0.5;
  const cy = 0.54;
  const ringR = 0.30;
  const ringW = 0.13;
  const hubR = 0.085;
  const inRoundedTile = (x, y) => {
    const qx = Math.max(tileR - x, x - (1 - tileR), 0);
    const qy = Math.max(tileR - y, y - (1 - tileR), 0);
    return !(qx > 0 && qy > 0 && Math.hypot(qx, qy) > tileR) && x >= 0 && x <= 1 && y >= 0 && y <= 1;
  };
  const distToSeg = (x, y, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-9;
    let t = ((x - ax) * dx + (y - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
  };
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      const rgb = [0, 0, 0];
      let alpha = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          if (!inRoundedTile(x, y)) continue;
          // base tile with a gentle vertical shade (drawn first, fully opaque)
          const shade = 0.82 + 0.3 * y;
          const base = [
            Math.min(255, Math.round(MARK.tile[0] * shade + (y < 0.14 ? MARK.tileEdge[0] * 0.35 : 0))),
            Math.min(255, Math.round(MARK.tile[1] * shade + (y < 0.14 ? MARK.tileEdge[1] * 0.35 : 0))),
            Math.min(255, Math.round(MARK.tile[2] * shade + (y < 0.14 ? MARK.tileEdge[2] * 0.35 : 0))),
          ];
          rgb[0] = base[0]; rgb[1] = base[1]; rgb[2] = base[2];
          alpha += 1;
          const dCentre = Math.hypot(x - cx, y - cy);
          // ring band (gradient sky at top -> azure at bottom, by y)
          if (Math.abs(dCentre - ringR) <= ringW / 2) {
            const t = Math.max(0, Math.min(1, (y - (cy - ringR)) / (ringR * 2)));
            const col = [0, 1, 2].map((i) => Math.round(MARK.ring[i] * (1 - t) + MARK.ringInner[i] * t));
            alphaOver(rgb, col, 1);
          }
          // string: hub -> top of tile (thin line) + slot capsule above ring
          const dString = distToSeg(x, y, cx, cy, cx, 0.07);
          if (dString <= 0.028) alphaOver(rgb, MARK.string, 0.9);
          const dSlot = distToSeg(x, y, cx, 0.13, cx, 0.29);
          if (dSlot <= 0.045) alphaOver(rgb, MARK.tile, 0.55);
          // hub disc
          if (dCentre <= hubR) alphaOver(rgb, MARK.hub, 1);
        }
      }
      const idx = (py * size + px) * 4;
      alpha = Math.round((alpha / (SS * SS)) * 255);
      data[idx] = rgb[0];
      data[idx + 1] = rgb[1];
      data[idx + 2] = rgb[2];
      data[idx + 3] = alpha;
    }
  }
  return { width: size, height: size, data };
}

/* ------------------------------------------------------------------ */
/* ICO writer (PNG-compressed entries, Vista+ style)                   */
/* ------------------------------------------------------------------ */
export function encodeIco(entries) {
  // entries: [{size, png:Buffer}] — size 256 encodes as 0 in the header.
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(entries.length * 16);
  let offset = 6 + entries.length * 16;
  const bodies = [];
  entries.forEach((e, i) => {
    const o = i * 16;
    const dim = e.size >= 256 ? 0 : e.size;
    dir[o] = dim;
    dir[o + 1] = dim;
    dir[o + 2] = 0; // palette
    dir[o + 3] = 0; // reserved
    dir.writeUInt16LE(1, o + 4); // planes
    dir.writeUInt16LE(32, o + 6); // bit count
    dir.writeUInt32LE(e.png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.png.length;
    bodies.push(e.png);
  });
  return Buffer.concat([header, dir, ...bodies]);
}

/* ------------------------------------------------------------------ */
/* Vector source (same geometry, for docs/web reuse)                   */
/* ------------------------------------------------------------------ */
export function markSvg() {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">',
    '<rect x="0" y="0" width="1024" height="1024" rx="225" fill="#0D1B36"/>',
    '<line x1="512" y1="72" x2="512" y2="553" stroke="#7DD3FC" stroke-width="29" stroke-linecap="round"/>',
    '<circle cx="512" cy="553" r="307" fill="none" stroke="#38BDF8" stroke-width="133"/>',
    '<circle cx="512" cy="553" r="307" fill="none" stroke="#0E74E9" stroke-width="133" stroke-dasharray="963 966" stroke-dashoffset="-482" opacity="0.85"/>',
    '<circle cx="512" cy="553" r="87" fill="#F0F9FF"/>',
    '</svg>',
    '',
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */
export function buildIcons(outDir) {
  mkdirSync(outDir, { recursive: true });
  const files = new Map();
  const png1024 = encodePng(renderMark(1024));
  files.set('icon.png', png1024);
  files.set('icon.icns.png', png1024); // macOS source: iconutil a 1024 PNG on the Mac
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  files.set('icon.ico', encodeIco(icoSizes.map((s) => ({ size: s, png: encodePng(renderMark(s)) }))));
  files.set('tray-icon.png', encodePng(renderMark(32)));
  files.set('tray-icon@2x.png', encodePng(renderMark(64)));
  files.set('icon.svg', Buffer.from(markSvg(), 'utf8'));
  for (const [name, buf] of files) writeFileSync(join(outDir, name), buf);
  return [...files.keys()].sort();
}

function defaultOutDir() {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', 'apps', 'desktop-shell', 'build');
}

const isMain = (() => {
  try {
    return !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : defaultOutDir();
  const plan = ['icon.png (1024x1024)', 'icon.ico (16,24,32,48,64,128,256 PNG entries)', 'icon.icns.png (1024x1024 macOS source)', 'tray-icon.png (32x32)', 'tray-icon@2x.png (64x64)', 'icon.svg'];
  if (dryRun) {
    console.log(JSON.stringify({ script: 'gen-icons', dryRun: true, outDir, files: plan }, null, 2));
  } else {
    const written = buildIcons(outDir);
    console.log(`[gen-icons] wrote ${written.length} files to ${outDir}: ${written.join(', ')}`);
  }
}
