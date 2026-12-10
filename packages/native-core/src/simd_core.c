/*
 * simd_core.c — YoYoRemote native SIMD core (pure C11).
 *
 * Built with: gcc -O3 -fPIC -shared (see ../build.mjs).
 *
 * Hot loops use 8-byte uint64_t loads/stores with memcpy-based
 * unaligned accessors (compiler turns them into single unaligned
 * loads/stores; -O3 auto-vectorizes the word loops where the host
 * allows). No intrinsics, no libc allocation in the diff/parity
 * loops, no alignment assumptions: JS typed-array views may start
 * at any byte offset.
 *
 * This header block is the ABI shared with addon.c (kept identical
 * there; both translation units are compiled from these two files).
 */

#include <stddef.h>
#include <stdint.h>
#include <string.h>

typedef struct {
  int32_t x;
  int32_t y;
  int32_t w;
  int32_t h;
} yoyo_tile_rect_t;

int yoyo_tile_diff_rgba(const uint8_t *prev, const uint8_t *curr,
                        int32_t width, int32_t height, int32_t tile_size,
                        yoyo_tile_rect_t *out_coords, int32_t max_tiles);

int yoyo_downscale_rgba(const uint8_t *src, int32_t sw, int32_t sh,
                        uint8_t *dst, int32_t dw, int32_t dh);

int yoyo_xor_parity(const uint8_t *const *packets, const size_t *pkt_lens,
                    int32_t count, uint8_t *out_parity, size_t max_len);

/* ------------------------------------------------------------------ */
/* Unaligned 64/32-bit accessors (strict-aliasing + alignment safe).  */
/* ------------------------------------------------------------------ */

static inline uint64_t yoyo_load64(const uint8_t *p) {
  uint64_t v;
  memcpy(&v, p, sizeof(v));
  return v;
}

static inline void yoyo_store64(uint8_t *p, uint64_t v) {
  memcpy(p, &v, sizeof(v));
}

static inline uint32_t yoyo_load32(const uint8_t *p) {
  uint32_t v;
  memcpy(&v, p, sizeof(v));
  return v;
}

static inline void yoyo_store32(uint8_t *p, uint32_t v) {
  memcpy(p, &v, sizeof(v));
}

/* ------------------------------------------------------------------ */
/* Tile diff                                                          */
/* ------------------------------------------------------------------ */

int yoyo_tile_diff_rgba(const uint8_t *prev, const uint8_t *curr,
                        int32_t width, int32_t height, int32_t tile_size,
                        yoyo_tile_rect_t *out_coords, int32_t max_tiles) {
  if (prev == NULL || curr == NULL) return -1;
  if (width <= 0 || height <= 0 || tile_size <= 0) return -1;
  if (max_tiles < 0) return -1;
  if (max_tiles > 0 && out_coords == NULL) return -1;
  if (max_tiles == 0) return 0;

  const size_t stride = (size_t)(uint32_t)width * 4u;
  const int32_t tiles_x = (int32_t)(((int64_t)width + tile_size - 1) / tile_size);
  const int32_t tiles_y = (int32_t)(((int64_t)height + tile_size - 1) / tile_size);
  int32_t count = 0;

  for (int32_t ty = 0; ty < tiles_y; ty++) {
    const int32_t y0 = ty * tile_size;
    const int32_t y1 = (y0 + tile_size < height) ? (y0 + tile_size) : height;
    for (int32_t tx = 0; tx < tiles_x; tx++) {
      const int32_t x0 = tx * tile_size;
      const int32_t x1 = (x0 + tile_size < width) ? (x0 + tile_size) : width;
      const size_t row_bytes = (size_t)(uint32_t)(x1 - x0) * 4u;
      const size_t words = row_bytes / 8u;
      const size_t tail = row_bytes % 8u;
      int dirty = 0;

      for (int32_t y = y0; y < y1 && !dirty; y++) {
        const size_t off = (size_t)(uint32_t)y * stride + (size_t)(uint32_t)x0 * 4u;
        const uint8_t *pr = prev + off;
        const uint8_t *cr = curr + off;
        for (size_t w = 0; w < words; w++) {
          if (yoyo_load64(pr + w * 8u) != yoyo_load64(cr + w * 8u)) {
            dirty = 1;
            break;
          }
        }
        if (!dirty && tail > 0) {
          const size_t base = words * 8u;
          /* Tail is 1..7 bytes (tile widths are whole pixels, so the
           * tail after 8-byte words is a multiple of 4: exactly 4). */
          if (tail == 4u) {
            if (yoyo_load32(pr + base) != yoyo_load32(cr + base)) dirty = 1;
          } else {
            for (size_t b = 0; b < tail; b++) {
              if (pr[base + b] != cr[base + b]) {
                dirty = 1;
                break;
              }
            }
          }
        }
      }

      if (!dirty) continue;
      if (count >= max_tiles) return count; /* truncated: buffer full */
      out_coords[count].x = x0;
      out_coords[count].y = y0;
      out_coords[count].w = x1 - x0;
      out_coords[count].h = y1 - y0;
      count++;
    }
  }
  return count;
}

