package com.yoyoremote.controller;

import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Build;
import android.os.CombinedVibration;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.SparseArray;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Native Capacitor input & haptics bridge:
 * - Captures Android InputDevice MotionEvent (sticks, triggers, D-pad) and
 *   KeyEvent (gamepad buttons) at native rates.
 * - Captures SensorManager gyroscope data at native sensor rates.
 * - Routes dual-rumble vibration requests to InputDevice / system VibratorManager.
 */
@CapacitorPlugin(name = "YoYoNativeHid")
public class YoYoNativeHidPlugin extends Plugin implements SensorEventListener {

    private static final int BUTTON_COUNT = 17;
    private static final int MAX_SLOTS = 4;
    private static final float RAD_TO_DEG = (float) (180.0 / Math.PI);

    private static final class PadState {
        final int deviceId;
        final int padIndex;
        final String name;
        final float[] axes = new float[4];
        final float[] buttons = new float[BUTTON_COUNT];

        PadState(int deviceId, int padIndex, String name) {
            this.deviceId = deviceId;
            this.padIndex = padIndex;
            this.name = name != null ? name : ("Android Gamepad " + padIndex);
        }
    }

    private final SparseArray<PadState> padsByDeviceId = new SparseArray<>();
    private volatile boolean captureActive = false;
    private volatile boolean gyroActive = false;

    private SensorManager sensorManager;
    private Sensor gyroSensor;
    private long lastGyroTimestampNs = 0L;

    @Override
    public void load() {
        super.load();
        Context ctx = getContext();
        if (ctx != null) {
            sensorManager = (SensorManager) ctx.getSystemService(Context.SENSOR_SERVICE);
            if (sensorManager != null) {
                gyroSensor = sensorManager.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
            }
        }
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", true);
        ret.put("hasGyroscope", gyroSensor != null);
        ret.put("hasVibrator", hasAnyVibrator());
        ret.put("connectedDevices", listGamepadIds().length());
        call.resolve(ret);
    }

