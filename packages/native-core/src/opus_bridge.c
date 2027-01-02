/*
 * YoYoRemote v10 — Real libopus bridge (C11 Node-API addon)
 *
 * Dynamically dlopen()s the system libopus shared library
 * (libopus.so.0) so NO libopus -dev headers / static linking are needed.
 * Gives Node a real, low-delay 48 kHz stereo Opus encoder/decoder with
 * zero-copy-friendly Buffer I/O and N-API external finalizers (no leaks).
 *
 * Exports:
 *   isAvailable() -> boolean
 *   getVersion() -> string | null
 *   createEncoder(sampleRate, channels, bitrateKbps [, application]) -> external
 *   encodeFrame(encoderExternal, pcmInt16Buffer, frameSamples) -> Buffer (Opus packet)
 *   destroyEncoder(encoderExternal) -> boolean
 *   createDecoder(sampleRate, channels) -> external
 *   decodeFrame(decoderExternal, opusPacketBuffer|null, frameSamples [, decodeFec]) -> Buffer (Int16 PCM, PLC when null)
 *   destroyDecoder(decoderExternal) -> boolean
 */
#define NAPI_VERSION 8

#include <node_api.h>

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
typedef HMODULE yoyo_lib_handle_t;
#else
#include <dlfcn.h>
typedef void *yoyo_lib_handle_t;
#endif
#include <stdbool.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------------ */
/* libopus ABI (declared here — no opus.h / -dev package needed)       */
/* ------------------------------------------------------------------ */

#define OPUS_APPLICATION_VOIP 2048
#define OPUS_APPLICATION_AUDIO 2049
#define OPUS_APPLICATION_RESTRICTED_LOWDELAY 2051

#define OPUS_SET_BITRATE_REQUEST 4002
#define OPUS_SET_COMPLEXITY_REQUEST 4010
#define OPUS_SET_INBAND_FEC_REQUEST 4012
#define OPUS_SET_PACKET_LOSS_PERC_REQUEST 4014
#define OPUS_SET_DTX_REQUEST 4016

#define OPUS_OK 0
#define OPUS_BAD_ARG -1

typedef struct OpusEncoder OpusEncoder;
typedef struct OpusDecoder OpusDecoder;

typedef OpusEncoder *(*opus_encoder_create_fn)(int32_t Fs, int channels, int application, int *error);
typedef int (*opus_encoder_ctl_fn)(OpusEncoder *st, int request, ...);
typedef int32_t (*opus_encode_fn)(OpusEncoder *st, const int16_t *pcm, int frame_size,
                                  unsigned char *data, int32_t max_data_bytes);
typedef void (*opus_encoder_destroy_fn)(OpusEncoder *st);
typedef OpusDecoder *(*opus_decoder_create_fn)(int32_t Fs, int channels, int *error);
typedef int (*opus_decode_fn)(OpusDecoder *st, const unsigned char *data, int32_t len,
                              int16_t *pcm, int frame_size, int decode_fec);
typedef void (*opus_decoder_destroy_fn)(OpusDecoder *st);
typedef const char *(*opus_get_version_string_fn)(void);

static yoyo_lib_handle_t g_libopus = NULL;
static bool g_tried_load = false;
static char g_load_error[256];

static opus_encoder_create_fn p_opus_encoder_create = NULL;
static opus_encoder_ctl_fn p_opus_encoder_ctl = NULL;
static opus_encode_fn p_opus_encode = NULL;
static opus_encoder_destroy_fn p_opus_encoder_destroy = NULL;
static opus_decoder_create_fn p_opus_decoder_create = NULL;
static opus_decode_fn p_opus_decode = NULL;
static opus_decoder_destroy_fn p_opus_decoder_destroy = NULL;
static opus_get_version_string_fn p_opus_get_version_string = NULL;

