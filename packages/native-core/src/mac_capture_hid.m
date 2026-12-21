/*
 * yoyo_macos — real macOS screen capture + HID input injection + privacy
 * curtain + host mute + display-mode control, as a Node-API (N-API v8)
 * addon (`yoyo_macos.node`, built by `packages/native-core/build-macos.mjs`).
 *
 * Canonical build line (macOS only):
 *   clang -ObjC -O3 -fPIC -shared -undefined dynamic_lookup \
 *     -I<node-include> src/mac_capture_hid.m -o build/yoyo_macos.node \
 *     -framework CoreGraphics -framework CoreFoundation \
 *     -framework ApplicationServices -framework AppKit \
 *     -framework CoreAudio -framework AudioToolbox
 *
 * Capture:
 *   - probeCapabilities() reports the real display list
 *     (CGGetActiveDisplayList, logical points + pixel size +
 *     backingScaleFactor for Retina), the real TCC state
 *     (CGPreflightScreenCaptureAccess for Screen Recording,
 *     AXIsProcessTrusted for Accessibility) and the CoreAudio default
 *     output device.
 *   - openCapture/grabFrameRgba use CGDisplayCreateImage with a
 *     CGWindowListCreateImage full-screen fallback; pixels are extracted
 *     through a CGBitmapContext into tight RGBA8888.
 *   - listWindows/grabWindowRgba enumerate with
 *     CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly) and
 *     capture a single window via
 *     CGWindowListCreateImage(..., kCGWindowListOptionIncludingWindow,
 *     windowId, ...).
 *   (CGDisplayCreateImage / CGWindowListCreateImage are deprecated in
 *   macOS 14 in favour of ScreenCaptureKit, but remain functional; the
 *   deprecation is a warning, not an error, with this build line.)
 *
 * Input injection:
 *   CGEventCreateMouseEvent / CGEventCreateScrollWheelEvent /
 *   CGEventCreateKeyboardEvent posted at kCGHIDEventTap. Takes effect
 *   system-wide once the host process is Accessibility-trusted.
 *
 * Privacy curtain:
 *   Borderless black NSWindow at NSScreenSaverWindowLevel with
 *   setSharingType:NSWindowSharingNone — excluded from screen capture
 *   and window sharing on macOS. Created/disposed on the main thread.
 *
 * Host mute:
 *   CoreAudio kAudioDevicePropertyMute on the default output device;
 *   the pre-mute state is saved and restored when unmuting.
 *
 * Display modes:
 *   CGDisplayCopyAllDisplayModes + CGDisplaySetDisplayMode; the
 *   original modes are retained and restored by restoreDisplayModes().
 */
#define NAPI_VERSION 8

#include <node_api.h>

#include <dispatch/dispatch.h>
#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreGraphics/CoreGraphics.h>
#include <dlfcn.h>

/* Runtime lookup helpers so macOS 15+/26 SDKs (which mark legacy
 * CGDisplayCreateImage / CGWindowListCreateImage unavailable at compile
 * time in favor of ScreenCaptureKit) still compile cleanly with zero
 * warnings while keeping live symbol resolution where present. */
typedef CGImageRef (*fn_cg_display_create_image_t)(CGDirectDisplayID);
typedef CGImageRef (*fn_cg_window_list_create_image_t)(
    CGRect, CGWindowListOption, CGWindowID, CGWindowImageOption);

static CGImageRef dyn_cg_display_create_image(CGDirectDisplayID displayId) {
    fn_cg_display_create_image_t fn =
        (fn_cg_display_create_image_t)dlsym(RTLD_DEFAULT, "CGDisplayCreateImage");
    return fn ? fn(displayId) : NULL;
}

static CGImageRef dyn_cg_window_list_create_image(
    CGRect rect, CGWindowListOption listOpt, CGWindowID wid, CGWindowImageOption imgOpt) {
    fn_cg_window_list_create_image_t fn =
        (fn_cg_window_list_create_image_t)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    return fn ? fn(rect, listOpt, wid, imgOpt) : NULL;
}

#define ADDON_VERSION "yoyo_macos/1 napi8 coregraphics-coreaudio-appkit"

/* ------------------------------------------------------------------ */
/* N-API helpers                                                      */
/* ------------------------------------------------------------------ */

static napi_value throw_err(napi_env env, const char *msg) {
    napi_throw_error(env, NULL, msg);
    return NULL;
}

static napi_value js_bool(napi_env env, bool b) {
    napi_value out;
    napi_get_boolean(env, b, &out);
    return out;
}

static napi_value js_int32(napi_env env, int32_t v) {
    napi_value out;
    napi_create_int32(env, v, &out);
    return out;
}

static napi_value js_uint32(napi_env env, uint32_t v) {
    napi_value out;
    napi_create_double(env, (double)v, &out);
    return out;
}

static napi_value js_double(napi_env env, double v) {
    napi_value out;
    napi_create_double(env, v, &out);
    return out;
}

static napi_value js_string(napi_env env, const char *s) {
    napi_value out;
    napi_create_string_utf8(env, s ? s : "", NAPI_AUTO_LENGTH, &out);
    return out;
}

