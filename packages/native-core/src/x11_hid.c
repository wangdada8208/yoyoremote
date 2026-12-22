/*
 * yoyo_x11_hid — real X11 screen capture (MIT-SHM / XGetImage) + XTest input
 * injection + Linux uinput probing, as a Node-API (N-API v8) addon.
 *
 * No X11 development headers are required: libX11.so.6, libXext.so.6 and
 * libXtst.so.6 are dlopen()ed at runtime and the exact x86_64 ABI structs
 * (XImage, XWindowAttributes, XShmSegmentInfo) are defined below. Every
 * field offset used here was verified against the shipped libraries
 * (objdump + live probes against Xvfb):
 *
 *   XImage:                width@0  height@4  xoffset@8  format@12
 *                          data@16  visual@24  scanline_pad@36  depth@40
 *                          bytes_per_line@44  bits_per_pixel@48
 *                          red/green/blue_mask@56/64/72  shmseginfo@80
 *   XWindowAttributes:     x@0  y@4  width@8  height@12  border_width@16
 *   XShmSegmentInfo:       shmseg@0  pixmap@4  offset@8  ptr@16  read_only@24
 *
 *   XShmCreateImage(dpy, visual, depth, format=ZPixmap, data, seginfo, w, h)
 *   XShmAttach(dpy, seginfo)        -- seginfo->shmseg in/out (lib allocates XID)
 *   XShmGetImage(dpy, drawable, image, x, y, plane_mask)
 *   XTestFakeMotionEvent(dpy, screen, x, y, delay)
 *   XTestFakeButtonEvent(dpy, button, is_press, delay)
 *   XTestFakeKeyEvent(dpy, keycode, is_press, delay)
 *   XQueryPointer(dpy, w, &root, &child, &rx, &ry, &wx, &wy, &mask)
 *
 * Screen capture prefers zero-copy MIT-SHM (XShmGetImage straight into
 * SysV shared memory). If the server refuses MIT-SHM attach (observed on
 * some Xvfb builds: BadAccess from ProcShmAttach), capture transparently
 * falls back to XGetImage, which still returns real pixels through the
 * socket. A recording X error handler keeps server errors (e.g.
 * BadAccess) from terminating the host process via libX11's default
 * fatal handler, so the fallback can engage cleanly.
 *
 * v12 adds true single-window capture + window enumeration + real cursor
 * shape (still zero X11 dev headers; everything via dlsym):
 *   XQueryTree(dpy, root, &root, &parent, &children, &nchildren)  (6 args)
 *   XFetchName(dpy, w, &name) / XFree(name)
 *   XGetImage(dpy, window, 0, 0, w, h, AllPlanes, ZPixmap) on the window XID
 *   XFixesGetCursorImage(dpy) via a lazy dlopen("libXfixes.so.3") (optional)
 * XWindowAttributes offsets below (incl. map_state@92) and the XFixes
 * cursor-image layout were verified live against libX11.so.6.4.0 /
 * libXfixes.so.3.1.0 on Xvfb (objdump + mapped/unmapped child window).
 */
#define NAPI_VERSION 8

#include <node_api.h>

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <sys/ipc.h>
#include <sys/shm.h>
#include <sys/stat.h>
#include <sys/types.h>

#include <linux/input.h>
#include <linux/uinput.h>

#define YOYO_MAX_TOUCH_SLOTS 10

/* ------------------------------------------------------------------ */
/* X11 ABI (no dev headers): exact standard x86_64 layouts            */
/* ------------------------------------------------------------------ */

typedef struct _XDisplay Display; /* opaque */
typedef unsigned long XWindow;    /* XID */

/* XImage prefix used by libX11/libXext (library allocates 0x88 bytes). */
typedef struct {
    int width;           /* +0x00 */
    int height;          /* +0x04 */
    int xoffset;         /* +0x08 */
    int format;          /* +0x0c — ZPixmap=2 */
    char *data;          /* +0x10 */
    void *visual;        /* +0x18 */
    int depth_screen;    /* +0x20 (screen depth copy made by libXext) */
    int scanline_pad;    /* +0x24 */
    int depth;           /* +0x28 */
    int bytes_per_line;  /* +0x2c */
    int bits_per_pixel;  /* +0x30 */
    int _pad34;          /* +0x34 */
    unsigned long red_mask;   /* +0x38 */
    unsigned long green_mask; /* +0x40 */
    unsigned long blue_mask;  /* +0x48 */
    void *shmseginfo;    /* +0x50 — XShmSegmentInfo* linked by XShmCreateImage */
    unsigned char _rest[0x88 - 0x58];
} XImageABI;

/* XShmSegmentInfo: exact standard x86_64 <X11/extensions/XShm.h> ABI:
 *   typedef struct { ShmSeg shmseg; int shmid; char *shmaddr; Bool readOnly; }
 *   +0x00 unsigned long shmseg  (X11 XID assigned by XShmAttach)
 *   +0x08 int shmid             (SysV shmid from shmget) + 4B pad
 *   +0x10 char *shmaddr         (client shmat() pointer)
 *   +0x18 int readOnly          (Bool: 0 = read/write) + 4B pad */
typedef struct {
    unsigned long shmseg; /* +0x00 */
    int shmid;            /* +0x08 */
    int _pad0c;           /* +0x0c */
    char *shmaddr;        /* +0x10 */
    int read_only;        /* +0x18 */
    int _pad1c;           /* +0x1c */
} XShmSegmentInfoABI;

/* Leading fields of XWindowAttributes. Offsets verified live against
 * libX11.so.6.4.0 on Xvfb (real child window, mapped vs unmapped):
 *   x@0 y@4 width@8 height@12 border_width@16 depth@20 visual*@24
 *   win_class@40 bit_gravity@44 win_gravity@48 backing_store@52
 *   backing_planes@56 backing_pixel@64 save_under@72 colormap@80
 *   map_installed@88 map_state@92 (0=unmapped, 1=unviewable, 2=viewable)
 * Callers pass zeroed >=128-byte buffers (libX11 writes the full struct). */
typedef struct {
    int x;              /* +0x00 */
    int y;              /* +0x04 */
    int width;          /* +0x08 */
    int height;         /* +0x0c */
    int border_width;   /* +0x10 */
    int depth;          /* +0x14 */
    void *visual;       /* +0x18 */
    long _field_20;     /* +0x20 (unused on this libX11 build) */
    int win_class;      /* +0x28 */
    int bit_gravity;    /* +0x2c */
    int win_gravity;    /* +0x30 */
    int backing_store;  /* +0x34 */
    unsigned long backing_planes; /* +0x38 */
    unsigned long backing_pixel;  /* +0x40 */
    int save_under;     /* +0x48 */
    int _pad_4c;        /* +0x4c */
    unsigned long colormap; /* +0x50 */
    int map_installed;  /* +0x58 */
    int map_state;      /* +0x5c — 0 unmapped, 1 unviewable, 2 viewable */
} XWindowAttributesHead;

/* XFixes entry points, resolved lazily from libXfixes.so.3 (optional dep:
 * getCursorShape returns null when the library/extension is unavailable). */
typedef void *(*XFixesGetCursorImageFn)(Display *);
typedef int (*XFixesQueryExtensionFn)(Display *, int *, int *);

/* Resolved libX11/libXext/libXtst entry points (via dlsym). */
typedef struct {
    Display *(*XOpenDisplay)(const char *);
    int (*XCloseDisplay)(Display *);
    unsigned long (*XDefaultRootWindow)(Display *);
    int (*XGetWindowAttributes)(Display *, XWindow, XWindowAttributesHead *);
    int (*XFlush)(Display *);
    int (*XSync)(Display *, int);
    void *(*XGetImage)(Display *, XWindow, int, int, unsigned int, unsigned int,
                       unsigned long, unsigned int);
    int (*XDestroyImage)(XImageABI *);
    int (*XSetErrorHandler)(int (*)(Display *, void *));

    int (*XShmQueryExtension)(Display *);
    XImageABI *(*XShmCreateImage)(Display *, void *, unsigned int, int, char *,
                                  XShmSegmentInfoABI *, unsigned int, unsigned int);
    int (*XShmAttach)(Display *, XShmSegmentInfoABI *);
    int (*XShmDetach)(Display *, XShmSegmentInfoABI *);
    int (*XShmGetImage)(Display *, XWindow, XImageABI *, int, int, unsigned long);

    int (*XTestFakeMotionEvent)(Display *, int, int, int, unsigned long);
    int (*XTestFakeRelativeMotionEvent)(Display *, int, int, unsigned long);
    int (*XTestFakeButtonEvent)(Display *, unsigned int, int, unsigned long);
    int (*XTestFakeKeyEvent)(Display *, unsigned int, int, unsigned long);
    int (*XQueryPointer)(Display *, XWindow, XWindow *, XWindow *, int *, int *,
                         int *, int *, unsigned int *);
    /* Optional (v12 window APIs): absence degrades listWindows only. */
    int (*XQueryTree)(Display *, XWindow, XWindow *, XWindow *, XWindow **,
                      unsigned int *);
    int (*XFetchName)(Display *, XWindow, char **);
    int (*XFree)(void *);
    /* Optional Unicode text injection via temporary keycode remapping. */
    int (*XDisplayKeycodes)(Display *, int *, int *);
    unsigned long *(*XGetKeyboardMapping)(Display *, unsigned char, int, int *);
    int (*XChangeKeyboardMapping)(Display *, int, int, unsigned long *, int);
} XLibs;

typedef struct {
    void *handle_x11;
    void *handle_xext;
    void *handle_xtst;
    XLibs lib;
    bool libs_loaded;

    Display *display;
    XWindow root;
    int width;
    int height;
    bool closed;

    bool using_shm;   /* MIT-SHM attached and believed usable */
    bool shm_failed;  /* attach/getimage failed at server; XGetImage fallback */
    int shmid;
    void *shmaddr;
    XImageABI *shm_image;      /* library-owned, data == shmaddr */
    XShmSegmentInfoABI seg;    /* embedded: stable address for lib calls */

    /* libXfixes (lazy, optional): cursor shape for YRP CURSOR_SHAPE (11). */
    void *handle_xfixes;
    XFixesGetCursorImageFn xfixes_get_cursor_image;
    XFixesQueryExtensionFn xfixes_query_extension;
    bool xfixes_probed;
    bool xfixes_present;

    /* Persistent /dev/uinput virtual stylus and multitouch devices (lazy). */
    int uinput_pen_fd;
    bool uinput_pen_tried;
    int uinput_touch_fd;
    bool uinput_touch_tried;
    int32_t uinput_touch_slots[YOYO_MAX_TOUCH_SLOTS];
} Ctx;