static yoyo_lib_handle_t yoyo_open_lib(const char *path) {
#if defined(_WIN32)
  return LoadLibraryA(path);
#else
  return dlopen(path, RTLD_LAZY | RTLD_LOCAL);
#endif
}

static void *yoyo_get_sym(yoyo_lib_handle_t lib, const char *name) {
#if defined(_WIN32)
  FARPROC sym = GetProcAddress(lib, name);
  void *ptr = NULL;
  memcpy(&ptr, &sym, sizeof(ptr));
  return ptr;
#else
  return dlsym(lib, name);
#endif
}

static void yoyo_record_load_error(void) {
#if defined(_WIN32)
  DWORD code = GetLastError();
  snprintf(g_load_error, sizeof(g_load_error),
           "LoadLibraryA(libopus) failed (win32 error=%lu)", (unsigned long)code);
#else
  const char *err = dlerror();
  snprintf(g_load_error, sizeof(g_load_error),
           "dlopen(libopus) failed: %s", err != NULL ? err : "unknown error");
#endif
}

static bool load_libopus(void) {
  if (g_tried_load) {
    return p_opus_encoder_create != NULL && p_opus_encode != NULL &&
           p_opus_decoder_create != NULL && p_opus_decode != NULL &&
           p_opus_encoder_destroy != NULL && p_opus_decoder_destroy != NULL &&
           p_opus_get_version_string != NULL;
  }
  g_tried_load = true;
  g_load_error[0] = '\0';

  const char *env_path = getenv("YOYO_LIBOPUS_PATH");
  if (env_path != NULL && env_path[0] != '\0') {
    g_libopus = yoyo_open_lib(env_path);
  }

#if defined(_WIN32)
  static const char *candidates[] = {
      "opus.dll",
      "libopus-0.dll",
      "libopus.dll",
      "opus-0.dll",
      NULL,
  };
#elif defined(__APPLE__)
  static const char *candidates[] = {
      "libopus.0.dylib",
      "libopus.dylib",
      "/opt/homebrew/lib/libopus.0.dylib",
      "/opt/homebrew/lib/libopus.dylib",
      "/opt/homebrew/opt/opus/lib/libopus.0.dylib",
      "/usr/local/lib/libopus.0.dylib",
      "/usr/local/lib/libopus.dylib",
      "/usr/local/opt/opus/lib/libopus.0.dylib",
      "/usr/lib/libopus.0.dylib",
      NULL,
  };
#else
  static const char *candidates[] = {
      "libopus.so.0",
      "libopus.so",
      "/usr/lib/x86_64-linux-gnu/libopus.so.0",
      "/usr/lib/aarch64-linux-gnu/libopus.so.0",
      "/usr/lib/libopus.so.0",
      "/usr/local/lib/libopus.so.0",
      "libopus.so.1",
      NULL,
  };
#endif

  if (g_libopus == NULL) {
    for (int i = 0; candidates[i] != NULL; i++) {
      g_libopus = yoyo_open_lib(candidates[i]);
      if (g_libopus != NULL) break;
    }
  }
  if (g_libopus == NULL) {
    yoyo_record_load_error();
    return false;
  }

  p_opus_encoder_create = (opus_encoder_create_fn)yoyo_get_sym(g_libopus, "opus_encoder_create");
  p_opus_encoder_ctl = (opus_encoder_ctl_fn)yoyo_get_sym(g_libopus, "opus_encoder_ctl");
  p_opus_encode = (opus_encode_fn)yoyo_get_sym(g_libopus, "opus_encode");
  p_opus_encoder_destroy = (opus_encoder_destroy_fn)yoyo_get_sym(g_libopus, "opus_encoder_destroy");
  p_opus_decoder_create = (opus_decoder_create_fn)yoyo_get_sym(g_libopus, "opus_decoder_create");
  p_opus_decode = (opus_decode_fn)yoyo_get_sym(g_libopus, "opus_decode");
  p_opus_decoder_destroy = (opus_decoder_destroy_fn)yoyo_get_sym(g_libopus, "opus_decoder_destroy");
  p_opus_get_version_string = (opus_get_version_string_fn)yoyo_get_sym(g_libopus, "opus_get_version_string");

  if (p_opus_encoder_create == NULL || p_opus_encode == NULL || p_opus_decoder_create == NULL ||
      p_opus_decode == NULL || p_opus_encoder_destroy == NULL || p_opus_decoder_destroy == NULL ||
      p_opus_get_version_string == NULL) {
    if (g_libopus != NULL) {
#if defined(_WIN32)
      FreeLibrary(g_libopus);
#else
      dlclose(g_libopus);
#endif
      g_libopus = NULL;
    }
    p_opus_encoder_create = NULL;
    p_opus_encoder_ctl = NULL;
    p_opus_encode = NULL;
    p_opus_encoder_destroy = NULL;
    p_opus_decoder_create = NULL;
    p_opus_decode = NULL;
    p_opus_decoder_destroy = NULL;
    p_opus_get_version_string = NULL;
    snprintf(g_load_error, sizeof(g_load_error),
             "libopus loaded but required symbols are missing");
    return false;
  }
  return true;
}

