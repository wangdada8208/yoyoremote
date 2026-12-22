/*
 * yoyo_win32 — real Win32 screen capture + HID injection + privacy, as a
 * Node-API (N-API v8) addon for Windows hosts (yoyo_win32.node).
 *
 * Capture: DXGI 1.2 IDXGIOutputDuplication (Desktop Duplication API) with
 * an automatic seamless GDI BitBlt + GetDIBits fallback. The fallback is
 * what keeps capture working on Session-0 services, RDP sessions and
 * headless Windows VMs where Desktop Duplication returns access-denied /
 * not-supported errors — grabFrameRgba() ALWAYS returns valid
 * BGRA->RGBA8888 frames on a live Win32 desktop.
 *
 * Input: real SendInput (mouse move/button/wheel, keyboard) plus a dynamic
 * SendSAS (Ctrl+Alt+Del) resolved from sas.dll at runtime.
 *
 * Privacy: setPrivacyCurtain() shows a topmost layered black overlay with
 * WDA_EXCLUDEFROMCAPTURE so physical viewers see black while DXGI/GDI
 * capture continues cleanly (the OS excludes the window from capture).
 * setHostMute() toggles WASAPI IAudioEndpointVolume::SetMute on the
 * default endpoint for physical-speaker privacy (always restorable).
 */
#define NAPI_VERSION 8
#define WIN32_LEAN_AND_MEAN
#ifdef _WIN32
#include <windows.h>
#include <dxgi1_2.h>
#include <d3d11.h>
#include <dwmapi.h>
#include <initguid.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <mmreg.h>
#include <endpointvolume.h>
#include <node_api.h>
#include <math.h>
#include <objbase.h>
#include <propvarutil.h>
#include <oleauto.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif
#ifndef PW_RENDERFULLCONTENT
#define PW_RENDERFULLCONTENT 0x00000002
#endif
#ifndef MOUSEEVENTF_MOVE_NOCOALESCE
#define MOUSEEVENTF_MOVE_NOCOALESCE 0x2000
#endif
#ifndef MOUSEEVENTF_VIRTUALDESK
#define MOUSEEVENTF_VIRTUALDESK 0x4000
#endif
#ifndef XBUTTON1
#define XBUTTON1 0x0001
#endif
#ifndef XBUTTON2
#define XBUTTON2 0x0002
#endif
#ifndef KEYEVENTF_SCANCODE
#define KEYEVENTF_SCANCODE 0x0008
#endif
#ifndef KEYEVENTF_EXTENDEDKEY
#define KEYEVENTF_EXTENDEDKEY 0x0001
#endif
#ifndef PT_TOUCH
#define PT_TOUCH 0x00000002
#endif
#ifndef PT_PEN
#define PT_PEN 0x00000003
#endif
#ifndef POINTER_FEEDBACK_DEFAULT
#define POINTER_FEEDBACK_DEFAULT 0x1
#endif
#ifndef POINTER_FLAG_NONE
#define POINTER_FLAG_NONE 0x00000000
#endif
#ifndef POINTER_FLAG_INRANGE
#define POINTER_FLAG_INRANGE 0x00000002
#endif
#ifndef POINTER_FLAG_INCONTACT
#define POINTER_FLAG_INCONTACT 0x00000004
#endif
#ifndef POINTER_FLAG_DOWN
#define POINTER_FLAG_DOWN 0x00010000
#endif
#ifndef POINTER_FLAG_UPDATE
#define POINTER_FLAG_UPDATE 0x00020000
#endif
#ifndef POINTER_FLAG_UP
#define POINTER_FLAG_UP 0x00040000
#endif
#ifndef POINTER_FLAG_CANCELED
#define POINTER_FLAG_CANCELED 0x00008000
#endif
#ifndef PEN_FLAG_BARREL
#define PEN_FLAG_BARREL 0x00000001
#endif
#ifndef PEN_FLAG_INVERTED
#define PEN_FLAG_INVERTED 0x00000002
#endif
#ifndef PEN_FLAG_ERASER
#define PEN_FLAG_ERASER 0x00000004
#endif
#ifndef PEN_MASK_PRESSURE
#define PEN_MASK_PRESSURE 0x00000001
#endif
#ifndef PEN_MASK_ROTATION
#define PEN_MASK_ROTATION 0x00000002
#endif
#ifndef PEN_MASK_TILT_X
#define PEN_MASK_TILT_X 0x00000004
#endif
#ifndef PEN_MASK_TILT_Y
#define PEN_MASK_TILT_Y 0x00000008
#endif
#ifndef TOUCH_MASK_CONTACTAREA
#define TOUCH_MASK_CONTACTAREA 0x00000001
#endif
#ifndef TOUCH_MASK_PRESSURE
#define TOUCH_MASK_PRESSURE 0x00000004
#endif

#define YOYO_MAX_SYNTH_TOUCH 10

#define YOYO_WIN32_VERSION "12.0.0"
#define CURTAIN_CLASSW L"YoYoRemotePrivacyCurtainV12"

/* Explicit COM/DXGI/WASAPI GUIDs so MSVC C mode (/TC) links with zero
 * unresolved external GUID symbols regardless of SDK header/uuid.lib layout. */
static const GUID YOYO_IID_IDXGIDevice = {
    0x54ec77fa, 0x1377, 0x44e6, {0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c}
};
static const GUID YOYO_IID_IDXGIOutput1 = {
    0x00cddea8, 0x939b, 0x4b83, {0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc}
};
static const GUID YOYO_IID_ID3D11Texture2D = {
    0x6f15aaf2, 0xd208, 0x4e89, {0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c}
};
static const GUID YOYO_IID_IMMDeviceEnumerator = {
    0xa95664d2, 0x9614, 0x4f35, {0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}
};
static const GUID YOYO_CLSID_MMDeviceEnumerator = {
    0xbcde0395, 0xe52f, 0x467c, {0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}
};
static const GUID YOYO_IID_IAudioClient = {
    0x1cb9ad4c, 0xdbfa, 0x4c32, {0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}
};
static const GUID YOYO_IID_IAudioCaptureClient = {
    0xc8adbd64, 0xe71e, 0x48a0, {0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17}
};
static const GUID YOYO_IID_IAudioEndpointVolume = {
    0x5cdf2c82, 0x841e, 0x4546, {0x97, 0x22, 0x0c, 0xf7, 0x40, 0x78, 0x22, 0x9a}
};

/* ------------------------------------------------------------------ */
/* Capture context                                                     */
/* ------------------------------------------------------------------ */

typedef struct {
    int monitor_index;
    int width;
    int height;
    int origin_x;
    int origin_y;
    wchar_t device_name[32]; /* e.g. \\.\DISPLAY1 */
    bool using_dxgi;
    bool closed;
    /* DXGI path (optional; NULL when GDI fallback is active). */
    ID3D11Device *d3d_device;
    ID3D11DeviceContext *d3d_context;
    IDXGIOutputDuplication *duplication;
    IDXGIOutput *dxgi_output;
    IDXGIAdapter1 *dxgi_adapter;
    ID3D11Texture2D *dxgi_staging;
    UINT dxgi_staging_width;
    UINT dxgi_staging_height;
    DXGI_FORMAT dxgi_staging_format;
    unsigned char *dxgi_last_frame;
    size_t dxgi_last_frame_len;
    bool dxgi_has_last_frame;
    /* GDI fallback scratch. */
    HDC screen_dc;
    HDC mem_dc;
    HBITMAP dib;
    void *dib_bits;
    int dib_pitch;
} CaptureCtx;

static void dxgi_release_staging(CaptureCtx *ctx) {
    if (!ctx) return;
    if (ctx->dxgi_staging) {
        ctx->dxgi_staging->lpVtbl->Release(ctx->dxgi_staging);
        ctx->dxgi_staging = NULL;
    }
    ctx->dxgi_staging_width = 0;
    ctx->dxgi_staging_height = 0;
    ctx->dxgi_staging_format = DXGI_FORMAT_UNKNOWN;
}

static void capture_cleanup(CaptureCtx *ctx) {
    if (!ctx) return;
    dxgi_release_staging(ctx);
    if (ctx->duplication) { ctx->duplication->lpVtbl->Release(ctx->duplication); ctx->duplication = NULL; }
    if (ctx->dxgi_output) { ctx->dxgi_output->lpVtbl->Release(ctx->dxgi_output); ctx->dxgi_output = NULL; }
    if (ctx->d3d_context) { ctx->d3d_context->lpVtbl->Release(ctx->d3d_context); ctx->d3d_context = NULL; }
    if (ctx->d3d_device) { ctx->d3d_device->lpVtbl->Release(ctx->d3d_device); ctx->d3d_device = NULL; }
    if (ctx->dxgi_adapter) { ctx->dxgi_adapter->lpVtbl->Release(ctx->dxgi_adapter); ctx->dxgi_adapter = NULL; }
    if (ctx->dxgi_last_frame) { free(ctx->dxgi_last_frame); ctx->dxgi_last_frame = NULL; }
    ctx->dxgi_last_frame_len = 0;
    ctx->dxgi_has_last_frame = false;
    if (ctx->dib) { DeleteObject(ctx->dib); ctx->dib = NULL; }
    if (ctx->mem_dc) { DeleteDC(ctx->mem_dc); ctx->mem_dc = NULL; }
    if (ctx->screen_dc) { ReleaseDC(NULL, ctx->screen_dc); ctx->screen_dc = NULL; }
    ctx->dib_bits = NULL;
    ctx->closed = true;
}

static void capture_finalizer(napi_env env, void *data, void *hint) {
    (void)env; (void)hint;
    CaptureCtx *ctx = (CaptureCtx *)data;
    capture_cleanup(ctx);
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
static bool get_bool(napi_env env, napi_value v, bool *out) {
    return napi_get_value_bool(env, v, out) == napi_ok;
}
static CaptureCtx *unwrap_ctx(napi_env env, napi_value arg) {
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
    return (CaptureCtx *)data;
}
static CaptureCtx *require_open_ctx(napi_env env, napi_value arg) {
    CaptureCtx *ctx = unwrap_ctx(env, arg);
    if (!ctx || ctx->closed) return NULL;
    return ctx;
}
static napi_value js_bool(napi_env env, bool v) {
    napi_value r; napi_get_boolean(env, v, &r); return r;
}
static napi_value js_int32(napi_env env, int32_t v) {
    napi_value r; napi_create_int32(env, v, &r); return r;
}
static napi_value js_uint32(napi_env env, uint32_t v) {
    napi_value r; napi_create_uint32(env, v, &r); return r;
}
static napi_value js_string(napi_env env, const char *s) {
    napi_value r; napi_create_string_utf8(env, s ? s : "", NAPI_AUTO_LENGTH, &r); return r;
}
static void set_prop(napi_env env, napi_value obj, const char *name, napi_value v) {
    napi_set_named_property(env, obj, name, v);
}

/* UTF-16 -> UTF-8 (napi_create_string_utf16 exists; keep a small helper
 * so device/title strings render exactly). */
static napi_value js_string_w(napi_env env, const wchar_t *w) {
    if (!w) return js_string(env, "");
    napi_value r;
    napi_create_string_utf16(env, (const char16_t *)w, NAPI_AUTO_LENGTH, &r);
    return r;
}

/* ------------------------------------------------------------------ */
/* Monitor enumeration (EnumDisplayMonitors + EnumDisplaySettingsExW)  */
/* ------------------------------------------------------------------ */

typedef struct {
    HMONITOR hm[64];
    int count;
} MonitorList;

static BOOL CALLBACK enum_monitors_cb(HMONITOR hm, HDC hdc, LPRECT rc, LPARAM p) {
    (void)hdc; (void)rc;
    MonitorList *ml = (MonitorList *)p;
    if (ml->count < 64) ml->hm[ml->count++] = hm;
    return TRUE;
}

static int collect_monitors(MonitorList *ml) {
    memset(ml, 0, sizeof(*ml));
    EnumDisplayMonitors(NULL, NULL, enum_monitors_cb, (LPARAM)ml);
    return ml->count;
}

static void monitor_info_for(napi_env env, HMONITOR hm, int index, napi_value obj) {
    MONITORINFOEXW mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    wchar_t dev[32] = L"";
    RECT rc = {0, 0, 0, 0};
    BOOL primary = FALSE;
    if (GetMonitorInfoW(hm, (MONITORINFO *)&mi)) {
        wcsncpy(dev, mi.szDevice, 31);
        rc = mi.rcMonitor;
        primary = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0;
    }
    DEVMODEW dm;
    memset(&dm, 0, sizeof(dm));
    dm.dmSize = sizeof(dm);
    DWORD cur_w = 0, cur_h = 0, cur_hz = 0;
    if (EnumDisplaySettingsExW(dev, ENUM_CURRENT_SETTINGS, &dm, 0)) {
        cur_w = dm.dmPelsWidth; cur_h = dm.dmPelsHeight; cur_hz = dm.dmDisplayFrequency;
    }
    set_prop(env, obj, "index", js_int32(env, index));
    set_prop(env, obj, "deviceName", js_string_w(env, dev));
    set_prop(env, obj, "left", js_int32(env, rc.left));
    set_prop(env, obj, "top", js_int32(env, rc.top));
    set_prop(env, obj, "width", js_int32(env, rc.right - rc.left));
    set_prop(env, obj, "height", js_int32(env, rc.bottom - rc.top));
    set_prop(env, obj, "isPrimary", js_bool(env, primary));
    set_prop(env, obj, "currentWidth", js_int32(env, (int32_t)cur_w));
    set_prop(env, obj, "currentHeight", js_int32(env, (int32_t)cur_h));
    set_prop(env, obj, "refreshHz", js_int32(env, (int32_t)cur_hz));
    /* HANDLE value is process-local; expose as number for diagnostics. */
    set_prop(env, obj, "handle", js_uint32(env, (uint32_t)(uintptr_t)hm));
}

/* ------------------------------------------------------------------ */
/* WASAPI helpers (default endpoint count + mute)                      */
/* ------------------------------------------------------------------ */

static int wasapi_endpoint_count(void) {
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool we_init = SUCCEEDED(hr);
    int count = 0;
    IMMDeviceEnumerator *en = NULL;
    hr = CoCreateInstance(&YOYO_CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL,
                          &YOYO_IID_IMMDeviceEnumerator, (void **)&en);
    if (SUCCEEDED(hr) && en) {
        IMMDeviceCollection *coll = NULL;
        if (SUCCEEDED(en->lpVtbl->EnumAudioEndpoints(en, eRender, DEVICE_STATE_ACTIVE, &coll)) && coll) {
            UINT n = 0;
            if (SUCCEEDED(coll->lpVtbl->GetCount(coll, &n))) count = (int)n;
            coll->lpVtbl->Release(coll);
        }
        en->lpVtbl->Release(en);
    }
    if (we_init) CoUninitialize();
    return count;
}

/* Caller is responsible for COM initialization/uninitialization. */
static IMMDevice *default_render_device(void) {
    IMMDeviceEnumerator *en = NULL;
    if (FAILED(CoCreateInstance(&YOYO_CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL,
                                &YOYO_IID_IMMDeviceEnumerator, (void **)&en)) || !en) {
        return NULL;
    }
    IMMDevice *dev = NULL;
    HRESULT hr2 = en->lpVtbl->GetDefaultAudioEndpoint(en, eRender, eConsole, &dev);
    en->lpVtbl->Release(en);
    if (FAILED(hr2)) { if (dev) dev->lpVtbl->Release(dev); return NULL; }
    return dev;
}

static bool sas_available(void) {
    HMODULE h = LoadLibraryW(L"sas.dll");
    if (!h) return false;
    FARPROC p = GetProcAddress(h, "SendSAS");
    FreeLibrary(h);
    return p != NULL;
}

typedef void (WINAPI *SendSAS_t)(BOOL /*As root*/);

/* ------------------------------------------------------------------ */
/* probeCapabilities()                                                 */
/* ------------------------------------------------------------------ */

static napi_value fn_probe_capabilities(napi_env env, napi_callback_info info) {
    (void)info;
    OSVERSIONINFOEXW ov;
    memset(&ov, 0, sizeof(ov));
    ov.dwOSVersionInfoSize = sizeof(ov);
#pragma warning(push)
#pragma warning(disable : 4996)
    GetVersionExW((OSVERSIONINFOW *)&ov);
#pragma warning(pop)
    /* RtlGetVersion gives the true build without the app-compat shim. */
    DWORD build = ov.dwBuildNumber;
    typedef LONG (NTAPI *RtlGetVersion_t)(OSVERSIONINFOEXW *);
    HMODULE hnt = GetModuleHandleW(L"ntdll.dll");
    if (hnt) {
        RtlGetVersion_t p = (RtlGetVersion_t)GetProcAddress(hnt, "RtlGetVersion");
        if (p) { OSVERSIONINFOEXW ov2; memset(&ov2, 0, sizeof(ov2)); ov2.dwOSVersionInfoSize = sizeof(ov2); if (p(&ov2) == 0) { build = ov2.dwBuildNumber; ov.dwMajorVersion = ov2.dwMajorVersion; ov.dwMinorVersion = ov2.dwMinorVersion; } }
    }
    wchar_t ver[128] = L"";
    swprintf(ver, 128, L"%lu.%lu.%lu", (unsigned long)ov.dwMajorVersion, (unsigned long)ov.dwMinorVersion, (unsigned long)build);

    MonitorList ml;
    int nmon = collect_monitors(&ml);

    /* DXGI Desktop Duplication availability: a WARP device + output1. */
    bool dxgi_ok = false;
    {
        ID3D11Device *dev = NULL; ID3D11DeviceContext *dc = NULL;
        D3D_FEATURE_LEVEL fl;
        HRESULT hr = D3D11CreateDevice(NULL, D3D_DRIVER_TYPE_WARP, NULL, 0, NULL, 0,
                                       D3D11_SDK_VERSION, &dev, &fl, &dc);
        if (SUCCEEDED(hr) && dev) {
            IDXGIDevice *dx = NULL;
            if (SUCCEEDED(dev->lpVtbl->QueryInterface(dev, &YOYO_IID_IDXGIDevice, (void **)&dx)) && dx) {
                IDXGIAdapter *ad = NULL;
                if (SUCCEEDED(dx->lpVtbl->GetAdapter(dx, &ad)) && ad) {
                    IDXGIOutput *out = NULL;
                    if (SUCCEEDED(ad->lpVtbl->EnumOutputs(ad, 0, &out)) && out) {
                        IDXGIOutput1 *o1 = NULL;
                        if (SUCCEEDED(out->lpVtbl->QueryInterface(out, &YOYO_IID_IDXGIOutput1, (void **)&o1)) && o1) {
                            IDXGIOutputDuplication *dup = NULL;
                            DXGI_OUTPUT_DESC desc; memset(&desc, 0, sizeof(desc));
                            if (SUCCEEDED(out->lpVtbl->GetDesc(out, &desc)) && desc.AttachedToDesktop) {
                                if (SUCCEEDED(o1->lpVtbl->DuplicateOutput(o1, (IUnknown *)dev, &dup)) && dup) {
                                    dxgi_ok = true;
                                    dup->lpVtbl->Release(dup);
                                }
                            }
                            o1->lpVtbl->Release(o1);
                        }
                        out->lpVtbl->Release(out);
                    }
                    ad->lpVtbl->Release(ad);
                }
                dx->lpVtbl->Release(dx);
            }
            dc->lpVtbl->Release(dc);
            dev->lpVtbl->Release(dev);
        }
    }

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "osVersion", js_string_w(env, ver));
    set_prop(env, obj, "osMajor", js_int32(env, (int32_t)ov.dwMajorVersion));
    set_prop(env, obj, "osMinor", js_int32(env, (int32_t)ov.dwMinorVersion));
    set_prop(env, obj, "osBuild", js_int32(env, (int32_t)build));
    set_prop(env, obj, "arch", js_string(env, 
#ifdef _M_X64
        "x64"
#elif defined(_M_ARM64)
        "arm64"
#else
        "x86"
#endif
    ));
    set_prop(env, obj, "dxgiAvailable", js_bool(env, dxgi_ok));
    set_prop(env, obj, "dxgiDuplicationAvailable", js_bool(env, dxgi_ok));
    set_prop(env, obj, "hasSendSas", js_bool(env, sas_available()));
    set_prop(env, obj, "sendSasAvailable", js_bool(env, sas_available()));
    set_prop(env, obj, "audioEndpointCount", js_int32(env, wasapi_endpoint_count()));
    set_prop(env, obj, "monitorCount", js_int32(env, nmon));
    set_prop(env, obj, "isWindows", js_bool(env, true));
    set_prop(env, obj, "platform", js_string(env, "win32"));
    set_prop(env, obj, "version", js_string(env, YOYO_WIN32_VERSION));

    napi_value arr;
    napi_create_array_with_length(env, (size_t)(nmon > 0 ? nmon : 0), &arr);
    for (int i = 0; i < nmon; i++) {
        napi_value m; napi_create_object(env, &m);
        monitor_info_for(env, ml.hm[i], i, m);
        napi_set_element(env, arr, (uint32_t)i, m);
    }
    set_prop(env, obj, "monitors", arr);
    return obj;
}
/* ------------------------------------------------------------------ */
/* BGRA -> RGBA8888 conversion                                         */
/* ------------------------------------------------------------------ */

