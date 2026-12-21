#!/usr/bin/env python3
"""Idempotently patch the Capacitor-generated Android project for YoYoRemote.

Patches, in the given android/ project (default ../android next to
apps/mobile-android):

AndroidManifest.xml
  * uses-permission: INTERNET, ACCESS_NETWORK_STATE, RECORD_AUDIO, VIBRATE,
    WAKE_LOCK (the minimal controller set; RECORD_AUDIO is runtime-requested
    by the WebView getUserMedia path only when the user starts audio).
  * MainActivity android:screenOrientation="sensor" (gamepad UX rotates;
    the web shell handles both orientations).
  * MainActivity meta-data yoyoremote.immersiveFullscreen=true (marker for
    the MainActivity immersive patch below).
  * application android:usesCleartextTraffic=true ONLY with --cleartext
    (debug builds talk ws:// to a LAN agent); release gets false.
  * application android:debuggable="false" baseline in the manifest; the
    Gradle debug build type flips it to true for assembleDebug only, so
    release APKs are never debuggable (verified with aapt2).

MainActivity.java (if present, Capacitor 7 generates Java)
  * Immersive sticky fullscreen system-UI flags in onCreate.
  * WebView.setWebContentsDebuggingEnabled(true) gated on the runtime
    FLAG_DEBUGGABLE bit so Chrome inspection works in debug APKs only,
    never in release (the Capacitor template generates no BuildConfig).

Usage:
  python3 patch-manifest.py [android_dir] [--cleartext true|false]

Re-running is safe: attributes/meta-data/code markers are replaced, not
duplicated. Stdlib only; string/regex patching (no XML re-serialization,
so the android: namespace prefixes survive untouched).
"""
import re
import sys
from pathlib import Path

PERMISSIONS = [
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.RECORD_AUDIO",
    "android.permission.VIBRATE",
    "android.permission.WAKE_LOCK",
]

IMMERSIVE_MARKER = "YoYoRemote immersive fullscreen (v13)"
DEBUG_MARKER = "YoYoRemote WebView debugging, debug builds only (v13)"


def set_attr(tag, name, value):
    """Set name="value" on a single opening tag string (idempotent)."""
    pat = re.compile(rf'{re.escape(name)}="[^"]*"')
    if pat.search(tag):
        return pat.sub(f'{name}="{value}"', tag, count=1)
    # Insert before the closing '>' (or '/>') of the opening tag.
    if tag.rstrip().endswith("/>"):
        return tag.rstrip()[:-2].rstrip() + f' {name}="{value}"/>\n'
    return tag.rstrip()[:-1].rstrip() + f' {name}="{value}">\n'


def patch_manifest(text, cleartext):
    # --- permissions: insert any missing ones after the <manifest ...> tag
    m = re.search(r"<manifest\b[^>]*>", text, re.DOTALL)
    if not m:
        raise SystemExit("patch-manifest: no <manifest> tag found")
    insert_at = m.end()
    additions = ""
    for perm in PERMISSIONS:
        if f'android:name="{perm}"' not in text:
            additions += f'    <uses-permission android:name="{perm}"/>\n'
    if additions:
        text = text[:insert_at] + "\n" + additions + text[insert_at:]

    # --- application tag: cleartext + debuggable baseline + networkSecurityConfig
    app_m = re.search(r"<application\b[^>]*>", text, re.DOTALL)
    if not app_m:
        raise SystemExit("patch-manifest: no <application> tag found")
    new_app = set_attr(app_m.group(0).rstrip(), "android:usesCleartextTraffic",
                       "true" if cleartext else "false")
    new_app = set_attr(new_app.rstrip(), "android:debuggable", "false")
    new_app = set_attr(new_app.rstrip(), "android:networkSecurityConfig",
                       "@xml/network_security_config")
    text = text[:app_m.start()] + new_app + text[app_m.end():]

    # --- MainActivity: screenOrientation=sensor + immersive meta-data
    act_m = re.search(r"<activity\b[^>]*>", text, re.DOTALL)
    if not act_m:
        raise SystemExit("patch-manifest: no <activity> tag found")
    new_act = set_attr(act_m.group(0).rstrip(), "android:screenOrientation", "sensor")
    text = text[:act_m.start()] + new_act + text[act_m.end():]

    if "yoyoremote.immersiveFullscreen" not in text:
        meta = ('        <meta-data android:name="yoyoremote.immersiveFullscreen"'
                ' android:value="true"/>\n')
        # Insert right after the (patched) MainActivity opening tag.
        act2 = re.search(r"<activity\b[^>]*>", text, re.DOTALL)
        text = text[:act2.end()] + "\n" + meta + text[act2.end():]
    return text


IMMERSIVE_CODE = """
        // YoYoRemote immersive fullscreen (v13): sticky hide of system bars
        // so the gamepad surface is edge-to-edge; reapplied on focus loss.
        getWindow().getDecorView().setSystemUiVisibility(
            android.view.View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | android.view.View.SYSTEM_UI_FLAG_FULLSCREEN
                | android.view.View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | android.view.View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | android.view.View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | android.view.View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
"""

