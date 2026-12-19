/**
 * v5 clipboard image parity tests (UU `clipboard_image` upgrade).
 *
 * Verifies bidirectional binary image clipboard sync: writeImage/readImage,
 * SHA-256 echo dedup, 10 MiB cap, mime allowlist — while confirming the
 * existing text clipboard API stays 100% backward-compatible.
 *
 * Run via node --test test/v5-clipboard-image.test.ts or npm test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  Clipboard,
  MAX_CLIPBOARD_IMAGE_BYTES,
  isSupportedImageMime,
  sha256Hex,
} from "../packages/agent/src/clipboard.ts";

/** Minimal deterministic 8-byte PNG-ish payload (content irrelevant to the API). */
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const WEBP_BYTES = Buffer.from("RIFF....WEBPVP8 ");

function sha(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Isolated in-memory Clipboard instance (never invokes host xclip/xsel/wl-copy). */
function createIsolatedClipboard(): Clipboard {
  return new Clipboard({ hasCommand: () => false });
}

// ---------------------------------------------------------------------------
// Backward compatibility: text clipboard API must remain intact
// ---------------------------------------------------------------------------

test("text clipboard write/read round-trips (backward compat)", () => {
  const clip = createIsolatedClipboard();
  assert.equal(clip.write("hello world"), true);
  assert.equal(clip.read(), "hello world");
});

test("text clipboard isEcho detects echoed text only (backward compat)", () => {
  const clip = createIsolatedClipboard();
  clip.write("secret-token");
  assert.equal(clip.isEcho("secret-token"), true);
  assert.equal(clip.isEcho("different text"), false);
});

test("text clipboard resetEcho clears echo guard (backward compat)", () => {
  const clip = createIsolatedClipboard();
  clip.write("abc");
  assert.equal(clip.isEcho("abc"), true);
  clip.resetEcho();
  assert.equal(clip.isEcho("abc"), false);
});

test("text read on fresh instance returns null (backward compat)", () => {
  const clip = createIsolatedClipboard();
  assert.equal(clip.read(), null);
});

// ---------------------------------------------------------------------------
// Image constants & helpers
// ---------------------------------------------------------------------------

test("MAX_CLIPBOARD_IMAGE_BYTES is exactly 10 MiB", () => {
  assert.equal(MAX_CLIPBOARD_IMAGE_BYTES, 10 * 1024 * 1024);
});

test("isSupportedImageMime accepts only png/jpeg/webp", () => {
  assert.equal(isSupportedImageMime("image/png"), true);
  assert.equal(isSupportedImageMime("image/jpeg"), true);
  assert.equal(isSupportedImageMime("image/webp"), true);
  assert.equal(isSupportedImageMime("application/x-msdownload"), false);
  assert.equal(isSupportedImageMime("image/gif"), false);
  assert.equal(isSupportedImageMime(""), false);
});

test("sha256Hex matches node:crypto over raw bytes", () => {
  assert.equal(sha256Hex(PNG_BYTES), sha(PNG_BYTES));
  // Handles views into a larger buffer correctly (byteOffset/byteLength).
  const big = Buffer.from("XXXXpayloadYYYY");
  const view = new Uint8Array(big.buffer, big.byteOffset + 4, 7);
  assert.equal(sha256Hex(view), createHash("sha256").update("payload").digest("hex"));
});

// ---------------------------------------------------------------------------
// writeImage / readImage
// ---------------------------------------------------------------------------

test("writeImage stores image and readImage returns identical bytes & mime", () => {
  const clip = createIsolatedClipboard();
  const result = clip.writeImage("image/png", PNG_BYTES);
  assert.equal(result.ok, true);
  assert.equal(result.sha256, sha(PNG_BYTES));
  assert.equal(result.error, undefined);

  const img = clip.readImage();
  assert.ok(img, "readImage should return the stored image");
  assert.equal(img.mime, "image/png");
  assert.equal(img.sha256, sha(PNG_BYTES));
  assert.deepEqual(img.data, PNG_BYTES);
});

test("writeImage computes accurate SHA-256 for jpeg and webp too", () => {
  const clip = createIsolatedClipboard();
  assert.equal(clip.writeImage("image/jpeg", JPEG_BYTES).sha256, createHash("sha256").update(JPEG_BYTES).digest("hex"));
  assert.equal(clip.readImage()?.mime, "image/jpeg");
  assert.equal(clip.writeImage("image/webp", WEBP_BYTES).sha256, createHash("sha256").update(WEBP_BYTES).digest("hex"));
  const img = clip.readImage();
  assert.equal(img?.mime, "image/webp");
  assert.deepEqual(img?.data, WEBP_BYTES);
});

test("writeImage accepts Uint8Array input", () => {
  const clip = createIsolatedClipboard();
  const view = new Uint8Array(PNG_BYTES);
  const result = clip.writeImage("image/png", view);
  assert.equal(result.ok, true);
  assert.deepEqual(clip.readImage()?.data, PNG_BYTES);
});

test("writeImage rejects oversized payload (> 10 MiB) cleanly", () => {
  const clip = createIsolatedClipboard();
  const huge = Buffer.alloc(MAX_CLIPBOARD_IMAGE_BYTES + 1, 0x41);
  const result = clip.writeImage("image/png", huge);
  assert.equal(result.ok, false);
  assert.ok(typeof result.error === "string" && result.error.length > 0, "should carry an error message");
  assert.equal(result.sha256, undefined);
  // Nothing was stored; rejection did not clobber prior state.
  assert.equal(clip.readImage(), null);
});

test("writeImage accepts payload exactly at the 10 MiB cap", () => {
  const clip = createIsolatedClipboard();
  const exact = Buffer.alloc(MAX_CLIPBOARD_IMAGE_BYTES, 0x42);
  const result = clip.writeImage("image/png", exact);
  assert.equal(result.ok, true);
});

test("writeImage rejects disallowed mime cleanly", () => {
  const clip = createIsolatedClipboard();
  const result = clip.writeImage("application/x-msdownload" as "image/png", PNG_BYTES);
  assert.equal(result.ok, false);
  assert.ok(typeof result.error === "string" && result.error.length > 0);
  assert.equal(result.sha256, undefined);
  assert.equal(clip.readImage(), null);
  // Empty payload also rejected.
  const empty = clip.writeImage("image/png", Buffer.alloc(0));
  assert.equal(empty.ok, false);
});

// ---------------------------------------------------------------------------
// Echo guard for images
// ---------------------------------------------------------------------------

test("isImageEcho detects identical image bytes", () => {
  const clip = createIsolatedClipboard();
  clip.writeImage("image/png", PNG_BYTES);
  assert.equal(clip.isImageEcho(PNG_BYTES), true);
  assert.equal(clip.isImageEcho(Buffer.from(PNG_BYTES)), true);
});

test("isImageEcho returns false for modified bytes", () => {
  const clip = createIsolatedClipboard();
  clip.writeImage("image/png", PNG_BYTES);
  const modified = Buffer.from(PNG_BYTES);
  modified[modified.length - 1] ^= 0xff;
  assert.equal(clip.isImageEcho(modified), false);
  assert.equal(clip.isImageEcho(JPEG_BYTES), false);
});

test("isImageEcho resets after resetEcho clears both text and image guards", () => {
  const clip = createIsolatedClipboard();
  clip.write("text-payload");
  clip.writeImage("image/png", PNG_BYTES);
  assert.equal(clip.isEcho("text-payload"), true);
  assert.equal(clip.isImageEcho(PNG_BYTES), true);
  clip.resetEcho();
  assert.equal(clip.isEcho("text-payload"), false, "text echo guard cleared");
  assert.equal(clip.isImageEcho(PNG_BYTES), false, "image echo guard cleared");
  // Image storage itself survives resetEcho — only the guard is cleared.
  assert.deepEqual(clip.readImage()?.data, PNG_BYTES);
});

test("isImageEcho is false before any image has been written", () => {
  const clip = createIsolatedClipboard();
  assert.equal(clip.isImageEcho(PNG_BYTES), false);
});