static void set_prop(napi_env env, napi_value obj, const char *name, napi_value val) {
    if (obj && val) napi_set_named_property(env, obj, name, val);
}

static bool get_double(napi_env env, napi_value v, double *out) {
    return v && napi_get_value_double(env, v, out) == napi_ok;
}

static bool get_bool(napi_env env, napi_value v, bool *out) {
    return v && napi_get_value_bool(env, v, out) == napi_ok;
}

/* ------------------------------------------------------------------ */
/* Display helpers                                                    */
/* ------------------------------------------------------------------ */

/* backingScaleFactor: pixel width / logical width (2.0 on Retina). */
static double display_backing_scale(CGDirectDisplayID id) {
    CGRect bounds = CGDisplayBounds(id);
    double pixels = (double)CGDisplayPixelsWide(id);
    if (bounds.size.width > 0) {
        double scale = pixels / bounds.size.width;
        if (scale > 0) return scale;
    }
    return 1.0;
}

static bool display_is_active(CGDirectDisplayID id) {
    CGDirectDisplayID ids[64];
    uint32_t count = 0;
    if (CGGetActiveDisplayList(64, ids, &count) != kCGErrorSuccess) return false;
    for (uint32_t i = 0; i < count; i++) {
        if (ids[i] == id) return true;
    }
    return false;
}

/* ------------------------------------------------------------------ */
/* CGImage -> tight RGBA8888 JS frame (always releases the image)     */
/* ------------------------------------------------------------------ */

static napi_value image_to_frame(napi_env env, CGImageRef img, const char *api_name) {
    size_t w = CGImageGetWidth(img);
    size_t h = CGImageGetHeight(img);
    if (w == 0 || h == 0 || w > (SIZE_MAX / 4) / h) {
        CGImageRelease(img);
        return throw_err(env, "capture: empty or oversized image");
    }
    size_t len = w * h * 4;
    unsigned char *rgba = (unsigned char *)calloc(1, len);
    if (!rgba) {
        CGImageRelease(img);
        return throw_err(env, "capture: out of memory");
    }
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = cs ? CGBitmapContextCreate(
                                 rgba, w, h, 8, w * 4, cs,
                                 (CGBitmapInfo)(kCGImageAlphaPremultipliedLast |
                                                kCGBitmapByteOrder32Big))
                          : NULL;
    if (!ctx) {
        free(rgba);
        if (cs) CGColorSpaceRelease(cs);
        CGImageRelease(img);
        return throw_err(env, "capture: CGBitmapContextCreate failed");
    }
    /* kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big lays the
     * pixels out as R,G,B,A in memory — tight RGBA8888 throughout. */
    CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)w, (CGFloat)h), img);
    CGContextRelease(ctx);
    if (cs) CGColorSpaceRelease(cs);
    CGImageRelease(img);

    void *buf_data = NULL;
    napi_value buf;
    napi_status st = napi_create_buffer_copy(env, len, rgba, &buf_data, &buf);
    free(rgba);
    if (st != napi_ok) return throw_err(env, "capture: buffer creation failed");

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "width", js_uint32(env, (uint32_t)w));
    set_prop(env, obj, "height", js_uint32(env, (uint32_t)h));
    set_prop(env, obj, "data", buf);
    set_prop(env, obj, "bytesPerLine", js_uint32(env, (uint32_t)(w * 4)));
    set_prop(env, obj, "api", js_string(env, api_name));
    return obj;
}

/* ------------------------------------------------------------------ */
/* CoreAudio helpers                                                  */
/* ------------------------------------------------------------------ */

static AudioDeviceID default_output_device(void) {
    AudioDeviceID dev = 0;
    AudioObjectPropertyAddress addr = {kAudioHardwarePropertyDefaultOutputDevice,
                                       kAudioObjectPropertyScopeGlobal,
                                       kAudioObjectPropertyElementMain};
    UInt32 size = sizeof(dev);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &dev) != noErr) {
        return 0;
    }
    return dev;
}

static void default_output_device_name(AudioDeviceID dev, char *buf, size_t cap) {
    if (cap) buf[0] = '\0';
    if (!dev || !cap) return;
    AudioObjectPropertyAddress addr = {kAudioObjectPropertyName,
                                       kAudioObjectPropertyScopeGlobal,
                                       kAudioObjectPropertyElementMain};
    CFStringRef cf = NULL;
    UInt32 size = sizeof(CFStringRef);
    if (AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, &cf) != noErr || !cf) return;
    if (CFGetTypeID(cf) == CFStringGetTypeID()) {
        CFStringGetCString(cf, buf, cap, kCFStringEncodingUTF8);
    }
    CFRelease(cf);
}

static OSStatus mute_get(AudioDeviceID dev, UInt32 *out) {
    AudioObjectPropertyAddress addr = {kAudioDevicePropertyMute,
                                       kAudioObjectPropertyScopeOutput,
                                       kAudioObjectPropertyElementMain};
    UInt32 size = sizeof(UInt32);
    OSStatus st = AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, out);
    if (st != noErr) {
        addr.mScope = kAudioObjectPropertyScopeGlobal;
        size = sizeof(UInt32);
        st = AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, out);
    }
    return st;
}

