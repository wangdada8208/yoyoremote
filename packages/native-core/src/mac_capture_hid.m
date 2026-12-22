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
#include <pthread.h>
#include <stdatomic.h>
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
#import <CoreMedia/CoreMedia.h>
#if __has_include(<ScreenCaptureKit/ScreenCaptureKit.h>)
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#define YOYO_HAS_SCK_HEADERS 1
#else
#define YOYO_HAS_SCK_HEADERS 0
#endif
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

/* Refcounted async completion state shared between a waiting thread and a
 * ScreenCaptureKit completion block under MRC (-fno-objc-arc). Both sides own
 * one reference (initial ref_count == 2) so a wait timeout never frees the
 * semaphore or shared result pointers before a late XPC callback completes. */
typedef struct YoyoSckAsyncResult {
    atomic_int ref_count;
    pthread_mutex_t lock;
    dispatch_semaphore_t sem;
    bool completed;
    void *obj;   /* retained ObjC object or CGImageRef */
    void *err;   /* retained NSError * */
    bool obj_is_cgimage;
} YoyoSckAsyncResult;

static YoyoSckAsyncResult *yoyo_sck_result_create(bool obj_is_cgimage) {
    YoyoSckAsyncResult *r = (YoyoSckAsyncResult *)calloc(1, sizeof(YoyoSckAsyncResult));
    if (!r) return NULL;
    atomic_init(&r->ref_count, 2);
    pthread_mutex_init(&r->lock, NULL);
    r->sem = dispatch_semaphore_create(0);
    if (!r->sem) {
        pthread_mutex_destroy(&r->lock);
        free(r);
        return NULL;
    }
    r->obj_is_cgimage = obj_is_cgimage;
    return r;
}

static void yoyo_sck_result_release(YoyoSckAsyncResult *r) {
    if (!r) return;
    if (atomic_fetch_sub(&r->ref_count, 1) == 1) {
        @autoreleasepool {
            if (r->obj) {
                if (r->obj_is_cgimage) {
                    CGImageRelease((CGImageRef)r->obj);
                } else {
                    [(id)r->obj release];
                }
                r->obj = NULL;
            }
            if (r->err) {
                [(id)r->err release];
                r->err = NULL;
            }
        }
        if (r->sem) {
            dispatch_release(r->sem);
            r->sem = NULL;
        }
        pthread_mutex_destroy(&r->lock);
        free(r);
    }
}

#if YOYO_HAS_SCK_HEADERS
API_AVAILABLE(macos(14.0))
static SCShareableContent *yoyo_sck_fetch_shareable_content(NSError **out_err) {
    if (out_err) *out_err = nil;
    if (NSClassFromString(@"SCShareableContent") == nil) return nil;
    YoyoSckAsyncResult *res = yoyo_sck_result_create(false);
    if (!res) return nil;
    [SCShareableContent getShareableContentWithCompletionHandler:^(SCShareableContent *content, NSError *err) {
        pthread_mutex_lock(&res->lock);
        if (content) res->obj = (void *)[content retain];
        if (err) res->err = (void *)[err retain];
        res->completed = true;
        pthread_mutex_unlock(&res->lock);
        dispatch_semaphore_signal(res->sem);
        yoyo_sck_result_release(res);
    }];
    long waited = dispatch_semaphore_wait(res->sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));
    SCShareableContent *shareable = nil;
    NSError *contentErr = nil;
    pthread_mutex_lock(&res->lock);
    if (waited == 0 && res->completed) {
        shareable = (SCShareableContent *)res->obj;
        res->obj = NULL;
        contentErr = (NSError *)res->err;
        res->err = NULL;
    }
    pthread_mutex_unlock(&res->lock);
    yoyo_sck_result_release(res);
    if (out_err) {
        *out_err = contentErr;
    } else if (contentErr) {
        [contentErr release];
    }
    return shareable;
}

API_AVAILABLE(macos(14.0))
static CGImageRef yoyo_sck_capture_filter_image(SCContentFilter *filter, SCStreamConfiguration *cfg) {
    if (!filter || !cfg || NSClassFromString(@"SCScreenshotManager") == nil) return NULL;
    YoyoSckAsyncResult *res = yoyo_sck_result_create(true);
    if (!res) return NULL;
    [SCScreenshotManager captureImageWithFilter:filter
                                  configuration:cfg
                              completionHandler:^(CGImageRef image, NSError *err) {
        pthread_mutex_lock(&res->lock);
        if (image) res->obj = (void *)CGImageRetain(image);
        if (err) res->err = (void *)[err retain];
        res->completed = true;
        pthread_mutex_unlock(&res->lock);
        dispatch_semaphore_signal(res->sem);
        yoyo_sck_result_release(res);
    }];
    long waited = dispatch_semaphore_wait(res->sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));
    CGImageRef out_img = NULL;
    pthread_mutex_lock(&res->lock);
    if (waited == 0 && res->completed) {
        out_img = (CGImageRef)res->obj;
        res->obj = NULL;
    }
    pthread_mutex_unlock(&res->lock);
    yoyo_sck_result_release(res);
    return out_img;
}

