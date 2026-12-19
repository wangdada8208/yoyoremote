package com.yoyoremote.controller;

import android.view.KeyEvent;
import android.view.MotionEvent;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginHandle;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(YoYoNativeMediaPlugin.class);
        registerPlugin(YoYoNativeHidPlugin.class);
        super.onCreate(savedInstanceState);
        applyImmersiveFullscreen();

        // YoYoRemote WebView debugging, debug builds only (v13): release
        // APKs (FLAG_DEBUGGABLE unset) never enable remote inspection.
        if ((getApplicationInfo().flags
                & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyImmersiveFullscreen();
        }
    }

    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent ev) {
        YoYoNativeHidPlugin hid = getNativeHidPlugin();
        if (hid != null && hid.handleMotionEvent(ev)) {
            return true;
        }
        return super.dispatchGenericMotionEvent(ev);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent ev) {
        YoYoNativeHidPlugin hid = getNativeHidPlugin();
        if (hid != null && hid.handleKeyEvent(ev)) {
            return true;
        }
        return super.dispatchKeyEvent(ev);
    }

    private YoYoNativeHidPlugin getNativeHidPlugin() {
        if (this.bridge == null) return null;
        PluginHandle handle = this.bridge.getPlugin("YoYoNativeHid");
        if (handle != null && handle.getInstance() instanceof YoYoNativeHidPlugin) {
            return (YoYoNativeHidPlugin) handle.getInstance();
        }
        return null;
    }

    private void applyImmersiveFullscreen() {
        // YoYoRemote immersive fullscreen (v13): sticky hide of system bars
        // so the gamepad surface is edge-to-edge; reapplied on focus loss.
        getWindow().getDecorView().setSystemUiVisibility(
            android.view.View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | android.view.View.SYSTEM_UI_FLAG_FULLSCREEN
                | android.view.View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | android.view.View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | android.view.View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | android.view.View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }
}
