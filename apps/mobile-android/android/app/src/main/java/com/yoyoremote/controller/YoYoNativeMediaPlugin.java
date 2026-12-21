package com.yoyoremote.controller;

import android.app.Activity;
import android.graphics.Color;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.util.Base64;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;

import androidx.annotation.NonNull;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.ByteBuffer;

/**
 * Native Capacitor plugin that decodes YRM1 H.264 (type 4), H.265 (type 9),
 * and AV1 (type 10) video streams via Android hardware MediaCodec bound to a
 * native SurfaceView positioned behind the transparent Capacitor WebView.
 */
@CapacitorPlugin(name = "YoYoNativeMedia")
public class YoYoNativeMediaPlugin extends Plugin implements SurfaceHolder.Callback {

    public static final int FRAME_TYPE_H264 = 4;
    public static final int FRAME_TYPE_H265 = 9;
    public static final int FRAME_TYPE_AV1 = 10;

    private static final long DEQUEUE_TIMEOUT_US = 10_000L;
    private static final int DEFAULT_BACKGROUND_COLOR = 0xFF0B0F19;
    private static final int MAX_SUPPORTED_INPUT_SIZE = 16 * 1024 * 1024;
    private static final int MAX_OVERSIZE_RECOVERY_ATTEMPTS = 2;

    private final Object codecLock = new Object();
    private SurfaceView surfaceView;
    private volatile Surface activeSurface;
    private MediaCodec mediaCodec;
    private HandlerThread decodeThread;
    private Handler decodeHandler;

    private String configuredCodec;
    private String configuredMime;
    private int configuredWidth;
    private int configuredHeight;
    private boolean configuredLowLatency = true;
    private boolean configuredHdr = false;
    private int configuredMaxInputSize = 0;
    private boolean maxInputSizeSupported = true;
    private int oversizeRecoveryAttempts = 0;
    private boolean oversizeRecoveryKeyframeSent = false;
    private volatile boolean awaitingKeyframe = true;
    private volatile boolean surfaceReady = false;

    private long decodedFrames = 0;
    private long droppedFrames = 0;
    private long decodeErrors = 0;
    private double lastDecodeMs = 0.0;

    @Override
    public void load() {
        super.load();
        decodeThread = new HandlerThread("YoYoMediaDecode");
        decodeThread.start();
        decodeHandler = new Handler(decodeThread.getLooper());
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject codecs = new JSObject();
        boolean h264 = hasDecoderForMime(MediaFormat.MIMETYPE_VIDEO_AVC);
        boolean h265 = hasDecoderForMime(MediaFormat.MIMETYPE_VIDEO_HEVC);
        boolean av1 = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
            && hasDecoderForMime(MediaFormat.MIMETYPE_VIDEO_AV1);
        codecs.put("h264", h264);
        codecs.put("h265", h265);
        codecs.put("av1", av1);

        JSObject ret = new JSObject();
        ret.put("available", h264 || h265 || av1);
        ret.put("codecs", codecs);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        call.resolve(ret);
    }