/* ------------------------------------------------------------------ */
/* X error recording (keep libX11 default fatal handler out of the way) */
/* ------------------------------------------------------------------ */

static int g_x_error_count = 0;
static int g_x_last_error_code = 0;
static unsigned long g_x_last_request_code = 0;

/* _XErrorEvent: type, serial, error_code, request_code, minor_code, ... */
typedef struct {
    int type;
    unsigned long serial;
    int error_code;
    unsigned long request_code;
    int minor_code;
} XErrorEventHead;

static int x_error_recorder(Display *dpy, void *event) {
    (void)dpy;
    XErrorEventHead *e = (XErrorEventHead *)event;
    g_x_error_count += 1;
    g_x_last_error_code = e->error_code;
    g_x_last_request_code = e->request_code;
    return 0; /* swallowed: callers check return values / error count */
}

static void x_errors_reset(void) {
    g_x_error_count = 0;
    g_x_last_error_code = 0;
    g_x_last_request_code = 0;
}

/* ------------------------------------------------------------------ */
/* Library loading                                                     */
/* ------------------------------------------------------------------ */

static bool sym(void **out, void *handle, const char *name) {
    void *p = dlsym(handle, name);
    if (!p) return false;
    *out = p;
    return true;
}

static bool load_libs(Ctx *ctx, char *errbuf, size_t errcap) {
    if (ctx->libs_loaded) return true;
    ctx->handle_x11 = dlopen("libX11.so.6", RTLD_NOW | RTLD_LOCAL);
    if (!ctx->handle_x11) {
        snprintf(errbuf, errcap, "dlopen libX11.so.6: %s", dlerror());
        return false;
    }
    ctx->handle_xext = dlopen("libXext.so.6", RTLD_NOW | RTLD_LOCAL);
    if (!ctx->handle_xext) {
        snprintf(errbuf, errcap, "dlopen libXext.so.6: %s", dlerror());
        return false;
    }
    ctx->handle_xtst = dlopen("libXtst.so.6", RTLD_NOW | RTLD_LOCAL);
    if (!ctx->handle_xtst) {
        snprintf(errbuf, errcap, "dlopen libXtst.so.6: %s", dlerror());
        return false;
    }
    XLibs *l = &ctx->lib;
    bool ok = true;
    ok = ok && sym((void **)&l->XOpenDisplay, ctx->handle_x11, "XOpenDisplay");
    ok = ok && sym((void **)&l->XCloseDisplay, ctx->handle_x11, "XCloseDisplay");
    ok = ok && sym((void **)&l->XDefaultRootWindow, ctx->handle_x11, "XDefaultRootWindow");
    ok = ok && sym((void **)&l->XGetWindowAttributes, ctx->handle_x11, "XGetWindowAttributes");
    ok = ok && sym((void **)&l->XFlush, ctx->handle_x11, "XFlush");
    ok = ok && sym((void **)&l->XSync, ctx->handle_x11, "XSync");
    ok = ok && sym((void **)&l->XGetImage, ctx->handle_x11, "XGetImage");
    ok = ok && sym((void **)&l->XDestroyImage, ctx->handle_x11, "XDestroyImage");
    ok = ok && sym((void **)&l->XSetErrorHandler, ctx->handle_x11, "XSetErrorHandler");

    ok = ok && sym((void **)&l->XShmQueryExtension, ctx->handle_xext, "XShmQueryExtension");
    ok = ok && sym((void **)&l->XShmCreateImage, ctx->handle_xext, "XShmCreateImage");
    ok = ok && sym((void **)&l->XShmAttach, ctx->handle_xext, "XShmAttach");
    ok = ok && sym((void **)&l->XShmDetach, ctx->handle_xext, "XShmDetach");
    ok = ok && sym((void **)&l->XShmGetImage, ctx->handle_xext, "XShmGetImage");

    ok = ok && sym((void **)&l->XTestFakeMotionEvent, ctx->handle_xtst, "XTestFakeMotionEvent");
    sym((void **)&l->XTestFakeRelativeMotionEvent, ctx->handle_xtst, "XTestFakeRelativeMotionEvent");
    ok = ok && sym((void **)&l->XTestFakeButtonEvent, ctx->handle_xtst, "XTestFakeButtonEvent");
    ok = ok && sym((void **)&l->XTestFakeKeyEvent, ctx->handle_xtst, "XTestFakeKeyEvent");
    ok = ok && sym((void **)&l->XQueryPointer, ctx->handle_x11, "XQueryPointer");
    /* Optional v12 window APIs: do not fail the whole load if absent.
     * XQueryTree on this libX11 build takes the standard 6 arguments:
     * (dpy, w, root_return, parent_return, children_return, nchildren). */
    sym((void **)&l->XQueryTree, ctx->handle_x11, "XQueryTree");
    sym((void **)&l->XFetchName, ctx->handle_x11, "XFetchName");
    sym((void **)&l->XFree, ctx->handle_x11, "XFree");
    sym((void **)&l->XDisplayKeycodes, ctx->handle_x11, "XDisplayKeycodes");
    sym((void **)&l->XGetKeyboardMapping, ctx->handle_x11, "XGetKeyboardMapping");
    sym((void **)&l->XChangeKeyboardMapping, ctx->handle_x11, "XChangeKeyboardMapping");
    if (!ok) {
        snprintf(errbuf, errcap, "dlsym failed: %s", dlerror());
        return false;
    }
    /* Recording handler: server errors must not kill the Node process. */
    if (l->XSetErrorHandler) l->XSetErrorHandler(x_error_recorder);
    ctx->libs_loaded = true;
    return true;
}

static void cleanup_shm(Ctx *ctx) {
    if (!ctx->display || !ctx->lib.XShmDetach) {
        /* Display already gone: still release local resources below. */
    } else if (ctx->shm_image && ctx->using_shm) {
        ctx->lib.XShmDetach(ctx->display, &ctx->seg);
        if (ctx->lib.XFlush) ctx->lib.XFlush(ctx->display);
    }
    if (ctx->shm_image && ctx->lib.XDestroyImage) {
        ctx->lib.XDestroyImage(ctx->shm_image);
        ctx->shm_image = NULL;
    }
    if (ctx->shmaddr) {
        shmdt(ctx->shmaddr);
        ctx->shmaddr = NULL;
    }
    if (ctx->shmid >= 0) {
        shmctl(ctx->shmid, IPC_RMID, NULL);
        ctx->shmid = -1;
    }
    ctx->using_shm = false;
}

static bool uinput_emit(int fd, uint16_t type, uint16_t code, int32_t value) {
    if (fd < 0) return false;
    struct input_event ev;
    memset(&ev, 0, sizeof(ev));
    ev.type = type;
    ev.code = code;
    ev.value = value;
    ssize_t n = write(fd, &ev, sizeof(ev));
    return n == (ssize_t)sizeof(ev);
}

static void uinput_release_pointers(Ctx *ctx) {
    if (!ctx) return;
    if (ctx->uinput_pen_fd >= 0) {
        uinput_emit(ctx->uinput_pen_fd, EV_ABS, ABS_PRESSURE, 0);
        uinput_emit(ctx->uinput_pen_fd, EV_KEY, BTN_TOUCH, 0);
        uinput_emit(ctx->uinput_pen_fd, EV_KEY, BTN_STYLUS, 0);
        uinput_emit(ctx->uinput_pen_fd, EV_KEY, BTN_TOOL_PEN, 0);
        uinput_emit(ctx->uinput_pen_fd, EV_KEY, BTN_TOOL_RUBBER, 0);
        uinput_emit(ctx->uinput_pen_fd, EV_SYN, SYN_REPORT, 0);
    }
    if (ctx->uinput_touch_fd >= 0) {
        bool any = false;
        for (int i = 0; i < YOYO_MAX_TOUCH_SLOTS; i++) {
            if (ctx->uinput_touch_slots[i] >= 0) {
                uinput_emit(ctx->uinput_touch_fd, EV_ABS, ABS_MT_SLOT, i);
                uinput_emit(ctx->uinput_touch_fd, EV_ABS, ABS_MT_TRACKING_ID, -1);
                ctx->uinput_touch_slots[i] = -1;
                any = true;
            }
        }
        if (any) {
            uinput_emit(ctx->uinput_touch_fd, EV_KEY, BTN_TOUCH, 0);
            uinput_emit(ctx->uinput_touch_fd, EV_SYN, SYN_REPORT, 0);
        }
    }
}

static void cleanup_uinput(Ctx *ctx) {
    if (!ctx) return;
    uinput_release_pointers(ctx);
    if (ctx->uinput_pen_fd >= 0) {
        (void)ioctl(ctx->uinput_pen_fd, UI_DEV_DESTROY);
        close(ctx->uinput_pen_fd);
        ctx->uinput_pen_fd = -1;
    }
    if (ctx->uinput_touch_fd >= 0) {
        (void)ioctl(ctx->uinput_touch_fd, UI_DEV_DESTROY);
        close(ctx->uinput_touch_fd);
        ctx->uinput_touch_fd = -1;
    }
}

static void cleanup_ctx(Ctx *ctx) {
    if (!ctx) return;
    cleanup_uinput(ctx);
    cleanup_shm(ctx);
    if (ctx->display && ctx->lib.XCloseDisplay) {
        ctx->lib.XCloseDisplay(ctx->display);
        ctx->display = NULL;
    }
    if (ctx->handle_xfixes) { dlclose(ctx->handle_xfixes); ctx->handle_xfixes = NULL; }
    if (ctx->handle_xtst) { dlclose(ctx->handle_xtst); ctx->handle_xtst = NULL; }
    if (ctx->handle_xext) { dlclose(ctx->handle_xext); ctx->handle_xext = NULL; }
    if (ctx->handle_x11) { dlclose(ctx->handle_x11); ctx->handle_x11 = NULL; }
    ctx->libs_loaded = false;
    ctx->closed = true;
}

static void ctx_finalizer(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    Ctx *ctx = (Ctx *)data;
    cleanup_ctx(ctx);
    free(ctx);
}

/* ------------------------------------------------------------------ */
/* N-API helpers                                                       */
/* ------------------------------------------------------------------ */

static napi_value throw_err(napi_env env, const char *msg) {
    napi_throw_error(env, NULL, msg);
    return NULL;
}