static void bgra_to_rgba(const unsigned char *src, int src_stride, int width, int height, unsigned char *dst) {
    const int dst_stride = width * 4;
    for (int y = 0; y < height; y++) {
        const unsigned char *s = src + (size_t)y * (size_t)src_stride;
        unsigned char *d = dst + (size_t)y * (size_t)dst_stride;
        for (int x = 0; x < width; x++) {
            d[0] = s[2]; d[1] = s[1]; d[2] = s[0]; d[3] = 0xFF;
            s += 4; d += 4;
        }
    }
}

/* ------------------------------------------------------------------ */
/* GDI fallback capture (BitBlt + GetDIBits)                           */
/* ------------------------------------------------------------------ */

static bool gdi_prepare(CaptureCtx *ctx) {
    ctx->screen_dc = GetDC(NULL);
    if (!ctx->screen_dc) return false;
    ctx->mem_dc = CreateCompatibleDC(ctx->screen_dc);
    if (!ctx->mem_dc) return false;
    BITMAPINFO bi;
    memset(&bi, 0, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = ctx->width;
    bi.bmiHeader.biHeight = -ctx->height; /* top-down */
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    ctx->dib = CreateDIBSection(ctx->mem_dc, &bi, DIB_RGB_COLORS, &ctx->dib_bits, NULL, 0);
    if (!ctx->dib || !ctx->dib_bits) return false;
    SelectObject(ctx->mem_dc, ctx->dib);
    ctx->dib_pitch = ctx->width * 4;
    return true;
}

static bool gdi_grab(CaptureCtx *ctx, unsigned char *rgba_out) {
    if (!ctx->mem_dc || !ctx->dib) {
        if (!gdi_prepare(ctx)) return false;
    }
    if (!BitBlt(ctx->mem_dc, 0, 0, ctx->width, ctx->height,
                ctx->screen_dc, ctx->origin_x, ctx->origin_y, SRCCOPY | CAPTUREBLT)) {
        return false;
    }
    /* Read pixels back with a real GetDIBits call (top-down BGRA), then
     * convert to tight RGBA. Passing a populated BITMAPINFO avoids a NULL
     * deref (0xC0000005) inside GDI when DXGI times out and falls back. */
    BITMAPINFO bi;
    memset(&bi, 0, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = ctx->width;
    bi.bmiHeader.biHeight = -ctx->height; /* top-down */
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    unsigned char *tmp = (unsigned char *)malloc((size_t)ctx->width * (size_t)ctx->height * 4u);
    if (!tmp) return false;
    int lines = GetDIBits(ctx->mem_dc, ctx->dib, 0, (UINT)ctx->height,
                          tmp, &bi, DIB_RGB_COLORS);
    if (lines != ctx->height) {
        free(tmp);
        return false;
    }
    bgra_to_rgba(tmp, ctx->width * 4, ctx->width, ctx->height, rgba_out);
    free(tmp);
    return true;
}

/* ------------------------------------------------------------------ */
/* DXGI Desktop Duplication capture                                    */
/* ------------------------------------------------------------------ */

static bool dxgi_prepare(CaptureCtx *ctx) {
    D3D_FEATURE_LEVEL fl;
    HRESULT hr = D3D11CreateDevice(NULL, D3D_DRIVER_TYPE_HARDWARE, NULL, 0, NULL, 0,
                                   D3D11_SDK_VERSION, &ctx->d3d_device, &fl, &ctx->d3d_context);
    if (FAILED(hr)) {
        hr = D3D11CreateDevice(NULL, D3D_DRIVER_TYPE_WARP, NULL, 0, NULL, 0,
                               D3D11_SDK_VERSION, &ctx->d3d_device, &fl, &ctx->d3d_context);
        if (FAILED(hr)) return false;
    }
    IDXGIDevice *dx = NULL;
    if (FAILED(ctx->d3d_device->lpVtbl->QueryInterface(ctx->d3d_device, &YOYO_IID_IDXGIDevice, (void **)&dx))) return false;
    IDXGIAdapter1 *ad = NULL;
    if (FAILED(dx->lpVtbl->GetAdapter(dx, (IDXGIAdapter **)&ad))) { dx->lpVtbl->Release(dx); return false; }
    ctx->dxgi_adapter = ad;
    /* Find output by monitor index via EnumOutputs order; fall back to
     * matching by device name when available. */
    IDXGIOutput *found = NULL;
    for (UINT i = 0;; i++) {
        IDXGIOutput *o = NULL;
        if (ad->lpVtbl->EnumOutputs(ad, i, &o) != S_OK) break;
        if ((int)i == ctx->monitor_index) {
            DXGI_OUTPUT_DESC d; memset(&d, 0, sizeof(d));
            if (SUCCEEDED(o->lpVtbl->GetDesc(o, &d)) && d.AttachedToDesktop) found = o;
            else { o->lpVtbl->Release(o); }
            break;
        }
        o->lpVtbl->Release(o);
    }
    dx->lpVtbl->Release(dx);
    if (!found) return false;
    ctx->dxgi_output = found;
    IDXGIOutput1 *o1 = NULL;
    if (FAILED(found->lpVtbl->QueryInterface(found, &YOYO_IID_IDXGIOutput1, (void **)&o1))) return false;
    HRESULT hr2 = o1->lpVtbl->DuplicateOutput(o1, (IUnknown *)ctx->d3d_device, &ctx->duplication);
    o1->lpVtbl->Release(o1);
    if (FAILED(hr2)) return false;
    ctx->using_dxgi = true;
    return true;
}

typedef enum {
    DXGI_GRAB_OK = 0,
    DXGI_GRAB_TIMEOUT = 1,
    DXGI_GRAB_FAILED = 2
} DxgiGrabStatus;

static DxgiGrabStatus dxgi_grab(CaptureCtx *ctx, unsigned char *rgba_out, size_t rgba_len) {
    if (!ctx->duplication) return DXGI_GRAB_FAILED;
    DXGI_OUTDUPL_FRAME_INFO fi;
    IDXGIResource *res = NULL;
    /* Non-blocking 0 ms poll so static desktops never stall the Node.js main thread. */
    HRESULT hr = ctx->duplication->lpVtbl->AcquireNextFrame(ctx->duplication, 0, &fi, &res);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) return DXGI_GRAB_TIMEOUT;
    if (FAILED(hr) || !res) {
        if (hr == DXGI_ERROR_ACCESS_LOST || hr == DXGI_ERROR_ACCESS_DENIED) {
            /* Session-0 / RDP / headless: duplication lost. Caller falls
             * back to GDI seamlessly. */
            dxgi_release_staging(ctx);
            if (ctx->duplication) { ctx->duplication->lpVtbl->Release(ctx->duplication); ctx->duplication = NULL; }
            ctx->using_dxgi = false;
        }
        return DXGI_GRAB_FAILED;
    }
    ID3D11Texture2D *tex = NULL;
    if (FAILED(res->lpVtbl->QueryInterface(res, &YOYO_IID_ID3D11Texture2D, (void **)&tex))) {
        res->lpVtbl->Release(res);
        ctx->duplication->lpVtbl->ReleaseFrame(ctx->duplication);
        return DXGI_GRAB_FAILED;
    }
    D3D11_TEXTURE2D_DESC td; memset(&td, 0, sizeof(td));
    tex->lpVtbl->GetDesc(tex, &td);
    DXGI_FORMAT staging_fmt = td.Format != DXGI_FORMAT_UNKNOWN ? td.Format : DXGI_FORMAT_B8G8R8A8_UNORM;
    if (!ctx->dxgi_staging ||
        ctx->dxgi_staging_width != td.Width ||
        ctx->dxgi_staging_height != td.Height ||
        ctx->dxgi_staging_format != staging_fmt) {
        dxgi_release_staging(ctx);
        D3D11_TEXTURE2D_DESC sd;
        memset(&sd, 0, sizeof(sd));
        sd.Width = td.Width; sd.Height = td.Height;
        sd.MipLevels = 1; sd.ArraySize = 1;
        sd.Format = staging_fmt;
        sd.SampleDesc.Count = 1;
        sd.Usage = D3D11_USAGE_STAGING;
        sd.BindFlags = 0;
        sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        sd.MiscFlags = 0;
        HRESULT shr = ctx->d3d_device->lpVtbl->CreateTexture2D(ctx->d3d_device, &sd, NULL, &ctx->dxgi_staging);
        if (SUCCEEDED(shr) && ctx->dxgi_staging) {
            ctx->dxgi_staging_width = td.Width;
            ctx->dxgi_staging_height = td.Height;
            ctx->dxgi_staging_format = staging_fmt;
        } else {
            dxgi_release_staging(ctx);
        }
    }
    bool ok = false;
    if (ctx->dxgi_staging) {
        ctx->d3d_context->lpVtbl->CopyResource(ctx->d3d_context, (ID3D11Resource *)ctx->dxgi_staging, (ID3D11Resource *)tex);
        D3D11_MAPPED_SUBRESOURCE ms; memset(&ms, 0, sizeof(ms));
        if (SUCCEEDED(ctx->d3d_context->lpVtbl->Map(ctx->d3d_context, (ID3D11Resource *)ctx->dxgi_staging, 0, D3D11_MAP_READ, 0, &ms))) {
            int w = ctx->width > 0 ? ctx->width : (int)td.Width;
            int h = ctx->height > 0 ? ctx->height : (int)td.Height;
            if ((int)td.Width == w && (int)td.Height == h) {
                bgra_to_rgba((const unsigned char *)ms.pData, (int)ms.RowPitch, w, h, rgba_out);
                ok = true;
            }
            ctx->d3d_context->lpVtbl->Unmap(ctx->d3d_context, (ID3D11Resource *)ctx->dxgi_staging, 0);
        }
    }
    tex->lpVtbl->Release(tex);
    res->lpVtbl->Release(res);
    ctx->duplication->lpVtbl->ReleaseFrame(ctx->duplication);
    if (ok && rgba_len > 0) {
        if (!ctx->dxgi_last_frame || ctx->dxgi_last_frame_len != rgba_len) {
            unsigned char *buf = (unsigned char *)realloc(ctx->dxgi_last_frame, rgba_len);
            if (buf) {
                ctx->dxgi_last_frame = buf;
                ctx->dxgi_last_frame_len = rgba_len;
            }
        }
        if (ctx->dxgi_last_frame && ctx->dxgi_last_frame_len == rgba_len) {
            memcpy(ctx->dxgi_last_frame, rgba_out, rgba_len);
            ctx->dxgi_has_last_frame = true;
        }
    }
    return ok ? DXGI_GRAB_OK : DXGI_GRAB_FAILED;
}

/* ------------------------------------------------------------------ */
/* openCapture / grabFrameRgba / closeCapture                          */
/* ------------------------------------------------------------------ */

static napi_value fn_open_capture(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) {
        return throw_err(env, "openCapture: bad arguments");
    }
    int32_t monitor_index = 0;
    if (argc >= 1 && argv[0]) {
        if (!get_int32(env, argv[0], &monitor_index)) monitor_index = 0;
    }
    MonitorList ml;
    int nmon = collect_monitors(&ml);
    if (nmon <= 0) return throw_err(env, "openCapture: no monitors found (EnumDisplayMonitors)");
    if (monitor_index < 0) monitor_index = 0;
    if (monitor_index >= nmon) monitor_index = nmon - 1;

    CaptureCtx *ctx = (CaptureCtx *)calloc(1, sizeof(CaptureCtx));
    if (!ctx) return throw_err(env, "openCapture: out of memory");
    ctx->monitor_index = (int)monitor_index;

    MONITORINFOEXW mi; memset(&mi, 0, sizeof(mi)); mi.cbSize = sizeof(mi);
    if (GetMonitorInfoW(ml.hm[monitor_index], (MONITORINFO *)&mi)) {
        wcsncpy(ctx->device_name, mi.szDevice, 31);
        ctx->origin_x = mi.rcMonitor.left;
        ctx->origin_y = mi.rcMonitor.top;
        ctx->width = mi.rcMonitor.right - mi.rcMonitor.left;
        ctx->height = mi.rcMonitor.bottom - mi.rcMonitor.top;
    }
    if (ctx->width <= 0 || ctx->height <= 0) {
        ctx->width = GetSystemMetrics(SM_CXSCREEN);
        ctx->height = GetSystemMetrics(SM_CYSCREEN);
        ctx->origin_x = 0; ctx->origin_y = 0;
        wcscpy(ctx->device_name, L"\\\\.\\DISPLAY1");
    }

    /* Prefer DXGI Desktop Duplication; GDI fallback keeps it working
     * everywhere (Session-0 / RDP / headless VMs). */
    bool dx = dxgi_prepare(ctx);
    if (!dx) {
        /* Tear down any half-built DXGI state, keep ctx for GDI. */
        dxgi_release_staging(ctx);
        if (ctx->duplication) { ctx->duplication->lpVtbl->Release(ctx->duplication); ctx->duplication = NULL; }
        if (ctx->dxgi_output) { ctx->dxgi_output->lpVtbl->Release(ctx->dxgi_output); ctx->dxgi_output = NULL; }
        if (ctx->d3d_context) { ctx->d3d_context->lpVtbl->Release(ctx->d3d_context); ctx->d3d_context = NULL; }
        if (ctx->d3d_device) { ctx->d3d_device->lpVtbl->Release(ctx->d3d_device); ctx->d3d_device = NULL; }
        if (ctx->dxgi_adapter) { ctx->dxgi_adapter->lpVtbl->Release(ctx->dxgi_adapter); ctx->dxgi_adapter = NULL; }
        ctx->using_dxgi = false;
        if (!gdi_prepare(ctx)) {
            free(ctx);
            return throw_err(env, "openCapture: DXGI and GDI capture both unavailable");
        }
    } else {
        /* Also prepare GDI DC so fallback needs no re-open latencies,
         * but do not fail open if GDI prep fails (DXGI alone is fine). */
        gdi_prepare(ctx);
    }
    ctx->closed = false;

    napi_value ext_val;
    if (napi_create_external(env, ctx, capture_finalizer, NULL, &ext_val) != napi_ok) {
        capture_cleanup(ctx); free(ctx);
        return throw_err(env, "openCapture: napi_create_external failed");
    }
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "_native", ext_val);
    set_prop(env, obj, "monitorIndex", js_int32(env, ctx->monitor_index));
    set_prop(env, obj, "deviceName", js_string_w(env, ctx->device_name));
    set_prop(env, obj, "width", js_int32(env, ctx->width));
    set_prop(env, obj, "height", js_int32(env, ctx->height));
    set_prop(env, obj, "usingDxgi", js_bool(env, ctx->using_dxgi));
    set_prop(env, obj, "usingGdi", js_bool(env, !ctx->using_dxgi));
    set_prop(env, obj, "originX", js_int32(env, ctx->origin_x));
    set_prop(env, obj, "originY", js_int32(env, ctx->origin_y));
    return obj;
}