API_AVAILABLE(macos(14.0))
static CGImageRef sck_grab_display_image(CGDirectDisplayID displayId) {
    if (NSClassFromString(@"SCScreenshotManager") == nil ||
        NSClassFromString(@"SCShareableContent") == nil ||
        NSClassFromString(@"SCContentFilter") == nil ||
        NSClassFromString(@"SCStreamConfiguration") == nil) {
        return NULL;
    }
    @autoreleasepool {
        SCShareableContent *shareable = yoyo_sck_fetch_shareable_content(NULL);
        if (!shareable) return NULL;
        SCDisplay *target = nil;
        for (SCDisplay *d in shareable.displays) {
            if (d.displayID == displayId) {
                target = d;
                break;
            }
        }
        if (!target && shareable.displays.count > 0 && displayId == CGMainDisplayID()) {
            target = shareable.displays[0];
        }
        if (!target) {
            [shareable release];
            return NULL;
        }
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:target excludingWindows:@[]];
        [shareable release];
        if (!filter) return NULL;

        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        size_t pw = CGDisplayPixelsWide(displayId);
        size_t ph = CGDisplayPixelsHigh(displayId);
        if (pw == 0 || ph == 0) {
            float scale = filter.pointPixelScale > 0.0f ? filter.pointPixelScale : 1.0f;
            CGRect cr = filter.contentRect;
            pw = (size_t)llround(cr.size.width * (double)scale);
            ph = (size_t)llround(cr.size.height * (double)scale);
        }
        if (pw > 0 && ph > 0) {
            cfg.width = pw;
            cfg.height = ph;
        }
        cfg.showsCursor = YES;
        cfg.scalesToFit = NO;
        cfg.capturesAudio = NO;

        CGImageRef img = yoyo_sck_capture_filter_image(filter, cfg);
        [cfg release];
        [filter release];
        return img;
    }
}

API_AVAILABLE(macos(14.0))
static CGImageRef sck_grab_window_image(CGWindowID windowId) {
    if (NSClassFromString(@"SCScreenshotManager") == nil ||
        NSClassFromString(@"SCShareableContent") == nil ||
        NSClassFromString(@"SCContentFilter") == nil ||
        NSClassFromString(@"SCStreamConfiguration") == nil) {
        return NULL;
    }
    @autoreleasepool {
        SCShareableContent *shareable = yoyo_sck_fetch_shareable_content(NULL);
        if (!shareable) return NULL;
        SCWindow *target = nil;
        for (SCWindow *w in shareable.windows) {
            if (w.windowID == windowId) {
                target = w;
                break;
            }
        }
        if (!target) {
            [shareable release];
            return NULL;
        }
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:target];
        CGRect winFrame = target.frame;
        [shareable release];
        if (!filter) return NULL;

        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        float scale = filter.pointPixelScale > 0.0f ? filter.pointPixelScale : 1.0f;
        CGRect cr = filter.contentRect;
        double logicalW = cr.size.width > 0 ? cr.size.width : winFrame.size.width;
        double logicalH = cr.size.height > 0 ? cr.size.height : winFrame.size.height;
        size_t pw = (size_t)llround(logicalW * (double)scale);
        size_t ph = (size_t)llround(logicalH * (double)scale);
        if (pw > 0 && ph > 0) {
            cfg.width = pw;
            cfg.height = ph;
        }
        cfg.showsCursor = NO;
        cfg.scalesToFit = NO;
        cfg.capturesAudio = NO;

        CGImageRef img = yoyo_sck_capture_filter_image(filter, cfg);
        [cfg release];
        [filter release];
        return img;
    }
}
#endif /* YOYO_HAS_SCK_HEADERS */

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
    bool screen_granted = CGPreflightScreenCaptureAccess() != 0;
    set_prop(env, obj, "screenCaptureGranted", js_bool(env, screen_granted));
    set_prop(env, obj, "screenRecordingPermission", js_string(env, screen_granted ? "granted" : "denied"));
    bool sck_available = false;
    if (@available(macOS 13.0, *)) {
        sck_available = (NSClassFromString(@"SCStream") != nil);
    }
    set_prop(env, obj, "screenCaptureKitAvailable", js_bool(env, sck_available));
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

    CGImageRef img = NULL;
    const char *api = "CGDisplayCreateImage";
#if YOYO_HAS_SCK_HEADERS
    if (@available(macOS 14.0, *)) {
        img = sck_grab_display_image(ctx->displayId);
        api = "SCScreenshotManager";
    } else