static bool get_int32(napi_env env, napi_value v, int32_t *out) {
    return napi_get_value_int32(env, v, out) == napi_ok;
}

static bool get_uint32(napi_env env, napi_value v, uint32_t *out) {
    return napi_get_value_uint32(env, v, out) == napi_ok;
}

/* Accept either the handle object ({_native: external, ...}) or the
 * external itself, so JS wrappers stay simple and robust. */
static Ctx *unwrap_ctx(napi_env env, napi_value arg) {
    if (!arg) return NULL;
    napi_valuetype t;
    if (napi_typeof(env, arg, &t) != napi_ok) return NULL;
    napi_value ext = NULL;
    if (t == napi_external) {
        ext = arg;
    } else if (t == napi_object) {
        if (napi_get_named_property(env, arg, "_native", &ext) != napi_ok) return NULL;
        napi_valuetype et;
        if (napi_typeof(env, ext, &et) != napi_ok || et != napi_external) return NULL;
    } else {
        return NULL;
    }
    void *data = NULL;
    if (napi_get_value_external(env, ext, &data) != napi_ok) return NULL;
    return (Ctx *)data;
}

static Ctx *require_open_ctx(napi_env env, napi_value arg) {
    Ctx *ctx = unwrap_ctx(env, arg);
    if (!ctx || ctx->closed || !ctx->display) return NULL;
    return ctx;
}

static napi_value js_bool(napi_env env, bool v) {
    napi_value r;
    napi_get_boolean(env, v, &r);
    return r;
}

static napi_value js_int32(napi_env env, int32_t v) {
    napi_value r;
    napi_create_int32(env, v, &r);
    return r;
}

static napi_value js_uint32(napi_env env, uint32_t v) {
    napi_value r;
    napi_create_uint32(env, v, &r);
    return r;
}

static napi_value js_string(napi_env env, const char *s) {
    napi_value r;
    napi_create_string_utf8(env, s ? s : "", NAPI_AUTO_LENGTH, &r);
    return r;
}

static void set_prop(napi_env env, napi_value obj, const char *name, napi_value v) {
    napi_set_named_property(env, obj, name, v);
}

/* ------------------------------------------------------------------ */
/* BGRA/BGR -> RGBA8888 conversion (tight, in C)                       */
/* ------------------------------------------------------------------ */

static void convert_to_rgba(const unsigned char *src, int src_stride, int bpp,
                            int width, int height, unsigned char *dst_rgba) {
    const int dst_stride = width * 4;
    if (bpp >= 30) {
        /* 32bpp BGRA/BGRX (X byte order LSBFirst): B,G,R,x -> R,G,B,255 */
        for (int y = 0; y < height; y++) {
            const unsigned char *s = src + (size_t)y * (size_t)src_stride;
            unsigned char *d = dst_rgba + (size_t)y * (size_t)dst_stride;
            for (int x = 0; x < width; x++) {
                d[0] = s[2];
                d[1] = s[1];
                d[2] = s[0];
                d[3] = 0xFF;
                s += 4;
                d += 4;
            }
        }
    } else {
        /* 24bpp BGR triplets */
        for (int y = 0; y < height; y++) {
            const unsigned char *s = src + (size_t)y * (size_t)src_stride;
            unsigned char *d = dst_rgba + (size_t)y * (size_t)dst_stride;
            for (int x = 0; x < width; x++) {
                d[0] = s[2];
                d[1] = s[1];
                d[2] = s[0];
                d[3] = 0xFF;
                s += 3;
                d += 4;
            }
        }
    }
}

/* ------------------------------------------------------------------ */
/* Exported functions                                                  */
/* ------------------------------------------------------------------ */

#define ZPIXMAP 2
#define ALL_PLANES (~0UL)

static napi_value fn_open_display(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) {
        return throw_err(env, "openDisplay: bad arguments");
    }
    char display_name[256] = {0};
    const char *name_ptr = NULL;
    if (argc >= 1 && argv[0]) {
        napi_valuetype t;
        if (napi_typeof(env, argv[0], &t) == napi_ok && t == napi_string) {
            size_t len = 0;
            napi_get_value_string_utf8(env, argv[0], display_name,
                                       sizeof(display_name), &len);
            name_ptr = display_name;
        }
    }

    Ctx *ctx = (Ctx *)calloc(1, sizeof(Ctx));
    if (!ctx) return throw_err(env, "openDisplay: out of memory");
    ctx->shmid = -1;
    ctx->uinput_pen_fd = -1;
    ctx->uinput_touch_fd = -1;
    for (int i = 0; i < YOYO_MAX_TOUCH_SLOTS; i++) {
        ctx->uinput_touch_slots[i] = -1;
    }

    char errbuf[512] = {0};
    if (!load_libs(ctx, errbuf, sizeof(errbuf))) {
        char msg[640];
        snprintf(msg, sizeof(msg), "openDisplay: %s", errbuf);
        cleanup_ctx(ctx);
        free(ctx);
        return throw_err(env, msg);
    }

    x_errors_reset();
    ctx->display = ctx->lib.XOpenDisplay(name_ptr);
    if (!ctx->display) {
        char msg[512];
        snprintf(msg, sizeof(msg), "openDisplay: XOpenDisplay(%s) failed",
                 name_ptr ? name_ptr : "(DISPLAY)");
        cleanup_ctx(ctx);
        free(ctx);
        return throw_err(env, msg);
    }

    ctx->root = ctx->lib.XDefaultRootWindow(ctx->display);

    /* Root size via XGetWindowAttributes (width@8, height@12 verified). */
    unsigned char attrbuf[256];
    memset(attrbuf, 0, sizeof(attrbuf));
    int ok_attr = ctx->lib.XGetWindowAttributes(ctx->display, ctx->root,
                                                (XWindowAttributesHead *)attrbuf);
    int *ai = (int *)attrbuf;
    ctx->width = ai[2];
    ctx->height = ai[3];
    if (!ok_attr || ctx->width <= 0 || ctx->height <= 0) {
        cleanup_ctx(ctx);
        free(ctx);
        return throw_err(env, "openDisplay: XGetWindowAttributes failed");
    }

    /* --- MIT-SHM setup (best effort; XGetImage fallback if refused) --- */
    ctx->using_shm = false;
    ctx->shm_failed = false;
    bool ext = ctx->lib.XShmQueryExtension &&
               ctx->lib.XShmQueryExtension(ctx->display) != 0;
    if (ext) {
        size_t shm_size = (size_t)ctx->width * (size_t)ctx->height * 4u;
        int shmid = shmget(IPC_PRIVATE, shm_size, IPC_CREAT | 0600);
        if (shmid >= 0) {
            void *addr = shmat(shmid, NULL, 0);
            if (addr != (void *)-1) {
                ctx->shmid = shmid;
                ctx->shmaddr = addr;
                memset(&ctx->seg, 0, sizeof(ctx->seg));
                ctx->seg.shmseg = 0;
                ctx->seg.shmid = shmid;
                ctx->seg.shmaddr = (char *)addr;
                ctx->seg.read_only = 0;

                ctx->shm_image = ctx->lib.XShmCreateImage(
                    ctx->display, NULL, 24, ZPIXMAP, (char *)addr, &ctx->seg,
                    (unsigned int)ctx->width, (unsigned int)ctx->height);
                if (ctx->shm_image) {
                    x_errors_reset();
                    int attached = ctx->lib.XShmAttach(ctx->display, &ctx->seg);
                    if (ctx->lib.XSync) ctx->lib.XSync(ctx->display, 0);
                    if (attached && g_x_error_count == 0) {
                        ctx->using_shm = true;
                    } else {
                        /* Server refused MIT-SHM: free SHM, use XGetImage. */
                        ctx->shm_failed = true;
                        ctx->lib.XDestroyImage(ctx->shm_image);
                        ctx->shm_image = NULL;
                        shmdt(addr);
                        ctx->shmaddr = NULL;
                        shmctl(shmid, IPC_RMID, NULL);
                        ctx->shmid = -1;
                        x_errors_reset();
                    }
                } else {
                    shmdt(addr);
                    ctx->shmaddr = NULL;
                    shmctl(shmid, IPC_RMID, NULL);
                    ctx->shmid = -1;
                    ctx->shm_failed = true;
                }
            } else {
                shmctl(shmid, IPC_RMID, NULL);
                ctx->shm_failed = true;
            }
        } else {
            ctx->shm_failed = true;
        }
    } else {
        ctx->shm_failed = true;
    }
    ctx->closed = false;

    napi_value ext_val;
    if (napi_create_external(env, ctx, ctx_finalizer, NULL, &ext_val) != napi_ok) {
        cleanup_ctx(ctx);
        free(ctx);
        return throw_err(env, "openDisplay: napi_create_external failed");
    }
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "_native", ext_val);
    set_prop(env, obj, "width", js_int32(env, ctx->width));
    set_prop(env, obj, "height", js_int32(env, ctx->height));
    set_prop(env, obj, "usingShm", js_bool(env, ctx->using_shm));
    set_prop(env, obj, "displayName", js_string(env, name_ptr ? name_ptr : ""));
    return obj;
}

