/*
 * addon.c — Node-API v8 bindings for the YoYoRemote native SIMD core.
 *
 * Exports:
 *   tileDiffRgba(prevBuf, currBuf, w, h, tileSize) -> [{x,y,w,h}, ...]
 *   downscaleRgba(srcBuf, sw, sh, dw, dh)          -> Uint8Array (dw*dh*4)
 *   xorParity(buffersArray)                        -> Uint8Array (maxLen)
 *   addonVersion()                                 -> "1.0.0" (string)
 *
 * Buffers may be node:Buffer or any Uint8Array view (byteOffset-aware).
 * All argument validation throws TypeError (wrong JS type) or
 * RangeError (bad sizes/dimensions) before any native work starts.
 * No heap allocation lives across the C core calls except the
 * packet-pointer tables in xorParity, which are always freed.
 */

#define NAPI_VERSION 8
#include <node_api.h>

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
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

#define YOYO_ADDON_VERSION "1.0.0"

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

static napi_value yoyo_throw_type(napi_env env, const char *msg) {
  napi_throw_type_error(env, NULL, msg);
  return NULL;
}

static napi_value yoyo_throw_range(napi_env env, const char *msg) {
  napi_throw_range_error(env, NULL, msg);
  return NULL;
}

/*
 * Resolve a JS Buffer / Uint8Array view to (data, byte_length).
 * Returns napi_ok and fills the out-params on success; on failure it
 * throws TypeError and returns a non-ok status.
 */
static napi_status yoyo_get_bytes(napi_env env, napi_value value,
                                  const uint8_t **data, size_t *length) {
  bool is_buffer = false;
  bool is_typed = false;
  bool flag_ok = true;

  flag_ok &= (napi_is_buffer(env, value, &is_buffer) == napi_ok);
  flag_ok &= (napi_is_typedarray(env, value, &is_typed) == napi_ok);
  if (!flag_ok || (!is_buffer && !is_typed)) {
    yoyo_throw_type(env, "expected a Buffer or Uint8Array");
    return napi_pending_exception;
  }

  if (is_buffer) {
    void *raw = NULL;
    size_t len = 0;
    if (napi_get_buffer_info(env, value, &raw, &len) != napi_ok) {
      yoyo_throw_type(env, "expected a Buffer or Uint8Array");
      return napi_pending_exception;
    }
    *data = (const uint8_t *)raw;
    *length = len;
    return napi_ok;
  }

  napi_typedarray_type type = napi_uint8_array;
  size_t elem_len = 0;
  void *raw = NULL;
  napi_value arraybuffer = NULL;
  size_t byte_offset = 0;
  if (napi_get_typedarray_info(env, value, &type, &elem_len, &raw,
                               &arraybuffer, &byte_offset) != napi_ok) {
    yoyo_throw_type(env, "expected a Buffer or Uint8Array");
    return napi_pending_exception;
  }
  if (type != napi_uint8_array) {
    yoyo_throw_type(env, "expected a Buffer or Uint8Array (uint8 elements)");
    return napi_pending_exception;
  }
  /* `raw` from napi_get_typedarray_info already points at the view's
   * first byte (byteOffset folded in); verify via the ArrayBuffer. */
  void *ab_data = NULL;
  size_t ab_len = 0;
  if (napi_get_arraybuffer_info(env, arraybuffer, &ab_data, &ab_len) == napi_ok &&
      ab_data != NULL) {
    if (byte_offset + elem_len > ab_len) {
      yoyo_throw_range(env, "Uint8Array view exceeds its ArrayBuffer");
      return napi_pending_exception;
    }
    *data = (const uint8_t *)ab_data + byte_offset;
  } else {
    *data = (const uint8_t *)raw;
  }
  *length = elem_len;
  return napi_ok;
}

/* Read an int32 argument; TypeError when not a number. */
static napi_status yoyo_get_int32(napi_env env, napi_value value,
                                  const char *name, int32_t *out) {
  napi_valuetype vtype = napi_undefined;
  if (napi_typeof(env, value, &vtype) != napi_ok || vtype != napi_number) {
    char msg[96];
    snprintf(msg, sizeof(msg), "%s must be a number", name);
    yoyo_throw_type(env, msg);
    return napi_pending_exception;
  }
  if (napi_get_value_int32(env, value, out) != napi_ok) {
    char msg[96];
    snprintf(msg, sizeof(msg), "%s must be an integer", name);
    yoyo_throw_type(env, msg);
    return napi_pending_exception;
  }
  return napi_ok;
}