#endif
    {
        img = dyn_cg_display_create_image(ctx->displayId);
        api = "CGDisplayCreateImage";
        if (!img) {
            /* Fallback: whole-screen window-list image for this display. */
            CGRect rect = CGDisplayBounds(ctx->displayId);
            img = dyn_cg_window_list_create_image(rect, kCGWindowListOptionOnScreenOnly,
                                                  kCGNullWindowID, kCGWindowImageDefault);
            api = "CGWindowListCreateImage";
        }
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
    CGImageRef img = NULL;
    const char *api = "CGWindowListCreateImage(window)";
#if YOYO_HAS_SCK_HEADERS
    if (@available(macOS 14.0, *)) {
        img = sck_grab_window_image(window_id);
        api = "SCScreenshotManager(window)";
    } else
#endif
    {
        img = dyn_cg_window_list_create_image(CGRectNull, kCGWindowListOptionIncludingWindow,
                                              window_id, kCGWindowImageDefault);
        api = "CGWindowListCreateImage(window)";
    }
    if (!img) {
        return throw_err(env, "grabWindowRgba: no image for window (permission or bad window id?)");
    }
    return image_to_frame(env, img, api);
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

#define YOYO_MAC_UNICODE_CHUNK 20

static napi_value fn_inject_unicode_text(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "injectUnicodeText: (text) required");
    }
    napi_valuetype ts = napi_undefined;
    if (napi_typeof(env, argv[0], &ts) != napi_ok || ts != napi_string) {
        return throw_err(env, "injectUnicodeText: text must be a string");
    }
    size_t u16_len = 0;
    if (napi_get_value_string_utf16(env, argv[0], NULL, 0, &u16_len) != napi_ok) {
        return throw_err(env, "injectUnicodeText: failed to measure UTF-16 string");
    }
    if (u16_len == 0) {
        return js_bool(env, true);
    }
    if (u16_len > 4096) {
        return throw_err(env, "injectUnicodeText: text exceeds maximum length");
    }
    char16_t *u16_buf = (char16_t *)malloc((u16_len + 1) * sizeof(char16_t));
    if (!u16_buf) {
        return throw_err(env, "injectUnicodeText: out of memory");
    }
    size_t copied = 0;
    if (napi_get_value_string_utf16(env, argv[0], u16_buf, u16_len + 1, &copied) != napi_ok) {
        free(u16_buf);
        return throw_err(env, "injectUnicodeText: failed to read UTF-16 string");
    }
    bool all_ok = true;
    size_t offset = 0;
    while (offset < copied) {
        size_t chunk_len = copied - offset;
        if (chunk_len > YOYO_MAC_UNICODE_CHUNK) {
            chunk_len = YOYO_MAC_UNICODE_CHUNK;
            /* Avoid splitting a UTF-16 surrogate pair across chunk boundaries. */
            uint16_t last = (uint16_t)u16_buf[offset + chunk_len - 1];
            if (last >= 0xD800u && last <= 0xDBFFu && chunk_len > 1) {
                chunk_len -= 1;
            }
        }
        UniChar chunk[YOYO_MAC_UNICODE_CHUNK];
        for (size_t i = 0; i < chunk_len; i++) {
            chunk[i] = (UniChar)u16_buf[offset + i];
        }
        CGEventRef down_ev = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)0, true);
        if (down_ev) {
            CGEventKeyboardSetUnicodeString(down_ev, (UniCharCount)chunk_len, chunk);
        }
        bool ok_down = post_event(down_ev);
        CGEventRef up_ev = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)0, false);
        if (up_ev) {
            CGEventKeyboardSetUnicodeString(up_ev, (UniCharCount)chunk_len, chunk);
        }
        bool ok_up = post_event(up_ev);
        if (!ok_down || !ok_up) all_ok = false;
        offset += chunk_len;
    }
    free(u16_buf);
    return js_bool(env, all_ok);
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
/* ScreenCaptureKit system audio capture (48 kHz stereo s16le)        */
/* ------------------------------------------------------------------ */

#define YOYO_MAC_AUDIO_SAMPLE_RATE   48000
#define YOYO_MAC_AUDIO_CHANNELS      2
#define YOYO_MAC_AUDIO_FRAME_SAMPLES 960
#define YOYO_MAC_AUDIO_FRAME_BYTES   (YOYO_MAC_AUDIO_FRAME_SAMPLES * YOYO_MAC_AUDIO_CHANNELS * 2)
#define YOYO_MAC_AUDIO_RING_CAPACITY (YOYO_MAC_AUDIO_FRAME_BYTES * 32)
#define YOYO_MAC_MAX_AUDIO_HANDLES   16

typedef struct MacAudioCtx {
    pthread_mutex_t ring_lock;
    bool ring_lock_init;
    unsigned char *ring_buf;
    size_t ring_cap;
    size_t ring_read;
    size_t ring_write;
    size_t ring_count;
    atomic_bool closed;
    void *stream_obj;   /* SCStream * (retained under MRC) */
    void *delegate_obj; /* YoyoSckAudioOutput * (retained under MRC) */
    dispatch_queue_t audio_queue;
} MacAudioCtx;