static bool libopus_available(void) {
  return load_libopus() && p_opus_get_version_string != NULL;
}

/* ------------------------------------------------------------------ */
/* Wrappers held by N-API externals (finalizer => zero leaks)          */
/* ------------------------------------------------------------------ */

typedef struct {
  OpusEncoder *st;
  int32_t sample_rate;
  int channels;
} EncoderWrap;

typedef struct {
  OpusDecoder *st;
  int32_t sample_rate;
  int channels;
} DecoderWrap;

static void encoder_finalizer(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  EncoderWrap *wrap = (EncoderWrap *)data;
  if (wrap != NULL) {
    if (wrap->st != NULL && p_opus_encoder_destroy != NULL) {
      p_opus_encoder_destroy(wrap->st);
    }
    free(wrap);
  }
}

static void decoder_finalizer(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  DecoderWrap *wrap = (DecoderWrap *)data;
  if (wrap != NULL) {
    if (wrap->st != NULL && p_opus_decoder_destroy != NULL) {
      p_opus_decoder_destroy(wrap->st);
    }
    free(wrap);
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

static napi_status throw_error(napi_env env, const char *msg) {
  return napi_throw_error(env, NULL, msg);
}

/* Read a JS number argument (returns false on type error). */
static bool get_number(napi_env env, napi_value value, double *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return false;
  return napi_get_value_double(env, value, out) == napi_ok;
}

static bool get_int32_arg(napi_env env, napi_value value, int32_t *out) {
  double d;
  if (!get_number(env, value, &d)) return false;
  *out = (int32_t)d;
  return true;
}

/*
 * Extract raw bytes from a Buffer or any TypedArray (Uint8Array /
 * Int16Array). Returns false if the value is none of those.
 */
static bool get_bytes(napi_env env, napi_value value, void **data, size_t *len) {
  bool is_buffer = false;
  if (napi_is_buffer(env, value, &is_buffer) == napi_ok && is_buffer) {
    return napi_get_buffer_info(env, value, data, len) == napi_ok;
  }
  bool is_arraybuffer = false;
  if (napi_is_arraybuffer(env, value, &is_arraybuffer) == napi_ok && is_arraybuffer) {
    return napi_get_arraybuffer_info(env, value, data, len) == napi_ok;
  }
  napi_typedarray_type arr_type;
  size_t arr_len = 0;
  size_t byte_offset = 0;
  napi_value arraybuffer = NULL;
  void *arr_data = NULL;
  if (napi_get_typedarray_info(env, value, &arr_type, &arr_len, &arr_data, &arraybuffer,
                               &byte_offset) == napi_ok &&
      arraybuffer != NULL) {
    size_t elem_size = 1;
    switch (arr_type) {
      case napi_int8_array:
      case napi_uint8_array:
      case napi_uint8_clamped_array:
        elem_size = 1;
        break;
      case napi_int16_array:
      case napi_uint16_array:
        elem_size = 2;
        break;
      case napi_int32_array:
      case napi_uint32_array:
      case napi_float32_array:
        elem_size = 4;
        break;
      case napi_float64_array:
      case napi_bigint64_array:
      case napi_biguint64_array:
        elem_size = 8;
        break;
      default:
        elem_size = 1;
        break;
    }
    *data = arr_data;
    *len = arr_len * elem_size;
    return true;
  }
  return false;
}

static bool get_external(napi_env env, napi_value value, void **out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_external) return false;
  return napi_get_value_external(env, value, out) == napi_ok;
}

/* ------------------------------------------------------------------ */
/* isAvailable / getVersion                                            */
/* ------------------------------------------------------------------ */

static napi_value fn_is_available(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result;
  napi_get_boolean(env, libopus_available(), &result);
  return result;
}

static napi_value fn_get_version(napi_env env, napi_callback_info info) {
  (void)info;
  if (!libopus_available()) {
    napi_value null_value;
    napi_get_null(env, &null_value);
    return null_value;
  }
  const char *version = p_opus_get_version_string();
  napi_value result;
  napi_create_string_utf8(env, version != NULL ? version : "", NAPI_AUTO_LENGTH, &result);
  return result;
}

static napi_value fn_get_load_error(napi_env env, napi_callback_info info) {
  (void)info;
  (void)load_libopus();
  napi_value result;
  napi_create_string_utf8(env, g_load_error, NAPI_AUTO_LENGTH, &result);
  return result;
}

/* ------------------------------------------------------------------ */
/* Encoder                                                             */
/* ------------------------------------------------------------------ */

static napi_value fn_create_encoder(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4] = {NULL, NULL, NULL, NULL};
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

  if (!libopus_available()) {
    throw_error(env, "libopus is not available (dlopen failed)");
    return NULL;
  }
  if (argc < 3) {
    throw_error(env, "createEncoder(sampleRate, channels, bitrateKbps) requires 3 arguments");
    return NULL;
  }

  int32_t sample_rate = 48000;
  int32_t channels = 2;
  int32_t bitrate_kbps = 32;
  int32_t application = OPUS_APPLICATION_RESTRICTED_LOWDELAY;
  if (!get_int32_arg(env, argv[0], &sample_rate) || !get_int32_arg(env, argv[1], &channels) ||
      !get_int32_arg(env, argv[2], &bitrate_kbps)) {
    throw_error(env, "createEncoder arguments must be numbers");
    return NULL;
  }
  if (argc >= 4 && argv[3] != NULL) {
    napi_valuetype type;
    if (napi_typeof(env, argv[3], &type) == napi_ok && type == napi_number) {
      get_int32_arg(env, argv[3], &application);
    }
  }
  if (channels < 1 || channels > 2) {
    throw_error(env, "opus encoder channels must be 1 or 2");
    return NULL;
  }

  int error = OPUS_OK;
  OpusEncoder *st = p_opus_encoder_create(sample_rate, (int)channels, (int)application, &error);
  if (st == NULL || error != OPUS_OK) {
    char msg[128];
    snprintf(msg, sizeof(msg), "opus_encoder_create failed (error=%d)", error);
    throw_error(env, msg);
    return NULL;
  }

  if (p_opus_encoder_ctl != NULL) {
    if (bitrate_kbps > 0) {
      p_opus_encoder_ctl(st, OPUS_SET_BITRATE_REQUEST, (int32_t)(bitrate_kbps * 1000));
    }
    p_opus_encoder_ctl(st, OPUS_SET_COMPLEXITY_REQUEST, 5);
    p_opus_encoder_ctl(st, OPUS_SET_INBAND_FEC_REQUEST, 1);
    p_opus_encoder_ctl(st, OPUS_SET_PACKET_LOSS_PERC_REQUEST, 5);
    p_opus_encoder_ctl(st, OPUS_SET_DTX_REQUEST, 0);
  }

  EncoderWrap *wrap = (EncoderWrap *)malloc(sizeof(EncoderWrap));
  if (wrap == NULL) {
    p_opus_encoder_destroy(st);
    throw_error(env, "out of memory creating opus encoder");
    return NULL;
  }
  wrap->st = st;
  wrap->sample_rate = sample_rate;
  wrap->channels = (int)channels;

  napi_value external;
  if (napi_create_external(env, wrap, encoder_finalizer, NULL, &external) != napi_ok) {
    p_opus_encoder_destroy(st);
    free(wrap);
    throw_error(env, "failed to create encoder external");
    return NULL;
  }
  return external;
}