static napi_status yoyo_get_positive_int32(napi_env env, napi_value value,
                                           const char *name, int32_t *out) {
  if (yoyo_get_int32(env, value, name, out) != napi_ok) {
    return napi_pending_exception;
  }
  if (*out <= 0) {
    char msg[96];
    snprintf(msg, sizeof(msg), "%s must be > 0", name);
    yoyo_throw_range(env, msg);
    return napi_pending_exception;
  }
  return napi_ok;
}

/* ------------------------------------------------------------------ */
/* tileDiffRgba(prevBuf, currBuf, w, h, tileSize)                     */
/* ------------------------------------------------------------------ */

static napi_value yoyo_tile_diff(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  napi_value this_arg = NULL;
  void *data = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, &this_arg, &data) != napi_ok) {
    return yoyo_throw_type(env, "tileDiffRgba: could not read arguments");
  }
  (void)this_arg;
  (void)data;
  if (argc < 5) {
    return yoyo_throw_type(env,
                           "tileDiffRgba(prev, curr, width, height, tileSize)");
  }

  const uint8_t *prev = NULL;
  const uint8_t *curr = NULL;
  size_t prev_len = 0;
  size_t curr_len = 0;
  if (yoyo_get_bytes(env, argv[0], &prev, &prev_len) != napi_ok) return NULL;
  if (yoyo_get_bytes(env, argv[1], &curr, &curr_len) != napi_ok) return NULL;

  int32_t width = 0, height = 0, tile_size = 0;
  if (yoyo_get_positive_int32(env, argv[2], "width", &width) != napi_ok) return NULL;
  if (yoyo_get_positive_int32(env, argv[3], "height", &height) != napi_ok) return NULL;
  if (yoyo_get_positive_int32(env, argv[4], "tileSize", &tile_size) != napi_ok) return NULL;

  /* width*height*4 in 64-bit to avoid int32 overflow on huge frames. */
  const uint64_t expected64 =
      (uint64_t)(uint32_t)width * (uint64_t)(uint32_t)height * 4u;
  if (expected64 > (uint64_t)SIZE_MAX) {
    return yoyo_throw_range(env, "frame dimensions are too large");
  }
  const size_t expected = (size_t)expected64;
  if (prev_len != expected || curr_len != expected) {
    char msg[192];
    snprintf(msg, sizeof(msg),
             "RGBA buffer length must equal width*height*4 (%zu): "
             "prev=%zu curr=%zu",
             expected, prev_len, curr_len);
    return yoyo_throw_range(env, msg);
  }

  /* Fast path: identical frames (memcmp is auto-vectorized by -O3). */
  if (expected == 0 || memcmp(prev, curr, expected) == 0) {
    napi_value empty = NULL;
    if (napi_create_array_with_length(env, 0, &empty) != napi_ok) return NULL;
    return empty;
  }

  const int64_t tiles_x64 = ((int64_t)width + tile_size - 1) / tile_size;
  const int64_t tiles_y64 = ((int64_t)height + tile_size - 1) / tile_size;
  const int64_t max_tiles64 = tiles_x64 * tiles_y64;
  if (max_tiles64 <= 0 || max_tiles64 > 0x7fffffffLL) {
    return yoyo_throw_range(env, "tile grid is too large");
  }
  const int32_t max_tiles = (int32_t)max_tiles64;

  yoyo_tile_rect_t *rects = (yoyo_tile_rect_t *)malloc(
      (size_t)(uint32_t)max_tiles * sizeof(yoyo_tile_rect_t));
  if (rects == NULL) {
    napi_throw_error(env, NULL, "tileDiffRgba: out of memory");
    return NULL;
  }

  const int count = yoyo_tile_diff_rgba(prev, curr, width, height, tile_size,
                                        rects, max_tiles);
  if (count < 0) {
    free(rects);
    return yoyo_throw_range(env, "tileDiffRgba: invalid arguments");
  }

  napi_value result = NULL;
  if (napi_create_array_with_length(env, (size_t)(uint32_t)count, &result) !=
      napi_ok) {
    free(rects);
    return NULL;
  }

  for (int32_t i = 0; i < count; i++) {
    napi_value rect = NULL;
    napi_value num = NULL;
    napi_value key = NULL;
    if (napi_create_object(env, &rect) != napi_ok) {
      free(rects);
      return NULL;
    }
    if (napi_create_string_utf8(env, "x", 1, &key) != napi_ok ||
        napi_create_int32(env, rects[i].x, &num) != napi_ok ||
        napi_set_named_property(env, rect, "x", num) != napi_ok) {
      free(rects);
      return NULL;
    }
    if (napi_create_string_utf8(env, "y", 1, &key) != napi_ok ||
        napi_create_int32(env, rects[i].y, &num) != napi_ok ||
        napi_set_named_property(env, rect, "y", num) != napi_ok) {
      free(rects);
      return NULL;
    }
    if (napi_create_string_utf8(env, "w", 1, &key) != napi_ok ||
        napi_create_int32(env, rects[i].w, &num) != napi_ok ||
        napi_set_named_property(env, rect, "w", num) != napi_ok) {
      free(rects);
      return NULL;
    }
    if (napi_create_string_utf8(env, "h", 1, &key) != napi_ok ||
        napi_create_int32(env, rects[i].h, &num) != napi_ok ||
        napi_set_named_property(env, rect, "h", num) != napi_ok) {
      free(rects);
      return NULL;
    }
    if (napi_set_element(env, result, (uint32_t)i, rect) != napi_ok) {
      free(rects);
      return NULL;
    }
  }
  free(rects);
  return result;
}