static pthread_mutex_t g_mac_audio_reg_lock = PTHREAD_MUTEX_INITIALIZER;
static MacAudioCtx *g_mac_audio_handles[YOYO_MAC_MAX_AUDIO_HANDLES];
static int g_mac_audio_handle_count = 0;

static void mac_audio_reg_add(MacAudioCtx *ctx) {
    pthread_mutex_lock(&g_mac_audio_reg_lock);
    if (g_mac_audio_handle_count < YOYO_MAC_MAX_AUDIO_HANDLES) {
        g_mac_audio_handles[g_mac_audio_handle_count++] = ctx;
    }
    pthread_mutex_unlock(&g_mac_audio_reg_lock);
}

static void mac_audio_reg_remove(MacAudioCtx *ctx) {
    pthread_mutex_lock(&g_mac_audio_reg_lock);
    for (int i = 0; i < g_mac_audio_handle_count; i++) {
        if (g_mac_audio_handles[i] == ctx) {
            g_mac_audio_handles[i] = g_mac_audio_handles[g_mac_audio_handle_count - 1];
            g_mac_audio_handles[g_mac_audio_handle_count - 1] = NULL;
            g_mac_audio_handle_count--;
            break;
        }
    }
    pthread_mutex_unlock(&g_mac_audio_reg_lock);
}

static int16_t mac_float_to_s16(float v) {
    if (!(v == v)) return 0;
    if (v > 1.0f) v = 1.0f;
    if (v < -1.0f) v = -1.0f;
    int32_t s = (int32_t)lrintf(v * 32767.0f);
    if (s > 32767) s = 32767;
    if (s < -32768) s = -32768;
    return (int16_t)s;
}

static void mac_audio_ring_push(MacAudioCtx *ctx, const unsigned char *data, size_t len) {
    if (!ctx || !data || len == 0) return;
    pthread_mutex_lock(&ctx->ring_lock);
    if (!ctx->ring_buf || atomic_load(&ctx->closed)) {
        pthread_mutex_unlock(&ctx->ring_lock);
        return;
    }
    if (len >= ctx->ring_cap) {
        data += (len - ctx->ring_cap);
        len = ctx->ring_cap;
        ctx->ring_read = 0;
        ctx->ring_write = 0;
        ctx->ring_count = 0;
    }
    size_t free_space = ctx->ring_cap - ctx->ring_count;
    if (len > free_space) {
        size_t drop = len - free_space;
        ctx->ring_read = (ctx->ring_read + drop) % ctx->ring_cap;
        ctx->ring_count -= drop;
    }
    size_t first = ctx->ring_cap - ctx->ring_write;
    if (first > len) first = len;
    memcpy(ctx->ring_buf + ctx->ring_write, data, first);
    if (len > first) {
        memcpy(ctx->ring_buf, data + first, len - first);
    }
    ctx->ring_write = (ctx->ring_write + len) % ctx->ring_cap;
    ctx->ring_count += len;
    pthread_mutex_unlock(&ctx->ring_lock);
}

static bool mac_audio_ring_pop_frame(MacAudioCtx *ctx, unsigned char *out, size_t frame_bytes) {
    if (!ctx || !out || frame_bytes == 0) return false;
    bool ok = false;
    pthread_mutex_lock(&ctx->ring_lock);
    if (ctx->ring_buf && !atomic_load(&ctx->closed) && ctx->ring_count >= frame_bytes) {
        size_t first = ctx->ring_cap - ctx->ring_read;
        if (first > frame_bytes) first = frame_bytes;
        memcpy(out, ctx->ring_buf + ctx->ring_read, first);
        if (frame_bytes > first) {
            memcpy(out + first, ctx->ring_buf, frame_bytes - first);
        }
        ctx->ring_read = (ctx->ring_read + frame_bytes) % ctx->ring_cap;
        ctx->ring_count -= frame_bytes;
        ok = true;
    }
    pthread_mutex_unlock(&ctx->ring_lock);
    return ok;
}

#if YOYO_HAS_SCK_HEADERS
API_AVAILABLE(macos(13.0))
@interface YoyoSckAudioOutput : NSObject <SCStreamOutput, SCStreamDelegate> {
    atomic_uintptr_t _ctx_ptr;
}
- (instancetype)initWithContext:(MacAudioCtx *)ctx;
- (void)detachContext;
@end

@implementation YoyoSckAudioOutput

- (instancetype)initWithContext:(MacAudioCtx *)ctx {
    self = [super init];
    if (self) {
        atomic_init(&_ctx_ptr, (uintptr_t)ctx);
    }
    return self;
}

- (void)detachContext {
    atomic_store(&_ctx_ptr, (uintptr_t)0);
}