    @PluginMethod
    public void configure(PluginCall call) {
        String codecParam = call.getString("codec", null);
        Integer frameType = call.getInt("frameType", null);
        String codec = resolveCodecName(codecParam, frameType);
        String mime = mimeForCodec(codec);
        if (mime == null) {
            call.reject("Unsupported codec: " + codecParam);
            return;
        }

        int width = call.getInt("width", 1920);
        int height = call.getInt("height", 1080);
        boolean lowLatency = Boolean.TRUE.equals(call.getBoolean("lowLatency", true));
        boolean hdr = Boolean.TRUE.equals(call.getBoolean("hdr", false));

        if (width <= 0) width = 1920;
        if (height <= 0) height = 1080;

        synchronized (codecLock) {
            configuredCodec = codec;
            configuredMime = mime;
            configuredWidth = width;
            configuredHeight = height;
            configuredLowLatency = lowLatency;
            configuredHdr = hdr;
            configuredMaxInputSize = 0;
            maxInputSizeSupported = true;
            oversizeRecoveryAttempts = 0;
            oversizeRecoveryKeyframeSent = false;
            awaitingKeyframe = true;
        }

        ensureSurfaceBehindWebView(() -> {
            if (decodeHandler != null) {
                decodeHandler.post(this::reconfigureCodecLockedSafe);
            } else {
                reconfigureCodecLockedSafe();
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("codec", codec);
            ret.put("mime", mime);
            ret.put("width", configuredWidth);
            ret.put("height", configuredHeight);
            ret.put("surfaceReady", surfaceReady);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void decodeFrame(PluginCall call) {
        String dataB64 = call.getString("data", null);
        if (dataB64 == null || dataB64.isEmpty()) {
            droppedFrames++;
            call.reject("Missing frame data");
            return;
        }
        final boolean isKey = Boolean.TRUE.equals(call.getBoolean("keyframe", false));
        final long timestampUs = call.getLong("timestampUs", SystemClock.elapsedRealtimeNanos() / 1000L);
        final Integer frameType = call.getInt("frameType", null);
        final String codecParam = call.getString("codec", null);

        final byte[] payload;
        try {
            payload = Base64.decode(dataB64, Base64.DEFAULT);
        } catch (IllegalArgumentException ex) {
            droppedFrames++;
            call.reject("Invalid base64 payload", ex);
            return;
        }

        if (payload == null || payload.length == 0) {
            droppedFrames++;
            call.reject("Empty decoded payload");
            return;
        }

        Runnable task = () -> decodePayloadOnWorker(payload, timestampUs, isKey, codecParam, frameType, call);
        if (decodeHandler != null) {
            decodeHandler.post(task);
        } else {
            task.run();
        }
    }

    @PluginMethod
    public void reset(PluginCall call) {
        Runnable task = () -> {
            synchronized (codecLock) {
                awaitingKeyframe = true;
                oversizeRecoveryAttempts = 0;
                oversizeRecoveryKeyframeSent = false;
                if (mediaCodec != null) {
                    try {
                        mediaCodec.flush();
                    } catch (IllegalStateException ex) {
                        reconfigureCodecLocked();
                    }
                }
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        };
        if (decodeHandler != null) {
            decodeHandler.post(task);
        } else {
            task.run();
        }
    }

    @PluginMethod
    public void destroy(PluginCall call) {
        releaseCodecAndSurface();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getStats(PluginCall call) {
        JSObject ret = new JSObject();
        synchronized (codecLock) {
            ret.put("available", true);
            ret.put("configured", mediaCodec != null);
            ret.put("codec", configuredCodec);
            ret.put("mime", configuredMime);
            ret.put("width", configuredWidth);
            ret.put("height", configuredHeight);
            ret.put("decodedFrames", decodedFrames);
            ret.put("droppedFrames", droppedFrames);
            ret.put("decodeErrors", decodeErrors);
            ret.put("decodeMs", lastDecodeMs);
            ret.put("awaitingKeyframe", awaitingKeyframe);
            ret.put("surfaceReady", surfaceReady);
        }
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        releaseCodecAndSurface();
        if (decodeThread != null) {
            decodeThread.quitSafely();
            decodeThread = null;
            decodeHandler = null;
        }
        super.handleOnDestroy();
    }

    private void decodePayloadOnWorker(
        byte[] payload,
        long timestampUs,
        boolean isKey,
        String codecParam,
        Integer frameType,
        PluginCall call
    ) {
        long startNs = SystemClock.elapsedRealtimeNanos();
        synchronized (codecLock) {
            String frameCodec = resolveCodecName(codecParam, frameType);
            if (frameCodec != null && configuredCodec != null && !frameCodec.equals(configuredCodec)) {
                if (!isKey) {
                    droppedFrames++;
                    emitNeedKeyframe("codec-mismatch", frameCodec);
                    resolveDecode(call, false);
                    return;
                }
                configuredCodec = frameCodec;
                configuredMime = mimeForCodec(frameCodec);
                reconfigureCodecLocked();
            }

            if (mediaCodec == null && surfaceReady && activeSurface != null && configuredMime != null) {
                reconfigureCodecLocked();
            }

            if (mediaCodec == null) {
                droppedFrames++;
                resolveDecode(call, false);
                return;
            }

            if (awaitingKeyframe && !isKey) {
                droppedFrames++;
                emitNeedKeyframe("awaiting-keyframe", configuredCodec);
                resolveDecode(call, false);
                return;
            }

            try {
                int inIndex = mediaCodec.dequeueInputBuffer(DEQUEUE_TIMEOUT_US);
                if (inIndex < 0) {
                    droppedFrames++;
                    resolveDecode(call, false);
                    return;
                }
                ByteBuffer inputBuffer = mediaCodec.getInputBuffer(inIndex);
                if (inputBuffer == null) {
                    droppedFrames++;
                    resolveDecode(call, false);
                    return;
                }
                inputBuffer.clear();
                if (payload.length > inputBuffer.remaining()) {
                    handleOversizeInputBufferLocked(
                        inIndex,
                        payload.length,
                        inputBuffer.remaining(),
                        timestampUs,
                        call
                    );
                    return;
                }
                inputBuffer.put(payload);
                int flags = isKey ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0;
                mediaCodec.queueInputBuffer(inIndex, 0, payload.length, timestampUs, flags);
                oversizeRecoveryAttempts = 0;
                oversizeRecoveryKeyframeSent = false;
                if (isKey) {
                    awaitingKeyframe = false;
                }

                MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
                int outIndex = mediaCodec.dequeueOutputBuffer(info, 0);
                while (outIndex >= 0) {
                    // Render directly onto the native SurfaceView behind the transparent WebView.
                    mediaCodec.releaseOutputBuffer(outIndex, true);
                    decodedFrames++;
                    outIndex = mediaCodec.dequeueOutputBuffer(info, 0);
                }

                lastDecodeMs = (SystemClock.elapsedRealtimeNanos() - startNs) / 1_000_000.0;
                resolveDecode(call, true);
            } catch (Exception ex) {
                decodeErrors++;
                droppedFrames++;
                awaitingKeyframe = true;
                emitDecodeError(ex.getMessage());
                emitNeedKeyframe("decode-error", configuredCodec);
                reconfigureCodecLocked();
                resolveDecode(call, false);
            }
        }
    }

    private void handleOversizeInputBufferLocked(
        int inIndex,
        int payloadLength,
        int availableCapacity,
        long timestampUs,
        PluginCall call
    ) {
        // Release the dequeued input buffer cleanly without writing out-of-bounds bytes.
        try {
            if (mediaCodec != null) {
                mediaCodec.queueInputBuffer(inIndex, 0, 0, timestampUs, 0);
            }
        } catch (Exception ignored) {
        }

        droppedFrames++;
        awaitingKeyframe = true;

        int targetInputSize = computeNextMaxInputSize(
            payloadLength,
            availableCapacity,
            configuredMaxInputSize
        );
        if (maxInputSizeSupported
            && oversizeRecoveryAttempts < MAX_OVERSIZE_RECOVERY_ATTEMPTS
            && payloadLength <= MAX_SUPPORTED_INPUT_SIZE
            && targetInputSize > configuredMaxInputSize) {
            configuredMaxInputSize = targetInputSize;
            oversizeRecoveryAttempts++;
            reconfigureCodecLocked();
        }

        // Request at most one bounded recovery keyframe until a frame decodes cleanly.
        if (!oversizeRecoveryKeyframeSent) {
            oversizeRecoveryKeyframeSent = true;
            emitNeedKeyframe("input-buffer-overflow", configuredCodec);
        }

        resolveDecode(call, false);
    }

    static int computeNextMaxInputSize(int payloadLength, int availableCapacity, int currentMaxInputSize) {
        int headroom = payloadLength / 4;
        long desired = (long) payloadLength + headroom;
        long doubled = Math.max((long) availableCapacity * 2L, (long) currentMaxInputSize * 2L);
        long candidate = Math.max(desired, doubled);
        if (candidate > MAX_SUPPORTED_INPUT_SIZE) {
            return MAX_SUPPORTED_INPUT_SIZE;
        }
        return (int) Math.max(payloadLength, candidate);
    }

    private void resolveDecode(PluginCall call, boolean queued) {
        JSObject ret = new JSObject();
        ret.put("queued", queued);
        ret.put("decodedFrames", decodedFrames);
        ret.put("droppedFrames", droppedFrames);
        ret.put("decodeMs", lastDecodeMs);
        call.resolve(ret);
    }

    private void ensureSurfaceBehindWebView(Runnable onAttached) {
        Activity activity = getActivity();
        if (activity == null) {
            onAttached.run();
            return;
        }
        activity.runOnUiThread(() -> {
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView != null) {
                webView.setBackgroundColor(Color.TRANSPARENT);
                webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);
            }

            if (surfaceView == null) {
                ViewGroup root = activity.findViewById(android.R.id.content);
                if (root != null) {
                    surfaceView = new SurfaceView(activity);
                    surfaceView.setLayoutParams(new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    ));
                    surfaceView.setZOrderMediaOverlay(false);
                    surfaceView.getHolder().addCallback(this);
                    // Insert at index 0 so the native video surface renders behind the WebView HUD.
                    root.addView(surfaceView, 0);
                }
            }
            onAttached.run();
        });
    }

    private void reconfigureCodecLockedSafe() {
        synchronized (codecLock) {
            reconfigureCodecLocked();
        }
    }

    private void reconfigureCodecLocked() {
        releaseCodecLocked();
        if (configuredMime == null || !surfaceReady || activeSurface == null || !activeSurface.isValid()) {
            return;
        }
        try {
            MediaCodec codec = MediaCodec.createDecoderByType(configuredMime);
            MediaFormat format = buildMediaFormatLocked(configuredMaxInputSize > 0 && maxInputSizeSupported);
            try {
                codec.configure(format, activeSurface, null, 0);
            } catch (Exception configureEx) {
                if (configuredMaxInputSize > 0 && maxInputSizeSupported) {
                    try {
                        codec.release();
                    } catch (Exception ignored) {
                    }
                    maxInputSizeSupported = false;
                    configuredMaxInputSize = 0;
                    codec = MediaCodec.createDecoderByType(configuredMime);
                    format = buildMediaFormatLocked(false);
                    codec.configure(format, activeSurface, null, 0);
                } else {
                    try {
                        codec.release();
                    } catch (Exception ignored) {
                    }
                    throw configureEx;
                }
            }
            codec.start();
            mediaCodec = codec;
            awaitingKeyframe = true;
        } catch (Exception ex) {
            decodeErrors++;
            emitDecodeError("configure failed: " + ex.getMessage());
            releaseCodecLocked();
        }
    }

    private MediaFormat buildMediaFormatLocked(boolean includeMaxInputSize) {
        MediaFormat format = MediaFormat.createVideoFormat(
            configuredMime,
            configuredWidth,
            configuredHeight
        );
        if (configuredLowLatency && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
        }
        if (configuredHdr) {
            format.setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT2020);
            format.setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_ST2084);
            format.setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED);
        }
        if (includeMaxInputSize && configuredMaxInputSize > 0) {
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, configuredMaxInputSize);
        }
        return format;
    }

    private void releaseCodecLocked() {
        if (mediaCodec != null) {
            try {
                mediaCodec.stop();
            } catch (Exception ignored) {
            }
            try {
                mediaCodec.release();
            } catch (Exception ignored) {
            }
            mediaCodec = null;
        }
    }

    private void releaseCodecAndSurface() {
        synchronized (codecLock) {
            releaseCodecLocked();
            activeSurface = null;
            surfaceReady = false;
            awaitingKeyframe = true;
        }
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(() -> {
                if (surfaceView != null) {
                    surfaceView.getHolder().removeCallback(this);
                    ViewGroup parent = (ViewGroup) surfaceView.getParent();
                    if (parent != null) {
                        parent.removeView(surfaceView);
                    }
                    surfaceView = null;
                }
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null) {
                    webView.setBackgroundColor(DEFAULT_BACKGROUND_COLOR);
                }
            });
        }
    }

    @Override
    public void surfaceCreated(@NonNull SurfaceHolder holder) {
        synchronized (codecLock) {
            activeSurface = holder.getSurface();
            surfaceReady = activeSurface != null && activeSurface.isValid();
        }
        if (decodeHandler != null) {
            decodeHandler.post(this::reconfigureCodecLockedSafe);
        }
    }

    @Override
    public void surfaceChanged(@NonNull SurfaceHolder holder, int format, int width, int height) {
        synchronized (codecLock) {
            activeSurface = holder.getSurface();
            surfaceReady = activeSurface != null && activeSurface.isValid();
        }
    }

    @Override
    public void surfaceDestroyed(@NonNull SurfaceHolder holder) {
        synchronized (codecLock) {
            surfaceReady = false;
            activeSurface = null;
            releaseCodecLocked();
        }
    }

    private void emitNeedKeyframe(String reason, String codec) {
        JSObject data = new JSObject();
        data.put("reason", reason);
        data.put("codec", codec);
        notifyListeners("needKeyframe", data);
    }

    private void emitDecodeError(String message) {
        JSObject data = new JSObject();
        data.put("message", message != null ? message : "unknown");
        notifyListeners("decodeError", data);
    }

    private static String resolveCodecName(String codecParam, Integer frameType) {
        if (frameType != null) {
            if (frameType == FRAME_TYPE_H264) return "h264";
            if (frameType == FRAME_TYPE_H265) return "h265";
            if (frameType == FRAME_TYPE_AV1) return "av1";
        }
        if (codecParam == null) return null;
        String lower = codecParam.toLowerCase();
        if (lower.equals("h264") || lower.startsWith("avc")) return "h264";
        if (lower.equals("h265") || lower.equals("hevc") || lower.startsWith("hvc") || lower.startsWith("hev")) return "h265";
        if (lower.equals("av1") || lower.startsWith("av01")) return "av1";
        return null;
    }

    private static String mimeForCodec(String codec) {
        if ("h264".equals(codec)) return MediaFormat.MIMETYPE_VIDEO_AVC;
        if ("h265".equals(codec)) return MediaFormat.MIMETYPE_VIDEO_HEVC;
        if ("av1".equals(codec) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return MediaFormat.MIMETYPE_VIDEO_AV1;
        }
        return null;
    }

    private static boolean hasDecoderForMime(String mime) {
        if (mime == null) return false;
        try {
            MediaCodecList list = new MediaCodecList(MediaCodecList.REGULAR_CODECS);
            for (MediaCodecInfo info : list.getCodecInfos()) {
                if (info.isEncoder()) continue;
                for (String type : info.getSupportedTypes()) {
                    if (type.equalsIgnoreCase(mime)) {
                        return true;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return false;
    }
}