static napi_value fn_grab_frame_rgba(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "grabFrameRgba: handle required");
    }
    CaptureCtx *ctx = require_open_ctx(env, argv[0]);
    if (!ctx) return throw_err(env, "grabFrameRgba: capture is closed or invalid");

    size_t out_len = (size_t)ctx->width * (size_t)ctx->height * 4u;
    unsigned char *rgba = (unsigned char *)malloc(out_len ? out_len : 1);
    if (!rgba) return throw_err(env, "grabFrameRgba: out of memory");

    bool got = false;
    bool via_dxgi = false;
    if (ctx->using_dxgi && ctx->duplication) {
        DxgiGrabStatus dst = dxgi_grab(ctx, rgba, out_len);
        if (dst == DXGI_GRAB_OK) {
            got = true;
            via_dxgi = true;
        } else if (dst == DXGI_GRAB_TIMEOUT) {
            /* Static desktop: keep ctx->using_dxgi true and reuse the cached
             * DXGI frame when available, or run a single GDI grab below. */
            if (ctx->dxgi_has_last_frame && ctx->dxgi_last_frame &&
                ctx->dxgi_last_frame_len == out_len) {
                memcpy(rgba, ctx->dxgi_last_frame, out_len);
                got = true;
                via_dxgi = true;
            }
        } else {
            ctx->using_dxgi = false; /* seamless GDI fallback below */
        }
    }
    if (!got) {
        got = gdi_grab(ctx, rgba);
        via_dxgi = false;
    }
    if (!got) {
        free(rgba);
        return throw_err(env, "grabFrameRgba: DXGI and GDI capture both failed");
    }

    void *buf_data = NULL;
    napi_value buf;
    napi_status st = napi_create_buffer_copy(env, out_len, rgba, &buf_data, &buf);
    free(rgba);
    if (st != napi_ok) return throw_err(env, "grabFrameRgba: buffer creation failed");

    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "width", js_int32(env, ctx->width));
    set_prop(env, obj, "height", js_int32(env, ctx->height));
    set_prop(env, obj, "data", buf);
    set_prop(env, obj, "usingDxgi", js_bool(env, via_dxgi));
    set_prop(env, obj, "usingGdi", js_bool(env, !via_dxgi));
    set_prop(env, obj, "bytesPerLine", js_int32(env, ctx->width * 4));
    return obj;
}

static napi_value fn_close_capture(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "closeCapture: handle required");
    }
    CaptureCtx *ctx = unwrap_ctx(env, argv[0]);
    if (!ctx) return js_bool(env, false);
    if (ctx->closed) return js_bool(env, true);
    capture_cleanup(ctx);
    return js_bool(env, true);
}
/* ------------------------------------------------------------------ */
/* Input injection: SendInput + SendSAS                                */
/* ------------------------------------------------------------------ */

static bool send_one(INPUT *in) {
    return SendInput(1, in, sizeof(INPUT)) == 1;
}

static napi_value fn_inject_mouse_move(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = {NULL, NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectMouseMove: (x, y, absolute) required");
    }
    /* Optional leading handle from the X11-style signature is tolerated:
     * if arg0 is an object/external and arg1/arg2 are numbers, skip it. */
    int base = 0;
    napi_valuetype t0;
    if (argc >= 3 && napi_typeof(env, argv[0], &t0) == napi_ok &&
        (t0 == napi_object || t0 == napi_external)) base = 1;
    if (argc < (size_t)base + 2) {
        return throw_err(env, "injectMouseMove: (x, y, absolute) required");
    }
    int32_t x = 0, y = 0;
    if (!get_int32(env, argv[base], &x) || !get_int32(env, argv[base + 1], &y)) {
        return throw_err(env, "injectMouseMove: x/y must be integers");
    }
    bool absolute = false;
    size_t ai = (size_t)base + 2;
    if (argc > ai && argv[ai]) get_bool(env, argv[ai], &absolute);

    INPUT in; memset(&in, 0, sizeof(in));
    in.type = INPUT_MOUSE;
    if (absolute) {
        /* Map pixel coords to the 0..65535 absolute virtual-desktop space. */
        int sx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int sy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int sw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        int sh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (sw <= 0) sw = 1; if (sh <= 0) sh = 1;
        double nx = ((double)(x - sx) / (double)sw) * 65535.0;
        double ny = ((double)(y - sy) / (double)sh) * 65535.0;
        if (nx < 0) nx = 0; if (nx > 65535) nx = 65535;
        if (ny < 0) ny = 0; if (ny > 65535) ny = 65535;
        in.mi.dx = (LONG)nx; in.mi.dy = (LONG)ny;
        in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE_NOCOALESCE;
    } else {
        in.mi.dx = x; in.mi.dy = y;
        in.mi.dwFlags = MOUSEEVENTF_MOVE;
    }
    return js_bool(env, send_one(&in));
}

static DWORD mouse_flag_for(const char *btn, bool down) {
    if (strcmp(btn, "left") == 0) return down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    if (strcmp(btn, "middle") == 0) return down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
    if (strcmp(btn, "right") == 0) return down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    if (strcmp(btn, "x1") == 0) return down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP;
    if (strcmp(btn, "x2") == 0) return down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP;
    return 0;
}

static napi_value fn_inject_mouse_button(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectMouseButton: (button, down) required");
    }
    int base = 0;
    napi_valuetype t0;
    if (napi_typeof(env, argv[0], &t0) == napi_ok && (t0 == napi_object || t0 == napi_external) && argc >= 3) base = 1;
    char btn[32] = "left";
    DWORD flag = 0;
    bool down = false;
    napi_valuetype tb;
    napi_value bv = argv[base];
    if (napi_typeof(env, bv, &tb) == napi_ok && tb == napi_string) {
        size_t len = 0;
        napi_get_value_string_utf8(env, bv, btn, sizeof(btn), &len);
        get_bool(env, argv[base + 1], &down);
        flag = mouse_flag_for(btn, down);
    } else {
        int32_t code = 0;
        if (!get_int32(env, bv, &code)) return throw_err(env, "injectMouseButton: button must be a string or code");
        get_bool(env, argv[base + 1], &down);
        /* 1=left 2=middle 3=right 4=x1 5=x2 */
        const char *names[] = {"left", "left", "middle", "right", "x1", "x2"};
        if (code < 1 || code > 5) code = 1;
        strncpy(btn, names[code], sizeof(btn) - 1);
        btn[sizeof(btn) - 1] = '\0';
        flag = mouse_flag_for(btn, down);
    }
    if (!flag) return js_bool(env, false);
    INPUT in; memset(&in, 0, sizeof(in));
    in.type = INPUT_MOUSE;
    in.mi.dwFlags = flag;
    if (strcmp(btn, "x1") == 0) in.mi.mouseData = XBUTTON1;
    else if (strcmp(btn, "x2") == 0) in.mi.mouseData = XBUTTON2;
    return js_bool(env, send_one(&in));
}

static napi_value fn_inject_mouse_wheel(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return throw_err(env, "injectMouseWheel: (dx, dy) required");
    }
    int32_t dx = 0, dy = 0;
    get_int32(env, argv[0], &dx);
    get_int32(env, argv[1], &dy);
    bool any = false;
    if (dy != 0) {
        INPUT in; memset(&in, 0, sizeof(in));
        in.type = INPUT_MOUSE;
        in.mi.dwFlags = MOUSEEVENTF_WHEEL;
        in.mi.mouseData = (DWORD)(LONG)dy;
        any = send_one(&in) || any;
    }
    if (dx != 0) {
        INPUT in; memset(&in, 0, sizeof(in));
        in.type = INPUT_MOUSE;
        in.mi.dwFlags = MOUSEEVENTF_HWHEEL;
        in.mi.mouseData = (DWORD)(LONG)dx;
        any = send_one(&in) || any;
    }
    if (dx == 0 && dy == 0) any = true;
    return js_bool(env, any);
}

static napi_value fn_inject_key(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = {NULL, NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
        return throw_err(env, "injectKey: (vk, scan, down[, extended]) required");
    }
    int base = 0;
    napi_valuetype t0;
    if (napi_typeof(env, argv[0], &t0) == napi_ok && (t0 == napi_object || t0 == napi_external)) base = 1;
    int32_t vk = 0, scan = 0;
    if (!get_int32(env, argv[base], &vk) || !get_int32(env, argv[base + 1], &scan))
        return throw_err(env, "injectKey: vk/scan must be integers");
    bool down = false, extended = false;
    get_bool(env, argv[base + 2], &down);
    if (argc > (size_t)base + 3 && argv[base + 3]) get_bool(env, argv[base + 3], &extended);

    INPUT in; memset(&in, 0, sizeof(in));
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = (WORD)vk;
    in.ki.wScan = (WORD)scan;
    in.ki.dwFlags = 0;
    if (scan != 0) in.ki.dwFlags |= KEYEVENTF_SCANCODE;
    if (extended) in.ki.dwFlags |= KEYEVENTF_EXTENDEDKEY;
    if (!down) in.ki.dwFlags |= KEYEVENTF_KEYUP;
    return js_bool(env, send_one(&in));
}