- (void)stream:(SCStream *)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
                   ofType:(SCStreamOutputType)type {
    (void)stream;
    MacAudioCtx *ctx = (MacAudioCtx *)atomic_load(&_ctx_ptr);
    if (!ctx || atomic_load(&ctx->closed)) return;
    if (type != SCStreamOutputTypeAudio) return;
    if (!CMSampleBufferIsValid(sampleBuffer) || !CMSampleBufferDataIsReady(sampleBuffer)) return;

    CMFormatDescriptionRef fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer);
    if (!fmtDesc) return;
    const AudioStreamBasicDescription *asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc);
    if (!asbd || asbd->mChannelsPerFrame == 0) return;
    if (asbd->mSampleRate <= 0.0 ||
        fabs(asbd->mSampleRate - (double)YOYO_MAC_AUDIO_SAMPLE_RATE) > 1.0) {
        return;
    }

    CMItemCount numFrames = CMSampleBufferGetNumSamples(sampleBuffer);
    if (numFrames <= 0) return;

    size_t ablSize = 0;
    OSStatus st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sampleBuffer, &ablSize, NULL, 0, NULL, NULL, 0, NULL);
    if (st != noErr || ablSize == 0) return;

    AudioBufferList *abl = (AudioBufferList *)malloc(ablSize);
    if (!abl) return;
    CMBlockBufferRef blockBuf = NULL;
    st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sampleBuffer, NULL, abl, ablSize, NULL, NULL,
        kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &blockBuf);
    if (st != noErr) {
        free(abl);
        if (blockBuf) CFRelease(blockBuf);
        return;
    }

    bool isFloat = (asbd->mFormatFlags & kAudioFormatFlagIsFloat) != 0;
    bool isNonInterleaved = (asbd->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    UInt32 ch = asbd->mChannelsPerFrame;
    UInt32 bps = asbd->mBitsPerChannel;

    /* Clamp numFrames against mDataByteSize so short buffers never read out of bounds. */
    size_t availL = 0;
    size_t availR = 0;
    if (isFloat && bps == 32) {
        if (isNonInterleaved) {
            if (abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
                availL = (size_t)abl->mBuffers[0].mDataByteSize / sizeof(float);
            }
            if (abl->mNumberBuffers >= 2 && abl->mBuffers[1].mData) {
                availR = (size_t)abl->mBuffers[1].mDataByteSize / sizeof(float);
            }
            if ((size_t)numFrames > availL) numFrames = (CMItemCount)availL;
        } else if (abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
            size_t frameBytes = (size_t)ch * sizeof(float);
            availL = frameBytes > 0 ? ((size_t)abl->mBuffers[0].mDataByteSize / frameBytes) : 0;
            if ((size_t)numFrames > availL) numFrames = (CMItemCount)availL;
        } else {
            numFrames = 0;
        }
    } else if (!isFloat && bps == 16) {
        if (isNonInterleaved) {
            if (abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
                availL = (size_t)abl->mBuffers[0].mDataByteSize / sizeof(int16_t);
            }
            if (abl->mNumberBuffers >= 2 && abl->mBuffers[1].mData) {
                availR = (size_t)abl->mBuffers[1].mDataByteSize / sizeof(int16_t);
            }
            if ((size_t)numFrames > availL) numFrames = (CMItemCount)availL;
        } else if (abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
            size_t frameBytes = (size_t)ch * sizeof(int16_t);
            availL = frameBytes > 0 ? ((size_t)abl->mBuffers[0].mDataByteSize / frameBytes) : 0;
            if ((size_t)numFrames > availL) numFrames = (CMItemCount)availL;
        } else {
            numFrames = 0;
        }
    }

    int16_t scratch[512 * 2];
    CMItemCount offset = 0;
    while (offset < numFrames) {
        CMItemCount chunk = numFrames - offset;
        if (chunk > 512) chunk = 512;
        if (isFloat && bps == 32) {
            if (isNonInterleaved && abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
                const float *left = (const float *)abl->mBuffers[0].mData;
                const float *right = (abl->mNumberBuffers >= 2 && abl->mBuffers[1].mData)
                                         ? (const float *)abl->mBuffers[1].mData
                                         : NULL;
                for (CMItemCount i = 0; i < chunk; i++) {
                    size_t idx = (size_t)(offset + i);
                    float l = (idx < availL) ? left[idx] : 0.0f;
                    float r = (right && idx < availR) ? right[idx] : l;
                    scratch[i * 2] = mac_float_to_s16(l);
                    scratch[i * 2 + 1] = mac_float_to_s16(r);
                }
            } else if (abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
                const float *fp = (const float *)abl->mBuffers[0].mData;
                for (CMItemCount i = 0; i < chunk; i++) {
                    size_t base = (size_t)(offset + i) * (size_t)ch;
                    float l = fp[base];
                    float r = (ch >= 2) ? fp[base + 1] : l;
                    scratch[i * 2] = mac_float_to_s16(l);
                    scratch[i * 2 + 1] = mac_float_to_s16(r);
                }
            } else {
                memset(scratch, 0, (size_t)chunk * 4u);
            }
        } else if (!isFloat && bps == 16) {
            if (isNonInterleaved && abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
                const int16_t *left = (const int16_t *)abl->mBuffers[0].mData;
                const int16_t *right = (abl->mNumberBuffers >= 2 && abl->mBuffers[1].mData)
                                           ? (const int16_t *)abl->mBuffers[1].mData
                                           : NULL;
                for (CMItemCount i = 0; i < chunk; i++) {
                    size_t idx = (size_t)(offset + i);
                    int16_t l = (idx < availL) ? left[idx] : 0;
                    int16_t r = (right && idx < availR) ? right[idx] : l;
                    scratch[i * 2] = l;
                    scratch[i * 2 + 1] = r;
                }
            } else if (abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
                const int16_t *sp = (const int16_t *)abl->mBuffers[0].mData;
                for (CMItemCount i = 0; i < chunk; i++) {
                    size_t base = (size_t)(offset + i) * (size_t)ch;
                    int16_t l = sp[base];
                    int16_t r = (ch >= 2) ? sp[base + 1] : l;
                    scratch[i * 2] = l;
                    scratch[i * 2 + 1] = r;
                }
            } else {
                memset(scratch, 0, (size_t)chunk * 4u);
            }
        } else {
            memset(scratch, 0, (size_t)chunk * 4u);
        }
        mac_audio_ring_push(ctx, (const unsigned char *)scratch, (size_t)chunk * 4u);
        offset += chunk;
    }

    free(abl);
    if (blockBuf) CFRelease(blockBuf);
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    (void)error;
}