static napi_value fn_encode_frame(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {NULL, NULL, NULL};
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) {
    throw_error(env, "encodeFrame(encoder, pcmBuffer, frameSamples?) requires at least 2 arguments");
    return NULL;
  }

  void *ext = NULL;
  if (!get_external(env, argv[0], &ext) || ext == NULL) {
    throw_error(env, "encodeFrame: invalid encoder handle");
    return NULL;
  }
  EncoderWrap *wrap = (EncoderWrap *)ext;
  if (wrap->st == NULL) {
    throw_error(env, "encodeFrame: encoder has been destroyed");
    return NULL;
  }

  void *pcm_data = NULL;
  size_t pcm_bytes = 0;
  if (!get_bytes(env, argv[1], &pcm_data, &pcm_bytes)) {
    throw_error(env, "encodeFrame: pcm must be a Buffer or TypedArray");
    return NULL;
  }

  int frame_size = 0;
  size_t bytes_per_sample = (size_t)wrap->channels * sizeof(int16_t);
  if (argc >= 3 && argv[2] != NULL) {
    napi_valuetype type;
    if (napi_typeof(env, argv[2], &type) == napi_ok && type == napi_number) {
      double fs_d = 0.0;
      if (!get_number(env, argv[2], &fs_d) || !(fs_d > 0.0) || fs_d > (double)INT32_MAX ||
          fs_d != (double)(int32_t)fs_d) {
        throw_error(env, "encodeFrame: frameSamples must be a positive 32-bit integer");
        return NULL;
      }
      frame_size = (int)(int32_t)fs_d;
    } else if (type != napi_undefined && type != napi_null) {
      throw_error(env, "encodeFrame: frameSamples must be a number");
      return NULL;
    } else {
      size_t derived = pcm_bytes / bytes_per_sample;
      if (derived == 0 || derived > (size_t)INT32_MAX) {
        throw_error(env, "encodeFrame: frameSamples must be > 0");
        return NULL;
      }
      frame_size = (int)derived;
    }
  } else {
    size_t derived = pcm_bytes / bytes_per_sample;
    if (derived == 0 || derived > (size_t)INT32_MAX) {
      throw_error(env, "encodeFrame: frameSamples must be > 0");
      return NULL;
    }
    frame_size = (int)derived;
  }
  if (frame_size <= 0) {
    throw_error(env, "encodeFrame: frameSamples must be > 0");
    return NULL;
  }
  if ((size_t)frame_size > SIZE_MAX / bytes_per_sample ||
      (size_t)frame_size * bytes_per_sample > pcm_bytes) {
    throw_error(env, "encodeFrame: pcmBuffer too small for frameSamples");
    return NULL;
  }

  /* Max Opus packet is ~1275 bytes for low-delay voice; 4000 is generous. */
  unsigned char out_buf[4000];
  int32_t encoded = p_opus_encode(wrap->st, (const int16_t *)pcm_data, frame_size, out_buf,
                                  (int32_t)sizeof(out_buf));
  if (encoded < 0) {
    char msg[128];
    snprintf(msg, sizeof(msg), "opus_encode failed (error=%d)", (int)encoded);
    throw_error(env, msg);
    return NULL;
  }

  void *copy = NULL;
  napi_value result;
  if (napi_create_buffer_copy(env, (size_t)encoded, out_buf, &copy, &result) != napi_ok) {
    throw_error(env, "encodeFrame: failed to create output buffer");
    return NULL;
  }
  return result;
}