static napi_value fn_grab_frame_rgba(napi_env env, napi_callback_info info) {
    size_t argc = 5;
    napi_value argv[5] = {NULL, NULL, NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "grabFrameRgba: handle required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "grabFrameRgba: display is closed or invalid");

    /* Optional crop: grabFrameRgba(handle[, x, y, width, height]) */
    int gx = 0, gy = 0, gw = ctx->width, gh = ctx->height;
    int32_t tmp = 0;
    if (argc >= 5) {
        if (get_int32(env, argv[1], &tmp)) gx = tmp;
        if (get_int32(env, argv[2], &tmp)) gy = tmp;
        if (get_int32(env, argv[3], &tmp)) gw = tmp;
        if (get_int32(env, argv[4], &tmp)) gh = tmp;
    }
    if (gx < 0) gx = 0;
    if (gy < 0) gy = 0;
    if (gw <= 0 || gx + gw > ctx->width) gw = ctx->width - gx;
    if (gh <= 0 || gy + gh > ctx->height) gh = ctx->height - gy;
    if (gw <= 0 || gh <= 0) return throw_err(env, "grabFrameRgba: empty region");

    size_t out_len = (size_t)gw * (size_t)gh * 4u;
    unsigned char *rgba = (unsigned char *)malloc(out_len ? out_len : 1);
    if (!rgba) return throw_err(env, "grabFrameRgba: out of memory");

    bool got = false;
    bool used_shm = false;

    if (ctx->using_shm && ctx->shm_image && gx == 0 && gy == 0 &&
        gw == ctx->width && gh == ctx->height) {
        x_errors_reset();
        int st = ctx->lib.XShmGetImage(ctx->display, ctx->root, ctx->shm_image,
                                       0, 0, ALL_PLANES);
        if (ctx->lib.XFlush) ctx->lib.XFlush(ctx->display);
        if (st && g_x_error_count == 0 && ctx->shm_image->data) {
            int bpp = ctx->shm_image->bits_per_pixel;
            int stride = ctx->shm_image->bytes_per_line;
            if (stride < gw * 4 && bpp >= 30) stride = gw * 4;
            convert_to_rgba((const unsigned char *)ctx->shm_image->data,
                            stride, bpp, gw, gh, rgba);
            got = true;
            used_shm = true;
        } else {
            /* SHM broke mid-session: tear down once, fall back below. */
            ctx->shm_failed = true;
            cleanup_shm(ctx);
            x_errors_reset();
        }
    }

    if (!got) {
        XImageABI *img = (XImageABI *)ctx->lib.XGetImage(
            ctx->display, ctx->root, gx, gy, (unsigned int)gw, (unsigned int)gh,
            ALL_PLANES, ZPIXMAP);
        if (!img || !img->data) {
            if (img && ctx->lib.XDestroyImage) ctx->lib.XDestroyImage(img);
            free(rgba);
            return throw_err(env, "grabFrameRgba: XGetImage failed");
        }
        int bpp = img->bits_per_pixel;
        int stride = img->bytes_per_line;
        if (stride <= 0) stride = (bpp >= 30 ? gw * 4 : gw * 3);
        convert_to_rgba((const unsigned char *)img->data, stride, bpp, gw, gh, rgba);
        ctx->lib.XDestroyImage(img);
        got = true;
        used_shm = ctx->using_shm;
    }
    (void)got;

    void *buf_data = NULL;
    napi_value buf;
    napi_status st = napi_create_buffer_copy(env, out_len, rgba, &buf_data, &buf);
    free(rgba);
    if (st != napi_ok) return throw_err(env, "grabFrameRgba: buffer creation failed");

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "width", js_int32(env, gw));
    set_prop(env, obj, "height", js_int32(env, gh));
    set_prop(env, obj, "data", buf);
    set_prop(env, obj, "usingShm", js_bool(env, used_shm));
    set_prop(env, obj, "bytesPerLine", js_int32(env, gw * 4));
    return obj;
}

static napi_value fn_query_pointer(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "queryPointer: handle required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "queryPointer: display is closed or invalid");

    XWindow root_ret = 0, child_ret = 0;
    int rx = 0, ry = 0, wx = 0, wy = 0;
    unsigned int mask = 0;
    int ok = ctx->lib.XQueryPointer(ctx->display, ctx->root, &root_ret, &child_ret,
                                    &rx, &ry, &wx, &wy, &mask);
    if (!ok) return throw_err(env, "queryPointer: XQueryPointer failed");

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "x", js_int32(env, rx));
    set_prop(env, obj, "y", js_int32(env, ry));
    set_prop(env, obj, "mask", js_uint32(env, mask));
    set_prop(env, obj, "rootX", js_int32(env, rx));
    set_prop(env, obj, "rootY", js_int32(env, ry));
    set_prop(env, obj, "winX", js_int32(env, wx));
    set_prop(env, obj, "winY", js_int32(env, wy));
    set_prop(env, obj, "rootWindow", js_uint32(env, (uint32_t)root_ret));
    set_prop(env, obj, "childWindow", js_uint32(env, (uint32_t)child_ret));
    return obj;
}