/* ------------------------------------------------------------------ */
/* downscaleRgba(srcBuf, sw, sh, dw, dh) -> Uint8Array                */
/* ------------------------------------------------------------------ */

static napi_status yoyo_create_uint8array(napi_env env, uint8_t *storage,
                                          size_t length, napi_value *result) {
  napi_value arraybuffer = NULL;
  void *ab_data = NULL;
  if (napi_create_arraybuffer(env, length, &ab_data, &arraybuffer) != napi_ok) {
    return napi_generic_failure;
  }
  if (ab_data == NULL && length > 0) return napi_generic_failure;
  memcpy(ab_data, storage, length);
  return napi_create_typedarray(env, napi_uint8_array, length, arraybuffer, 0,
                                result);
}

static napi_value yoyo_downscale(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  napi_value this_arg = NULL;
  void *data = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, &this_arg, &data) != napi_ok) {
    return yoyo_throw_type(env, "downscaleRgba: could not read arguments");
  }
  (void)this_arg;
  (void)data;
  if (argc < 5) {
    return yoyo_throw_type(env, "downscaleRgba(src, sw, sh, dw, dh)");
  }

  const uint8_t *src = NULL;
  size_t src_len = 0;
  if (yoyo_get_bytes(env, argv[0], &src, &src_len) != napi_ok) return NULL;

  int32_t sw = 0, sh = 0, dw = 0, dh = 0;
  if (yoyo_get_positive_int32(env, argv[1], "sw", &sw) != napi_ok) return NULL;
  if (yoyo_get_positive_int32(env, argv[2], "sh", &sh) != napi_ok) return NULL;
  if (yoyo_get_positive_int32(env, argv[3], "dw", &dw) != napi_ok) return NULL;
  if (yoyo_get_positive_int32(env, argv[4], "dh", &dh) != napi_ok) return NULL;

  const uint64_t src_expected64 =
      (uint64_t)(uint32_t)sw * (uint64_t)(uint32_t)sh * 4u;
  const uint64_t dst_expected64 =
      (uint64_t)(uint32_t)dw * (uint64_t)(uint32_t)dh * 4u;
  if (src_expected64 > (uint64_t)SIZE_MAX || dst_expected64 > (uint64_t)SIZE_MAX) {
    return yoyo_throw_range(env, "frame dimensions are too large");
  }
  const size_t src_expected = (size_t)src_expected64;
  const size_t dst_expected = (size_t)dst_expected64;
  if (src_len != src_expected) {
    char msg[160];
    snprintf(msg, sizeof(msg),
             "src length %zu != sw*sh*4 (%zu)", src_len, src_expected);
    return yoyo_throw_range(env, msg);
  }

  uint8_t *out = (uint8_t *)malloc(dst_expected > 0 ? dst_expected : 1);
  if (out == NULL) {
    napi_throw_error(env, NULL, "downscaleRgba: out of memory");
    return NULL;
  }
  if (yoyo_downscale_rgba(src, sw, sh, out, dw, dh) != 0) {
    free(out);
    return yoyo_throw_range(env, "downscaleRgba: invalid arguments");
  }

  napi_value result = NULL;
  if (yoyo_create_uint8array(env, out, dst_expected, &result) != napi_ok) {
    free(out);
    napi_throw_error(env, NULL, "downscaleRgba: could not create result array");
    return NULL;
  }
  free(out);
  return result;
}

