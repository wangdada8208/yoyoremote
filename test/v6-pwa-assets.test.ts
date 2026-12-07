/**
 * v6 PWA asset tests — manifest, service worker, UU theme stylesheet.
 *
 * Run via npm test (glob pattern) under Node 22+ type-stripping:
 *   node --test test/v6-pwa-assets.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const controllerDir = join(repoRoot, "apps", "controller");

const manifestPath = join(controllerDir, "manifest.json");
const swPath = join(controllerDir, "sw.js");
const cssPath = join(controllerDir, "v6-uu.css");

// ---------------------------------------------------------------------------
// manifest.json — valid Web App Manifest with all PWA-critical fields
// ---------------------------------------------------------------------------

test("manifest.json parses as valid JSON", () => {
  const src = readFileSync(manifestPath, "utf8");
  assert.doesNotThrow(() => JSON.parse(src), "manifest.json must be valid JSON");
});

test("manifest.json declares all required PWA fields", () => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  assert.equal(typeof manifest.name, "string");
  assert.ok(manifest.name.length > 0, "name must be non-empty");
  assert.equal(manifest.name, "YoYoRemote — 开源高速远程桌面");

  assert.equal(typeof manifest.short_name, "string");
  assert.ok(manifest.short_name.length > 0, "short_name must be non-empty");
  assert.equal(manifest.short_name, "YoYoRemote");

  assert.equal(typeof manifest.start_url, "string");
  assert.ok(manifest.start_url.startsWith("/"), "start_url must be root-relative");
  assert.equal(manifest.start_url, "/");

  assert.equal(manifest.display, "standalone");
  assert.ok(
    ["any", "natural", "landscape", "portrait", "portrait-primary"].includes(manifest.orientation),
    `orientation must be a valid value, got ${manifest.orientation}`
  );

  assert.match(manifest.theme_color ?? "", /^#[0-9a-fA-F]{6}$/, "theme_color must be #rrggbb");
  assert.match(
    manifest.background_color ?? "",
    /^#[0-9a-fA-F]{6}$/,
    "background_color must be #rrggbb"
  );

  assert.ok(Array.isArray(manifest.icons), "icons must be an array");
  assert.ok(manifest.icons.length > 0, "icons must not be empty");
  for (const icon of manifest.icons) {
    assert.equal(typeof icon.src, "string");
    assert.ok(icon.src.startsWith("/"), `icon src must be root-relative: ${icon.src}`);
    assert.equal(typeof icon.sizes, "string");
    assert.equal(typeof icon.type, "string");
  }
});

test("manifest.json provides svg+xml icon and app shortcuts", () => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  const hasSvgIcon = manifest.icons.some(
    (icon: { type?: string; src?: string }) =>
      icon.type === "image/svg+xml" || icon.src?.endsWith(".svg")
  );
  assert.ok(hasSvgIcon, "manifest must reference an svg+xml icon");

  assert.ok(Array.isArray(manifest.shortcuts), "shortcuts must be an array");
  assert.ok(manifest.shortcuts.length > 0, "manifest must define app shortcuts");
  for (const shortcut of manifest.shortcuts) {
    assert.equal(typeof shortcut.name, "string");
    assert.ok(shortcut.name.length > 0);
    assert.equal(typeof shortcut.url, "string");
    assert.ok(shortcut.url.startsWith("/"), `shortcut url must be root-relative: ${shortcut.url}`);
  }
});

// ---------------------------------------------------------------------------
// sw.js — syntactically valid JS with defensive pass-through behavior
// ---------------------------------------------------------------------------

test("sw.js has valid JavaScript syntax", () => {
  const src = readFileSync(swPath, "utf8");
  assert.doesNotThrow(() => new Function(src), "sw.js must parse as valid JavaScript");
});

test("sw.js never intercepts /api/, /ws/ or non-GET requests", () => {
  const src = readFileSync(swPath, "utf8");

  // The guard list must explicitly mention both sensitive prefixes.
  assert.ok(src.includes("/api/"), "sw.js must explicitly reference /api/");
  assert.ok(src.includes("/ws/"), "sw.js must explicitly reference /ws/");

  // Non-GET requests must be skipped before any respondWith.
  assert.match(
    src,
    /method\s*!==\s*["']GET["']/,
    "sw.js must bail out on non-GET requests"
  );

  // Pass-through must happen without calling respondWith for those routes:
  // the guard must appear before event.respondWith in the fetch handler.
  const fetchIdx = src.indexOf('addEventListener("fetch"');
  assert.ok(fetchIdx !== -1, "sw.js must register a fetch listener");
  const fetchBody = src.slice(fetchIdx);
  const guardIdx = Math.min(
    ...[
      fetchBody.indexOf("/api/"),
      fetchBody.indexOf("/ws/"),
      fetchBody.indexOf('method !== "GET"'),
      fetchBody.indexOf("method !== 'GET'"),
    ].filter((i) => i !== -1)
  );
  const respondIdx = fetchBody.indexOf("respondWith");
  assert.ok(
    guardIdx !== -1 && guardIdx < respondIdx,
    "pass-through guards must precede respondWith in the fetch handler"
  );
});

test("sw.js uses network-first strategy for static assets", () => {
  const src = readFileSync(swPath, "utf8");
  assert.ok(
    /networkFirst|network-first/i.test(src),
    "sw.js should implement a network-first strategy"
  );
  assert.ok(
    src.includes("caches.match") || src.includes("cache.match"),
    "sw.js should fall back to cache on network failure"
  );
  // Precaches the v6 shell assets.
  for (const asset of ["/index.html", "/v6-uu.css", "/app.js", "/manifest.json"]) {
    assert.ok(src.includes(asset), `sw.js must precache ${asset}`);
  }
});

// ---------------------------------------------------------------------------
// v6-uu.css — non-empty, balanced, covers all v4/v6 UI components
// ---------------------------------------------------------------------------

test("v6-uu.css is non-empty with balanced braces", () => {
  const src = readFileSync(cssPath, "utf8");
  assert.ok(src.trim().length > 0, "v6-uu.css must not be empty");

  const open = (src.match(/\{/g) ?? []).length;
  const close = (src.match(/\}/g) ?? []).length;
  assert.equal(open, close, `unbalanced braces: ${open} '{' vs ${close} '}'`);
});

test("v6-uu.css styles all v4/v6 UI components", () => {
  const src = readFileSync(cssPath, "utf8");
  const required = [
    ".uu-floating-pill",
    ".annotate-canvas",
    ".annotate-bar",
    ".annotate-swatch",
    ".vkb-panel",
    ".vkb-row",
    ".vkb-key",
    ".vkb-key.sticky",
    ".trackpad-panel",
    ".trackpad-surface",
    ".disconnect-banner",
    ".pty-mux-list",
    ".pty-row",
    ".pty-pill",
    ".policy-chip",
  ];
  for (const selector of required) {
    assert.ok(
      src.includes(selector),
      `v6-uu.css must define styles for ${selector}`
    );
  }

  // Graded disconnect severities + recording pulse + mobile breakpoint.
  assert.match(src, /\.disconnect-banner\[data-severity=["']info["']\]/);
  assert.match(src, /\.disconnect-banner\[data-severity=["']warn["']\]/);
  assert.match(src, /\.disconnect-banner\[data-severity=["']error["']\]/);
  assert.match(src, /@keyframes\s+yoyo-rec-pulse/);
  assert.match(src, /@media\s*\(max-width:\s*768px\)/);
});