static napi_value fn_inject_mouse_move(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
        return throw_err(env, "injectMouseMove: (handle, x, y) required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "injectMouseMove: display is closed or invalid");
    int32_t x = 0, y = 0;
    if (!get_int32(env, argv[1], &x) || !get_int32(env, argv[2], &y)) {
        return throw_err(env, "injectMouseMove: x/y must be integers");
    }
    int st = ctx->lib.XTestFakeMotionEvent(ctx->display, -1, (int)x, (int)y, 0UL);
    if (ctx->lib.XFlush) ctx->lib.XFlush(ctx->display);
    return js_bool(env, st != 0);
}

static napi_value fn_inject_mouse_move_relative(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
        return throw_err(env, "injectMouseMoveRelative: (handle, dx, dy) required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "injectMouseMoveRelative: display is closed or invalid");
    int32_t dx = 0, dy = 0;
    if (!get_int32(env, argv[1], &dx) || !get_int32(env, argv[2], &dy)) {
        return throw_err(env, "injectMouseMoveRelative: dx/dy must be integers");
    }
    if (!ctx->lib.XTestFakeRelativeMotionEvent) {
        return js_bool(env, false);
    }
    int st = ctx->lib.XTestFakeRelativeMotionEvent(ctx->display, (int)dx, (int)dy, 0);
    if (ctx->lib.XFlush) ctx->lib.XFlush(ctx->display);
    return js_bool(env, st != 0);
}

static napi_value fn_inject_mouse_button(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
        return throw_err(env, "injectMouseButton: (handle, button, down) required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "injectMouseButton: display is closed or invalid");
    uint32_t button = 0;
    if (!get_uint32(env, argv[1], &button)) {
        return throw_err(env, "injectMouseButton: button must be an integer");
    }
    bool down = false;
    napi_get_value_bool(env, argv[2], &down);
    int st = ctx->lib.XTestFakeButtonEvent(ctx->display, button, down ? 1 : 0, 0);
    if (ctx->lib.XFlush) ctx->lib.XFlush(ctx->display);
    return js_bool(env, st != 0);
}

static napi_value fn_inject_keycode(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
        return throw_err(env, "injectKeycode: (handle, keycode, down) required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "injectKeycode: display is closed or invalid");
    uint32_t keycode = 0;
    if (!get_uint32(env, argv[1], &keycode)) {
        return throw_err(env, "injectKeycode: keycode must be an integer");
    }
    bool down = false;
    napi_get_value_bool(env, argv[2], &down);
    int st = ctx->lib.XTestFakeKeyEvent(ctx->display, keycode, down ? 1 : 0, 0);
    if (ctx->lib.XFlush) ctx->lib.XFlush(ctx->display);
    return js_bool(env, st != 0);
}

static size_t decode_utf8_codepoint(const unsigned char *s, size_t len, uint32_t *out_cp) {
    if (len == 0) return 0;
    unsigned char b0 = s[0];
    if (b0 < 0x80u) {
        *out_cp = (uint32_t)b0;
        return 1;
    }
    if ((b0 & 0xE0u) == 0xC0u && len >= 2 && (s[1] & 0xC0u) == 0x80u) {
        uint32_t cp = ((uint32_t)(b0 & 0x1Fu) << 6) | (uint32_t)(s[1] & 0x3Fu);
        *out_cp = (cp >= 0x80u) ? cp : 0xFFFDu;
        return 2;
    }
    if ((b0 & 0xF0u) == 0xE0u && len >= 3 &&
        (s[1] & 0xC0u) == 0x80u && (s[2] & 0xC0u) == 0x80u) {
        uint32_t cp = ((uint32_t)(b0 & 0x0Fu) << 12) |
                      ((uint32_t)(s[1] & 0x3Fu) << 6) |
                      (uint32_t)(s[2] & 0x3Fu);
        *out_cp = (cp >= 0x800u && (cp < 0xD800u || cp > 0xDFFFu)) ? cp : 0xFFFDu;
        return 3;
    }
    if ((b0 & 0xF8u) == 0xF0u && len >= 4 &&
        (s[1] & 0xC0u) == 0x80u && (s[2] & 0xC0u) == 0x80u && (s[3] & 0xC0u) == 0x80u) {
        uint32_t cp = ((uint32_t)(b0 & 0x07u) << 18) |
                      ((uint32_t)(s[1] & 0x3Fu) << 12) |
                      ((uint32_t)(s[2] & 0x3Fu) << 6) |
                      (uint32_t)(s[3] & 0x3Fu);
        *out_cp = (cp >= 0x10000u && cp <= 0x10FFFFu) ? cp : 0xFFFDu;
        return 4;
    }
    *out_cp = 0xFFFDu;
    return 1;
}

static unsigned long codepoint_to_x11_keysym(uint32_t cp) {
    if (cp == '\n' || cp == '\r') return 0xFF0DUL; /* XK_Return */
    if (cp == '\t') return 0xFF09UL;               /* XK_Tab */
    if ((cp >= 0x20u && cp <= 0x7Eu) || (cp >= 0xA0u && cp <= 0xFFu)) {
        return (unsigned long)cp;
    }
    if (cp >= 0x100u && cp <= 0x10FFFFu) {
        return 0x01000000UL | (unsigned long)cp;
    }
    return 0UL;
}

static napi_value fn_inject_unicode_text(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectUnicodeText: (handle, text) required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "injectUnicodeText: display is closed or invalid");
    napi_valuetype ts = napi_undefined;
    if (napi_typeof(env, argv[1], &ts) != napi_ok || ts != napi_string) {
        return throw_err(env, "injectUnicodeText: text must be a string");
    }
    size_t utf8_len = 0;
    if (napi_get_value_string_utf8(env, argv[1], NULL, 0, &utf8_len) != napi_ok) {
        return throw_err(env, "injectUnicodeText: failed to measure UTF-8 string");
    }
    if (utf8_len == 0) {
        return js_bool(env, true);
    }
    if (utf8_len > 16384) {
        return throw_err(env, "injectUnicodeText: text exceeds maximum length");
    }
    if (!ctx->lib.XDisplayKeycodes || !ctx->lib.XGetKeyboardMapping ||
        !ctx->lib.XChangeKeyboardMapping || !ctx->lib.XFree) {
        return js_bool(env, false);
    }
    char *utf8_buf = (char *)malloc(utf8_len + 1);
    if (!utf8_buf) {
        return throw_err(env, "injectUnicodeText: out of memory");
    }
    size_t copied = 0;
    if (napi_get_value_string_utf8(env, argv[1], utf8_buf, utf8_len + 1, &copied) != napi_ok) {
        free(utf8_buf);
        return throw_err(env, "injectUnicodeText: failed to read UTF-8 string");
    }

    int min_kc = 8, max_kc = 255;
    ctx->lib.XDisplayKeycodes(ctx->display, &min_kc, &max_kc);
    if (min_kc < 8) min_kc = 8;
    if (max_kc > 255) max_kc = 255;
    int kc_count = max_kc - min_kc + 1;
    int kspk = 0;
    unsigned long *mapping = ctx->lib.XGetKeyboardMapping(
        ctx->display, (unsigned char)min_kc, kc_count, &kspk);
    if (!mapping || kspk <= 0) {
        if (mapping) ctx->lib.XFree(mapping);
        free(utf8_buf);
        return js_bool(env, false);
    }

    /* Prefer an unused high keycode so existing keys are untouched; fall back
     * to max_kc while saving and restoring its original keysyms. */
    int temp_kc = -1;
    for (int kc = max_kc; kc >= min_kc; kc--) {
        int idx = (kc - min_kc) * kspk;
        bool unused = true;
        for (int j = 0; j < kspk; j++) {
            if (mapping[idx + j] != 0UL) {
                unused = false;
                break;
            }
        }
        if (unused) {
            temp_kc = kc;
            break;
        }
    }
    if (temp_kc < 0) temp_kc = max_kc;

    unsigned long *saved_syms = (unsigned long *)calloc((size_t)kspk, sizeof(unsigned long));
    unsigned long *tmp_syms = (unsigned long *)calloc((size_t)kspk, sizeof(unsigned long));
    if (!saved_syms || !tmp_syms) {
        free(saved_syms);
        free(tmp_syms);
        ctx->lib.XFree(mapping);
        free(utf8_buf);
        return throw_err(env, "injectUnicodeText: out of memory");
    }
    int save_idx = (temp_kc - min_kc) * kspk;
    for (int j = 0; j < kspk; j++) {
        saved_syms[j] = mapping[save_idx + j];
    }
    ctx->lib.XFree(mapping);

    bool ok = true;
    size_t pos = 0;
    while (pos < copied) {
        uint32_t cp = 0;
        size_t step = decode_utf8_codepoint((const unsigned char *)utf8_buf + pos, copied - pos, &cp);
        if (step == 0) break;
        pos += step;
        unsigned long ks = codepoint_to_x11_keysym(cp);
        if (ks == 0UL) continue;

        for (int j = 0; j < kspk; j++) tmp_syms[j] = ks;
        ctx->lib.XChangeKeyboardMapping(ctx->display, temp_kc, kspk, tmp_syms, 1);
        if (ctx->lib.XSync) ctx->lib.XSync(ctx->display, 0);
        int st1 = ctx->lib.XTestFakeKeyEvent(ctx->display, (unsigned int)temp_kc, 1, 0);
        int st2 = ctx->lib.XTestFakeKeyEvent(ctx->display, (unsigned int)temp_kc, 0, 0);
        if (ctx->lib.XSync) ctx->lib.XSync(ctx->display, 0);
        if (!st1 || !st2) ok = false;
    }

    /* Always restore the temporary keycode's original keysym mapping. */
    ctx->lib.XChangeKeyboardMapping(ctx->display, temp_kc, kspk, saved_syms, 1);
    if (ctx->lib.XSync) ctx->lib.XSync(ctx->display, 0);
    else if (ctx->lib.XFlush) ctx->lib.XFlush(ctx->display);

    free(saved_syms);
    free(tmp_syms);
    free(utf8_buf);
    return js_bool(env, ok);
}

static napi_value fn_close_display(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "closeDisplay: handle required");
    }
    Ctx *ctx = unwrap_ctx(env, argv[0]);
    if (!ctx) return js_bool(env, false);
    if (ctx->closed && !ctx->display) return js_bool(env, true);
    ctx->closed = true;
    cleanup_ctx(ctx); /* finalizer later sees closed state and no-ops */
    return js_bool(env, true);
}

static napi_value fn_probe_uinput(napi_env env, napi_callback_info info) {
    (void)info;
    const char *path = "/dev/uinput";
    bool exists = access(path, F_OK) == 0;
    bool accessible = false;
    char errstr[160] = "";
    unsigned int kernel_version = 0;
    int fd = open(path, O_RDWR | O_NONBLOCK);
    if (fd >= 0) {
        /* Real kernel roundtrip when permitted: protocol version. */
        unsigned int version = 0;
        if (ioctl(fd, UI_GET_VERSION, &version) == 0) {
            accessible = true;
            kernel_version = version;
        } else {
            accessible = true; /* opened fine; version read is best effort */
        }
        close(fd);
    } else {
        snprintf(errstr, sizeof(errstr), "%s", strerror(errno));
    }

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "path", js_string(env, path));
    set_prop(env, obj, "exists", js_bool(env, exists));
    set_prop(env, obj, "accessible", js_bool(env, accessible));
    set_prop(env, obj, "error", js_string(env, errstr));
    set_prop(env, obj, "kernelVersion", js_uint32(env, kernel_version));
    set_prop(env, obj, "uinputVersion", js_uint32(env, (uint32_t)UINPUT_VERSION));
    set_prop(env, obj, "uinputMaxNameSize", js_uint32(env, (uint32_t)UINPUT_MAX_NAME_SIZE));
    set_prop(env, obj, "uinputSetupSize", js_uint32(env, (uint32_t)sizeof(struct uinput_setup)));
    set_prop(env, obj, "uinputUserDevSize", js_uint32(env, (uint32_t)sizeof(struct uinput_user_dev)));
    set_prop(env, obj, "ioctlBase", js_uint32(env, (uint32_t)UINPUT_IOCTL_BASE));
    set_prop(env, obj, "uiDevCreate", js_uint32(env, (uint32_t)UI_DEV_CREATE));
    set_prop(env, obj, "uiDevDestroy", js_uint32(env, (uint32_t)UI_DEV_DESTROY));
    set_prop(env, obj, "uiDevSetup", js_uint32(env, (uint32_t)UI_DEV_SETUP));
    set_prop(env, obj, "uiAbsSetup", js_uint32(env, (uint32_t)UI_ABS_SETUP));
    set_prop(env, obj, "uiSetEvbit", js_uint32(env, (uint32_t)UI_SET_EVBIT));
    set_prop(env, obj, "uiSetKeybit", js_uint32(env, (uint32_t)UI_SET_KEYBIT));
    set_prop(env, obj, "uiSetRelbit", js_uint32(env, (uint32_t)UI_SET_RELBIT));
    set_prop(env, obj, "uiSetAbsbit", js_uint32(env, (uint32_t)UI_SET_ABSBIT));
    set_prop(env, obj, "uiSetMscbit", js_uint32(env, (uint32_t)UI_SET_MSCBIT));
    set_prop(env, obj, "uiSetLedbit", js_uint32(env, (uint32_t)UI_SET_LEDBIT));
    set_prop(env, obj, "uiSetSndbit", js_uint32(env, (uint32_t)UI_SET_SNDBIT));
    set_prop(env, obj, "uiSetFfbit", js_uint32(env, (uint32_t)UI_SET_FFBIT));
    set_prop(env, obj, "uiSetPhys", js_uint32(env, (uint32_t)UI_SET_PHYS));
    set_prop(env, obj, "uiSetSwbit", js_uint32(env, (uint32_t)UI_SET_SWBIT));
    set_prop(env, obj, "uiSetPropbit", js_uint32(env, (uint32_t)UI_SET_PROPBIT));
    set_prop(env, obj, "uiGetVersion", js_uint32(env, (uint32_t)UI_GET_VERSION));
    set_prop(env, obj, "uiGetSysnameSize", js_uint32(env, (uint32_t)UI_GET_SYSNAME(80)));
    set_prop(env, obj, "evKey", js_uint32(env, (uint32_t)EV_KEY));
    set_prop(env, obj, "evRel", js_uint32(env, (uint32_t)EV_REL));
    set_prop(env, obj, "evAbs", js_uint32(env, (uint32_t)EV_ABS));
    set_prop(env, obj, "evSyn", js_uint32(env, (uint32_t)EV_SYN));
    return obj;
}

/* ------------------------------------------------------------------ */
/* Persistent /dev/uinput virtual stylus and multitouch devices        */
/* ------------------------------------------------------------------ */

static bool uinput_setup_abs(int fd, uint16_t code, int32_t minv, int32_t maxv, int32_t res) {
    if (ioctl(fd, UI_SET_ABSBIT, code) < 0) return false;
    struct uinput_abs_setup abs;
    memset(&abs, 0, sizeof(abs));
    abs.code = code;
    abs.absinfo.minimum = minv;
    abs.absinfo.maximum = maxv;
    abs.absinfo.resolution = res;
    return ioctl(fd, UI_ABS_SETUP, &abs) == 0;
}

static bool uinput_ensure_pen(Ctx *ctx) {
    if (ctx->uinput_pen_fd >= 0) return true;
    if (ctx->uinput_pen_tried) return false;
    ctx->uinput_pen_tried = true;

    int fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK);
    if (fd < 0) return false;

    bool ok = true;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_KEY) == 0;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_ABS) == 0;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_SYN) == 0;
    ok = ok && ioctl(fd, UI_SET_KEYBIT, BTN_TOOL_PEN) == 0;
    ok = ok && ioctl(fd, UI_SET_KEYBIT, BTN_TOOL_RUBBER) == 0;
    ok = ok && ioctl(fd, UI_SET_KEYBIT, BTN_TOUCH) == 0;
    ok = ok && ioctl(fd, UI_SET_KEYBIT, BTN_STYLUS) == 0;
    ok = ok && ioctl(fd, UI_SET_KEYBIT, BTN_STYLUS2) == 0;
#ifdef INPUT_PROP_DIRECT
    (void)ioctl(fd, UI_SET_PROPBIT, INPUT_PROP_DIRECT);
#endif
    ok = ok && uinput_setup_abs(fd, ABS_X, 0, 32767, 100);
    ok = ok && uinput_setup_abs(fd, ABS_Y, 0, 32767, 100);
    ok = ok && uinput_setup_abs(fd, ABS_PRESSURE, 0, 8192, 0);
    ok = ok && uinput_setup_abs(fd, ABS_TILT_X, -90, 90, 0);
    ok = ok && uinput_setup_abs(fd, ABS_TILT_Y, -90, 90, 0);
    ok = ok && uinput_setup_abs(fd, ABS_Z, 0, 359, 0);

    if (ok) {
        struct uinput_setup usetup;
        memset(&usetup, 0, sizeof(usetup));
        usetup.id.bustype = BUS_VIRTUAL;
        usetup.id.vendor = 0x1d6b;
        usetup.id.product = 0x5950;
        usetup.id.version = 1;
        snprintf(usetup.name, sizeof(usetup.name), "YoYoRemote Virtual Stylus");
        ok = ioctl(fd, UI_DEV_SETUP, &usetup) == 0 && ioctl(fd, UI_DEV_CREATE) == 0;
    }

    if (!ok) {
        close(fd);
        return false;
    }
    ctx->uinput_pen_fd = fd;
    return true;
}