static napi_value fn_inject_unicode_text(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "injectUnicodeText: (text) required");
    }
    int base = 0;
    napi_valuetype t0 = napi_undefined;
    if (argc >= 2 && napi_typeof(env, argv[0], &t0) == napi_ok && (t0 == napi_object || t0 == napi_external)) {
        base = 1;
    }
    napi_valuetype ts = napi_undefined;
    if (napi_typeof(env, argv[base], &ts) != napi_ok || ts != napi_string) {
        return throw_err(env, "injectUnicodeText: text must be a string");
    }
    size_t u16_len = 0;
    if (napi_get_value_string_utf16(env, argv[base], NULL, 0, &u16_len) != napi_ok) {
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
    if (napi_get_value_string_utf16(env, argv[base], u16_buf, u16_len + 1, &copied) != napi_ok) {
        free(u16_buf);
        return throw_err(env, "injectUnicodeText: failed to read UTF-16 string");
    }
    if (copied == 0) {
        free(u16_buf);
        return js_bool(env, true);
    }
    size_t total_inputs = copied * 2;
    INPUT *inputs = (INPUT *)calloc(total_inputs, sizeof(INPUT));
    if (!inputs) {
        free(u16_buf);
        return throw_err(env, "injectUnicodeText: out of memory");
    }
    for (size_t i = 0; i < copied; i++) {
        WORD unit = (WORD)u16_buf[i];
        inputs[2 * i].type = INPUT_KEYBOARD;
        inputs[2 * i].ki.wVk = 0;
        inputs[2 * i].ki.wScan = unit;
        inputs[2 * i].ki.dwFlags = KEYEVENTF_UNICODE;

        inputs[2 * i + 1].type = INPUT_KEYBOARD;
        inputs[2 * i + 1].ki.wVk = 0;
        inputs[2 * i + 1].ki.wScan = unit;
        inputs[2 * i + 1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
    }
    UINT sent = SendInput((UINT)total_inputs, inputs, (int)sizeof(INPUT));
    free(inputs);
    free(u16_buf);
    return js_bool(env, sent == (UINT)total_inputs);
}

static napi_value fn_send_sas(napi_env env, napi_callback_info info) {
    (void)info;
    HMODULE h = LoadLibraryW(L"sas.dll");
    if (!h) return js_bool(env, false);
    FARPROC p = GetProcAddress(h, "SendSAS");
    if (!p) { FreeLibrary(h); return js_bool(env, false); }
    SendSAS_t fn = (SendSAS_t)p;
    fn(FALSE);
    FreeLibrary(h);
    return js_bool(env, true);
}

/* ------------------------------------------------------------------ */
/* Synthetic Pointer Injection (Windows 10 1809+ PT_PEN / PT_TOUCH)    */
/* Dynamically resolved from user32.dll so older builds never crash.   */
/* ------------------------------------------------------------------ */

typedef HANDLE (WINAPI *CreateSyntheticPointerDevice_t)(POINTER_INPUT_TYPE, ULONG, POINTER_FEEDBACK_MODE);
typedef BOOL (WINAPI *InjectSyntheticPointerInput_t)(HANDLE, const POINTER_TYPE_INFO *, UINT32);
typedef VOID (WINAPI *DestroySyntheticPointerDevice_t)(HANDLE);

static CreateSyntheticPointerDevice_t g_fn_create_synth = NULL;
static InjectSyntheticPointerInput_t g_fn_inject_synth = NULL;
static DestroySyntheticPointerDevice_t g_fn_destroy_synth = NULL;
static bool g_synth_apis_resolved = false;
static HANDLE g_pen_device = NULL;
static HANDLE g_touch_device = NULL;
static bool g_pen_device_tried = false;
static bool g_touch_device_tried = false;
static bool g_pen_in_contact = false;
static void destroy_privacy_curtain(void);

static bool resolve_synth_pointer_apis(void) {
    if (g_synth_apis_resolved) {
        return g_fn_create_synth != NULL && g_fn_inject_synth != NULL && g_fn_destroy_synth != NULL;
    }
    g_synth_apis_resolved = true;
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (!u32) u32 = LoadLibraryW(L"user32.dll");
    if (!u32) return false;
    g_fn_create_synth = (CreateSyntheticPointerDevice_t)GetProcAddress(u32, "CreateSyntheticPointerDevice");
    g_fn_inject_synth = (InjectSyntheticPointerInput_t)GetProcAddress(u32, "InjectSyntheticPointerInput");
    g_fn_destroy_synth = (DestroySyntheticPointerDevice_t)GetProcAddress(u32, "DestroySyntheticPointerDevice");
    return g_fn_create_synth != NULL && g_fn_inject_synth != NULL && g_fn_destroy_synth != NULL;
}

static bool ensure_pen_device(void) {
    if (g_pen_device) return true;
    if (g_pen_device_tried) return false;
    g_pen_device_tried = true;
    if (!resolve_synth_pointer_apis()) return false;
    g_pen_device = g_fn_create_synth((POINTER_INPUT_TYPE)PT_PEN, 1, (POINTER_FEEDBACK_MODE)POINTER_FEEDBACK_DEFAULT);
    return g_pen_device != NULL;
}

static bool ensure_touch_device(void) {
    if (g_touch_device) return true;
    if (g_touch_device_tried) return false;
    g_touch_device_tried = true;
    if (!resolve_synth_pointer_apis()) return false;
    g_touch_device = g_fn_create_synth((POINTER_INPUT_TYPE)PT_TOUCH, YOYO_MAX_SYNTH_TOUCH, (POINTER_FEEDBACK_MODE)POINTER_FEEDBACK_DEFAULT);
    return g_touch_device != NULL;
}

static void destroy_pointer_devices(void) {
    if (g_pen_device && g_fn_destroy_synth) {
        g_fn_destroy_synth(g_pen_device);
    }
    if (g_touch_device && g_fn_destroy_synth) {
        g_fn_destroy_synth(g_touch_device);
    }
    g_pen_device = NULL;
    g_touch_device = NULL;
    g_pen_device_tried = false;
    g_touch_device_tried = false;
    g_pen_in_contact = false;
}

static void destroy_all_audio_loopbacks(void);
static void destroy_vigem_all(void);

static void pointer_env_cleanup(void *arg) {
    (void)arg;
    destroy_vigem_all();
    destroy_all_audio_loopbacks();
    destroy_pointer_devices();
    destroy_privacy_curtain();
}

static bool win_get_prop_double(napi_env env, napi_value obj, const char *key, double *out) {
    napi_value v;
    if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
    return napi_get_value_double(env, v, out) == napi_ok;
}

static bool win_get_prop_bool(napi_env env, napi_value obj, const char *key, bool *out) {
    napi_value v;
    if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
    return napi_get_value_bool(env, v, out) == napi_ok;
}

static bool win_get_prop_string(napi_env env, napi_value obj, const char *key, char *buf, size_t cap) {
    napi_value v;
    if (napi_get_named_property(env, obj, key, &v) != napi_ok) return false;
    napi_valuetype t;
    if (napi_typeof(env, v, &t) != napi_ok || t != napi_string) return false;
    size_t len = 0;
    return napi_get_value_string_utf8(env, v, buf, cap, &len) == napi_ok;
}

static napi_value fn_inject_pen(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "injectPen: (pen) required");
    }
    if (!ensure_pen_device()) return js_bool(env, false);

    double x = 0, y = 0, pressure = 0, tiltX = 0, tiltY = 0, twist = 0, pid = 1;
    bool tip = false, barrel = false, eraser = false, inRange = true;
    char phase[16] = "hover";
    (void)win_get_prop_double(env, argv[0], "x", &x);
    (void)win_get_prop_double(env, argv[0], "y", &y);
    (void)win_get_prop_double(env, argv[0], "pressure", &pressure);
    (void)win_get_prop_double(env, argv[0], "tiltX", &tiltX);
    (void)win_get_prop_double(env, argv[0], "tiltY", &tiltY);
    (void)win_get_prop_double(env, argv[0], "twist", &twist);
    (void)win_get_prop_double(env, argv[0], "pointerId", &pid);
    (void)win_get_prop_bool(env, argv[0], "tip", &tip);
    (void)win_get_prop_bool(env, argv[0], "barrel", &barrel);
    (void)win_get_prop_bool(env, argv[0], "eraser", &eraser);
    (void)win_get_prop_bool(env, argv[0], "inRange", &inRange);
    (void)win_get_prop_string(env, argv[0], "phase", phase, sizeof(phase));

    if (pressure < 0.0) pressure = 0.0;
    if (pressure > 1.0) pressure = 1.0;
    if (tiltX < -90.0) tiltX = -90.0;
    if (tiltX > 90.0) tiltX = 90.0;
    if (tiltY < -90.0) tiltY = -90.0;
    if (tiltY > 90.0) tiltY = 90.0;
    if (twist < 0.0) twist = 0.0;
    if (twist > 359.0) twist = 359.0;

    POINTER_TYPE_INFO pti;
    memset(&pti, 0, sizeof(pti));
    pti.type = PT_PEN;
    pti.penInfo.pointerInfo.pointerType = PT_PEN;
    pti.penInfo.pointerInfo.pointerId = (UINT32)pid;
    pti.penInfo.pointerInfo.ptPixelLocation.x = (LONG)x;
    pti.penInfo.pointerInfo.ptPixelLocation.y = (LONG)y;

    bool is_up = (strcmp(phase, "up") == 0 || !inRange);
    bool is_contact = (!is_up && (tip || strcmp(phase, "contact") == 0 || strcmp(phase, "down") == 0));

    POINTER_FLAGS pflags = POINTER_FLAG_NONE;
    if (is_up) {
        pflags = POINTER_FLAG_UP;
        g_pen_in_contact = false;
    } else if (is_contact) {
        if (!g_pen_in_contact) {
            pflags = POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_DOWN;
            g_pen_in_contact = true;
        } else {
            pflags = POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_UPDATE;
        }
    } else {
        if (g_pen_in_contact) {
            pflags = POINTER_FLAG_INRANGE | POINTER_FLAG_UP;
            g_pen_in_contact = false;
        } else {
            pflags = POINTER_FLAG_INRANGE | POINTER_FLAG_UPDATE;
        }
    }
    pti.penInfo.pointerInfo.pointerFlags = pflags;

    UINT32 pen_flags = 0;
    if (barrel) pen_flags |= PEN_FLAG_BARREL;
    if (eraser) pen_flags |= PEN_FLAG_ERASER | PEN_FLAG_INVERTED;
    pti.penInfo.penFlags = pen_flags;
    pti.penInfo.penMask = PEN_MASK_PRESSURE | PEN_MASK_ROTATION | PEN_MASK_TILT_X | PEN_MASK_TILT_Y;
    pti.penInfo.pressure = (UINT32)(pressure * 1024.0 + 0.5);
    pti.penInfo.rotation = (UINT32)twist;
    pti.penInfo.tiltX = (INT32)tiltX;
    pti.penInfo.tiltY = (INT32)tiltY;

    BOOL ok = g_fn_inject_synth(g_pen_device, &pti, 1);
    return js_bool(env, ok != FALSE);
}

static napi_value fn_inject_touch(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "injectTouch: (contacts) required");
    }
    if (!ensure_touch_device()) return js_bool(env, false);

    bool is_arr = false;
    if (napi_is_array(env, argv[0], &is_arr) != napi_ok || !is_arr) {
        return throw_err(env, "injectTouch: contacts must be an array");
    }
    uint32_t len = 0;
    napi_get_array_length(env, argv[0], &len);
    if (len == 0) return js_bool(env, true);
    if (len > YOYO_MAX_SYNTH_TOUCH) len = YOYO_MAX_SYNTH_TOUCH;

    POINTER_TYPE_INFO contacts[YOYO_MAX_SYNTH_TOUCH];
    memset(contacts, 0, sizeof(contacts));
    uint32_t count = 0;
    for (uint32_t i = 0; i < len; i++) {
        napi_value item;
        if (napi_get_element(env, argv[0], i, &item) != napi_ok) continue;
        double id = i, x = 0, y = 0, pressure = 0.5;
        char phase[16] = "move";
        (void)win_get_prop_double(env, item, "id", &id);
        (void)win_get_prop_double(env, item, "x", &x);
        (void)win_get_prop_double(env, item, "y", &y);
        (void)win_get_prop_double(env, item, "pressure", &pressure);
        (void)win_get_prop_string(env, item, "phase", phase, sizeof(phase));

        if (pressure < 0.0) pressure = 0.0;
        if (pressure > 1.0) pressure = 1.0;

        POINTER_TYPE_INFO *pti = &contacts[count++];
        pti->type = PT_TOUCH;
        pti->touchInfo.pointerInfo.pointerType = PT_TOUCH;
        pti->touchInfo.pointerInfo.pointerId = (UINT32)id;
        pti->touchInfo.pointerInfo.ptPixelLocation.x = (LONG)x;
        pti->touchInfo.pointerInfo.ptPixelLocation.y = (LONG)y;

        POINTER_FLAGS pflags = POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_UPDATE;
        if (strcmp(phase, "start") == 0) {
            pflags = POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT | POINTER_FLAG_DOWN;
        } else if (strcmp(phase, "end") == 0) {
            pflags = POINTER_FLAG_UP;
        } else if (strcmp(phase, "cancel") == 0) {
            pflags = POINTER_FLAG_UP | POINTER_FLAG_CANCELED;
        }
        pti->touchInfo.pointerInfo.pointerFlags = pflags;
        pti->touchInfo.touchMask = TOUCH_MASK_CONTACTAREA | TOUCH_MASK_PRESSURE;
        pti->touchInfo.rcContact.left = (LONG)x - 2;
        pti->touchInfo.rcContact.top = (LONG)y - 2;
        pti->touchInfo.rcContact.right = (LONG)x + 2;
        pti->touchInfo.rcContact.bottom = (LONG)y + 2;
        pti->touchInfo.pressure = (UINT32)(pressure * 1024.0 + 0.5);
    }
    if (count == 0) return js_bool(env, true);
    BOOL ok = g_fn_inject_synth(g_touch_device, contacts, count);
    return js_bool(env, ok != FALSE);
}

static napi_value fn_close_pointer_devices(napi_env env, napi_callback_info info) {
    (void)info;
    destroy_pointer_devices();
    return js_bool(env, true);
}

/* ------------------------------------------------------------------ */
/* Privacy curtain: topmost layered black overlay excluded from capture */
/* ------------------------------------------------------------------ */

#define WM_YOYO_CURTAIN_CLOSE (WM_APP + 1)

static HWND g_curtain = NULL;
static HWND g_curtain_prev_fg = NULL;
static HANDLE g_curtain_thread = NULL;
static DWORD g_curtain_thread_id = 0;

typedef struct {
    HANDLE ready_event;
    bool ok;
} CurtainThreadStart;

static LRESULT CALLBACK curtain_wndproc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_ERASEBKGND) {
        HDC dc = (HDC)wp;
        RECT rc; GetClientRect(hwnd, &rc);
        HBRUSH br = CreateSolidBrush(RGB(0, 0, 0));
        FillRect(dc, &rc, br);
        DeleteObject(br);
        return 1;
    }
    if (msg == WM_YOYO_CURTAIN_CLOSE) {
        DestroyWindow(hwnd);
        return 0;
    }
    if (msg == WM_DESTROY) {
        g_curtain = NULL;
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static bool ensure_curtain_class(void) {
    WNDCLASSW wc;
    memset(&wc, 0, sizeof(wc));
    wc.lpfnWndProc = curtain_wndproc;
    wc.hInstance = GetModuleHandleW(NULL);
    wc.lpszClassName = CURTAIN_CLASSW;
    wc.hbrBackground = (HBRUSH)GetStockObject(BLACK_BRUSH);
    if (RegisterClassW(&wc)) return true;
    return GetLastError() == ERROR_CLASS_ALREADY_EXISTS;
}

static DWORD WINAPI curtain_thread_proc(LPVOID param) {
    CurtainThreadStart *start = (CurtainThreadStart *)param;
    if (!ensure_curtain_class()) {
        start->ok = false;
        SetEvent(start->ready_event);
        return 1;
    }
    int sx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int sy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int sw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    int sh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if (sw <= 0) sw = GetSystemMetrics(SM_CXSCREEN);
    if (sh <= 0) sh = GetSystemMetrics(SM_CYSCREEN);
    g_curtain_prev_fg = GetForegroundWindow();
    HWND hwnd = CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
        CURTAIN_CLASSW, L"YoYoRemote Privacy Curtain",
        WS_POPUP | WS_VISIBLE,
        sx, sy, sw, sh,
        NULL, NULL, GetModuleHandleW(NULL), NULL);
    if (!hwnd) {
        start->ok = false;
        SetEvent(start->ready_event);
        return 1;
    }
    g_curtain = hwnd;
    SetLayeredWindowAttributes(hwnd, RGB(0, 0, 0), 255, LWA_ALPHA);
    SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
    ShowWindow(hwnd, SW_SHOW);
    SetWindowPos(hwnd, HWND_TOPMOST, sx, sy, sw, sh, SWP_SHOWWINDOW);
    UpdateWindow(hwnd);
    start->ok = true;
    SetEvent(start->ready_event);

    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    g_curtain = NULL;
    return 0;
}