static OSStatus mute_set(AudioDeviceID dev, UInt32 value) {
    AudioObjectPropertyAddress addr = {kAudioDevicePropertyMute,
                                       kAudioObjectPropertyScopeOutput,
                                       kAudioObjectPropertyElementMain};
    OSStatus st = AudioObjectSetPropertyData(dev, &addr, 0, NULL, sizeof(UInt32), &value);
    if (st != noErr) {
        addr.mScope = kAudioObjectPropertyScopeGlobal;
        st = AudioObjectSetPropertyData(dev, &addr, 0, NULL, sizeof(UInt32), &value);
    }
    return st;
}

/* Saved pre-mute state, restored on the next setHostMute(false). */
static bool g_mute_saved = false;
static UInt32 g_mute_saved_value = 0;
static AudioDeviceID g_mute_device = 0;

/* ------------------------------------------------------------------ */
/* probeCapabilities                                                  */
/* ------------------------------------------------------------------ */

static napi_value fn_probe_capabilities(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "platform", js_string(env, "darwin"));
    set_prop(env, obj, "version", js_string(env, ADDON_VERSION));
    const char *osv = [[[NSProcessInfo processInfo] operatingSystemVersionString] UTF8String];
    set_prop(env, obj, "osVersion", js_string(env, osv ? osv : ""));

    CGDirectDisplayID ids[64];
    uint32_t count = 0;
    CGError err = CGGetActiveDisplayList(64, ids, &count);
    CGDirectDisplayID main_id = CGMainDisplayID();
    napi_value arr;
    napi_create_array_with_length(env, err == kCGErrorSuccess ? (size_t)count : 0, &arr);
    if (err == kCGErrorSuccess) {
        for (uint32_t i = 0; i < count; i++) {
            CGDirectDisplayID id = ids[i];
            CGRect bounds = CGDisplayBounds(id);
            napi_value d;
            napi_create_object(env, &d);
            set_prop(env, d, "displayId", js_uint32(env, (uint32_t)id));
            set_prop(env, d, "width", js_double(env, (double)bounds.size.width));
            set_prop(env, d, "height", js_double(env, (double)bounds.size.height));
            set_prop(env, d, "pixelWidth", js_uint32(env, (uint32_t)CGDisplayPixelsWide(id)));
            set_prop(env, d, "pixelHeight", js_uint32(env, (uint32_t)CGDisplayPixelsHigh(id)));
            set_prop(env, d, "backingScaleFactor", js_double(env, display_backing_scale(id)));
            set_prop(env, d, "isMain", js_bool(env, id == main_id));
            set_prop(env, d, "isBuiltin", js_bool(env, CGDisplayIsBuiltin(id) != 0));
            napi_value b;
            napi_create_object(env, &b);
            set_prop(env, b, "x", js_double(env, (double)bounds.origin.x));
            set_prop(env, b, "y", js_double(env, (double)bounds.origin.y));
            set_prop(env, b, "width", js_double(env, (double)bounds.size.width));
            set_prop(env, b, "height", js_double(env, (double)bounds.size.height));
            set_prop(env, d, "bounds", b);
            napi_set_element(env, arr, (uint32_t)i, d);
        }
    }
    set_prop(env, obj, "displays", arr);
    set_prop(env, obj, "mainDisplayId", js_uint32(env, (uint32_t)main_id));
    set_prop(env, obj, "screenCaptureGranted", js_bool(env, CGPreflightScreenCaptureAccess() != 0));
    set_prop(env, obj, "accessibilityTrusted", js_bool(env, AXIsProcessTrusted() != 0));
    AudioDeviceID dev = default_output_device();
    char namebuf[256] = "";
    if (dev) default_output_device_name(dev, namebuf, sizeof(namebuf));
    set_prop(env, obj, "audioDefaultOutputDeviceId", js_uint32(env, (uint32_t)dev));
    set_prop(env, obj, "audioDefaultOutputDeviceName", js_string(env, namebuf));
    return obj;
}

/* ------------------------------------------------------------------ */
/* Display capture session (openCapture / grabFrameRgba / close)      */
/* ------------------------------------------------------------------ */

typedef struct {
    CGDirectDisplayID displayId;
    bool closed;
} CaptureCtx;

static void capture_finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    free(data);
}

static CaptureCtx *unwrap_open_capture(napi_env env, napi_value v) {
    void *p = NULL;
    if (!v || napi_unwrap(env, v, &p) != napi_ok) return NULL;
    CaptureCtx *ctx = (CaptureCtx *)p;
    if (!ctx || ctx->closed) return NULL;
    return ctx;
}