@end
#endif /* YOYO_HAS_SCK_HEADERS */

static void mac_audio_cleanup(MacAudioCtx *ctx) {
    if (!ctx || atomic_exchange(&ctx->closed, true)) return;
    mac_audio_reg_remove(ctx);

#if YOYO_HAS_SCK_HEADERS
    if (@available(macOS 13.0, *)) {
        SCStream *stream = (SCStream *)ctx->stream_obj;
        YoyoSckAudioOutput *delegate = (YoyoSckAudioOutput *)ctx->delegate_obj;
        ctx->stream_obj = NULL;
        ctx->delegate_obj = NULL;
        if (delegate) {
            [delegate detachContext];
        }
        if (stream) {
            YoyoSckAsyncResult *stopRes = yoyo_sck_result_create(false);
            if (stopRes) {
                [stream stopCaptureWithCompletionHandler:^(NSError *err) {
                    (void)err;
                    pthread_mutex_lock(&stopRes->lock);
                    stopRes->completed = true;
                    pthread_mutex_unlock(&stopRes->lock);
                    dispatch_semaphore_signal(stopRes->sem);
                    yoyo_sck_result_release(stopRes);
                }];
                dispatch_semaphore_wait(stopRes->sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)));
                yoyo_sck_result_release(stopRes);
            }
            if (delegate) {
                [stream removeStreamOutput:delegate type:SCStreamOutputTypeAudio error:nil];
            }
            [stream release];
        }
        if (delegate) {
            [delegate release];
        }
    }
#endif

    if (ctx->audio_queue) {
        /* Drain any in-flight callback before freeing ring buffer. */
        dispatch_sync(ctx->audio_queue, ^{});
        dispatch_release(ctx->audio_queue);
        ctx->audio_queue = NULL;
    }
    if (ctx->ring_lock_init) {
        pthread_mutex_lock(&ctx->ring_lock);
        free(ctx->ring_buf);
        ctx->ring_buf = NULL;
        ctx->ring_count = 0;
        pthread_mutex_unlock(&ctx->ring_lock);
        pthread_mutex_destroy(&ctx->ring_lock);
        ctx->ring_lock_init = false;
    } else if (ctx->ring_buf) {
        free(ctx->ring_buf);
        ctx->ring_buf = NULL;
    }
}

static void mac_audio_env_cleanup(void *arg) {
    (void)arg;
    MacAudioCtx *snapshot[YOYO_MAC_MAX_AUDIO_HANDLES];
    int count = 0;
    pthread_mutex_lock(&g_mac_audio_reg_lock);
    count = g_mac_audio_handle_count;
    for (int i = 0; i < count; i++) snapshot[i] = g_mac_audio_handles[i];
    pthread_mutex_unlock(&g_mac_audio_reg_lock);
    for (int i = 0; i < count; i++) {
        mac_audio_cleanup(snapshot[i]);
    }
}

static void mac_audio_finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    MacAudioCtx *ctx = (MacAudioCtx *)data;
    mac_audio_cleanup(ctx);
    free(ctx);
}

static MacAudioCtx *unwrap_mac_audio(napi_env env, napi_value v) {
    void *p = NULL;
    if (!v || napi_unwrap(env, v, &p) != napi_ok) return NULL;
    return (MacAudioCtx *)p;
}