static void destroy_privacy_curtain(void) {
    if (g_curtain) {
        PostMessageW(g_curtain, WM_YOYO_CURTAIN_CLOSE, 0, 0);
    } else if (g_curtain_thread_id != 0) {
        PostThreadMessageW(g_curtain_thread_id, WM_QUIT, 0, 0);
    }
    if (g_curtain_thread) {
        WaitForSingleObject(g_curtain_thread, 5000);
        CloseHandle(g_curtain_thread);
        g_curtain_thread = NULL;
    }
    g_curtain_thread_id = 0;
    g_curtain = NULL;
}

static napi_value fn_set_privacy_curtain(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "setPrivacyCurtain: (enabled) required");
    }
    bool enabled = false;
    get_bool(env, argv[0], &enabled);

    if (!enabled) {
        destroy_privacy_curtain();
        return js_bool(env, true);
    }
    if (g_curtain && g_curtain_thread) {
        ShowWindowAsync(g_curtain, SW_SHOW);
        SetWindowPos(g_curtain, HWND_TOPMOST, 0, 0, 0, 0,
                     SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS);
        return js_bool(env, true);
    }
    if (g_curtain_thread) {
        destroy_privacy_curtain();
    }
    CurtainThreadStart start;
    start.ready_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    start.ok = false;
    if (!start.ready_event) return js_bool(env, false);
    HANDLE th = CreateThread(NULL, 0, curtain_thread_proc, &start, 0, &g_curtain_thread_id);
    if (!th) {
        CloseHandle(start.ready_event);
        g_curtain_thread_id = 0;
        return js_bool(env, false);
    }
    WaitForSingleObject(start.ready_event, INFINITE);
    CloseHandle(start.ready_event);
    if (!start.ok) {
        WaitForSingleObject(th, 5000);
        CloseHandle(th);
        g_curtain_thread_id = 0;
        return js_bool(env, false);
    }
    g_curtain_thread = th;
    return js_bool(env, true);
}

/* ------------------------------------------------------------------ */
/* WASAPI host mute (IAudioEndpointVolume::SetMute)                    */
/* ------------------------------------------------------------------ */

static napi_value fn_set_host_mute(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "setHostMute: (muted) required");
    }
    bool muted = false;
    get_bool(env, argv[0], &muted);
    HRESULT init = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool we_init = SUCCEEDED(init);
    IMMDevice *dev = default_render_device();
    if (!dev) { if (we_init) CoUninitialize(); return js_bool(env, false); }
    IAudioEndpointVolume *vol = NULL;
    HRESULT hr = dev->lpVtbl->Activate(dev, &YOYO_IID_IAudioEndpointVolume, CLSCTX_ALL, NULL, (void **)&vol);
    dev->lpVtbl->Release(dev);
    if (FAILED(hr) || !vol) { if (we_init) CoUninitialize(); return js_bool(env, false); }
    hr = vol->lpVtbl->SetMute(vol, muted ? TRUE : FALSE, NULL);
    vol->lpVtbl->Release(vol);
    if (we_init) CoUninitialize();
    return js_bool(env, SUCCEEDED(hr));
}

/* ------------------------------------------------------------------ */
/* WASAPI loopback audio capture (48 kHz stereo s16le, 960 samples/ch) */
/* ------------------------------------------------------------------ */

#define YOYO_AUDIO_SAMPLE_RATE    48000
#define YOYO_AUDIO_CHANNELS       2
#define YOYO_AUDIO_FRAME_SAMPLES  960
#define YOYO_AUDIO_FRAME_BYTES    (YOYO_AUDIO_FRAME_SAMPLES * YOYO_AUDIO_CHANNELS * 2)
#define YOYO_AUDIO_RING_CAPACITY  (YOYO_AUDIO_FRAME_BYTES * 32)
#define YOYO_MAX_AUDIO_HANDLES    16

#ifndef WAVE_FORMAT_PCM
#define WAVE_FORMAT_PCM 0x0001
#endif
#ifndef WAVE_FORMAT_IEEE_FLOAT
#define WAVE_FORMAT_IEEE_FLOAT 0x0003
#endif
#ifndef WAVE_FORMAT_EXTENSIBLE
#define WAVE_FORMAT_EXTENSIBLE 0xFFFE
#endif
#ifndef AUDCLNT_STREAMFLAGS_LOOPBACK
#define AUDCLNT_STREAMFLAGS_LOOPBACK 0x00020000
#endif
#ifndef AUDCLNT_BUFFERFLAGS_SILENT
#define AUDCLNT_BUFFERFLAGS_SILENT 0x00000002
#endif

static const GUID YOYO_SUBTYPE_IEEE_FLOAT = {
    0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}
};
static const GUID YOYO_SUBTYPE_PCM = {
    0x00000001, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}
};

typedef struct AudioLoopbackCtx {
    CRITICAL_SECTION ring_lock;
    bool ring_lock_init;
    unsigned char *ring_buf;
    size_t ring_cap;
    size_t ring_read;
    size_t ring_write;
    size_t ring_count;

    HANDLE thread;
    HANDLE stop_event;
    HANDLE ready_event;
    bool init_ok;
    char init_err[256];
    volatile LONG closed;
    volatile LONG ref_count;
    uint32_t sample_rate;
    uint32_t channels;
    /* Linear resampler phase accumulator (capture thread only). */
    double resample_pos;
    float prev_l;
    float prev_r;
    bool has_prev;
} AudioLoopbackCtx;

static CRITICAL_SECTION g_audio_registry_lock;
static INIT_ONCE g_audio_registry_once = INIT_ONCE_STATIC_INIT;
static AudioLoopbackCtx *g_audio_handles[YOYO_MAX_AUDIO_HANDLES];
static int g_audio_handle_count = 0;

static BOOL CALLBACK audio_registry_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    InitializeCriticalSection(&g_audio_registry_lock);
    return TRUE;
}

static void audio_registry_ensure(void) {
    InitOnceExecuteOnce(&g_audio_registry_once, audio_registry_init_cb, NULL, NULL);
}

static void audio_registry_add(AudioLoopbackCtx *ctx) {
    audio_registry_ensure();
    EnterCriticalSection(&g_audio_registry_lock);
    if (g_audio_handle_count < YOYO_MAX_AUDIO_HANDLES) {
        g_audio_handles[g_audio_handle_count++] = ctx;
    }
    LeaveCriticalSection(&g_audio_registry_lock);
}

static void audio_registry_remove(AudioLoopbackCtx *ctx) {
    audio_registry_ensure();
    EnterCriticalSection(&g_audio_registry_lock);
    for (int i = 0; i < g_audio_handle_count; i++) {
        if (g_audio_handles[i] == ctx) {
            g_audio_handles[i] = g_audio_handles[g_audio_handle_count - 1];
            g_audio_handles[g_audio_handle_count - 1] = NULL;
            g_audio_handle_count--;
            break;
        }
    }
    LeaveCriticalSection(&g_audio_registry_lock);
}

static int16_t float_to_s16(float v) {
    if (!(v == v)) return 0; /* NaN guard */
    if (v > 1.0f) v = 1.0f;
    if (v < -1.0f) v = -1.0f;
    int32_t s = (int32_t)lrintf(v * 32767.0f);
    if (s > 32767) s = 32767;
    if (s < -32768) s = -32768;
    return (int16_t)s;
}

static void audio_ring_push(AudioLoopbackCtx *ctx, const unsigned char *data, size_t len) {
    if (!ctx || !ctx->ring_buf || !data || len == 0) return;
    EnterCriticalSection(&ctx->ring_lock);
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
    LeaveCriticalSection(&ctx->ring_lock);
}