static napi_value fn_open_capture(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    double dv = 0;
    if (argc >= 1) get_double(env, argv[0], &dv);
    CGDirectDisplayID id = dv > 0 ? (CGDirectDisplayID)(uint32_t)dv : CGMainDisplayID();
    if (!display_is_active(id)) {
        return throw_err(env, "openCapture: unknown or inactive display id");
    }
    CaptureCtx *ctx = (CaptureCtx *)calloc(1, sizeof(CaptureCtx));
    if (!ctx) return throw_err(env, "openCapture: out of memory");
    ctx->displayId = id;
    ctx->closed = false;
    napi_value obj;
    napi_create_object(env, &obj);
    if (napi_wrap(env, obj, ctx, capture_finalize, NULL, NULL) != napi_ok) {
        free(ctx);
        return throw_err(env, "openCapture: failed to wrap handle");
    }
    set_prop(env, obj, "displayId", js_uint32(env, (uint32_t)id));
    set_prop(env, obj, "width", js_uint32(env, (uint32_t)CGDisplayPixelsWide(id)));
    set_prop(env, obj, "height", js_uint32(env, (uint32_t)CGDisplayPixelsHigh(id)));
    set_prop(env, obj, "backingScaleFactor", js_double(env, display_backing_scale(id)));
    return obj;
}

static napi_value fn_grab_frame_rgba(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "grabFrameRgba: handle required");
    }
    CaptureCtx *ctx = unwrap_open_capture(env, argv[0]);
    if (!ctx) return throw_err(env, "grabFrameRgba: capture is closed or invalid");

    CGImageRef img = dyn_cg_display_create_image(ctx->displayId);
    const char *api = "CGDisplayCreateImage";
    if (!img) {
        /* Fallback: whole-screen window-list image for this display. */
        CGRect rect = CGDisplayBounds(ctx->displayId);
        img = dyn_cg_window_list_create_image(rect, kCGWindowListOptionOnScreenOnly,
                                              kCGNullWindowID, kCGWindowImageDefault);
        api = "CGWindowListCreateImage";
    }
    if (!img) {
        return throw_err(env, "grabFrameRgba: capture failed (grant Screen Recording permission?)");
    }
    return image_to_frame(env, img, api);
}

static napi_value fn_close_capture(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "closeCapture: handle required");
    }
    void *p = NULL;
    if (napi_unwrap(env, argv[0], &p) != napi_ok || !p) {
        return throw_err(env, "closeCapture: invalid handle");
    }
    CaptureCtx *ctx = (CaptureCtx *)p;
    ctx->closed = true; /* idempotent; the N-API finalizer frees the ctx */
    return js_bool(env, true);
}

/* ------------------------------------------------------------------ */
/* Window enumeration + single-window capture                         */
/* ------------------------------------------------------------------ */

static bool dict_get_double(CFDictionaryRef d, CFStringRef key, double *out) {
    CFTypeRef v = d ? CFDictionaryGetValue(d, key) : NULL;
    if (!v || CFGetTypeID(v) != CFNumberGetTypeID()) return false;
    return CFNumberGetValue((CFNumberRef)v, kCFNumberDoubleType, out) != 0;
}

static bool dict_get_string(CFDictionaryRef d, CFStringRef key, char *buf, size_t cap) {
    CFTypeRef v = d ? CFDictionaryGetValue(d, key) : NULL;
    if (!v || CFGetTypeID(v) != CFStringGetTypeID() || !cap) return false;
    return CFStringGetCString((CFStringRef)v, buf, cap, kCFStringEncodingUTF8) != 0;
}

static napi_value fn_list_windows(napi_env env, napi_callback_info info) {
    (void)info;
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID);
    napi_value arr;
    if (!list) {
        napi_create_array_with_length(env, 0, &arr);
        return arr;
    }
    CFIndex n = CFArrayGetCount(list);
    napi_create_array_with_length(env, (size_t)n, &arr);
    for (CFIndex i = 0; i < n; i++) {
        CFDictionaryRef d = (CFDictionaryRef)CFArrayGetValueAtIndex(list, i);
        char owner[512] = "";
        char title[1024] = "";
        double wid = 0, x = 0, y = 0, w = 0, h = 0, layer = 0, alpha = 1.0;
        dict_get_string(d, kCGWindowOwnerName, owner, sizeof(owner));
        dict_get_string(d, kCGWindowName, title, sizeof(title));
        dict_get_double(d, kCGWindowNumber, &wid);
        dict_get_double(d, kCGWindowLayer, &layer);
        dict_get_double(d, kCGWindowAlpha, &alpha);
        CFDictionaryRef bounds = (CFDictionaryRef)CFDictionaryGetValue(d, kCGWindowBounds);
        if (bounds && CFGetTypeID(bounds) == CFDictionaryGetTypeID()) {
            dict_get_double(bounds, CFSTR("X"), &x);
            dict_get_double(bounds, CFSTR("Y"), &y);
            dict_get_double(bounds, CFSTR("Width"), &w);
            dict_get_double(bounds, CFSTR("Height"), &h);
        }
        bool on_screen = false;
        CFTypeRef on = CFDictionaryGetValue(d, kCGWindowIsOnscreen);
        if (on && CFGetTypeID(on) == CFBooleanGetTypeID()) {
            on_screen = CFBooleanGetValue((CFBooleanRef)on) != 0;
        }
        napi_value item;
        napi_create_object(env, &item);
        set_prop(env, item, "windowId", js_uint32(env, (uint32_t)wid));
        set_prop(env, item, "owner", js_string(env, owner));
        set_prop(env, item, "title", js_string(env, title));
        set_prop(env, item, "x", js_double(env, x));
        set_prop(env, item, "y", js_double(env, y));
        set_prop(env, item, "width", js_double(env, w));
        set_prop(env, item, "height", js_double(env, h));
        set_prop(env, item, "layer", js_double(env, layer));
        set_prop(env, item, "alpha", js_double(env, alpha));
        set_prop(env, item, "onScreen", js_bool(env, on_screen));
        napi_set_element(env, arr, (uint32_t)i, item);
    }
    CFRelease(list);
    return arr;
}