static bool uinput_ensure_touch(Ctx *ctx) {
    if (ctx->uinput_touch_fd >= 0) return true;
    if (ctx->uinput_touch_tried) return false;
    ctx->uinput_touch_tried = true;

    int fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK);
    if (fd < 0) return false;

    bool ok = true;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_KEY) == 0;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_ABS) == 0;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_SYN) == 0;
    ok = ok && ioctl(fd, UI_SET_KEYBIT, BTN_TOUCH) == 0;
#ifdef INPUT_PROP_DIRECT
    (void)ioctl(fd, UI_SET_PROPBIT, INPUT_PROP_DIRECT);
#endif
    ok = ok && uinput_setup_abs(fd, ABS_MT_SLOT, 0, YOYO_MAX_TOUCH_SLOTS - 1, 0);
    ok = ok && uinput_setup_abs(fd, ABS_MT_TRACKING_ID, 0, 65535, 0);
    ok = ok && uinput_setup_abs(fd, ABS_MT_POSITION_X, 0, 32767, 100);
    ok = ok && uinput_setup_abs(fd, ABS_MT_POSITION_Y, 0, 32767, 100);
    ok = ok && uinput_setup_abs(fd, ABS_MT_PRESSURE, 0, 1024, 0);
    ok = ok && uinput_setup_abs(fd, ABS_X, 0, 32767, 100);
    ok = ok && uinput_setup_abs(fd, ABS_Y, 0, 32767, 100);

    if (ok) {
        struct uinput_setup usetup;
        memset(&usetup, 0, sizeof(usetup));
        usetup.id.bustype = BUS_VIRTUAL;
        usetup.id.vendor = 0x1d6b;
        usetup.id.product = 0x5954;
        usetup.id.version = 1;
        snprintf(usetup.name, sizeof(usetup.name), "YoYoRemote Virtual Touch");
        ok = ioctl(fd, UI_DEV_SETUP, &usetup) == 0 && ioctl(fd, UI_DEV_CREATE) == 0;
    }

    if (!ok) {
        close(fd);
        return false;
    }
    ctx->uinput_touch_fd = fd;
    return true;
}

/* ------------------------------------------------------------------ */
/* Standalone /dev/uinput virtual Xbox 360 gamepad (no X11 required)   */
/* ------------------------------------------------------------------ */

#define YOYO_GAMEPAD_MAGIC 0x59594750u /* 'YYGP' */

#ifndef BTN_DPAD_UP
#define BTN_DPAD_UP 0x220
#endif
#ifndef BTN_DPAD_DOWN
#define BTN_DPAD_DOWN 0x221
#endif
#ifndef BTN_DPAD_LEFT
#define BTN_DPAD_LEFT 0x222
#endif
#ifndef BTN_DPAD_RIGHT
#define BTN_DPAD_RIGHT 0x223
#endif

typedef struct {
    uint32_t magic;
    int fd;
    bool closed;
} UinputGamepadCtx;

static napi_value js_null(napi_env env);

static void cleanup_uinput_gamepad(UinputGamepadCtx *gp) {
    if (!gp || gp->closed) return;
    if (gp->fd >= 0) {
        (void)ioctl(gp->fd, UI_DEV_DESTROY);
        close(gp->fd);
        gp->fd = -1;
    }
    gp->closed = true;
}

static void uinput_gamepad_finalizer(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    UinputGamepadCtx *gp = (UinputGamepadCtx *)data;
    if (!gp) return;
    cleanup_uinput_gamepad(gp);
    gp->magic = 0;
    free(gp);
}

static UinputGamepadCtx *unwrap_uinput_gamepad(napi_env env, napi_value arg) {
    if (!arg) return NULL;
    napi_valuetype t;
    if (napi_typeof(env, arg, &t) != napi_ok) return NULL;
    napi_value ext = NULL;
    if (t == napi_external) {
        ext = arg;
    } else if (t == napi_object) {
        if (napi_get_named_property(env, arg, "_native", &ext) != napi_ok) return NULL;
        napi_valuetype et;
        if (napi_typeof(env, ext, &et) != napi_ok || et != napi_external) return NULL;
    } else {
        return NULL;
    }
    void *data = NULL;
    if (napi_get_value_external(env, ext, &data) != napi_ok || !data) return NULL;
    UinputGamepadCtx *gp = (UinputGamepadCtx *)data;
    if (gp->magic != YOYO_GAMEPAD_MAGIC) return NULL;
    return gp;
}

static napi_value fn_open_uinput_gamepad(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    (void)napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

    char path[256] = "/dev/uinput";
    if (argc >= 1 && argv[0]) {
        napi_valuetype t;
        if (napi_typeof(env, argv[0], &t) == napi_ok && t == napi_string) {
            size_t len = 0;
            if (napi_get_value_string_utf8(env, argv[0], path, sizeof(path), &len) != napi_ok || len == 0) {
                snprintf(path, sizeof(path), "/dev/uinput");
            }
        }
    }

    int fd = open(path, O_WRONLY | O_NONBLOCK);
    if (fd < 0) {
        return js_null(env);
    }

    static const uint16_t kGamepadButtons[] = {
        BTN_SOUTH, BTN_EAST, BTN_WEST, BTN_NORTH,
        BTN_TL, BTN_TR, BTN_TL2, BTN_TR2,
        BTN_SELECT, BTN_START, BTN_MODE,
        BTN_THUMBL, BTN_THUMBR,
        BTN_DPAD_UP, BTN_DPAD_DOWN, BTN_DPAD_LEFT, BTN_DPAD_RIGHT,
    };

    bool ok = true;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_SYN) == 0;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_KEY) == 0;
    ok = ok && ioctl(fd, UI_SET_EVBIT, EV_ABS) == 0;

    for (size_t i = 0; ok && i < sizeof(kGamepadButtons) / sizeof(kGamepadButtons[0]); i++) {
        ok = ok && ioctl(fd, UI_SET_KEYBIT, kGamepadButtons[i]) == 0;
    }

    ok = ok && uinput_setup_abs(fd, ABS_X, -32768, 32767, 0);
    ok = ok && uinput_setup_abs(fd, ABS_Y, -32768, 32767, 0);
    ok = ok && uinput_setup_abs(fd, ABS_RX, -32768, 32767, 0);
    ok = ok && uinput_setup_abs(fd, ABS_RY, -32768, 32767, 0);
    ok = ok && uinput_setup_abs(fd, ABS_Z, 0, 255, 0);
    ok = ok && uinput_setup_abs(fd, ABS_RZ, 0, 255, 0);
    ok = ok && uinput_setup_abs(fd, ABS_HAT0X, -1, 1, 0);
    ok = ok && uinput_setup_abs(fd, ABS_HAT0Y, -1, 1, 0);

    if (ok) {
        struct uinput_setup usetup;
        memset(&usetup, 0, sizeof(usetup));
        usetup.id.bustype = BUS_VIRTUAL;
        usetup.id.vendor = 0x045e;  /* Microsoft Xbox 360 compatible ID */
        usetup.id.product = 0x028e;
        usetup.id.version = 0x0110;
        snprintf(usetup.name, sizeof(usetup.name), "YoYoRemote Virtual Xbox 360 Gamepad");
        ok = ioctl(fd, UI_DEV_SETUP, &usetup) == 0 && ioctl(fd, UI_DEV_CREATE) == 0;
    }

    if (!ok) {
        close(fd);
        return js_null(env);
    }

    UinputGamepadCtx *gp = (UinputGamepadCtx *)calloc(1, sizeof(UinputGamepadCtx));
    if (!gp) {
        (void)ioctl(fd, UI_DEV_DESTROY);
        close(fd);
        return js_null(env);
    }
    gp->magic = YOYO_GAMEPAD_MAGIC;
    gp->fd = fd;
    gp->closed = false;

    napi_value ext;
    if (napi_create_external(env, gp, uinput_gamepad_finalizer, NULL, &ext) != napi_ok) {
        cleanup_uinput_gamepad(gp);
        gp->magic = 0;
        free(gp);
        return js_null(env);
    }

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "fd", js_int32(env, gp->fd));
    set_prop(env, obj, "path", js_string(env, path));
    set_prop(env, obj, "_native", ext);
    return obj;
}

static napi_value fn_emit_uinput_gamepad_event(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = {NULL, NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4) {
        return js_bool(env, false);
    }
    UinputGamepadCtx *gp = unwrap_uinput_gamepad(env, argv[0]);
    if (!gp || gp->closed || gp->fd < 0) return js_bool(env, false);

    uint32_t type = 0, code = 0;
    int32_t value = 0;
    if (!get_uint32(env, argv[1], &type) || !get_uint32(env, argv[2], &code) || !get_int32(env, argv[3], &value)) {
        return js_bool(env, false);
    }
    bool ok = uinput_emit(gp->fd, (uint16_t)(type & 0xffffu), (uint16_t)(code & 0xffffu), value);
    return js_bool(env, ok);
}

static napi_value fn_close_uinput_gamepad(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return js_bool(env, false);
    }
    UinputGamepadCtx *gp = unwrap_uinput_gamepad(env, argv[0]);
    if (!gp) return js_bool(env, false);
    cleanup_uinput_gamepad(gp);
    return js_bool(env, true);
}

static bool get_prop_double(napi_env env, napi_value obj, const char *key, double *out) {
    napi_value v;
    if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
    return napi_get_value_double(env, v, out) == napi_ok;
}

static bool get_prop_bool(napi_env env, napi_value obj, const char *key, bool *out) {
    napi_value v;
    if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
    return napi_get_value_bool(env, v, out) == napi_ok;
}

static bool get_prop_string(napi_env env, napi_value obj, const char *key, char *buf, size_t cap) {
    napi_value v;
    if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
    napi_valuetype t;
    if (napi_typeof(env, v, &t) != napi_ok || t != napi_string) return false;
    size_t len = 0;
    return napi_get_value_string_utf8(env, v, buf, cap, &len) == napi_ok;
}