static napi_value fn_destroy_encoder(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {NULL};
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

  napi_value result;
  napi_get_boolean(env, false, &result);
  if (argc < 1) return result;

  void *ext = NULL;
  if (!get_external(env, argv[0], &ext) || ext == NULL) return result;
  EncoderWrap *wrap = (EncoderWrap *)ext;
  if (wrap->st != NULL) {
    p_opus_encoder_destroy(wrap->st);
    wrap->st = NULL; /* finalizer will free the wrap struct only */
    napi_get_boolean(env, true, &result);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Decoder                                                             */
/* ------------------------------------------------------------------ */

static napi_value fn_create_decoder(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {NULL, NULL};
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

  if (!libopus_available()) {
    throw_error(env, "libopus is not available (dlopen failed)");
    return NULL;
  }
  if (argc < 2) {
    throw_error(env, "createDecoder(sampleRate, channels) requires 2 arguments");
    return NULL;
  }

  int32_t sample_rate = 48000;
  int32_t channels = 2;
  if (!get_int32_arg(env, argv[0], &sample_rate) || !get_int32_arg(env, argv[1], &channels)) {
    throw_error(env, "createDecoder arguments must be numbers");
    return NULL;
  }
  if (channels < 1 || channels > 2) {
    throw_error(env, "opus decoder channels must be 1 or 2");
    return NULL;
  }

  int error = OPUS_OK;
  OpusDecoder *st = p_opus_decoder_create(sample_rate, (int)channels, &error);
  if (st == NULL || error != OPUS_OK) {
    char msg[128];
    snprintf(msg, sizeof(msg), "opus_decoder_create failed (error=%d)", error);
    throw_error(env, msg);
    return NULL;
  }

  DecoderWrap *wrap = (DecoderWrap *)malloc(sizeof(DecoderWrap));
  if (wrap == NULL) {
    p_opus_decoder_destroy(st);
    throw_error(env, "out of memory creating opus decoder");
    return NULL;
  }
  wrap->st = st;
  wrap->sample_rate = sample_rate;
  wrap->channels = (int)channels;

  napi_value external;
  if (napi_create_external(env, wrap, decoder_finalizer, NULL, &external) != napi_ok) {
    p_opus_decoder_destroy(st);
    free(wrap);
    throw_error(env, "failed to create decoder external");
    return NULL;
  }
  return external;
}

static napi_value fn_decode_frame(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4] = {NULL, NULL, NULL, NULL};
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 3) {
    throw_error(env, "decodeFrame(decoder, packetBuffer|null, frameSamples, decodeFec?) requires 3 arguments");
    return NULL;
  }

  void *ext = NULL;
  if (!get_external(env, argv[0], &ext) || ext == NULL) {
    throw_error(env, "decodeFrame: invalid decoder handle");
    return NULL;
  }
  DecoderWrap *wrap = (DecoderWrap *)ext;
  if (wrap->st == NULL) {
    throw_error(env, "decodeFrame: decoder has been destroyed");
    return NULL;
  }

  int32_t frame_samples = 960;
  if (!get_int32_arg(env, argv[2], &frame_samples) || frame_samples <= 0) {
    throw_error(env, "decodeFrame: frameSamples must be a positive number");
    return NULL;
  }

  int decode_fec = 0;
  if (argc >= 4 && argv[3] != NULL) {
    napi_valuetype type;
    if (napi_typeof(env, argv[3], &type) == napi_ok && type == napi_boolean) {
      bool b = false;
      napi_get_value_bool(env, argv[3], &b);
      decode_fec = b ? 1 : 0;
    } else if (type == napi_number) {
      int32_t n = 0;
      get_int32_arg(env, argv[3], &n);
      decode_fec = n != 0 ? 1 : 0;
    }
  }

  /* Packet may be null/undefined => packet-loss concealment (PLC). */
  const unsigned char *packet = NULL;
  int32_t packet_len = 0;
  napi_valuetype packet_type;
  if (napi_typeof(env, argv[1], &packet_type) == napi_ok &&
      packet_type != napi_null && packet_type != napi_undefined) {
    void *data = NULL;
    size_t len = 0;
    if (!get_bytes(env, argv[1], &data, &len)) {
      throw_error(env, "decodeFrame: opus packet must be a Buffer/TypedArray or null");
      return NULL;
    }
    packet = (const unsigned char *)data;
    packet_len = (int32_t)len;
    if (packet_len == 0) {
      /* Empty packet == PLC, same as opus_decode(st, NULL, 0, ...) */
      packet = NULL;
    }
  }

  int16_t *pcm_out = (int16_t *)malloc(sizeof(int16_t) * (size_t)frame_samples *
                                       (size_t)wrap->channels);
  if (pcm_out == NULL) {
    throw_error(env, "out of memory decoding opus frame");
    return NULL;
  }

  int decoded = p_opus_decode(wrap->st, packet, packet_len, pcm_out, (int)frame_samples,
                              decode_fec);
  if (decoded < 0) {
    free(pcm_out);
    char msg[128];
    snprintf(msg, sizeof(msg), "opus_decode failed (error=%d)", decoded);
    throw_error(env, msg);
    return NULL;
  }

  size_t out_bytes = (size_t)decoded * (size_t)wrap->channels * sizeof(int16_t);
  void *copy = NULL;
  napi_value result;
  napi_status status = napi_create_buffer_copy(env, out_bytes, pcm_out, &copy, &result);
  free(pcm_out);
  if (status != napi_ok) {
    throw_error(env, "decodeFrame: failed to create output buffer");
    return NULL;
  }
  return result;
}