static napi_value fn_grab_window_rgba(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "grabWindowRgba: windowId required");
    }
    double dv = 0;
    if (!get_double(env, argv[0], &dv)) {
        return throw_err(env, "grabWindowRgba: windowId must be a number");
    }
    CGWindowID window_id = (CGWindowID)(uint32_t)dv;
    CGImageRef img = dyn_cg_window_list_create_image(CGRectNull, kCGWindowListOptionIncludingWindow,
                                                     window_id, kCGWindowImageDefault);
    if (!img) {
        return throw_err(env, "grabWindowRgba: no image for window (permission or bad window id?)");
    }
    return image_to_frame(env, img, "CGWindowListCreateImage(window)");
}

/* ------------------------------------------------------------------ */
/* HID input injection (CGEventPost at kCGHIDEventTap)                */
/* ------------------------------------------------------------------ */

static CGPoint current_mouse_location(void) {
    CGEventRef ev = CGEventCreate(NULL);
    CGPoint p = ev ? CGEventGetLocation(ev) : CGPointZero;
    if (ev) CFRelease(ev);
    return p;
}

static bool post_event(CGEventRef ev) {
    if (!ev) return false;
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
    return true;
}

static uint32_t g_mac_pressed_buttons = 0; /* bit 0=left, bit 1=right, bit 2=center */

static napi_value fn_inject_mouse_move(napi_env env, napi_callback_info info) {
    size_t argc = 5;
    napi_value argv[5] = {NULL, NULL, NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectMouseMove: (x, y, dx, dy, relative) required");
    }
    double x = 0, y = 0, dx = 0, dy = 0;
    bool relative = false;
    get_double(env, argv[0], &x);
    get_double(env, argv[1], &y);
    if (argc > 2) get_double(env, argv[2], &dx);
    if (argc > 3) get_double(env, argv[3], &dy);
    if (argc > 4) {
        if (!get_bool(env, argv[4], &relative)) {
            double rv = 0;
            if (get_double(env, argv[4], &rv)) relative = rv != 0;
        }
    }
    CGPoint target;
    if (relative) {
        CGPoint cur = current_mouse_location();
        target = CGPointMake(cur.x + dx, cur.y + dy);
    } else {
        target = CGPointMake(x, y);
    }
    CGEventType move_type = kCGEventMouseMoved;
    CGMouseButton move_button = kCGMouseButtonLeft;
    if (g_mac_pressed_buttons & (1u << 0)) {
        move_type = kCGEventLeftMouseDragged;
        move_button = kCGMouseButtonLeft;
    } else if (g_mac_pressed_buttons & (1u << 1)) {
        move_type = kCGEventRightMouseDragged;
        move_button = kCGMouseButtonRight;
    } else if (g_mac_pressed_buttons & (1u << 2)) {
        move_type = kCGEventOtherMouseDragged;
        move_button = kCGMouseButtonCenter;
    }
    CGEventRef ev = CGEventCreateMouseEvent(NULL, move_type, target, move_button);
    if (ev && relative) {
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaX, (int64_t)llround(dx));
        CGEventSetIntegerValueField(ev, kCGMouseEventDeltaY, (int64_t)llround(dy));
    }
    return js_bool(env, post_event(ev));
}

static napi_value fn_inject_mouse_button(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectMouseButton: (button, down) required");
    }
    double bv = 0;
    bool down = false;
    get_double(env, argv[0], &bv);
    get_bool(env, argv[1], &down);
    CGMouseButton button;
    CGEventType type;
    uint32_t mask_bit = 1u << 0;
    switch ((int32_t)bv) {
        case 1:
            button = kCGMouseButtonRight;
            type = down ? kCGEventRightMouseDown : kCGEventRightMouseUp;
            mask_bit = 1u << 1;
            break;
        case 2:
            button = kCGMouseButtonCenter;
            type = down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
            mask_bit = 1u << 2;
            break;
        default:
            button = kCGMouseButtonLeft;
            type = down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp;
            mask_bit = 1u << 0;
            break;
    }
    if (down) g_mac_pressed_buttons |= mask_bit;
    else g_mac_pressed_buttons &= ~mask_bit;
    CGEventRef ev = CGEventCreateMouseEvent(NULL, type, current_mouse_location(), button);
    return js_bool(env, post_event(ev));
}

static napi_value fn_inject_mouse_wheel(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectMouseWheel: (dx, dy) required");
    }
    double dx = 0, dy = 0;
    get_double(env, argv[0], &dx);
    get_double(env, argv[1], &dy);
    /* axis1 = vertical (dy), axis2 = horizontal (dx), pixel units. */
    CGEventRef ev = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel, 2,
                                                  (uint32_t)(int32_t)llround(dy),
                                                  (uint32_t)(int32_t)llround(dx));
    return js_bool(env, post_event(ev));
}