static int32_t clamp_i32(int32_t v, int32_t lo, int32_t hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static napi_value fn_inject_pen(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectPen: (handle, pen) required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "injectPen: display is closed or invalid");
    if (!uinput_ensure_pen(ctx)) return js_bool(env, false);

    double x = 0, y = 0, xNorm = -1, yNorm = -1, pressure = 0, tiltX = 0, tiltY = 0, twist = 0;
    bool tip = false, barrel = false, eraser = false, inRange = true;
    (void)get_prop_double(env, argv[1], "x", &x);
    (void)get_prop_double(env, argv[1], "y", &y);
    (void)get_prop_double(env, argv[1], "xNorm", &xNorm);
    (void)get_prop_double(env, argv[1], "yNorm", &yNorm);
    (void)get_prop_double(env, argv[1], "pressure", &pressure);
    (void)get_prop_double(env, argv[1], "tiltX", &tiltX);
    (void)get_prop_double(env, argv[1], "tiltY", &tiltY);
    (void)get_prop_double(env, argv[1], "twist", &twist);
    (void)get_prop_bool(env, argv[1], "tip", &tip);
    (void)get_prop_bool(env, argv[1], "barrel", &barrel);
    (void)get_prop_bool(env, argv[1], "eraser", &eraser);
    (void)get_prop_bool(env, argv[1], "inRange", &inRange);

    double nx = (xNorm >= 0.0 && xNorm <= 1.0) ? xNorm : (ctx->width > 0 ? x / (double)ctx->width : 0.0);
    double ny = (yNorm >= 0.0 && yNorm <= 1.0) ? yNorm : (ctx->height > 0 ? y / (double)ctx->height : 0.0);
    int32_t abs_x = clamp_i32((int32_t)(nx * 32767.0 + 0.5), 0, 32767);
    int32_t abs_y = clamp_i32((int32_t)(ny * 32767.0 + 0.5), 0, 32767);
    int32_t abs_p = clamp_i32((int32_t)(pressure * 8192.0 + 0.5), 0, 8192);
    int32_t abs_tx = clamp_i32((int32_t)tiltX, -90, 90);
    int32_t abs_ty = clamp_i32((int32_t)tiltY, -90, 90);
    int32_t abs_tw = clamp_i32((int32_t)twist, 0, 359);

    int fd = ctx->uinput_pen_fd;
    uinput_emit(fd, EV_KEY, BTN_TOOL_PEN, (inRange && !eraser) ? 1 : 0);
    uinput_emit(fd, EV_KEY, BTN_TOOL_RUBBER, (inRange && eraser) ? 1 : 0);
    uinput_emit(fd, EV_KEY, BTN_TOUCH, tip ? 1 : 0);
    uinput_emit(fd, EV_KEY, BTN_STYLUS, barrel ? 1 : 0);
    uinput_emit(fd, EV_ABS, ABS_X, abs_x);
    uinput_emit(fd, EV_ABS, ABS_Y, abs_y);
    uinput_emit(fd, EV_ABS, ABS_PRESSURE, tip ? abs_p : 0);
    uinput_emit(fd, EV_ABS, ABS_TILT_X, abs_tx);
    uinput_emit(fd, EV_ABS, ABS_TILT_Y, abs_ty);
    uinput_emit(fd, EV_ABS, ABS_Z, abs_tw);
    bool ok = uinput_emit(fd, EV_SYN, SYN_REPORT, 0);
    return js_bool(env, ok);
}

static int find_or_alloc_touch_slot(Ctx *ctx, int32_t id, bool alloc) {
    for (int i = 0; i < YOYO_MAX_TOUCH_SLOTS; i++) {
        if (ctx->uinput_touch_slots[i] == id) return i;
    }
    if (!alloc) return -1;
    for (int i = 0; i < YOYO_MAX_TOUCH_SLOTS; i++) {
        if (ctx->uinput_touch_slots[i] < 0) {
            ctx->uinput_touch_slots[i] = id;
            return i;
        }
    }
    return -1;
}

static napi_value fn_inject_touch(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectTouch: (handle, contacts) required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "injectTouch: display is closed or invalid");
    if (!uinput_ensure_touch(ctx)) return js_bool(env, false);

    bool is_arr = false;
    if (napi_is_array(env, argv[1], &is_arr) != napi_ok || !is_arr) {
        return throw_err(env, "injectTouch: contacts must be an array");
    }
    uint32_t len = 0;
    napi_get_array_length(env, argv[1], &len);
    if (len == 0) return js_bool(env, true);

    int fd = ctx->uinput_touch_fd;
    int32_t first_x = -1, first_y = -1;
    for (uint32_t i = 0; i < len && i < YOYO_MAX_TOUCH_SLOTS; i++) {
        napi_value item;
        if (napi_get_element(env, argv[1], i, &item) != napi_ok) continue;
        double id_d = 0, x = 0, y = 0, xNorm = -1, yNorm = -1, pressure = 0.5;
        char phase[16] = "move";
        (void)get_prop_double(env, item, "id", &id_d);
        (void)get_prop_double(env, item, "x", &x);
        (void)get_prop_double(env, item, "y", &y);
        (void)get_prop_double(env, item, "xNorm", &xNorm);
        (void)get_prop_double(env, item, "yNorm", &yNorm);
        (void)get_prop_double(env, item, "pressure", &pressure);
        (void)get_prop_string(env, item, "phase", phase, sizeof(phase));

        int32_t cid = (int32_t)id_d;
        bool ending = (strcmp(phase, "end") == 0 || strcmp(phase, "cancel") == 0);
        int slot = find_or_alloc_touch_slot(ctx, cid, !ending);
        if (slot < 0) continue;

        uinput_emit(fd, EV_ABS, ABS_MT_SLOT, slot);
        if (ending) {
            uinput_emit(fd, EV_ABS, ABS_MT_TRACKING_ID, -1);
            ctx->uinput_touch_slots[slot] = -1;
        } else {
            double nx = (xNorm >= 0.0 && xNorm <= 1.0) ? xNorm : (ctx->width > 0 ? x / (double)ctx->width : 0.0);
            double ny = (yNorm >= 0.0 && yNorm <= 1.0) ? yNorm : (ctx->height > 0 ? y / (double)ctx->height : 0.0);
            int32_t abs_x = clamp_i32((int32_t)(nx * 32767.0 + 0.5), 0, 32767);
            int32_t abs_y = clamp_i32((int32_t)(ny * 32767.0 + 0.5), 0, 32767);
            int32_t abs_p = clamp_i32((int32_t)(pressure * 1024.0 + 0.5), 0, 1024);
            uinput_emit(fd, EV_ABS, ABS_MT_TRACKING_ID, cid & 0xffff);
            uinput_emit(fd, EV_ABS, ABS_MT_POSITION_X, abs_x);
            uinput_emit(fd, EV_ABS, ABS_MT_POSITION_Y, abs_y);
            uinput_emit(fd, EV_ABS, ABS_MT_PRESSURE, abs_p);
            if (first_x < 0) {
                first_x = abs_x;
                first_y = abs_y;
            }
        }
    }

    int active = 0;
    for (int i = 0; i < YOYO_MAX_TOUCH_SLOTS; i++) {
        if (ctx->uinput_touch_slots[i] >= 0) active++;
    }
    if (first_x >= 0) {
        uinput_emit(fd, EV_ABS, ABS_X, first_x);
        uinput_emit(fd, EV_ABS, ABS_Y, first_y);
    }
    uinput_emit(fd, EV_KEY, BTN_TOUCH, active > 0 ? 1 : 0);
    bool ok = uinput_emit(fd, EV_SYN, SYN_REPORT, 0);
    return js_bool(env, ok);
}

static napi_value fn_release_pointers(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "releasePointers: handle required");
    }
    Ctx *ctx = unwrap_ctx(env, argv[0]);
    if (!ctx) return js_bool(env, false);
    uinput_release_pointers(ctx);
    return js_bool(env, true);
}

/* ------------------------------------------------------------------ */
/* v12: window enumeration, single-window capture, cursor shape        */
/* ------------------------------------------------------------------ */

static void x_free_ptr(Ctx *ctx, void *p) {
    if (!p) return;
    if (ctx->lib.XFree) ctx->lib.XFree(p);
    else free(p); /* libX11 allocates these with malloc underneath */
}

static napi_value js_null(napi_env env) {
    napi_value v;
    napi_get_null(env, &v);
    return v;
}

/* Enumerate top-level windows (children of the root window) with title,
 * geometry and map state (0=unmapped, 1=unviewable, 2=viewable) so
 * callers can pick visible windows for grabWindowRgba. */
static napi_value fn_list_windows(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "listWindows: handle required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "listWindows: display is closed or invalid");
    if (!ctx->lib.XQueryTree) {
        return throw_err(env, "listWindows: XQueryTree unavailable in libX11");
    }

    XWindow root_ret = 0, parent_ret = 0;
    XWindow *children = NULL;
    unsigned int nchildren = 0;
    x_errors_reset();
    int ok = ctx->lib.XQueryTree(ctx->display, ctx->root, &root_ret,
                                 &parent_ret, &children, &nchildren);
    if (!ok || g_x_error_count > 0) {
        x_free_ptr(ctx, children);
        return throw_err(env, "listWindows: XQueryTree failed");
    }
    (void)root_ret;
    (void)parent_ret;

    napi_value arr;
    napi_create_array(env, &arr);
    uint32_t out = 0;
    for (unsigned int i = 0; i < nchildren; i++) {
        XWindow win = children[i];
        unsigned char attrbuf[256];
        memset(attrbuf, 0, sizeof(attrbuf));
        x_errors_reset();
        int aok = ctx->lib.XGetWindowAttributes(
            ctx->display, win, (XWindowAttributesHead *)attrbuf);
        if (!aok || g_x_error_count > 0) continue; /* destroyed mid-scan: skip */
        XWindowAttributesHead *a = (XWindowAttributesHead *)attrbuf;

        const char *title = "";
        char *name = NULL;
        if (ctx->lib.XFetchName) {
            x_errors_reset();
            if (ctx->lib.XFetchName(ctx->display, win, &name) != 0 && name) {
                title = name;
            }
        }

        napi_value obj;
        napi_create_object(env, &obj);
        set_prop(env, obj, "windowId", js_uint32(env, (uint32_t)win));
        set_prop(env, obj, "title", js_string(env, title));
        set_prop(env, obj, "x", js_int32(env, a->x));
        set_prop(env, obj, "y", js_int32(env, a->y));
        set_prop(env, obj, "width", js_int32(env, a->width));
        set_prop(env, obj, "height", js_int32(env, a->height));
        set_prop(env, obj, "mapState", js_int32(env, a->map_state));
        napi_set_element(env, arr, out++, obj);
        if (name) x_free_ptr(ctx, name);
    }
    x_free_ptr(ctx, children);
    return arr;
}