/* ------------------------------------------------------------------ */
/* RGBA downscale (nearest neighbour, integer-exact mapping)          */
/* ------------------------------------------------------------------ */

int yoyo_downscale_rgba(const uint8_t *src, int32_t sw, int32_t sh,
                        uint8_t *dst, int32_t dw, int32_t dh) {
  if (src == NULL || dst == NULL) return -1;
  if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return -1;

  if (sw == dw && sh == dh) {
    memcpy(dst, src, (size_t)(uint32_t)sw * (size_t)(uint32_t)sh * 4u);
    return 0;
  }

  const size_t src_stride = (size_t)(uint32_t)sw * 4u;

  for (int32_t y = 0; y < dh; y++) {
    int32_t sy = (int32_t)(((uint64_t)(uint32_t)y * (uint64_t)(uint32_t)sh) /
                           (uint64_t)(uint32_t)dh);
    if (sy >= sh) sy = sh - 1;
    const uint8_t *srow = src + (size_t)(uint32_t)sy * src_stride;
    uint8_t *drow = dst + (size_t)(uint32_t)y * (size_t)(uint32_t)dw * 4u;

    /*
     * Exact integer mapping sx = floor(x*sw/dw) via an accumulator:
     * after emitting pixel x, rem += sw and sx advances by rem/dw
     * (subtractive form — total O(sw) work per row, no division).
     * Identical to (x*sw)/dw for every x, including upscaling.
     */
    int32_t sx = 0;
    uint64_t rem = 0;
    for (int32_t x = 0; x < dw; x++) {
      if (sx >= sw) sx = sw - 1;
      yoyo_store32(drow + (size_t)(uint32_t)x * 4u,
                   yoyo_load32(srow + (size_t)(uint32_t)sx * 4u));
      rem += (uint64_t)(uint32_t)sw;
      while (rem >= (uint64_t)(uint32_t)dw) {
        rem -= (uint64_t)(uint32_t)dw;
        sx++;
      }
    }
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* XOR parity (FEC encode + single-loss recovery)                     */
/* ------------------------------------------------------------------ */

int yoyo_xor_parity(const uint8_t *const *packets, const size_t *pkt_lens,
                    int32_t count, uint8_t *out_parity, size_t max_len) {
  if (count < 0) return -1;
  if (max_len > 0 && out_parity == NULL) return -1;
  if (count > 0 && (packets == NULL || pkt_lens == NULL)) return -1;
  if (count == 0) {
    if (max_len > 0) memset(out_parity, 0, max_len);
    return 0;
  }
  for (int32_t i = 0; i < count; i++) {
    if (packets[i] == NULL && pkt_lens[i] > 0) return -1;
  }

  /* First packet: plain copy (its XOR partner is the zero fill). */
  int32_t start = 0;
  if (packets[0] != NULL && pkt_lens[0] > 0) {
    const size_t n = pkt_lens[0] < max_len ? pkt_lens[0] : max_len;
    memset(out_parity, 0, max_len);
    memcpy(out_parity, packets[0], n);
    start = 1;
  } else {
    memset(out_parity, 0, max_len);
  }

  for (int32_t i = start; i < count; i++) {
    const uint8_t *pkt = packets[i];
    if (pkt == NULL) continue; /* zero-length packet: no contribution */
    const size_t len = pkt_lens[i] < max_len ? pkt_lens[i] : max_len;
    const size_t words = len / 8u;
    const size_t tail = len % 8u;
    for (size_t w = 0; w < words; w++) {
      yoyo_store64(out_parity + w * 8u,
                   yoyo_load64(out_parity + w * 8u) ^ yoyo_load64(pkt + w * 8u));
    }
    const size_t base = words * 8u;
    for (size_t b = 0; b < tail; b++) {
      out_parity[base + b] ^= pkt[base + b];
    }
  }
  return 0;
}