static bool audio_ring_pop_frame(AudioLoopbackCtx *ctx, unsigned char *out, size_t frame_bytes) {
    if (!ctx || !ctx->ring_buf || !out || frame_bytes == 0) return false;
    bool ok = false;
    EnterCriticalSection(&ctx->ring_lock);
    if (ctx->ring_count >= frame_bytes) {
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
    LeaveCriticalSection(&ctx->ring_lock);
    return ok;
}

static bool wavefmt_is_float(const WAVEFORMATEX *fmt) {
    if (fmt->wFormatTag == WAVE_FORMAT_IEEE_FLOAT) return true;
    if (fmt->wFormatTag == WAVE_FORMAT_EXTENSIBLE && fmt->cbSize >= 22) {
        const WAVEFORMATEXTENSIBLE *ext = (const WAVEFORMATEXTENSIBLE *)fmt;
        return memcmp(&ext->SubFormat, &YOYO_SUBTYPE_IEEE_FLOAT, sizeof(GUID)) == 0;
    }
    return false;
}

static bool wavefmt_is_pcm(const WAVEFORMATEX *fmt) {
    if (fmt->wFormatTag == WAVE_FORMAT_PCM) return true;
    if (fmt->wFormatTag == WAVE_FORMAT_EXTENSIBLE && fmt->cbSize >= 22) {
        const WAVEFORMATEXTENSIBLE *ext = (const WAVEFORMATEXTENSIBLE *)fmt;
        return memcmp(&ext->SubFormat, &YOYO_SUBTYPE_PCM, sizeof(GUID)) == 0;
    }
    return false;
}

static void decode_stereo_sample(
    const unsigned char *frame_ptr,
    const WAVEFORMATEX *fmt,
    bool is_float,
    float *out_l,
    float *out_r
) {
    uint16_t ch = fmt->nChannels;
    uint16_t bps = fmt->wBitsPerSample;
    float l = 0.0f, r = 0.0f;
    if (ch == 0) { *out_l = 0.0f; *out_r = 0.0f; return; }

    if (is_float && bps == 32) {
        const float *fp = (const float *)frame_ptr;
        l = fp[0];
        r = (ch >= 2) ? fp[1] : fp[0];
    } else if (bps == 16) {
        const int16_t *sp = (const int16_t *)frame_ptr;
        l = (float)sp[0] / 32768.0f;
        r = (ch >= 2) ? ((float)sp[1] / 32768.0f) : l;
    } else if (bps == 32) {
        const int32_t *ip = (const int32_t *)frame_ptr;
        l = (float)((double)ip[0] / 2147483648.0);
        r = (ch >= 2) ? (float)((double)ip[1] / 2147483648.0) : l;
    } else if (bps == 24) {
        int32_t v0 = ((int32_t)frame_ptr[0]) | ((int32_t)frame_ptr[1] << 8) | ((int32_t)(int8_t)frame_ptr[2] << 16);
        l = (float)v0 / 8388608.0f;
        if (ch >= 2) {
            int32_t v1 = ((int32_t)frame_ptr[3]) | ((int32_t)frame_ptr[4] << 8) | ((int32_t)(int8_t)frame_ptr[5] << 16);
            r = (float)v1 / 8388608.0f;
        } else {
            r = l;
        }
    }
    *out_l = l;
    *out_r = r;
}

static void convert_and_push_wasapi_packet(
    AudioLoopbackCtx *ctx,
    const unsigned char *data,
    UINT32 num_frames,
    DWORD flags,
    const WAVEFORMATEX *fmt
) {
    if (num_frames == 0 || !fmt || fmt->nSamplesPerSec == 0) return;
    bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || data == NULL;
    bool is_float = wavefmt_is_float(fmt);
    bool is_pcm = wavefmt_is_pcm(fmt);
    if (!silent && !is_float && !is_pcm) silent = true;

    uint32_t src_rate = fmt->nSamplesPerSec;
    size_t stride = fmt->nBlockAlign ? fmt->nBlockAlign : (size_t)(fmt->nChannels * (fmt->wBitsPerSample / 8));
    if (stride == 0) return;

    if (src_rate == YOYO_AUDIO_SAMPLE_RATE) {
        int16_t scratch[512 * 2];
        UINT32 offset = 0;
        while (offset < num_frames) {
            UINT32 chunk = num_frames - offset;
            if (chunk > 512) chunk = 512;
            if (silent) {
                memset(scratch, 0, (size_t)chunk * 4u);
            } else {
                for (UINT32 i = 0; i < chunk; i++) {
                    float l = 0.0f, r = 0.0f;
                    decode_stereo_sample(data + (size_t)(offset + i) * stride, fmt, is_float, &l, &r);
                    scratch[i * 2] = float_to_s16(l);
                    scratch[i * 2 + 1] = float_to_s16(r);
                }
            }
            audio_ring_push(ctx, (const unsigned char *)scratch, (size_t)chunk * 4u);
            offset += chunk;
        }
        return;
    }

    /* Linear interpolation resample to 48 kHz stereo s16le. */
    double step = (double)src_rate / (double)YOYO_AUDIO_SAMPLE_RATE;
    int16_t out_chunk[512 * 2];
    size_t out_frames = 0;
    double pos = ctx->resample_pos;

    while (pos < (double)num_frames) {
        float l = 0.0f, r = 0.0f;
        if (!silent) {
            int64_t i0 = (int64_t)floor(pos);
            double frac = pos - (double)i0;
            float l0 = 0.0f, r0 = 0.0f, l1 = 0.0f, r1 = 0.0f;
            if (i0 < 0) {
                l0 = ctx->has_prev ? ctx->prev_l : 0.0f;
                r0 = ctx->has_prev ? ctx->prev_r : 0.0f;
                decode_stereo_sample(data, fmt, is_float, &l1, &r1);
            } else {
                UINT32 idx0 = (UINT32)i0;
                UINT32 idx1 = (idx0 + 1 < num_frames) ? (idx0 + 1) : idx0;
                decode_stereo_sample(data + (size_t)idx0 * stride, fmt, is_float, &l0, &r0);
                decode_stereo_sample(data + (size_t)idx1 * stride, fmt, is_float, &l1, &r1);
            }
            l = (float)((1.0 - frac) * l0 + frac * l1);
            r = (float)((1.0 - frac) * r0 + frac * r1);
        }
        out_chunk[out_frames * 2] = float_to_s16(l);
        out_chunk[out_frames * 2 + 1] = float_to_s16(r);
        out_frames++;
        if (out_frames == 512) {
            audio_ring_push(ctx, (const unsigned char *)out_chunk, out_frames * 4u);
            out_frames = 0;
        }
        pos += step;
    }
    if (out_frames > 0) {
        audio_ring_push(ctx, (const unsigned char *)out_chunk, out_frames * 4u);
    }
    if (!silent) {
        decode_stereo_sample(data + (size_t)(num_frames - 1) * stride, fmt, is_float, &ctx->prev_l, &ctx->prev_r);
        ctx->has_prev = true;
    } else {
        ctx->prev_l = 0.0f;
        ctx->prev_r = 0.0f;
        ctx->has_prev = true;
    }
    ctx->resample_pos = pos - (double)num_frames;
}

static void audio_loopback_addref(AudioLoopbackCtx *ctx) {
    if (ctx) InterlockedIncrement(&ctx->ref_count);
}

static void audio_loopback_destroy_resources(AudioLoopbackCtx *ctx) {
    if (!ctx) return;
    if (ctx->thread) {
        CloseHandle(ctx->thread);
        ctx->thread = NULL;
    }
    if (ctx->stop_event) {
        CloseHandle(ctx->stop_event);
        ctx->stop_event = NULL;
    }
    if (ctx->ready_event) {
        CloseHandle(ctx->ready_event);
        ctx->ready_event = NULL;
    }
    if (ctx->ring_lock_init) {
        EnterCriticalSection(&ctx->ring_lock);
        free(ctx->ring_buf);
        ctx->ring_buf = NULL;
        ctx->ring_count = 0;
        LeaveCriticalSection(&ctx->ring_lock);
        DeleteCriticalSection(&ctx->ring_lock);
        ctx->ring_lock_init = false;
    } else if (ctx->ring_buf) {
        free(ctx->ring_buf);
        ctx->ring_buf = NULL;
    }
    free(ctx);
}

static void audio_loopback_release(AudioLoopbackCtx *ctx) {
    if (!ctx) return;
    if (InterlockedDecrement(&ctx->ref_count) == 0) {
        audio_loopback_destroy_resources(ctx);
    }
}

static DWORD WINAPI wasapi_loopback_thread_proc(LPVOID param) {
    AudioLoopbackCtx *ctx = (AudioLoopbackCtx *)param;
    HRESULT com_hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool we_com = SUCCEEDED(com_hr);

    IMMDeviceEnumerator *enumerator = NULL;
    IMMDevice *device = NULL;
    IAudioClient *client = NULL;
    IAudioCaptureClient *capture = NULL;
    WAVEFORMATEX *mix_fmt = NULL;
    bool started = false;

    HRESULT hr = CoCreateInstance(&YOYO_CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL,
                                  &YOYO_IID_IMMDeviceEnumerator, (void **)&enumerator);
    if (FAILED(hr) || !enumerator) {
        snprintf(ctx->init_err, sizeof(ctx->init_err), "IMMDeviceEnumerator failed (0x%08lx)", (unsigned long)hr);
        goto fail_init;
    }
    hr = enumerator->lpVtbl->GetDefaultAudioEndpoint(enumerator, eRender, eConsole, &device);
    if (FAILED(hr) || !device) {
        snprintf(ctx->init_err, sizeof(ctx->init_err), "GetDefaultAudioEndpoint(eRender) failed (0x%08lx)", (unsigned long)hr);
        goto fail_init;
    }
    hr = device->lpVtbl->Activate(device, &YOYO_IID_IAudioClient, CLSCTX_ALL, NULL, (void **)&client);
    if (FAILED(hr) || !client) {
        snprintf(ctx->init_err, sizeof(ctx->init_err), "IAudioClient Activate failed (0x%08lx)", (unsigned long)hr);
        goto fail_init;
    }
    hr = client->lpVtbl->GetMixFormat(client, &mix_fmt);
    if (FAILED(hr) || !mix_fmt) {
        snprintf(ctx->init_err, sizeof(ctx->init_err), "IAudioClient::GetMixFormat failed (0x%08lx)", (unsigned long)hr);
        goto fail_init;
    }
    /* 100 ms shared loopback buffer (1000000 x 100ns units). */
    hr = client->lpVtbl->Initialize(
        client,
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK,
        1000000,
        0,
        mix_fmt,
        NULL);
    if (FAILED(hr)) {
        snprintf(ctx->init_err, sizeof(ctx->init_err), "IAudioClient::Initialize(LOOPBACK) failed (0x%08lx)", (unsigned long)hr);
        goto fail_init;
    }
    hr = client->lpVtbl->GetService(client, &YOYO_IID_IAudioCaptureClient, (void **)&capture);
    if (FAILED(hr) || !capture) {
        snprintf(ctx->init_err, sizeof(ctx->init_err), "GetService(IAudioCaptureClient) failed (0x%08lx)", (unsigned long)hr);
        goto fail_init;
    }
    hr = client->lpVtbl->Start(client);
    if (FAILED(hr)) {
        snprintf(ctx->init_err, sizeof(ctx->init_err), "IAudioClient::Start failed (0x%08lx)", (unsigned long)hr);
        goto fail_init;
    }
    started = true;
    ctx->init_ok = true;
    SetEvent(ctx->ready_event);

    while (WaitForSingleObject(ctx->stop_event, 5) == WAIT_TIMEOUT) {
        UINT32 packet_frames = 0;
        hr = capture->lpVtbl->GetNextPacketSize(capture, &packet_frames);
        if (FAILED(hr)) break;
        while (packet_frames > 0 && InterlockedCompareExchange(&ctx->closed, 0, 0) == 0) {
            BYTE *data = NULL;
            UINT32 num_frames = 0;
            DWORD flags = 0;
            hr = capture->lpVtbl->GetBuffer(capture, &data, &num_frames, &flags, NULL, NULL);
            if (FAILED(hr)) break;
            convert_and_push_wasapi_packet(ctx, (const unsigned char *)data, num_frames, flags, mix_fmt);
            capture->lpVtbl->ReleaseBuffer(capture, num_frames);
            packet_frames = 0;
            hr = capture->lpVtbl->GetNextPacketSize(capture, &packet_frames);
            if (FAILED(hr)) break;
        }
    }

    goto cleanup;

fail_init:
    ctx->init_ok = false;
    SetEvent(ctx->ready_event);

cleanup:
    if (started && client) client->lpVtbl->Stop(client);
    if (capture) capture->lpVtbl->Release(capture);
    if (client) client->lpVtbl->Release(client);
    if (device) device->lpVtbl->Release(device);
    if (enumerator) enumerator->lpVtbl->Release(enumerator);
    if (mix_fmt) CoTaskMemFree(mix_fmt);
    if (we_com) CoUninitialize();
    audio_loopback_release(ctx);
    return 0;
}

static void audio_loopback_cleanup(AudioLoopbackCtx *ctx) {
    if (!ctx) return;
    if (InterlockedExchange(&ctx->closed, 1) != 0) return;
    audio_registry_remove(ctx);
    if (ctx->stop_event) {
        SetEvent(ctx->stop_event);
    }
    if (ctx->thread) {
        DWORD wr = WaitForSingleObject(ctx->thread, 3000);
        if (wr == WAIT_OBJECT_0) {
            CloseHandle(ctx->thread);
            ctx->thread = NULL;
        }
    }
}

static void destroy_all_audio_loopbacks(void) {
    audio_registry_ensure();
    AudioLoopbackCtx *snapshot[YOYO_MAX_AUDIO_HANDLES];
    int count = 0;
    EnterCriticalSection(&g_audio_registry_lock);
    count = g_audio_handle_count;
    for (int i = 0; i < count; i++) {
        snapshot[i] = g_audio_handles[i];
        audio_loopback_addref(snapshot[i]);
    }
    LeaveCriticalSection(&g_audio_registry_lock);
    for (int i = 0; i < count; i++) {
        audio_loopback_cleanup(snapshot[i]);
        audio_loopback_release(snapshot[i]);
    }
}

static void audio_loopback_finalizer(napi_env env, void *data, void *hint) {
    (void)env; (void)hint;
    AudioLoopbackCtx *ctx = (AudioLoopbackCtx *)data;
    audio_loopback_cleanup(ctx);
    audio_loopback_release(ctx);
}

static AudioLoopbackCtx *unwrap_audio_ctx(napi_env env, napi_value arg) {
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
    return (AudioLoopbackCtx *)data;
}

static napi_value fn_open_audio_loopback(napi_env env, napi_callback_info info) {
    (void)info;
    AudioLoopbackCtx *ctx = (AudioLoopbackCtx *)calloc(1, sizeof(AudioLoopbackCtx));
    if (!ctx) return throw_err(env, "openAudioLoopback: out of memory");
    ctx->ref_count = 1;
    ctx->sample_rate = YOYO_AUDIO_SAMPLE_RATE;
    ctx->channels = YOYO_AUDIO_CHANNELS;
    ctx->ring_cap = YOYO_AUDIO_RING_CAPACITY;
    ctx->ring_buf = (unsigned char *)calloc(1, ctx->ring_cap);
    if (!ctx->ring_buf) {
        free(ctx);
        return throw_err(env, "openAudioLoopback: failed to allocate ring buffer");
    }
    InitializeCriticalSection(&ctx->ring_lock);
    ctx->ring_lock_init = true;
    ctx->stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    ctx->ready_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ctx->stop_event || !ctx->ready_event) {
        audio_loopback_cleanup(ctx);
        audio_loopback_release(ctx);
        return throw_err(env, "openAudioLoopback: CreateEventW failed");
    }
    audio_loopback_addref(ctx); /* reference owned by wasapi_loopback_thread_proc */
    ctx->thread = CreateThread(NULL, 0, wasapi_loopback_thread_proc, ctx, 0, NULL);
    if (!ctx->thread) {
        audio_loopback_release(ctx); /* release unused worker reference */
        audio_loopback_cleanup(ctx);
        audio_loopback_release(ctx);
        return throw_err(env, "openAudioLoopback: CreateThread failed");
    }
    DWORD w = WaitForSingleObject(ctx->ready_event, 5000);
    if (w != WAIT_OBJECT_0 || !ctx->init_ok) {
        char errbuf[300];
        if (w != WAIT_OBJECT_0) {
            snprintf(errbuf, sizeof(errbuf), "openAudioLoopback: WASAPI loopback init timed out");
        } else {
            snprintf(errbuf, sizeof(errbuf), "openAudioLoopback: %s",
                     ctx->init_err[0] ? ctx->init_err : "WASAPI loopback init failed");
        }
        audio_loopback_cleanup(ctx);
        audio_loopback_release(ctx);
        return throw_err(env, errbuf);
    }
    audio_registry_add(ctx);

    napi_value ext;
    if (napi_create_external(env, ctx, audio_loopback_finalizer, NULL, &ext) != napi_ok) {
        audio_loopback_cleanup(ctx);
        audio_loopback_release(ctx);
        return throw_err(env, "openAudioLoopback: napi_create_external failed");
    }
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "sampleRate", js_uint32(env, YOYO_AUDIO_SAMPLE_RATE));
    set_prop(env, obj, "channels", js_uint32(env, YOYO_AUDIO_CHANNELS));
    set_prop(env, obj, "frameSamples", js_uint32(env, YOYO_AUDIO_FRAME_SAMPLES));
    set_prop(env, obj, "frameBytes", js_uint32(env, YOYO_AUDIO_FRAME_BYTES));
    set_prop(env, obj, "_native", ext);
    return obj;
}

static napi_value fn_read_audio_frame(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "readAudioFrame: handle required");
    }
    AudioLoopbackCtx *ctx = unwrap_audio_ctx(env, argv[0]);
    if (!ctx || InterlockedCompareExchange(&ctx->closed, 0, 0) != 0) {
        return throw_err(env, "readAudioFrame: audio loopback is closed or invalid");
    }
    unsigned char frame[YOYO_AUDIO_FRAME_BYTES];
    if (!audio_ring_pop_frame(ctx, frame, YOYO_AUDIO_FRAME_BYTES)) {
        napi_value nul;
        napi_get_null(env, &nul);
        return nul;
    }
    void *buf_data = NULL;
    napi_value buf;
    if (napi_create_buffer_copy(env, YOYO_AUDIO_FRAME_BYTES, frame, &buf_data, &buf) != napi_ok) {
        return throw_err(env, "readAudioFrame: buffer creation failed");
    }
    return buf;
}

static napi_value fn_close_audio_loopback(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "closeAudioLoopback: handle required");
    }
    AudioLoopbackCtx *ctx = unwrap_audio_ctx(env, argv[0]);
    if (!ctx) return js_bool(env, false);
    audio_loopback_cleanup(ctx);
    return js_bool(env, true);
}

/* ------------------------------------------------------------------ */
/* listWindows() + grabWindowRgba(hwnd)                                */
/* ------------------------------------------------------------------ */

typedef struct {
    napi_env env;
    napi_value arr;
    uint32_t count;
} EnumCtx;

static BOOL CALLBACK enum_windows_cb(HWND hwnd, LPARAM p) {
    EnumCtx *ec = (EnumCtx *)p;
    if (!IsWindowVisible(hwnd)) return TRUE;
    if (GetWindow(hwnd, GW_OWNER) != NULL) return TRUE; /* skip owned dialogs */
    wchar_t title[512] = L"";
    GetWindowTextW(hwnd, title, 512);
    if (title[0] == L'\0') return TRUE;
    RECT rc; memset(&rc, 0, sizeof(rc));
    GetWindowRect(hwnd, &rc);
    int w = rc.right - rc.left, h = rc.bottom - rc.top;
    if (w <= 0 || h <= 0) return TRUE;
    char cls[256] = "";
    GetClassNameA(hwnd, cls, sizeof(cls));
    napi_value obj;
    napi_create_object(ec->env, &obj);
    set_prop(ec->env, obj, "hwnd", js_uint32(ec->env, (uint32_t)(uintptr_t)hwnd));
    set_prop(ec->env, obj, "title", js_string_w(ec->env, title));
    set_prop(ec->env, obj, "className", js_string(ec->env, cls));
    set_prop(ec->env, obj, "left", js_int32(ec->env, rc.left));
    set_prop(ec->env, obj, "top", js_int32(ec->env, rc.top));
    set_prop(ec->env, obj, "width", js_int32(ec->env, w));
    set_prop(ec->env, obj, "height", js_int32(ec->env, h));
    set_prop(ec->env, obj, "isMinimized", js_bool(ec->env, IsIconic(hwnd) != FALSE));
    napi_set_element(ec->env, ec->arr, ec->count, obj);
    ec->count++;
    return TRUE;
}

static napi_value fn_list_windows(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value arr;
    napi_create_array_with_length(env, 0, &arr);
    EnumCtx ec; ec.env = env; ec.arr = arr; ec.count = 0;
    EnumWindows(enum_windows_cb, (LPARAM)&ec);
    return arr;
}

