# Add project specific ProGuard rules here.
# Keep Capacitor native plugins registered by reflection in MainActivity.
-keep class com.yoyoremote.controller.YoYoNativeMediaPlugin { *; }
-keep class com.yoyoremote.controller.YoYoNativeHidPlugin { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
}