static napi_value fn_inject_key(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectKey: (macKeycode, down, flags) required");
    }
    double code = 0, flagv = 0;
    bool down = false;
    get_double(env, argv[0], &code);
    get_bool(env, argv[1], &down);
    if (argc > 2) get_double(env, argv[2], &flagv);
    CGEventRef ev = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)(uint32_t)code, down);
    if (ev && flagv != 0) {
        CGEventSetFlags(ev, (CGEventFlags)(uint64_t)flagv);
    }
    return js_bool(env, post_event(ev));
}

static bool mac_get_prop_double(napi_env env, napi_value obj, const char *key, double *out) {
    napi_value v;
    if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
    return napi_get_value_double(env, v, out) == napi_ok;
}

static bool mac_get_prop_bool(napi_env env, napi_value obj, const char *key, bool *out) {
    napi_value v;
    if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
    return napi_get_value_bool(env, v, out) == napi_ok;
}

static bool g_mac_pen_down = false;

static napi_value fn_inject_pen(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "injectPen: (pen) required");
    }
    double x = 0, y = 0, pressure = 0, tiltX = 0, tiltY = 0, twist = 0;
    bool tip = false, barrel = false, eraser = false;
    (void)mac_get_prop_double(env, argv[0], "x", &x);
    (void)mac_get_prop_double(env, argv[0], "y", &y);
    (void)mac_get_prop_double(env, argv[0], "pressure", &pressure);
    (void)mac_get_prop_double(env, argv[0], "tiltX", &tiltX);
    (void)mac_get_prop_double(env, argv[0], "tiltY", &tiltY);
    (void)mac_get_prop_double(env, argv[0], "twist", &twist);
    (void)mac_get_prop_bool(env, argv[0], "tip", &tip);
    (void)mac_get_prop_bool(env, argv[0], "barrel", &barrel);
    (void)mac_get_prop_bool(env, argv[0], "eraser", &eraser);

    if (pressure < 0.0) pressure = 0.0;
    if (pressure > 1.0) pressure = 1.0;
    if (tiltX < -90.0) tiltX = -90.0;
    if (tiltX > 90.0) tiltX = 90.0;
    if (tiltY < -90.0) tiltY = -90.0;
    if (tiltY > 90.0) tiltY = 90.0;
    if (twist < 0.0) twist = 0.0;
    if (twist > 359.0) twist = 359.0;

    CGMouseButton button = barrel ? kCGMouseButtonRight : kCGMouseButtonLeft;
    CGEventType type = kCGEventMouseMoved;
    if (tip) {
        if (!g_mac_pen_down) {
            type = barrel ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
            g_mac_pen_down = true;
        } else {
            type = barrel ? kCGEventRightMouseDragged : kCGEventLeftMouseDragged;
        }
    } else if (g_mac_pen_down) {
        type = barrel ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
        g_mac_pen_down = false;
    }

    CGPoint pt = CGPointMake(x, y);
    CGEventRef ev = CGEventCreateMouseEvent(NULL, type, pt, button);
    if (!ev) return js_bool(env, false);

    CGEventSetIntegerValueField(ev, kCGMouseEventSubtype, kCGEventMouseSubtypeTabletPoint);
    CGEventSetDoubleValueField(ev, kCGTabletEventPointPressure, tip ? pressure : 0.0);
    CGEventSetDoubleValueField(ev, kCGTabletEventTiltX, tiltX / 90.0);
    CGEventSetDoubleValueField(ev, kCGTabletEventTiltY, tiltY / 90.0);
    CGEventSetDoubleValueField(ev, kCGTabletEventRotation, twist);
    int64_t buttons = (tip ? 1 : 0) | (barrel ? 2 : 0) | (eraser ? 4 : 0);
    CGEventSetIntegerValueField(ev, kCGTabletEventPointButtons, buttons);
    CGEventSetIntegerValueField(ev, kCGTabletProximityEventPointerType, eraser ? 3 : 1);

    return js_bool(env, post_event(ev));
}

/* ------------------------------------------------------------------ */
/* Privacy curtain (NSWindow, capture-excluded, main thread only)     */
/* ------------------------------------------------------------------ */

@interface YoYoCurtainView : NSView
@end

@implementation YoYoCurtainView
- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    [[NSColor blackColor] set];
    NSRectFill([self bounds]);
}
@end

static NSWindow *g_curtain_window = nil;