static napi_value fn_open_audio_capture(napi_env env, napi_callback_info info) {
    (void)info;
#if !YOYO_HAS_SCK_HEADERS
    return throw_err(env, "openAudioCapture: ScreenCaptureKit SDK headers unavailable at build time");
#else
    if (!CGPreflightScreenCaptureAccess()) {
        return throw_err(env, "openAudioCapture: Screen Recording permission denied");
    }
    if (@available(macOS 13.0, *)) {
        if (NSClassFromString(@"SCStream") == nil) {
            return throw_err(env, "openAudioCapture: ScreenCaptureKit framework unavailable at runtime");
        }
        @autoreleasepool {
            YoyoSckAsyncResult *contentRes = yoyo_sck_result_create(false);
            if (!contentRes) {
                return throw_err(env, "openAudioCapture: out of memory");
            }
            [SCShareableContent getShareableContentWithCompletionHandler:^(SCShareableContent *content, NSError *err) {
                pthread_mutex_lock(&contentRes->lock);
                if (content) contentRes->obj = (void *)[content retain];
                if (err) contentRes->err = (void *)[err retain];
                contentRes->completed = true;
                pthread_mutex_unlock(&contentRes->lock);
                dispatch_semaphore_signal(contentRes->sem);
                yoyo_sck_result_release(contentRes);
            }];
            long waited = dispatch_semaphore_wait(contentRes->sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));
            SCShareableContent *shareable = nil;
            NSError *contentErr = nil;
            pthread_mutex_lock(&contentRes->lock);
            if (waited == 0 && contentRes->completed) {
                shareable = (SCShareableContent *)contentRes->obj;
                contentRes->obj = NULL;
                contentErr = (NSError *)contentRes->err;
                contentRes->err = NULL;
            }
            pthread_mutex_unlock(&contentRes->lock);
            yoyo_sck_result_release(contentRes);
            if (waited != 0 || !shareable || shareable.displays.count == 0) {
                char msg[256];
                const char *desc = waited != 0
                                       ? "SCShareableContent timed out"
                                       : (contentErr ? [[contentErr localizedDescription] UTF8String] : "no shareable display");
                snprintf(msg, sizeof(msg), "openAudioCapture: SCShareableContent failed (%s)", desc ? desc : "unknown");
                if (shareable) [shareable release];
                if (contentErr) [contentErr release];
                return throw_err(env, msg);
            }

            SCDisplay *display = shareable.displays[0];
            SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
            [shareable release];
            if (contentErr) [contentErr release];
            if (!filter) {
                return throw_err(env, "openAudioCapture: SCContentFilter init failed");
            }

            SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
            cfg.capturesAudio = YES;
            cfg.excludesCurrentProcessAudio = NO;
            cfg.sampleRate = YOYO_MAC_AUDIO_SAMPLE_RATE;
            cfg.channelCount = YOYO_MAC_AUDIO_CHANNELS;
            cfg.width = 2;
            cfg.height = 2;
            cfg.minimumFrameInterval = CMTimeMake(1, 1);

            MacAudioCtx *ctx = (MacAudioCtx *)calloc(1, sizeof(MacAudioCtx));
            if (!ctx) {
                [cfg release];
                [filter release];
                return throw_err(env, "openAudioCapture: out of memory");
            }
            atomic_init(&ctx->closed, false);
            ctx->ring_cap = YOYO_MAC_AUDIO_RING_CAPACITY;
            ctx->ring_buf = (unsigned char *)calloc(1, ctx->ring_cap);
            if (!ctx->ring_buf) {
                free(ctx);
                [cfg release];
                [filter release];
                return throw_err(env, "openAudioCapture: ring buffer allocation failed");
            }
            pthread_mutex_init(&ctx->ring_lock, NULL);
            ctx->ring_lock_init = true;
            ctx->audio_queue = dispatch_queue_create("com.yoyoremote.sck.audio", DISPATCH_QUEUE_SERIAL);

            YoyoSckAudioOutput *delegate = [[YoyoSckAudioOutput alloc] initWithContext:ctx];
            SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:delegate];
            [cfg release];
            [filter release];
            if (!stream) {
                [delegate detachContext];
                [delegate release];
                mac_audio_cleanup(ctx);
                free(ctx);
                return throw_err(env, "openAudioCapture: SCStream init failed");
            }

            NSError *addErr = nil;
            BOOL added = [stream addStreamOutput:delegate
                                            type:SCStreamOutputTypeAudio
                              sampleHandlerQueue:ctx->audio_queue
                                           error:&addErr];
            if (!added) {
                char msg[256];
                const char *desc = addErr ? [[addErr localizedDescription] UTF8String] : "addStreamOutput failed";
                snprintf(msg, sizeof(msg), "openAudioCapture: %s", desc ? desc : "addStreamOutput failed");
                [stream release];
                [delegate detachContext];
                [delegate release];
                mac_audio_cleanup(ctx);
                free(ctx);
                return throw_err(env, msg);
            }

            YoyoSckAsyncResult *startRes = yoyo_sck_result_create(false);
            if (!startRes) {
                [stream removeStreamOutput:delegate type:SCStreamOutputTypeAudio error:nil];
                [stream release];
                [delegate detachContext];
                [delegate release];
                mac_audio_cleanup(ctx);
                free(ctx);
                return throw_err(env, "openAudioCapture: out of memory");
            }
            [stream startCaptureWithCompletionHandler:^(NSError *err) {
                pthread_mutex_lock(&startRes->lock);
                if (err) startRes->err = (void *)[err retain];
                startRes->completed = true;
                pthread_mutex_unlock(&startRes->lock);
                dispatch_semaphore_signal(startRes->sem);
                yoyo_sck_result_release(startRes);
            }];
            long sw = dispatch_semaphore_wait(startRes->sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));
            NSError *startErr = nil;
            pthread_mutex_lock(&startRes->lock);
            if (sw == 0 && startRes->completed) {
                startErr = (NSError *)startRes->err;
                startRes->err = NULL;
            }
            pthread_mutex_unlock(&startRes->lock);
            yoyo_sck_result_release(startRes);
            if (sw != 0 || startErr != nil) {
                char msg[256];
                const char *desc = sw != 0
                                       ? "startCapture timed out"
                                       : (startErr ? [[startErr localizedDescription] UTF8String] : "startCapture failed");
                snprintf(msg, sizeof(msg), "openAudioCapture: %s", desc ? desc : "startCapture failed");
                if (startErr) [startErr release];
                [stream removeStreamOutput:delegate type:SCStreamOutputTypeAudio error:nil];
                [stream release];
                [delegate detachContext];
                [delegate release];
                mac_audio_cleanup(ctx);
                free(ctx);
                return throw_err(env, msg);
            }

            ctx->stream_obj = (void *)stream;
            ctx->delegate_obj = (void *)delegate;
            mac_audio_reg_add(ctx);

            napi_value obj;
            napi_create_object(env, &obj);
            if (napi_wrap(env, obj, ctx, mac_audio_finalize, NULL, NULL) != napi_ok) {
                mac_audio_cleanup(ctx);
                free(ctx);
                return throw_err(env, "openAudioCapture: napi_wrap failed");
            }
            set_prop(env, obj, "sampleRate", js_uint32(env, YOYO_MAC_AUDIO_SAMPLE_RATE));
            set_prop(env, obj, "channels", js_uint32(env, YOYO_MAC_AUDIO_CHANNELS));
            set_prop(env, obj, "frameSamples", js_uint32(env, YOYO_MAC_AUDIO_FRAME_SAMPLES));
            set_prop(env, obj, "frameBytes", js_uint32(env, YOYO_MAC_AUDIO_FRAME_BYTES));
            return obj;
        }
    }
    return throw_err(env, "openAudioCapture: requires macOS 13.0 or newer");