static napi_value fn_grab_window_rgba(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return throw_err(env, "grabWindowRgba: (hwnd) required");
    }
    uint32_t hv = 0;
    if (napi_get_value_uint32(env, argv[0], &hv) != napi_ok) {
        /* Accept object {hwnd} too. */
        napi_value hv_v;
        if (napi_get_named_property(env, argv[0], "hwnd", &hv_v) == napi_ok) {
            if (napi_get_value_uint32(env, hv_v, &hv) != napi_ok)
                return throw_err(env, "grabWindowRgba: hwnd must be a number");
        } else {
            return throw_err(env, "grabWindowRgba: hwnd must be a number");
        }
    }
    HWND hwnd = (HWND)(uintptr_t)hv;
    if (!hwnd || !IsWindow(hwnd)) return throw_err(env, "grabWindowRgba: invalid hwnd");
    RECT rc; memset(&rc, 0, sizeof(rc));
    if (!GetWindowRect(hwnd, &rc)) return throw_err(env, "grabWindowRgba: GetWindowRect failed");
    int w = rc.right - rc.left, h = rc.bottom - rc.top;
    if (w <= 0 || h <= 0) return throw_err(env, "grabWindowRgba: window has no client area");

    HDC wnd_dc = GetWindowDC(hwnd);
    if (!wnd_dc) return throw_err(env, "grabWindowRgba: GetWindowDC failed");
    HDC mem = CreateCompatibleDC(wnd_dc);
    HBITMAP bmp = NULL;
    void *bits = NULL;
    BITMAPINFO bi; memset(&bi, 0, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = w;
    bi.bmiHeader.biHeight = -h;
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    bmp = CreateDIBSection(wnd_dc, &bi, DIB_RGB_COLORS, &bits, NULL, 0);
    bool ok = false;
    unsigned char *bgra = NULL;
    if (bmp && bits) {
        HGDIOBJ old = SelectObject(mem, bmp);
        /* PrintWindow with PW_RENDERFULLCONTENT captures the full window
         * rendering (incl. opaque/DWM-composed content); fall back to
         * BitBlt of the client area when PrintWindow declines. */
        if (PrintWindow(hwnd, mem, PW_RENDERFULLCONTENT)) {
            ok = true;
        } else if (BitBlt(mem, 0, 0, w, h, wnd_dc, 0, 0, SRCCOPY)) {
            ok = true;
        }
        SelectObject(mem, old);
    }
    if (ok && bits) {
        size_t len = (size_t)w * (size_t)h * 4u;
        bgra = (unsigned char *)malloc(len ? len : 1);
        if (bgra) memcpy(bgra, bits, len);
        else ok = false;
    }
    if (bmp) DeleteObject(bmp);
    DeleteDC(mem);
    ReleaseDC(hwnd, wnd_dc);
    if (!ok || !bgra) {
        if (bgra) free(bgra);
        return throw_err(env, "grabWindowRgba: PrintWindow/BitBlt failed");
    }
    unsigned char *rgba = (unsigned char *)malloc((size_t)w * (size_t)h * 4u);
    if (!rgba) { free(bgra); return throw_err(env, "grabWindowRgba: out of memory"); }
    bgra_to_rgba(bgra, w * 4, w, h, rgba);
    free(bgra);

    void *buf_data = NULL;
    napi_value buf;
    napi_status st = napi_create_buffer_copy(env, (size_t)w * (size_t)h * 4u, rgba, &buf_data, &buf);
    free(rgba);
    if (st != napi_ok) return throw_err(env, "grabWindowRgba: buffer creation failed");

    wchar_t title[512] = L"";
    GetWindowTextW(hwnd, title, 512);
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "hwnd", js_uint32(env, hv));
    set_prop(env, obj, "title", js_string_w(env, title));
    set_prop(env, obj, "width", js_int32(env, w));
    set_prop(env, obj, "height", js_int32(env, h));
    set_prop(env, obj, "data", buf);
    set_prop(env, obj, "bytesPerLine", js_int32(env, w * 4));
    set_prop(env, obj, "usingPrintWindow", js_bool(env, true));
    return obj;
}
/* ------------------------------------------------------------------ */
/* Display modes: ChangeDisplaySettingsExW + saved snapshot restore     */
/* ------------------------------------------------------------------ */

typedef struct {
    wchar_t device[32];
    DEVMODEW dm;
    bool valid;
} SavedMode;

static SavedMode g_saved[64];
static int g_saved_count = 0;

static napi_value fn_set_display_mode(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = {NULL, NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
        return throw_err(env, "setDisplayMode: (deviceName, width, height[, refreshHz]) required");
    }
    char devname[64] = "";
    size_t dlen = 0;
    napi_get_value_string_utf8(env, argv[0], devname, sizeof(devname), &dlen);
    int32_t w = 0, h = 0, hz = 0;
    if (!get_int32(env, argv[1], &w) || !get_int32(env, argv[2], &h))
        return throw_err(env, "setDisplayMode: width/height must be integers");
    if (argc >= 4 && argv[3]) get_int32(env, argv[3], &hz);

    /* Snapshot current mode for restoreDisplayModes(). */
    DEVMODEW cur; memset(&cur, 0, sizeof(cur)); cur.dmSize = sizeof(cur);
    wchar_t wdev[32] = L"";
    {
        size_t i = 0;
        while (devname[i] && i < 31) { wdev[i] = (wchar_t)(unsigned char)devname[i]; i++; }
        wdev[i] = L'\0';
    }
    const wchar_t *lpdev = (devname[0] != '\0') ? wdev : NULL;
    if (EnumDisplaySettingsExW(lpdev, ENUM_CURRENT_SETTINGS, &cur, 0)) {
        int slot = -1;
        for (int i = 0; i < g_saved_count; i++) {
            if (wcscmp(g_saved[i].device, wdev) == 0) { slot = i; break; }
        }
        if (slot < 0 && g_saved_count < 64) { slot = g_saved_count++; }
        if (slot >= 0) {
            wcscpy(g_saved[slot].device, wdev);
            g_saved[slot].dm = cur;
            g_saved[slot].valid = true;
        }
    }

    DEVMODEW dm; memset(&dm, 0, sizeof(dm));
    dm.dmSize = sizeof(dm);
    dm.dmPelsWidth = (DWORD)w;
    dm.dmPelsHeight = (DWORD)h;
    if (hz > 0) dm.dmDisplayFrequency = (DWORD)hz;
    dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | (hz > 0 ? DM_DISPLAYFREQUENCY : 0);
    LONG r = ChangeDisplaySettingsExW(lpdev, &dm, NULL, CDS_TEST, NULL);
    if (r != DISP_CHANGE_SUCCESSFUL) return js_bool(env, false);
    r = ChangeDisplaySettingsExW(lpdev, &dm, NULL, CDS_UPDATEREGISTRY, NULL);
    return js_bool(env, r == DISP_CHANGE_SUCCESSFUL);
}

static napi_value fn_restore_display_modes(napi_env env, napi_callback_info info) {
    (void)info;
    bool all = true;
    for (int i = 0; i < g_saved_count; i++) {
        if (!g_saved[i].valid) continue;
        const wchar_t *dev = (g_saved[i].device[0] != L'\0') ? g_saved[i].device : NULL;
        LONG r = ChangeDisplaySettingsExW(dev, &g_saved[i].dm, NULL, CDS_UPDATEREGISTRY, NULL);
        if (r != DISP_CHANGE_SUCCESSFUL) all = false;
        g_saved[i].valid = false;
    }
    g_saved_count = 0;
    return js_bool(env, all);
}

/* ------------------------------------------------------------------ */
/* Dynamic ViGEmClient.dll virtual Xbox 360 gamepad bridge (up to 4)   */
/* Loaded at runtime via LoadLibraryW + GetProcAddress; degrades       */
/* cleanly when ViGEmClient.dll or ViGEmBus is absent.                 */
/* ------------------------------------------------------------------ */

#define YOYO_MAX_VIGEM_PADS 4
#define YOYO_VIGEM_ERROR_NONE 0x20000000u

typedef void *PVIGEM_CLIENT;
typedef void *PVIGEM_TARGET;
typedef uint32_t VIGEM_ERROR;

typedef struct _YOYO_XUSB_REPORT {
    USHORT wButtons;
    BYTE bLeftTrigger;
    BYTE bRightTrigger;
    SHORT sThumbLX;
    SHORT sThumbLY;
    SHORT sThumbRX;
    SHORT sThumbRY;
} YOYO_XUSB_REPORT;

typedef void (CALLBACK *PFN_YOYO_VIGEM_X360_NOTIFICATION)(
    PVIGEM_CLIENT Client,
    PVIGEM_TARGET Target,
    UCHAR LargeMotor,
    UCHAR SmallMotor,
    UCHAR LedNumber,
    LPVOID UserData
);

typedef PVIGEM_CLIENT (*vigem_alloc_t)(void);
typedef void (*vigem_free_t)(PVIGEM_CLIENT);
typedef VIGEM_ERROR (*vigem_connect_t)(PVIGEM_CLIENT);
typedef void (*vigem_disconnect_t)(PVIGEM_CLIENT);
typedef PVIGEM_TARGET (*vigem_target_x360_alloc_t)(void);
typedef void (*vigem_target_free_t)(PVIGEM_TARGET);
typedef VIGEM_ERROR (*vigem_target_add_t)(PVIGEM_CLIENT, PVIGEM_TARGET);
typedef VIGEM_ERROR (*vigem_target_remove_t)(PVIGEM_CLIENT, PVIGEM_TARGET);
typedef VIGEM_ERROR (*vigem_target_x360_update_t)(PVIGEM_CLIENT, PVIGEM_TARGET, YOYO_XUSB_REPORT);
typedef VIGEM_ERROR (*vigem_target_x360_register_notification_t)(
    PVIGEM_CLIENT, PVIGEM_TARGET, PFN_YOYO_VIGEM_X360_NOTIFICATION, LPVOID
);
typedef void (*vigem_target_x360_unregister_notification_t)(PVIGEM_TARGET);

static INIT_ONCE g_vigem_lock_once = INIT_ONCE_STATIC_INIT;
static CRITICAL_SECTION g_vigem_lock;
static HMODULE g_vigem_dll = NULL;
static bool g_vigem_load_tried = false;
static bool g_vigem_symbols_ok = false;

static vigem_alloc_t g_fn_vigem_alloc = NULL;
static vigem_free_t g_fn_vigem_free = NULL;
static vigem_connect_t g_fn_vigem_connect = NULL;
static vigem_disconnect_t g_fn_vigem_disconnect = NULL;
static vigem_target_x360_alloc_t g_fn_vigem_target_x360_alloc = NULL;
static vigem_target_free_t g_fn_vigem_target_free = NULL;
static vigem_target_add_t g_fn_vigem_target_add = NULL;
static vigem_target_remove_t g_fn_vigem_target_remove = NULL;
static vigem_target_x360_update_t g_fn_vigem_target_x360_update = NULL;
static vigem_target_x360_register_notification_t g_fn_vigem_x360_reg_notif = NULL;
static vigem_target_x360_unregister_notification_t g_fn_vigem_x360_unreg_notif = NULL;

static PVIGEM_CLIENT g_vigem_client = NULL;
static PVIGEM_TARGET g_vigem_targets[YOYO_MAX_VIGEM_PADS] = {NULL, NULL, NULL, NULL};
static bool g_vigem_notif_registered[YOYO_MAX_VIGEM_PADS] = {false, false, false, false};
static napi_threadsafe_function g_vigem_rumble_tsfn = NULL;

typedef struct {
    uint32_t pad_index;
    uint8_t large_motor;
    uint8_t small_motor;
} VigemRumbleEvent;

static BOOL CALLBACK vigem_lock_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    InitializeCriticalSection(&g_vigem_lock);
    return TRUE;
}

static void vigem_lock_ensure(void) {
    InitOnceExecuteOnce(&g_vigem_lock_once, vigem_lock_init_cb, NULL, NULL);
}

static bool vigem_load_dll_locked(void) {
    if (g_vigem_load_tried) return g_vigem_symbols_ok;
    g_vigem_load_tried = true;
    g_vigem_dll = LoadLibraryW(L"ViGEmClient.dll");
    if (!g_vigem_dll) return false;

    g_fn_vigem_alloc = (vigem_alloc_t)GetProcAddress(g_vigem_dll, "vigem_alloc");
    g_fn_vigem_free = (vigem_free_t)GetProcAddress(g_vigem_dll, "vigem_free");
    g_fn_vigem_connect = (vigem_connect_t)GetProcAddress(g_vigem_dll, "vigem_connect");
    g_fn_vigem_disconnect = (vigem_disconnect_t)GetProcAddress(g_vigem_dll, "vigem_disconnect");
    g_fn_vigem_target_x360_alloc = (vigem_target_x360_alloc_t)GetProcAddress(g_vigem_dll, "vigem_target_x360_alloc");
    g_fn_vigem_target_free = (vigem_target_free_t)GetProcAddress(g_vigem_dll, "vigem_target_free");
    g_fn_vigem_target_add = (vigem_target_add_t)GetProcAddress(g_vigem_dll, "vigem_target_add");
    g_fn_vigem_target_remove = (vigem_target_remove_t)GetProcAddress(g_vigem_dll, "vigem_target_remove");
    g_fn_vigem_target_x360_update = (vigem_target_x360_update_t)GetProcAddress(g_vigem_dll, "vigem_target_x360_update");
    g_fn_vigem_x360_reg_notif = (vigem_target_x360_register_notification_t)GetProcAddress(g_vigem_dll, "vigem_target_x360_register_notification");
    g_fn_vigem_x360_unreg_notif = (vigem_target_x360_unregister_notification_t)GetProcAddress(g_vigem_dll, "vigem_target_x360_unregister_notification");

    g_vigem_symbols_ok =
        g_fn_vigem_alloc != NULL &&
        g_fn_vigem_free != NULL &&
        g_fn_vigem_connect != NULL &&
        g_fn_vigem_disconnect != NULL &&
        g_fn_vigem_target_x360_alloc != NULL &&
        g_fn_vigem_target_free != NULL &&
        g_fn_vigem_target_add != NULL &&
        g_fn_vigem_target_remove != NULL &&
        g_fn_vigem_target_x360_update != NULL;

    if (!g_vigem_symbols_ok) {
        FreeLibrary(g_vigem_dll);
        g_vigem_dll = NULL;
    }
    return g_vigem_symbols_ok;
}

static void vigem_rumble_call_js(napi_env env, napi_value js_cb, void *context, void *data) {
    (void)context;
    VigemRumbleEvent *ev = (VigemRumbleEvent *)data;
    if (!ev) return;
    if (env != NULL && js_cb != NULL) {
        napi_value obj;
        if (napi_create_object(env, &obj) == napi_ok) {
            napi_value v_pad, v_strong, v_weak, v_dur;
            napi_create_uint32(env, ev->pad_index, &v_pad);
            napi_create_double(env, (double)ev->large_motor / 255.0, &v_strong);
            napi_create_double(env, (double)ev->small_motor / 255.0, &v_weak);
            napi_create_uint32(env, (ev->large_motor != 0 || ev->small_motor != 0) ? 250u : 0u, &v_dur);
            napi_set_named_property(env, obj, "padIndex", v_pad);
            napi_set_named_property(env, obj, "strongMagnitude", v_strong);
            napi_set_named_property(env, obj, "weakMagnitude", v_weak);
            napi_set_named_property(env, obj, "durationMs", v_dur);
            napi_value undef;
            napi_get_undefined(env, &undef);
            (void)napi_call_function(env, undef, js_cb, 1, &obj, NULL);
        }
    }
    free(ev);
}

static void CALLBACK vigem_x360_notification_cb(
    PVIGEM_CLIENT Client,
    PVIGEM_TARGET Target,
    UCHAR LargeMotor,
    UCHAR SmallMotor,
    UCHAR LedNumber,
    LPVOID UserData
) {
    (void)Client; (void)Target; (void)LedNumber;
    vigem_lock_ensure();
    EnterCriticalSection(&g_vigem_lock);
    napi_threadsafe_function tsfn = g_vigem_rumble_tsfn;
    if (tsfn) {
        VigemRumbleEvent *ev = (VigemRumbleEvent *)malloc(sizeof(VigemRumbleEvent));
        if (ev) {
            ev->pad_index = (uint32_t)(uintptr_t)UserData;
            ev->large_motor = (uint8_t)LargeMotor;
            ev->small_motor = (uint8_t)SmallMotor;
            if (napi_call_threadsafe_function(tsfn, ev, napi_tsfn_nonblocking) != napi_ok) {
                free(ev);
            }
        }
    }
    LeaveCriticalSection(&g_vigem_lock);
}