/* ------------------------------------------------------------------ */
/* xorParity(buffersArray) -> Uint8Array                              */
/* ------------------------------------------------------------------ */

static napi_value yoyo_xor_parity_binding(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_value this_arg = NULL;
  void *data = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, &this_arg, &data) != napi_ok) {
    return yoyo_throw_type(env, "xorParity: could not read arguments");
  }
  (void)this_arg;
  (void)data;
  if (argc < 1) {
    return yoyo_throw_type(env, "xorParity(buffersArray)");
  }

  bool is_array = false;
  if (napi_is_array(env, argv[0], &is_array) != napi_ok || !is_array) {
    return yoyo_throw_type(env, "xorParity expects an Array of Buffers/Uint8Arrays");
  }

  uint32_t count32 = 0;
  if (napi_get_array_length(env, argv[0], &count32) != napi_ok) {
    return yoyo_throw_type(env, "xorParity expects an Array of Buffers/Uint8Arrays");
  }
  if (count32 > 0x7fffffffu) {
    return yoyo_throw_range(env, "xorParity: too many buffers");
  }
  const int32_t count = (int32_t)count32;

  const uint8_t **packets = NULL;
  size_t *lens = NULL;
  if (count > 0) {
    packets = (const uint8_t **)calloc((size_t)(uint32_t)count, sizeof(uint8_t *));
    lens = (size_t *)calloc((size_t)(uint32_t)count, sizeof(size_t));
    if (packets == NULL || lens == NULL) {
      free(packets);
      free(lens);
      napi_throw_error(env, NULL, "xorParity: out of memory");
      return NULL;
    }
  }

  size_t max_len = 0;
  for (int32_t i = 0; i < count; i++) {
    napi_value elem = NULL;
    if (napi_get_element(env, argv[0], (uint32_t)i, &elem) != napi_ok) {
      free(packets);
      free(lens);
      return yoyo_throw_type(env, "xorParity: could not read array element");
    }
    const uint8_t *p = NULL;
    size_t len = 0;
    if (yoyo_get_bytes(env, elem, &p, &len) != napi_ok) {
      free(packets);
      free(lens);
      return NULL;
    }
    packets[i] = p;
    lens[i] = len;
    if (len > max_len) max_len = len;
  }

  uint8_t *out = (uint8_t *)malloc(max_len > 0 ? max_len : 1);
  if (out == NULL) {
    free(packets);
    free(lens);
    napi_throw_error(env, NULL, "xorParity: out of memory");
    return NULL;
  }
  if (max_len > 0) {
    if (yoyo_xor_parity(packets, lens, count, out, max_len) != 0) {
      free(packets);
      free(lens);
      free(out);
      return yoyo_throw_range(env, "xorParity: invalid arguments");
    }
  } else {
    memset(out, 0, 1);
  }
  free(packets);
  free(lens);

  napi_value result = NULL;
  if (yoyo_create_uint8array(env, out, max_len, &result) != napi_ok) {
    free(out);
    napi_throw_error(env, NULL, "xorParity: could not create result array");
    return NULL;
  }
  free(out);
  return result;
}

/* ------------------------------------------------------------------ */
/* addonVersion()                                                     */
/* ------------------------------------------------------------------ */

static napi_value yoyo_addon_version(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result = NULL;
  if (napi_create_string_utf8(env, YOYO_ADDON_VERSION,
                              strlen(YOYO_ADDON_VERSION), &result) != napi_ok) {
    return NULL;
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Module init                                                        */
/* ------------------------------------------------------------------ */

static napi_value yoyo_init(napi_env env, napi_value exports);

NAPI_MODULE(yoyo_native, yoyo_init)

static napi_value yoyo_init(napi_env env, napi_value exports) {
  static const napi_property_descriptor props[] = {
      {"tileDiffRgba", NULL, yoyo_tile_diff, NULL, NULL, NULL, napi_default, NULL},
      {"downscaleRgba", NULL, yoyo_downscale, NULL, NULL, NULL, napi_default, NULL},
      {"xorParity", NULL, yoyo_xor_parity_binding, NULL, NULL, NULL, napi_default, NULL},
      {"addonVersion", NULL, yoyo_addon_version, NULL, NULL, NULL, napi_default, NULL},
  };
  if (napi_define_properties(env, exports,
                             sizeof(props) / sizeof(props[0]), props) != napi_ok) {
    return NULL;
  }
  return exports;
}