#endif
}

static napi_value fn_read_audio_frame(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "readAudioFrame: handle required");
    }
    MacAudioCtx *ctx = unwrap_mac_audio(env, argv[0]);
    if (!ctx || atomic_load(&ctx->closed)) {
        return throw_err(env, "readAudioFrame: audio capture is closed or invalid");
    }
    unsigned char frame[YOYO_MAC_AUDIO_FRAME_BYTES];
    if (!mac_audio_ring_pop_frame(ctx, frame, YOYO_MAC_AUDIO_FRAME_BYTES)) {
        napi_value nul;
        napi_get_null(env, &nul);
        return nul;
    }
    void *buf_data = NULL;
    napi_value buf;
    if (napi_create_buffer_copy(env, YOYO_MAC_AUDIO_FRAME_BYTES, frame, &buf_data, &buf) != napi_ok) {
        return throw_err(env, "readAudioFrame: buffer creation failed");
    }
    return buf;
}

static napi_value fn_close_audio_capture(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "closeAudioCapture: handle required");
    }
    MacAudioCtx *ctx = unwrap_mac_audio(env, argv[0]);
    if (!ctx) return js_bool(env, false);
    mac_audio_cleanup(ctx);
    return js_bool(env, true);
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
    EXPORT_FN("injectUnicodeText", fn_inject_unicode_text);
    EXPORT_FN("injectPen", fn_inject_pen);
    EXPORT_FN("setPrivacyCurtain", fn_set_privacy_curtain);
    EXPORT_FN("setHostMute", fn_set_host_mute);
    EXPORT_FN("openAudioCapture", fn_open_audio_capture);
    EXPORT_FN("readAudioFrame", fn_read_audio_frame);
    EXPORT_FN("closeAudioCapture", fn_close_audio_capture);
    EXPORT_FN("setDisplayMode", fn_set_display_mode);
    EXPORT_FN("restoreDisplayModes", fn_restore_display_modes);
    napi_value ver;
    napi_create_string_utf8(env, ADDON_VERSION, NAPI_AUTO_LENGTH, &ver);
    napi_set_named_property(env, exports, "version", ver);
    napi_add_env_cleanup_hook(env, mac_audio_env_cleanup, NULL);
    return exports;
}

NAPI_MODULE(yoyo_macos, fn_init)