static napi_value fn_destroy_decoder(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {NULL};
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

  napi_value result;
  napi_get_boolean(env, false, &result);
  if (argc < 1) return result;

  void *ext = NULL;
  if (!get_external(env, argv[0], &ext) || ext == NULL) return result;
  DecoderWrap *wrap = (DecoderWrap *)ext;
  if (wrap->st != NULL) {
    p_opus_decoder_destroy(wrap->st);
    wrap->st = NULL; /* finalizer will free the wrap struct only */
    napi_get_boolean(env, true, &result);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Module init                                                         */
/* ------------------------------------------------------------------ */

static napi_value init(napi_env env, napi_value exports) {
  /* Eagerly try to load libopus so isAvailable() is accurate. */
  (void)load_libopus();

  struct {
    const char *name;
    napi_callback fn;
  } functions[] = {
      {"isAvailable", fn_is_available},
      {"getVersion", fn_get_version},
      {"getLoadError", fn_get_load_error},
      {"createEncoder", fn_create_encoder},
      {"encodeFrame", fn_encode_frame},
      {"destroyEncoder", fn_destroy_encoder},
      {"createDecoder", fn_create_decoder},
      {"decodeFrame", fn_decode_frame},
      {"destroyDecoder", fn_destroy_decoder},
      {NULL, NULL},
  };

  for (int i = 0; functions[i].name != NULL; i++) {
    napi_value fn;
    if (napi_create_function(env, functions[i].name, NAPI_AUTO_LENGTH, functions[i].fn, NULL,
                             &fn) != napi_ok) {
      return NULL;
    }
    napi_set_named_property(env, exports, functions[i].name, fn);
  }
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