static void curtain_apply(bool enabled) {
    @autoreleasepool {
        (void)[NSApplication sharedApplication];
        if (enabled) {
            if (g_curtain_window) {
                [g_curtain_window orderFrontRegardless];
                return;
            }
            NSRect frame = NSZeroRect;
            for (NSScreen *screen in [NSScreen screens]) {
                frame = NSUnionRect(frame, [screen frame]);
            }
            if (NSIsEmptyRect(frame)) {
                NSScreen *main = [NSScreen mainScreen];
                if (main) frame = [main frame];
            }
            NSWindow *win = [[NSWindow alloc] initWithContentRect:frame
                                                        styleMask:NSWindowStyleMaskBorderless
                                                          backing:NSBackingStoreBuffered
                                                            defer:NO];
            if (!win) return;
            YoYoCurtainView *view = [[YoYoCurtainView alloc]
                initWithFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height)];
            [win setContentView:view];
            [view release];
            [win setBackgroundColor:[NSColor blackColor]];
            [win setOpaque:YES];
            [win setHasShadow:NO];
            [win setLevel:NSScreenSaverWindowLevel];
            /* Capture-excluded: other processes' screen capture and
             * window sharing must never see the curtain. */
            [win setSharingType:NSWindowSharingNone];
            [win setIgnoresMouseEvents:YES];
            [win setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                                       NSWindowCollectionBehaviorStationary];
            [win setHidesOnDeactivate:NO];
            g_curtain_window = win; /* +1 from alloc, held by the static */
            [win orderFrontRegardless];
        } else {
            if (g_curtain_window) {
                [g_curtain_window orderOut:nil];
                [g_curtain_window close];
                [g_curtain_window release];
                g_curtain_window = nil;
            }
        }
    }
}

static napi_value fn_set_privacy_curtain(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "setPrivacyCurtain: (enabled) required");
    }
    bool enabled = false;
    get_bool(env, argv[0], &enabled);
    if ([NSThread isMainThread]) {
        curtain_apply(enabled);
    } else {
        bool en = enabled;
        dispatch_async(dispatch_get_main_queue(), ^{ curtain_apply(en); });
    }
    return js_bool(env, enabled);
}

/* ------------------------------------------------------------------ */
/* Host mute (CoreAudio, saved-state restore)                         */
/* ------------------------------------------------------------------ */

static napi_value fn_set_host_mute(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "setHostMute: (muted) required");
    }
    bool muted = false;
    get_bool(env, argv[0], &muted);

    napi_value obj;
    napi_create_object(env, &obj);
    AudioDeviceID dev = default_output_device();
    set_prop(env, obj, "deviceId", js_uint32(env, (uint32_t)dev));
    if (!dev) {
        set_prop(env, obj, "ok", js_bool(env, false));
        set_prop(env, obj, "muted", js_bool(env, muted));
        set_prop(env, obj, "previousMuted", js_bool(env, false));
        set_prop(env, obj, "error", js_string(env, "no default output device"));
        return obj;
    }
    UInt32 prev = 0;
    if (mute_get(dev, &prev) != noErr) {
        set_prop(env, obj, "ok", js_bool(env, false));
        set_prop(env, obj, "muted", js_bool(env, muted));
        set_prop(env, obj, "previousMuted", js_bool(env, false));
        set_prop(env, obj, "error", js_string(env, "cannot read mute state"));
        return obj;
    }
    UInt32 target;
    if (muted) {
        if (!g_mute_saved) {
            g_mute_saved = true;
            g_mute_saved_value = prev;
            g_mute_device = dev;
        }
        target = 1;
    } else {
        /* Restore the saved pre-mute state when we have one. */
        target = (g_mute_saved && g_mute_device == dev) ? g_mute_saved_value : 0;
        g_mute_saved = false;
    }
    OSStatus st = mute_set(dev, target);
    UInt32 now = prev;
    mute_get(dev, &now);
    set_prop(env, obj, "ok", js_bool(env, st == noErr));
    set_prop(env, obj, "muted", js_bool(env, now != 0));
    set_prop(env, obj, "previousMuted", js_bool(env, prev != 0));
    if (st != noErr) {
        set_prop(env, obj, "error", js_string(env, "AudioObjectSetPropertyData(kAudioDevicePropertyMute) failed"));
    }
    return obj;
}

/* ------------------------------------------------------------------ */
/* Display modes (enumerate, set, snapshot + restore)                 */
/* ------------------------------------------------------------------ */

#define MAX_SAVED_MODES 32
static CGDirectDisplayID g_saved_ids[MAX_SAVED_MODES];
static CGDisplayModeRef g_saved_modes[MAX_SAVED_MODES];
static int g_saved_count = 0;

static void save_current_mode(CGDirectDisplayID id) {
    for (int i = 0; i < g_saved_count; i++) {
        if (g_saved_ids[i] == id) return;
    }
    if (g_saved_count >= MAX_SAVED_MODES) return;
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(id);
    if (!mode) return;
    g_saved_ids[g_saved_count] = id;
    g_saved_modes[g_saved_count] = mode; /* +1 from Copy, released on restore */
    g_saved_count++;
}

static bool mode_matches(CGDisplayModeRef mode, uint32_t w, uint32_t h,
                         double refresh_hz, bool require_rate,
                         uint32_t *out_pw, uint32_t *out_ph, double *out_rr) {
    uint32_t pw = CGDisplayModeGetPixelWidth(mode);
    if (!pw) pw = CGDisplayModeGetWidth(mode);
    uint32_t ph = CGDisplayModeGetPixelHeight(mode);
    if (!ph) ph = CGDisplayModeGetHeight(mode);
    uint32_t lw = CGDisplayModeGetWidth(mode);
    uint32_t lh = CGDisplayModeGetHeight(mode);
    double rr = CGDisplayModeGetRefreshRate(mode);
    bool size_match = (pw == w && ph == h) || (lw == w && lh == h);
    bool rate_match = !require_rate || refresh_hz <= 0 || fabs(rr - refresh_hz) < 0.5;
    if (size_match && rate_match) {
        if (out_pw) *out_pw = pw;
        if (out_ph) *out_ph = ph;
        if (out_rr) *out_rr = rr;
        return true;
    }
    return false;
}