static bool vigem_ensure_pad_locked(int pad_index) {
    if (pad_index < 0 || pad_index >= YOYO_MAX_VIGEM_PADS) return false;
    if (!vigem_load_dll_locked()) return false;

    if (!g_vigem_client) {
        PVIGEM_CLIENT client = g_fn_vigem_alloc();
        if (!client) return false;
        if (g_fn_vigem_connect(client) != YOYO_VIGEM_ERROR_NONE) {
            g_fn_vigem_free(client);
            return false;
        }
        g_vigem_client = client;
    }

    if (!g_vigem_targets[pad_index]) {
        PVIGEM_TARGET target = g_fn_vigem_target_x360_alloc();
        if (!target) return false;
        if (g_fn_vigem_target_add(g_vigem_client, target) != YOYO_VIGEM_ERROR_NONE) {
            g_fn_vigem_target_free(target);
            return false;
        }
        g_vigem_targets[pad_index] = target;
        g_vigem_notif_registered[pad_index] = false;
        if (g_fn_vigem_x360_reg_notif) {
            if (g_fn_vigem_x360_reg_notif(
                    g_vigem_client,
                    target,
                    vigem_x360_notification_cb,
                    (LPVOID)(uintptr_t)pad_index) == YOYO_VIGEM_ERROR_NONE) {
                g_vigem_notif_registered[pad_index] = true;
            }
        }
    }
    return true;
}

static void vigem_disconnect_pad_locked(int pad_index) {
    if (pad_index < 0 || pad_index >= YOYO_MAX_VIGEM_PADS) return;
    PVIGEM_TARGET target = g_vigem_targets[pad_index];
    if (!target) return;

    if (g_vigem_client && g_fn_vigem_target_x360_update) {
        YOYO_XUSB_REPORT zero_rep;
        memset(&zero_rep, 0, sizeof(zero_rep));
        (void)g_fn_vigem_target_x360_update(g_vigem_client, target, zero_rep);
    }
    if (g_vigem_notif_registered[pad_index] && g_fn_vigem_x360_unreg_notif) {
        g_fn_vigem_x360_unreg_notif(target);
    }
    g_vigem_notif_registered[pad_index] = false;
    if (g_vigem_client && g_fn_vigem_target_remove) {
        (void)g_fn_vigem_target_remove(g_vigem_client, target);
    }
    if (g_fn_vigem_target_free) {
        g_fn_vigem_target_free(target);
    }
    g_vigem_targets[pad_index] = NULL;
}

static void vigem_disconnect_client_if_idle_locked(void) {
    for (int i = 0; i < YOYO_MAX_VIGEM_PADS; i++) {
        if (g_vigem_targets[i] != NULL) return;
    }
    if (g_vigem_client) {
        if (g_fn_vigem_disconnect) g_fn_vigem_disconnect(g_vigem_client);
        if (g_fn_vigem_free) g_fn_vigem_free(g_vigem_client);
        g_vigem_client = NULL;
    }
}

static void destroy_vigem_all(void) {
    vigem_lock_ensure();
    EnterCriticalSection(&g_vigem_lock);
    napi_threadsafe_function tsfn = g_vigem_rumble_tsfn;
    g_vigem_rumble_tsfn = NULL;
    for (int i = 0; i < YOYO_MAX_VIGEM_PADS; i++) {
        vigem_disconnect_pad_locked(i);
    }
    if (g_vigem_client) {
        if (g_fn_vigem_disconnect) g_fn_vigem_disconnect(g_vigem_client);
        if (g_fn_vigem_free) g_fn_vigem_free(g_vigem_client);
        g_vigem_client = NULL;
    }
    if (g_vigem_dll) {
        FreeLibrary(g_vigem_dll);
        g_vigem_dll = NULL;
    }
    g_vigem_load_tried = false;
    g_vigem_symbols_ok = false;
    g_fn_vigem_alloc = NULL;
    g_fn_vigem_free = NULL;
    g_fn_vigem_connect = NULL;
    g_fn_vigem_disconnect = NULL;
    g_fn_vigem_target_x360_alloc = NULL;
    g_fn_vigem_target_free = NULL;
    g_fn_vigem_target_add = NULL;
    g_fn_vigem_target_remove = NULL;
    g_fn_vigem_target_x360_update = NULL;
    g_fn_vigem_x360_reg_notif = NULL;
    g_fn_vigem_x360_unreg_notif = NULL;
    LeaveCriticalSection(&g_vigem_lock);
    if (tsfn) {
        (void)napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
    }
}

static napi_value fn_vigem_connect(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    (void)napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    int32_t pad_index = 0;
    if (argc >= 1 && argv[0]) {
        (void)get_int32(env, argv[0], &pad_index);
    }
    vigem_lock_ensure();
    EnterCriticalSection(&g_vigem_lock);
    bool ok = vigem_ensure_pad_locked(pad_index);
    LeaveCriticalSection(&g_vigem_lock);
    return js_bool(env, ok);
}

static napi_value fn_vigem_submit_report(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return js_bool(env, false);
    }
    napi_valuetype t;
    if (napi_typeof(env, argv[0], &t) != napi_ok || t != napi_object) {
        return js_bool(env, false);
    }

    double pad_d = 0, buttons_d = 0, lt_d = 0, rt_d = 0;
    double lx_d = 0, ly_d = 0, rx_d = 0, ry_d = 0;
    (void)win_get_prop_double(env, argv[0], "padIndex", &pad_d);
    (void)win_get_prop_double(env, argv[0], "buttons", &buttons_d);
    (void)win_get_prop_double(env, argv[0], "leftTrigger", &lt_d);
    (void)win_get_prop_double(env, argv[0], "rightTrigger", &rt_d);
    (void)win_get_prop_double(env, argv[0], "thumbLX", &lx_d);
    (void)win_get_prop_double(env, argv[0], "thumbLY", &ly_d);
    (void)win_get_prop_double(env, argv[0], "thumbRX", &rx_d);
    (void)win_get_prop_double(env, argv[0], "thumbRY", &ry_d);

    int pad_index = (int)pad_d;
    if (pad_index < 0 || pad_index >= YOYO_MAX_VIGEM_PADS) {
        return js_bool(env, false);
    }

    if (lt_d < 0.0) lt_d = 0.0;
    if (lt_d > 255.0) lt_d = 255.0;
    if (rt_d < 0.0) rt_d = 0.0;
    if (rt_d > 255.0) rt_d = 255.0;
    if (lx_d < -32768.0) lx_d = -32768.0;
    if (lx_d > 32767.0) lx_d = 32767.0;
    if (ly_d < -32768.0) ly_d = -32768.0;
    if (ly_d > 32767.0) ly_d = 32767.0;
    if (rx_d < -32768.0) rx_d = -32768.0;
    if (rx_d > 32767.0) rx_d = 32767.0;
    if (ry_d < -32768.0) ry_d = -32768.0;
    if (ry_d > 32767.0) ry_d = 32767.0;

    YOYO_XUSB_REPORT rep;
    rep.wButtons = (USHORT)((uint32_t)buttons_d & 0xffffu);
    rep.bLeftTrigger = (BYTE)(uint32_t)lt_d;
    rep.bRightTrigger = (BYTE)(uint32_t)rt_d;
    rep.sThumbLX = (SHORT)(int32_t)lx_d;
    rep.sThumbLY = (SHORT)(int32_t)ly_d;
    rep.sThumbRX = (SHORT)(int32_t)rx_d;
    rep.sThumbRY = (SHORT)(int32_t)ry_d;

    vigem_lock_ensure();
    EnterCriticalSection(&g_vigem_lock);
    bool ok = vigem_ensure_pad_locked(pad_index);
    if (ok) {
        ok = g_fn_vigem_target_x360_update(g_vigem_client, g_vigem_targets[pad_index], rep) == YOYO_VIGEM_ERROR_NONE;
    }
    LeaveCriticalSection(&g_vigem_lock);
    return js_bool(env, ok);
}

static napi_value fn_vigem_disconnect(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    (void)napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    int32_t pad_index = -1;
    if (argc >= 1 && argv[0]) {
        napi_valuetype t;
        if (napi_typeof(env, argv[0], &t) == napi_ok && t == napi_number) {
            (void)get_int32(env, argv[0], &pad_index);
        }
    }

    vigem_lock_ensure();
    EnterCriticalSection(&g_vigem_lock);
    if (pad_index >= 0 && pad_index < YOYO_MAX_VIGEM_PADS) {
        vigem_disconnect_pad_locked(pad_index);
        vigem_disconnect_client_if_idle_locked();
    } else {
        for (int i = 0; i < YOYO_MAX_VIGEM_PADS; i++) {
            vigem_disconnect_pad_locked(i);
        }
        vigem_disconnect_client_if_idle_locked();
    }
    LeaveCriticalSection(&g_vigem_lock);
    return js_bool(env, true);
}

static napi_value fn_vigem_set_rumble_callback(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    (void)napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

    napi_threadsafe_function new_tsfn = NULL;
    if (argc >= 1 && argv[0]) {
        napi_valuetype t;
        if (napi_typeof(env, argv[0], &t) == napi_ok && t == napi_function) {
            napi_value res_name;
            napi_create_string_utf8(env, "yoyo_vigem_rumble", NAPI_AUTO_LENGTH, &res_name);
            if (napi_create_threadsafe_function(
                    env,
                    argv[0],
                    NULL,
                    res_name,
                    64,
                    1,
                    NULL,
                    NULL,
                    NULL,
                    vigem_rumble_call_js,
                    &new_tsfn) != napi_ok) {
                return js_bool(env, false);
            }
            (void)napi_unref_threadsafe_function(env, new_tsfn);
        }
    }

    vigem_lock_ensure();
    EnterCriticalSection(&g_vigem_lock);
    napi_threadsafe_function old_tsfn = g_vigem_rumble_tsfn;
    g_vigem_rumble_tsfn = new_tsfn;
    LeaveCriticalSection(&g_vigem_lock);

    if (old_tsfn) {
        (void)napi_release_threadsafe_function(old_tsfn, napi_tsfn_release);
    }
    return js_bool(env, true);
}

/* ------------------------------------------------------------------ */
/* Module init: register all exports                                   */
/* ------------------------------------------------------------------ */

static napi_value fn_version(napi_env env, napi_callback_info info) {
    (void)info;
    return js_string(env, YOYO_WIN32_VERSION);
}

#define EXPORT_FN(exports, name, fn)                                              \
    do {                                                                          \
        napi_value f;                                                             \
        napi_create_function(env, name, NAPI_AUTO_LENGTH, fn, NULL, &f);          \
        napi_set_named_property(env, exports, name, f);                           \
    } while (0)

static napi_value Init(napi_env env, napi_value exports) {
    EXPORT_FN(exports, "probeCapabilities", fn_probe_capabilities);
    EXPORT_FN(exports, "openCapture", fn_open_capture);
    EXPORT_FN(exports, "grabFrameRgba", fn_grab_frame_rgba);
    EXPORT_FN(exports, "closeCapture", fn_close_capture);
    EXPORT_FN(exports, "injectMouseMove", fn_inject_mouse_move);
    EXPORT_FN(exports, "injectMouseButton", fn_inject_mouse_button);
    EXPORT_FN(exports, "injectMouseWheel", fn_inject_mouse_wheel);
    EXPORT_FN(exports, "injectKey", fn_inject_key);
    EXPORT_FN(exports, "injectUnicodeText", fn_inject_unicode_text);
    EXPORT_FN(exports, "sendSas", fn_send_sas);
    EXPORT_FN(exports, "injectPen", fn_inject_pen);
    EXPORT_FN(exports, "injectTouch", fn_inject_touch);
    EXPORT_FN(exports, "closePointerDevices", fn_close_pointer_devices);
    EXPORT_FN(exports, "setPrivacyCurtain", fn_set_privacy_curtain);
    EXPORT_FN(exports, "setHostMute", fn_set_host_mute);
    EXPORT_FN(exports, "openAudioLoopback", fn_open_audio_loopback);
    EXPORT_FN(exports, "readAudioFrame", fn_read_audio_frame);
    EXPORT_FN(exports, "closeAudioLoopback", fn_close_audio_loopback);
    EXPORT_FN(exports, "listWindows", fn_list_windows);
    EXPORT_FN(exports, "grabWindowRgba", fn_grab_window_rgba);
    EXPORT_FN(exports, "setDisplayMode", fn_set_display_mode);
    EXPORT_FN(exports, "restoreDisplayModes", fn_restore_display_modes);
    EXPORT_FN(exports, "vigemConnect", fn_vigem_connect);
    EXPORT_FN(exports, "vigemSubmitReport", fn_vigem_submit_report);
    EXPORT_FN(exports, "vigemDisconnect", fn_vigem_disconnect);
    EXPORT_FN(exports, "vigemSetRumbleCallback", fn_vigem_set_rumble_callback);
    EXPORT_FN(exports, "version", fn_version);
    napi_value ver;
    napi_create_string_utf8(env, YOYO_WIN32_VERSION, NAPI_AUTO_LENGTH, &ver);
    napi_set_named_property(env, exports, "version", ver);
    /* Distinct property so callers can distinguish function vs string. */
    EXPORT_FN(exports, "addonVersion", fn_version);
    napi_add_env_cleanup_hook(env, pointer_env_cleanup, NULL);
    return exports;
}

#else /* !_WIN32 */
#include <node_api.h>
#include <stdlib.h>
static napi_value stub_throw(napi_env env, napi_callback_info info) {
    (void)info;
    napi_throw_error(env, NULL, "yoyo_win32: Windows-only addon (build on win32)");
    return NULL;
}
#define EXPORT_STUB(name)                                                         \
    do {                                                                          \
        napi_value f;                                                             \
        napi_create_function(env, name, NAPI_AUTO_LENGTH, stub_throw, NULL, &f);  \
        napi_set_named_property(env, exports, name, f);                           \
    } while (0)
static napi_value Init(napi_env env, napi_value exports) {
    EXPORT_STUB("probeCapabilities");
    EXPORT_STUB("openCapture");
    EXPORT_STUB("grabFrameRgba");
    EXPORT_STUB("closeCapture");
    EXPORT_STUB("injectMouseMove");
    EXPORT_STUB("injectMouseButton");
    EXPORT_STUB("injectMouseWheel");
    EXPORT_STUB("injectKey");
    EXPORT_STUB("injectUnicodeText");
    EXPORT_STUB("sendSas");
    EXPORT_STUB("injectPen");
    EXPORT_STUB("injectTouch");
    EXPORT_STUB("closePointerDevices");
    EXPORT_STUB("setPrivacyCurtain");
    EXPORT_STUB("setHostMute");
    EXPORT_STUB("openAudioLoopback");
    EXPORT_STUB("readAudioFrame");
    EXPORT_STUB("closeAudioLoopback");
    EXPORT_STUB("listWindows");
    EXPORT_STUB("grabWindowRgba");
    EXPORT_STUB("setDisplayMode");
    EXPORT_STUB("restoreDisplayModes");
    EXPORT_STUB("vigemConnect");
    EXPORT_STUB("vigemSubmitReport");
    EXPORT_STUB("vigemDisconnect");
    EXPORT_STUB("vigemSetRumbleCallback");
    EXPORT_STUB("addonVersion");
    napi_value ver;
    napi_create_string_utf8(env, "12.0.0-stub", NAPI_AUTO_LENGTH, &ver);
    napi_set_named_property(env, exports, "version", ver);
    return exports;
}
#endif /* _WIN32 */

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