/* True single-window capture: XGetImage directly on the window XID.
 * The server refuses unmapped windows (BadMatch) — mapped/viewable
 * windows (mapState 2 from listWindows) capture cleanly. */
static napi_value fn_grab_window_rgba(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "grabWindowRgba: (handle, windowId) required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "grabWindowRgba: display is closed or invalid");

    XWindow win = 0;
    uint32_t id32 = 0;
    if (get_uint32(env, argv[1], &id32)) {
        win = (XWindow)id32;
    } else {
        double d = 0;
        if (napi_get_value_double(env, argv[1], &d) != napi_ok || d <= 0) {
            return throw_err(env, "grabWindowRgba: windowId must be a positive integer");
        }
        win = (XWindow)(uint64_t)d;
    }
    if (win == 0) return throw_err(env, "grabWindowRgba: windowId 0 invalid");

    unsigned char attrbuf[256];
    memset(attrbuf, 0, sizeof(attrbuf));
    x_errors_reset();
    int aok = ctx->lib.XGetWindowAttributes(ctx->display, win,
                                             (XWindowAttributesHead *)attrbuf);
    if (!aok || g_x_error_count > 0) {
        return throw_err(env, "grabWindowRgba: window not found or destroyed");
    }
    XWindowAttributesHead *a = (XWindowAttributesHead *)attrbuf;
    int w = a->width, h = a->height;
    if (w <= 0 || h <= 0) {
        return throw_err(env, "grabWindowRgba: window has empty size");
    }
    if (w > 16384 || h > 16384) {
        return throw_err(env, "grabWindowRgba: window size implausible");
    }

    size_t out_len = (size_t)w * (size_t)h * 4u;
    unsigned char *rgba = (unsigned char *)malloc(out_len ? out_len : 1);
    if (!rgba) return throw_err(env, "grabWindowRgba: out of memory");

    x_errors_reset();
    XImageABI *img = (XImageABI *)ctx->lib.XGetImage(
        ctx->display, win, 0, 0, (unsigned int)w, (unsigned int)h,
        ALL_PLANES, ZPIXMAP);
    if (!img || !img->data || g_x_error_count > 0) {
        if (img && ctx->lib.XDestroyImage) ctx->lib.XDestroyImage(img);
        free(rgba);
        return throw_err(env, "grabWindowRgba: XGetImage failed (window unmapped or destroyed)");
    }
    int bpp = img->bits_per_pixel;
    int stride = img->bytes_per_line;
    if (stride <= 0) stride = (bpp >= 30 ? w * 4 : w * 3);
    convert_to_rgba((const unsigned char *)img->data, stride, bpp, w, h, rgba);
    ctx->lib.XDestroyImage(img);

    void *buf_data = NULL;
    napi_value buf;
    napi_status st = napi_create_buffer_copy(env, out_len, rgba, &buf_data, &buf);
    free(rgba);
    if (st != napi_ok) return throw_err(env, "grabWindowRgba: buffer creation failed");

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "width", js_int32(env, w));
    set_prop(env, obj, "height", js_int32(env, h));
    set_prop(env, obj, "data", buf);
    set_prop(env, obj, "windowId", js_uint32(env, (uint32_t)win));
    set_prop(env, obj, "x", js_int32(env, a->x));
    set_prop(env, obj, "y", js_int32(env, a->y));
    return obj;
}

/* Real cursor shape via libXfixes (lazy dlopen). XFixesCursorImage ABI
 * verified against libXfixes.so.3.1.0 (objdump + live Xvfb probe):
 *   serial@0 (u32), width@4 (u16), height@6 (u16), xhot@8 (u16),
 *   yhot@10 (u16), pixels@48 (CARD32 ARGB each; LE memory bytes B,G,R,A).
 * The struct is malloc()ed by libXfixes: release with free().
 * Returns null (never throws for availability) when libXfixes or the
 * server-side XFIXES extension is missing. */
static napi_value fn_get_cursor_shape(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "getCursorShape: handle required");
    }
    Ctx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "getCursorShape: display is closed or invalid");

    if (!ctx->xfixes_probed) {
        ctx->xfixes_probed = true;
        ctx->xfixes_present = false;
        ctx->handle_xfixes = dlopen("libXfixes.so.3", RTLD_NOW | RTLD_LOCAL);
        if (ctx->handle_xfixes) {
            ctx->xfixes_get_cursor_image = (XFixesGetCursorImageFn)dlsym(
                ctx->handle_xfixes, "XFixesGetCursorImage");
            ctx->xfixes_query_extension = (XFixesQueryExtensionFn)dlsym(
                ctx->handle_xfixes, "XFixesQueryExtension");
            if (ctx->xfixes_get_cursor_image) {
                if (ctx->xfixes_query_extension) {
                    int ev_base = 0, err_base = 0;
                    x_errors_reset();
                    int present = ctx->xfixes_query_extension(ctx->display,
                                                               &ev_base, &err_base);
                    ctx->xfixes_present =
                        present != 0 && g_x_error_count == 0;
                } else {
                    ctx->xfixes_present = true; /* FindDisplay auto-inits */
                }
            }
        }
    }
    if (!ctx->xfixes_present || !ctx->xfixes_get_cursor_image) {
        return js_null(env);
    }

    /* Standard <X11/extensions/Xfixes.h> XFixesCursorImage ABI (64-bit & 32-bit). */
    typedef struct {
        short x;
        short y;
        unsigned short width;
        unsigned short height;
        unsigned short xhot;
        unsigned short yhot;
        unsigned long cursor_serial;
        unsigned long *pixels;
        unsigned long atom;
        const char *name;
    } XFixesCursorImageABI;

    x_errors_reset();
    void *img = ctx->xfixes_get_cursor_image(ctx->display);
    if (!img || g_x_error_count > 0) {
        if (img) {
            if (ctx->lib.XFree) ctx->lib.XFree(img);
            else free(img);
        }
        return js_null(env);
    }
    const XFixesCursorImageABI *cimg = (const XFixesCursorImageABI *)img;
    uint32_t serial = (uint32_t)cimg->cursor_serial;
    uint32_t cw = (uint32_t)cimg->width;
    uint32_t ch = (uint32_t)cimg->height;
    uint32_t xhot = (uint32_t)cimg->xhot;
    uint32_t yhot = (uint32_t)cimg->yhot;
    if (cimg->pixels == NULL || cw == 0 || ch == 0 || cw > 2048 || ch > 2048 ||
        (uint64_t)cw * (uint64_t)ch > (64u << 20) ||
        xhot > cw || yhot > ch) {
        if (ctx->lib.XFree) ctx->lib.XFree(img);
        else free(img);
        return js_null(env);
    }
    size_t npix = (size_t)cw * (size_t)ch;
    size_t out_len = npix * 4u;
    unsigned char *rgba = (unsigned char *)malloc(out_len ? out_len : 1);
    if (!rgba) {
        if (ctx->lib.XFree) ctx->lib.XFree(img);
        else free(img);
        return js_null(env);
    }
    /* XFixes pixels are unsigned long entries with ARGB in the low 32 bits. */
    for (size_t i = 0; i < npix; i++) {
        uint32_t argb = (uint32_t)cimg->pixels[i];
        rgba[i * 4 + 0] = (unsigned char)((argb >> 16) & 0xFFu);
        rgba[i * 4 + 1] = (unsigned char)((argb >> 8) & 0xFFu);
        rgba[i * 4 + 2] = (unsigned char)(argb & 0xFFu);
        rgba[i * 4 + 3] = (unsigned char)((argb >> 24) & 0xFFu);
    }
    if (ctx->lib.XFree) ctx->lib.XFree(img);
    else free(img);

    void *buf_data = NULL;
    napi_value buf;
    napi_status st = napi_create_buffer_copy(env, out_len, rgba, &buf_data, &buf);
    free(rgba);
    if (st != napi_ok) return js_null(env);

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "serial", js_uint32(env, serial));
    set_prop(env, obj, "width", js_int32(env, (int32_t)cw));
    set_prop(env, obj, "height", js_int32(env, (int32_t)ch));
    set_prop(env, obj, "xhot", js_int32(env, (int32_t)xhot));
    set_prop(env, obj, "yhot", js_int32(env, (int32_t)yhot));
    set_prop(env, obj, "rgba", buf);
    return obj;
}

#define EXPORT_FN(name, fn)                                                    \
    do {                                                                       \
        napi_value f;                                                          \
        napi_create_function(env, name, NAPI_AUTO_LENGTH, fn, NULL, &f);       \
        napi_set_named_property(env, exports, name, f);                        \
    } while (0)

static napi_value fn_init(napi_env env, napi_value exports) {
    EXPORT_FN("openDisplay", fn_open_display);
    EXPORT_FN("grabFrameRgba", fn_grab_frame_rgba);
    EXPORT_FN("queryPointer", fn_query_pointer);
    EXPORT_FN("injectMouseMove", fn_inject_mouse_move);
    EXPORT_FN("injectMouseMoveRelative", fn_inject_mouse_move_relative);
    EXPORT_FN("injectMouseButton", fn_inject_mouse_button);
    EXPORT_FN("injectKeycode", fn_inject_keycode);
    EXPORT_FN("injectUnicodeText", fn_inject_unicode_text);
    EXPORT_FN("injectPen", fn_inject_pen);
    EXPORT_FN("injectTouch", fn_inject_touch);
    EXPORT_FN("releasePointers", fn_release_pointers);
    EXPORT_FN("closeDisplay", fn_close_display);
    EXPORT_FN("probeUinput", fn_probe_uinput);
    EXPORT_FN("openUinputGamepad", fn_open_uinput_gamepad);
    EXPORT_FN("emitUinputGamepadEvent", fn_emit_uinput_gamepad_event);
    EXPORT_FN("closeUinputGamepad", fn_close_uinput_gamepad);
    EXPORT_FN("listWindows", fn_list_windows);
    EXPORT_FN("grabWindowRgba", fn_grab_window_rgba);
    EXPORT_FN("getCursorShape", fn_get_cursor_shape);
    napi_value ver;
    napi_create_string_utf8(env, "yoyo_x11_hid/2 napi8 x11-shm-xtest-uinput-window-xfixes",
                            NAPI_AUTO_LENGTH, &ver);
    napi_set_named_property(env, exports, "version", ver);
    return exports;
}

NAPI_MODULE(yoyo_x11_hid, fn_init)