DEBUG_CODE = """
        // YoYoRemote WebView debugging, debug builds only (v13): gated on
        // the runtime FLAG_DEBUGGABLE bit (true only for assembleDebug
        // builds), so release APKs never enable remote inspection. The
        // Capacitor template does not generate BuildConfig, hence no
        // compile-time DEBUG constant is referenced.
        if ((getApplicationInfo().flags
                & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        }
"""


def patch_main_activity(text):
    # Migrate the earlier v13 draft (BuildConfig.DEBUG; the Capacitor
    # template generates no BuildConfig, so it does not compile).
    old_debug = """        if (BuildConfig.DEBUG) {
            android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        }
"""
    if old_debug in text:
        text = text.replace(old_debug, """        if ((getApplicationInfo().flags
                & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        }
""", 1)
    if IMMERSIVE_MARKER not in text:
        anchor = "super.onCreate(savedInstanceState);"
        if anchor in text:
            text = text.replace(anchor, anchor + IMMERSIVE_CODE + DEBUG_CODE, 1)
        else:
            # Capacitor 7's template may omit onCreate entirely: inject a
            # minimal override before the class closing brace.
            method = (
                "\n    @Override\n"
                "    public void onCreate(android.os.Bundle savedInstanceState) {\n"
                "        super.onCreate(savedInstanceState);"
                + IMMERSIVE_CODE + DEBUG_CODE +
                "    }\n"
            )
            idx = text.rstrip().rfind("}")
            if idx < 0:
                raise SystemExit("patch-manifest: MainActivity has no class body")
            text = text[:idx] + method + text[idx:]
    return text


NETWORK_SECURITY_CONFIG_XML = """<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <!-- Enforce TLS (HTTPS/WSS) for all public internet hosts by default. -->
    <base-config cleartextTrafficPermitted="false">
        <trust-anchors>
            <certificates src="system" />
        </trust-anchors>
    </base-config>

    <!-- Permit cleartext HTTP/WS for local LAN and loopback development/agent hosts. -->
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="true">localhost</domain>
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">10.0.2.2</domain>
        <domain includeSubdomains="true">local</domain>
        <domain includeSubdomains="true">lan</domain>
        <domain includeSubdomains="true">home.arpa</domain>
    </domain-config>

    <!-- Allow user-installed CAs only in debuggable builds. -->
    <debug-overrides>
        <trust-anchors>
            <certificates src="user" />
            <certificates src="system" />
        </trust-anchors>
    </debug-overrides>
</network-security-config>
"""


def ensure_network_security_config(android_dir):
    xml_path = (
        android_dir / "app" / "src" / "main" / "res" / "xml"
        / "network_security_config.xml"
    )
    if not xml_path.is_file():
        xml_path.parent.mkdir(parents=True, exist_ok=True)
        xml_path.write_text(NETWORK_SECURITY_CONFIG_XML)
        return True
    return False


def find_main_activity(android_dir):
    src_main = android_dir / "app" / "src" / "main"
    for candidate in sorted(src_main.rglob("MainActivity.*")):
        if candidate.suffix in (".java", ".kt"):
            return candidate
    return None


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    cleartext = True
    for a in sys.argv[1:]:
        if a == "--cleartext":
            cleartext = False  # flag present without value handled below
        if a.startswith("--cleartext="):
            cleartext = a.split("=", 1)[1].lower() in ("true", "1", "yes")
    # "--cleartext false" (space form)
    argv = sys.argv[1:]
    for i, a in enumerate(argv):
        if a == "--cleartext" and i + 1 < len(argv):
            cleartext = argv[i + 1].lower() in ("true", "1", "yes")

    here = Path(__file__).resolve().parent
    android_dir = Path(args[0]) if args else here.parent / "android"
    manifest = android_dir / "app" / "src" / "main" / "AndroidManifest.xml"
    if not manifest.is_file():
        raise SystemExit(f"patch-manifest: AndroidManifest.xml not found: {manifest}")

    if ensure_network_security_config(android_dir):
        print(f"created {android_dir / 'app/src/main/res/xml/network_security_config.xml'}")

    original = manifest.read_text()
    patched = patch_manifest(original, cleartext)
    if patched != original:
        manifest.write_text(patched)
        print(f"patched {manifest} (usesCleartextTraffic={str(cleartext).lower()})")
    else:
        print(f"already patched {manifest}")

    activity = find_main_activity(android_dir)
    if activity is not None and activity.suffix == ".java":
        src = activity.read_text()
        new = patch_main_activity(src)
        if new != src:
            activity.write_text(new)
            print(f"patched {activity} (immersive + debug-only WebView debugging)")
        else:
            print(f"already patched {activity}")
    elif activity is not None:
        print(f"note: {activity} is Kotlin; immersive patch skipped "
              "(manifest meta-data still applied; see docs/mobile/ANDROID.md)")
    else:
        print("note: no MainActivity found; manifest patches only")
    print("[patch-manifest] OK")


if __name__ == "__main__":
    main()
