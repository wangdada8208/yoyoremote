/* YoYoRemote v12 — defensive Service Worker
 *
 * Policy:
 *  - NEVER touch /api/*, /ws/* or non-GET requests: they go straight to the
 *    network, un-intercepted. Remote-desktop control traffic must never be
 *    cached or replayed from cache.
 *  - Network-first for static GET assets with cache fallback, so updates
 *    deploy immediately and offline still works (no stale-cache traps).
 *  - Precache the static shell on install so first paint works offline.
 *
 * Cache version history: v8 -> v9 -> v10 -> v11 -> v12 (VERSION below). The legacy cache
 * names are retained as literals so activation can purge them on upgrade.
 */

"use strict";

const VERSION = "yoyoremote-v12";
const LEGACY_VERSIONS = ["yoyoremote-v8", "yoyoremote-v9", "yoyoremote-v10", "yoyoremote-v11"];
const STATIC_CACHE = `yoyo-static-${VERSION}`;
const RUNTIME_CACHE = `yoyo-runtime-${VERSION}`;

/** Static shell to precache. Served from /apps/controller as site root. */
const SHELL_ASSETS = [
  "/",
  "/index.html",
  "/style.css",
  "/v6-uu.css",
  "/decoder.js",
  "/rtc.js",
  "/tools.js",
  "/v3-pro.js",
  "/v4-pro.js",
  "/v6-annotate.js",
  "/v6-uu-ux.js",
  "/v7-collab.js",
  "/v7-replay-ui.js",
  "/v7-qos-relay.js",
  "/v8-styles.css",
  "/v8-bridge.js",
  "/v8-file-manager.js",
  "/v8-terminal-mux.js",
  "/v8-fleet-wall.js",
  "/v8-guest-assist.js",
  "/v8-watermark.js",
  "/v8-keymap-studio.js",
  "/v8-pro-controls.js",
  "/v9-styles.css",
  "/v9-webcodecs.js",
  "/v9-webrtc-client.js",
  "/v9-media-p2p-ui.js",
  "/v10-audio-opus.js",
  "/v10-webgl2-renderer.js",
  "/v10-mobile-gamepad.js",
  "/v11-styles.css",
  "/v11-flagship-capsule.js",
  "/v11-perf-hud-pro.js",
  "/v11-multimon-pip.js",
  "/v11-touch-gamepad-studio.js",
  "/manifest.webmanifest",
  "/v12-styles.css",
  "/v12-device-wall-pro.js",
  "/v12-quick-assist-modal.js",
  "/app.js",
  "/manifest.json",
];

/** Pass-through prefixes: never intercepted, never cached. */
const NEVER_CACHE_PREFIXES = ["/api/", "/ws/"];

function isPassThrough(url) {
  return NEVER_CACHE_PREFIXES.some(
    (prefix) => url.pathname === prefix.replace(/\/$/, "") || url.pathname.startsWith(prefix)
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      // addAll is atomic; tolerate individual misses so one bad asset
      // cannot brick the whole install.
      await Promise.all(
        SHELL_ASSETS.map((asset) =>
          cache.add(new Request(asset, { cache: "reload" })).catch(() => undefined)
        )
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const legacy = LEGACY_VERSIONS.flatMap((v) => [`yoyo-static-${v}`, `yoyo-runtime-${v}`]);
      await Promise.all(
        keys
          .filter(
            (key) =>
              key !== STATIC_CACHE && key !== RUNTIME_CACHE &&
              (legacy.includes(key) || !LEGACY_VERSIONS.some((v) => key.includes(v)))
          )
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;

  // 1) Never intercept or cache non-GET requests.
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return; // unparseable URL — let the browser handle it
  }

  // 2) Cross-origin: pass straight through.
  if (url.origin !== self.location.origin) return;

  // 3) API / WebSocket upgrade traffic: pass straight through, always.
  if (isPassThrough(url)) return;

  // 4) Non-GET or opaque requests fall through here too (method already checked).
  event.respondWith(networkFirst(request));
});

/**
 * Network-first with cache fallback:
 *  - try the network; on success, refresh caches and return the fresh response;
 *  - on network failure, serve the cached copy (runtime, then static shell).
 */
async function networkFirst(request) {
  try {
    const fresh = await fetch(request);
    // Only cache clean, same-origin, cacheable GET responses.
    if (fresh && fresh.ok && isCacheable(fresh)) {
      const cache = await caches.open(RUNTIME_CACHE);
      cache.put(request, fresh.clone()).catch(() => undefined);
    }
    return fresh;
  } catch (err) {
    const cached =
      (await caches.match(request, { cacheName: RUNTIME_CACHE })) ||
      (await caches.match(request, { cacheName: STATIC_CACHE }));
    if (cached) return cached;
    // Navigation fallback to the precached shell so offline still boots.
    if (request.mode === "navigate") {
      const shell = await caches.match("/index.html", { cacheName: STATIC_CACHE });
      if (shell) return shell;
    }
    throw err;
  }
}

function isCacheable(response) {
  if (response.type === "opaque") return false;
  const contentType = response.headers.get("content-type") || "";
  // Never cache API-ish payloads even if they slip past prefix checks.
  if (contentType.includes("application/json")) return false;
  return true;
}

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});