    @PluginMethod
    public void startCapture(PluginCall call) {
        captureActive = true;
        JSObject ret = new JSObject();
        ret.put("active", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopCapture(PluginCall call) {
        captureActive = false;
        JSObject ret = new JSObject();
        ret.put("active", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void startGyro(PluginCall call) {
        if (sensorManager == null || gyroSensor == null) {
            JSObject ret = new JSObject();
            ret.put("active", false);
            ret.put("reason", "no-gyroscope");
            call.resolve(ret);
            return;
        }
        int delay = SensorManager.SENSOR_DELAY_GAME;
        String mode = call.getString("delay", "game");
        if ("fastest".equalsIgnoreCase(mode)) {
            delay = SensorManager.SENSOR_DELAY_FASTEST;
        }
        lastGyroTimestampNs = 0L;
        if (!gyroActive) {
            sensorManager.registerListener(this, gyroSensor, delay);
            gyroActive = true;
        }
        JSObject ret = new JSObject();
        ret.put("active", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopGyro(PluginCall call) {
        stopGyroInternal();
        JSObject ret = new JSObject();
        ret.put("active", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void getConnectedGamepads(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("gamepads", listGamepadIds());
        call.resolve(ret);
    }

    @PluginMethod
    public void rumble(PluginCall call) {
        int padIndex = call.getInt("padIndex", 0);
        int durationMs = Math.max(0, Math.min(10_000, call.getInt("durationMs", 200)));
        double strong = Math.max(0.0, Math.min(1.0, call.getDouble("strongMagnitude", 0.5)));
        double weak = Math.max(0.0, Math.min(1.0, call.getDouble("weakMagnitude", 0.5)));

        boolean dispatched = dispatchRumble(padIndex, durationMs, strong, weak);
        JSObject ret = new JSObject();
        ret.put("ok", dispatched);
        ret.put("padIndex", padIndex);
        ret.put("durationMs", durationMs);
        call.resolve(ret);
    }

    /**
     * Called from MainActivity.dispatchGenericMotionEvent for joystick / gamepad motion events.
     */
    public boolean handleMotionEvent(MotionEvent ev) {
        if (!captureActive || ev == null) return false;
        int source = ev.getSource();
        if ((source & InputDevice.SOURCE_JOYSTICK) != InputDevice.SOURCE_JOYSTICK
            && (source & InputDevice.SOURCE_GAMEPAD) != InputDevice.SOURCE_GAMEPAD
            && (source & InputDevice.SOURCE_DPAD) != InputDevice.SOURCE_DPAD) {
            return false;
        }

        PadState state = getOrCreatePadState(ev.getDeviceId(), ev.getDevice());
        if (state == null) return false;

        state.axes[0] = clampAxis(ev.getAxisValue(MotionEvent.AXIS_X));
        state.axes[1] = clampAxis(ev.getAxisValue(MotionEvent.AXIS_Y));
        state.axes[2] = clampAxis(ev.getAxisValue(MotionEvent.AXIS_Z));
        state.axes[3] = clampAxis(ev.getAxisValue(MotionEvent.AXIS_RZ));

        float lt = Math.max(ev.getAxisValue(MotionEvent.AXIS_LTRIGGER), ev.getAxisValue(MotionEvent.AXIS_BRAKE));
        float rt = Math.max(ev.getAxisValue(MotionEvent.AXIS_RTRIGGER), ev.getAxisValue(MotionEvent.AXIS_GAS));
        state.buttons[6] = clamp01(lt);
        state.buttons[7] = clamp01(rt);

        float hatX = ev.getAxisValue(MotionEvent.AXIS_HAT_X);
        float hatY = ev.getAxisValue(MotionEvent.AXIS_HAT_Y);
        state.buttons[12] = hatY < -0.5f ? 1.0f : 0.0f; // dpadUp
        state.buttons[13] = hatY > 0.5f ? 1.0f : 0.0f;  // dpadDown
        state.buttons[14] = hatX < -0.5f ? 1.0f : 0.0f; // dpadLeft
        state.buttons[15] = hatX > 0.5f ? 1.0f : 0.0f;  // dpadRight

        emitGamepadState(state);
        return true;
    }

    /**
     * Called from MainActivity.dispatchKeyEvent for physical gamepad buttons.
     */
    public boolean handleKeyEvent(KeyEvent ev) {
        if (!captureActive || ev == null) return false;
        int source = ev.getSource();
        if ((source & InputDevice.SOURCE_GAMEPAD) != InputDevice.SOURCE_GAMEPAD
            && (source & InputDevice.SOURCE_JOYSTICK) != InputDevice.SOURCE_JOYSTICK) {
            return false;
        }

        int btnIndex = mapKeyCodeToButtonIndex(ev.getKeyCode());
        if (btnIndex < 0) return false;

        PadState state = getOrCreatePadState(ev.getDeviceId(), ev.getDevice());
        if (state == null) return false;

        if (ev.getAction() == KeyEvent.ACTION_DOWN) {
            state.buttons[btnIndex] = 1.0f;
            emitGamepadState(state);
            return true;
        } else if (ev.getAction() == KeyEvent.ACTION_UP) {
            state.buttons[btnIndex] = 0.0f;
            emitGamepadState(state);
            return true;
        }
        return false;
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (!gyroActive || event == null || event.sensor == null) return;
        if (event.sensor.getType() != Sensor.TYPE_GYROSCOPE) return;

        long ts = event.timestamp;
        if (lastGyroTimestampNs == 0L) {
            lastGyroTimestampNs = ts;
            return;
        }
        float dtSec = (ts - lastGyroTimestampNs) * 1e-9f;
        lastGyroTimestampNs = ts;
        if (dtSec <= 0f || dtSec > 0.5f) return;

        // Angular velocity (rad/s) integrated over dt -> degrees delta.
        float wx = event.values[0];
        float wy = event.values[1];
        float wz = event.values[2];
        float dPitch = wx * dtSec * RAD_TO_DEG;
        float dYaw = wy * dtSec * RAD_TO_DEG;
        float dRoll = wz * dtSec * RAD_TO_DEG;

        JSObject payload = new JSObject();
        payload.put("dYaw", dYaw);
        payload.put("dPitch", dPitch);
        payload.put("dRoll", dRoll);
        payload.put("wx", wx);
        payload.put("wy", wy);
        payload.put("wz", wz);
        payload.put("timestampMs", SystemClock.elapsedRealtime());
        notifyListeners("gyroData", payload);
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
        // No-op
    }

    @Override
    protected void handleOnPause() {
        stopGyroInternal();
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        stopGyroInternal();
        captureActive = false;
        padsByDeviceId.clear();
        super.handleOnDestroy();
    }

    private void stopGyroInternal() {
        if (gyroActive && sensorManager != null) {
            sensorManager.unregisterListener(this);
        }
        gyroActive = false;
        lastGyroTimestampNs = 0L;
    }

    private PadState getOrCreatePadState(int deviceId, InputDevice device) {
        PadState existing = padsByDeviceId.get(deviceId);
        if (existing != null) return existing;
        if (padsByDeviceId.size() >= MAX_SLOTS) return null;
        int slot = padsByDeviceId.size();
        String name = device != null ? device.getName() : ("Android Gamepad " + slot);
        PadState created = new PadState(deviceId, slot, name);
        padsByDeviceId.put(deviceId, created);
        return created;
    }

    private void emitGamepadState(PadState state) {
        JSArray axesArr = new JSArray();
        for (float a : state.axes) {
            axesArr.put(Float.valueOf(a));
        }
        JSArray buttonsArr = new JSArray();
        for (float b : state.buttons) {
            JSObject btn = new JSObject();
            btn.put("pressed", b > 0.5f);
            btn.put("value", b);
            buttonsArr.put(btn);
        }
        JSObject payload = new JSObject();
        payload.put("index", state.padIndex);
        payload.put("padIndex", state.padIndex);
        payload.put("id", state.name);
        payload.put("mapping", "standard");
        payload.put("connected", true);
        payload.put("axes", axesArr);
        payload.put("buttons", buttonsArr);
        payload.put("timestampMs", SystemClock.elapsedRealtime());
        notifyListeners("gamepadState", payload);
    }

    private boolean dispatchRumble(int padIndex, int durationMs, double strong, double weak) {
        if (durationMs <= 0) return false;
        int amplitude = Math.max(1, Math.min(255, (int) Math.round(Math.max(strong, weak) * 255.0)));

        // 1. Prefer the target InputDevice's native VibratorManager when available (API 31+).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            for (int i = 0; i < padsByDeviceId.size(); i++) {
                PadState st = padsByDeviceId.valueAt(i);
                if (st.padIndex == padIndex) {
                    InputDevice dev = InputDevice.getDevice(st.deviceId);
                    if (dev != null) {
                        VibratorManager devVm = dev.getVibratorManager();
                        if (devVm != null && devVm.getVibratorIds().length > 0) {
                            VibrationEffect eff = VibrationEffect.createOneShot(durationMs, amplitude);
                            devVm.vibrate(CombinedVibration.createParallel(eff));
                            return true;
                        }
                    }
                    break;
                }
            }
        }

        // 2. Fallback to Android system VibratorManager (API 31+) or Vibrator.
        Context ctx = getContext();
        if (ctx == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager vm = (VibratorManager) ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            if (vm != null) {
                Vibrator v = vm.getDefaultVibrator();
                if (v != null && v.hasVibrator()) {
                    v.vibrate(VibrationEffect.createOneShot(durationMs, amplitude));
                    return true;
                }
            }
        }
        @SuppressWarnings("deprecation")
        Vibrator legacy = (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
        if (legacy != null && legacy.hasVibrator()) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                legacy.vibrate(VibrationEffect.createOneShot(durationMs, amplitude));
            } else {
                @SuppressWarnings("deprecation")
                long dur = durationMs;
                legacy.vibrate(dur);
            }
            return true;
        }
        return false;
    }

    private boolean hasAnyVibrator() {
        Context ctx = getContext();
        if (ctx == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager vm = (VibratorManager) ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            if (vm != null && vm.getDefaultVibrator() != null && vm.getDefaultVibrator().hasVibrator()) {
                return true;
            }
        }
        @SuppressWarnings("deprecation")
        Vibrator v = (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
        return v != null && v.hasVibrator();
    }

    private JSArray listGamepadIds() {
        JSArray arr = new JSArray();
        int[] ids = InputDevice.getDeviceIds();
        for (int id : ids) {
            InputDevice dev = InputDevice.getDevice(id);
            if (dev == null) continue;
            int src = dev.getSources();
            if ((src & InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD
                || (src & InputDevice.SOURCE_JOYSTICK) == InputDevice.SOURCE_JOYSTICK) {
                JSObject obj = new JSObject();
                obj.put("deviceId", id);
                obj.put("name", dev.getName());
                arr.put(obj);
            }
        }
        return arr;
    }

    private static int mapKeyCodeToButtonIndex(int keyCode) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_BUTTON_A: return 0;
            case KeyEvent.KEYCODE_BUTTON_B: return 1;
            case KeyEvent.KEYCODE_BUTTON_X: return 2;
            case KeyEvent.KEYCODE_BUTTON_Y: return 3;
            case KeyEvent.KEYCODE_BUTTON_L1: return 4;
            case KeyEvent.KEYCODE_BUTTON_R1: return 5;
            case KeyEvent.KEYCODE_BUTTON_L2: return 6;
            case KeyEvent.KEYCODE_BUTTON_R2: return 7;
            case KeyEvent.KEYCODE_BUTTON_SELECT: return 8;
            case KeyEvent.KEYCODE_BUTTON_START: return 9;
            case KeyEvent.KEYCODE_BUTTON_THUMBL: return 10;
            case KeyEvent.KEYCODE_BUTTON_THUMBR: return 11;
            case KeyEvent.KEYCODE_DPAD_UP: return 12;
            case KeyEvent.KEYCODE_DPAD_DOWN: return 13;
            case KeyEvent.KEYCODE_DPAD_LEFT: return 14;
            case KeyEvent.KEYCODE_DPAD_RIGHT: return 15;
            case KeyEvent.KEYCODE_BUTTON_MODE: return 16;
            default: return -1;
        }
    }

    private static float clampAxis(float v) {
        if (v < -1.0f) return -1.0f;
        if (v > 1.0f) return 1.0f;
        return v;
    }

    private static float clamp01(float v) {
        if (v < 0.0f) return 0.0f;
        if (v > 1.0f) return 1.0f;
        return v;
    }
}