static napi_value fn_set_display_mode(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = {NULL, NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
        return throw_err(env, "setDisplayMode: (displayId, width, height, refreshHz) required");
    }
    double did = 0, w = 0, h = 0, hz = 0;
    get_double(env, argv[0], &did);
    get_double(env, argv[1], &w);
    get_double(env, argv[2], &h);
    if (argc > 3) get_double(env, argv[3], &hz);
    CGDirectDisplayID id = did > 0 ? (CGDirectDisplayID)(uint32_t)did : CGMainDisplayID();

    CFArrayRef modes = CGDisplayCopyAllDisplayModes(id, NULL);
    if (!modes) {
        return throw_err(env, "setDisplayMode: cannot enumerate display modes");
    }
    CGDisplayModeRef chosen = NULL;
    uint32_t cw = 0, ch = 0;
    double cr = 0;
    CFIndex n = CFArrayGetCount(modes);
    for (int pass = 0; pass < 2 && !chosen; pass++) {
        bool require_rate = pass == 0;
        for (CFIndex i = 0; i < n; i++) {
            CGDisplayModeRef mode = (CGDisplayModeRef)CFArrayGetValueAtIndex(modes, i);
            if (mode_matches(mode, (uint32_t)w, (uint32_t)h, hz, require_rate, &cw, &ch, &cr)) {
                chosen = mode;
                break;
            }
        }
    }
    if (!chosen) {
        CFRelease(modes);
        char msg[160];
        snprintf(msg, sizeof(msg), "setDisplayMode: no mode matching %ux%u@%.0fHz",
                 (unsigned)(uint32_t)w, (unsigned)(uint32_t)h, hz);
        return throw_err(env, msg);
    }
    save_current_mode(id);
    CGError err = CGDisplaySetDisplayMode(id, chosen, NULL);
    if (err != kCGErrorSuccess) {
        CFRelease(modes);
        return throw_err(env, "setDisplayMode: CGDisplaySetDisplayMode failed");
    }
    CFRelease(modes);
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "displayId", js_uint32(env, (uint32_t)id));
    set_prop(env, obj, "width", js_uint32(env, cw));
    set_prop(env, obj, "height", js_uint32(env, ch));
    set_prop(env, obj, "refreshHz", js_double(env, cr));
    return obj;
}

static napi_value fn_restore_display_modes(napi_env env, napi_callback_info info) {
    (void)info;
    int restored = 0;
    for (int i = 0; i < g_saved_count; i++) {
        if (g_saved_modes[i]) {
            if (CGDisplaySetDisplayMode(g_saved_ids[i], g_saved_modes[i], NULL) == kCGErrorSuccess) {
                restored++;
            }
            CFRelease(g_saved_modes[i]);
            g_saved_modes[i] = NULL;
        }
    }
    g_saved_count = 0;
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "restored", js_int32(env, restored));
    return obj;
}

/* ------------------------------------------------------------------ */
/* Module init                                                        */
/* ------------------------------------------------------------------ */

#define EXPORT_FN(name, fn)                                                    \
    do {                                                                       \
        napi_value f;                                                          \
        napi_create_function(env, name, NAPI_AUTO_LENGTH, fn, NULL, &f);       \
        napi_set_named_property(env, exports, name, f);                        \
    } while (0)

static napi_value fn_init(napi_env env, napi_value exports) {
    EXPORT_FN("probeCapabilities", fn_probe_capabilities);
    EXPORT_FN("openCapture", fn_open_capture);
    EXPORT_FN("grabFrameRgba", fn_grab_frame_rgba);
    EXPORT_FN("closeCapture", fn_close_capture);
    EXPORT_FN("listWindows", fn_list_windows);
    EXPORT_FN("grabWindowRgba", fn_grab_window_rgba);
    EXPORT_FN("injectMouseMove", fn_inject_mouse_move);
    EXPORT_FN("injectMouseButton", fn_inject_mouse_button);
    EXPORT_FN("injectMouseWheel", fn_inject_mouse_wheel);
    EXPORT_FN("injectKey", fn_inject_key);
    EXPORT_FN("injectPen", fn_inject_pen);
    EXPORT_FN("setPrivacyCurtain", fn_set_privacy_curtain);
    EXPORT_FN("setHostMute", fn_set_host_mute);
    EXPORT_FN("setDisplayMode", fn_set_display_mode);
    EXPORT_FN("restoreDisplayModes", fn_restore_display_modes);
    napi_value ver;
    napi_create_string_utf8(env, ADDON_VERSION, NAPI_AUTO_LENGTH, &ver);
    napi_set_named_property(env, exports, "version", ver);
    return exports;
}

NAPI_MODULE(yoyo_macos, fn_init)
