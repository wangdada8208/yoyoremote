/**
 * v13 security primitive tests (packages/server/src/v13-security.ts).
 *
 * Covers every export: login lockout, CSPRNG assist codes + attempt limiter,
 * security headers/CSP, CORS allowlist, WS guard, token registry,
 * safe path jail, and output-encoding helpers. All clocks are fake/injected.
 *
 * Run via: TMPDIR=/tmp node --test test/v13-security.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CodeAttemptLimiter,
  LoginLockout,
  TokenRegistry,
  WsRateGuard,
  applySecurityHeaders,
  buildSecurityHeaders,
  contentSecurityPolicy,
  corsHeaders,
  escapeHtml,
  formatAssistCode,
  generateAssistCode,
  hashToken,
  isOriginAllowed,
  isPathInside,
  normalizeAssistCode,
  safeDataImageUrl,
  safeEqual,
  safeJoinPath,
  sanitizeText,
} from "../packages/server/src/v13-security.ts";

function fakeClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

function denied(fn: () => unknown): void {
  assert.throws(fn, (err: unknown) => (err as { code?: string }).code === "PERMISSION_DENIED");
}

// ---------------------------------------------------------------------------
// LoginLockout
// ---------------------------------------------------------------------------

test("LoginLockout: user locks after max failures, check reports retryAfter", () => {
  const clock = fakeClock();
  const lock = new LoginLockout({ now: clock.now, maxUserAttempts: 5, maxIpAttempts: 100, baseLockMs: 1_000 });
  assert.deepEqual(lock.check("alice", "1.2.3.4"), { allowed: true, retryAfterMs: 0 });
  for (let i = 0; i < 4; i++) {
    const r = lock.recordFailure("alice", "1.2.3.4");
    assert.equal(r.locked, false);
    assert.equal(r.userFailures, i + 1);
  }
  const fifth = lock.recordFailure("alice", "1.2.3.4");
  assert.equal(fifth.locked, true);
  assert.equal(fifth.retryAfterMs, 1_000);
  const check = lock.check("alice", "1.2.3.4");
  assert.equal(check.allowed, false);
  assert.equal(check.lockedBy, "user");
  assert.equal(check.retryAfterMs, 1_000);
  assert.equal(lock.isLocked("alice", "9.9.9.9"), true); // user lock is IP-independent
  clock.advance(999);
  assert.equal(lock.isLocked("alice", "1.2.3.4"), true);
  clock.advance(1);
  assert.equal(lock.isLocked("alice", "1.2.3.4"), false);
});

test("LoginLockout: exponential backoff doubles per lock level and caps", () => {
  const clock = fakeClock();
  const lock = new LoginLockout({ now: clock.now, maxUserAttempts: 3, maxIpAttempts: 1000, baseLockMs: 1_000, maxLockMs: 2_500 });
  const lockOnce = () => {
    let r = lock.recordFailure("bob", "5.5.5.5");
    r = lock.recordFailure("bob", "5.5.5.5");
    r = lock.recordFailure("bob", "5.5.5.5");
    return r;
  };
  assert.equal(lockOnce().retryAfterMs, 1_000);
  clock.advance(1_000);
  assert.equal(lockOnce().retryAfterMs, 2_000);
  clock.advance(2_000);
  assert.equal(lockOnce().retryAfterMs, 2_500); // capped (would be 4000)
});

test("LoginLockout: per-IP lock across usernames", () => {
  const clock = fakeClock();
  const lock = new LoginLockout({ now: clock.now, maxUserAttempts: 100, maxIpAttempts: 3, baseLockMs: 5_000 });
  lock.recordFailure("u1", "7.7.7.7");
  lock.recordFailure("u2", "7.7.7.7");
  const r = lock.recordFailure("u3", "7.7.7.7");
  assert.equal(r.locked, true);
  assert.equal(lock.check("anyone", "7.7.7.7").lockedBy, "ip");
  assert.equal(lock.check("anyone", "8.8.8.8").allowed, true);
});

test("LoginLockout: success clears user, decays IP by one; reset + sweep", () => {
  const clock = fakeClock();
  const lock = new LoginLockout({
    now: clock.now,
    maxUserAttempts: 5,
    maxIpAttempts: 50,
    baseLockMs: 1_000,
    windowMs: 10_000,
  });
  for (let i = 0; i < 4; i++) lock.recordFailure("carol", "3.3.3.3");
  lock.recordSuccess("carol", "3.3.3.3");
  const after = lock.recordFailure("carol", "3.3.3.3");
  assert.equal(after.userFailures, 1); // user was fully reset
  assert.equal(after.ipFailures, 4); // 4 failures, -1 for success, +1 = 4
  // username normalization: case-insensitive
  lock.recordFailure("CAROL", "3.3.3.3");
  assert.equal(lock.recordFailure("Carol", "3.3.3.3").userFailures, 3);
  lock.resetUser("carol");
  assert.equal(lock.recordFailure("carol", "3.3.3.3").userFailures, 1);
  lock.resetIp("3.3.3.3");
  assert.equal(lock.recordFailure("dave", "3.3.3.3").ipFailures, 1);
  // sweep prunes after the window passes
  clock.advance(10_001);
  assert.ok(lock.sweep() >= 2);
  assert.deepEqual(lock.stats(), { trackedUsers: 0, trackedIps: 0 });
});

test("LoginLockout: invalid options throw", () => {
  assert.throws(() => new LoginLockout({ maxUserAttempts: 0 }));
  assert.throws(() => new LoginLockout({ maxKeys: 0 }));
  assert.throws(() => new LoginLockout({ baseLockMs: 2_000, maxLockMs: 1_000 }));
});

// ---------------------------------------------------------------------------
// Assist codes
// ---------------------------------------------------------------------------

test("generateAssistCode: always 9 digits, never leading zero (CSPRNG range)", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const code = generateAssistCode();
    assert.match(code, /^[1-9][0-9]{8}$/);
    seen.add(code);
  }
  assert.ok(seen.size > 450, "codes should be effectively unique");
});

test("normalizeAssistCode / formatAssistCode", () => {
  assert.equal(normalizeAssistCode("123-456-789"), "123456789");
  assert.equal(normalizeAssistCode(" 123 456 789 "), "123456789");
  assert.equal(normalizeAssistCode(123456789), "123456789");
  assert.equal(normalizeAssistCode("12345678"), null);
  assert.equal(normalizeAssistCode("1234567890"), null);
  assert.equal(normalizeAssistCode("abcdefghi"), null);
  assert.equal(normalizeAssistCode(null), null);
  assert.equal(normalizeAssistCode(undefined), null);
  assert.equal(normalizeAssistCode({}), null);
  assert.equal(formatAssistCode("123456789"), "123-456-789");
  assert.equal(formatAssistCode("123-456-789"), "123-456-789");
  assert.equal(formatAssistCode("nope"), null);
});

test("CodeAttemptLimiter: per-IP cap, global budget, window slide, success clears IP only", () => {
  const clock = fakeClock();
  const lim = new CodeAttemptLimiter({ now: clock.now, maxAttemptsPerIp: 3, maxGlobalAttempts: 5, windowMs: 60_000 });
  assert.deepEqual(lim.check("1.1.1.1"), { allowed: true, retryAfterMs: 0 });
  for (let i = 0; i < 3; i++) lim.recordAttempt("1.1.1.1");
  const ipCheck = lim.check("1.1.1.1");
  assert.equal(ipCheck.allowed, false);
  assert.equal(ipCheck.lockedBy, "ip");
  assert.ok(ipCheck.retryAfterMs > 0 && ipCheck.retryAfterMs <= 60_000);
  // other IPs still allowed until the global budget (5) is exhausted
  lim.recordAttempt("2.2.2.2");
  lim.recordAttempt("3.3.3.3");
  const globalCheck = lim.check("4.4.4.4");
  assert.equal(globalCheck.allowed, false);
  assert.equal(globalCheck.lockedBy, "global");
  // success clears the IP budget but not the global one
  lim.recordSuccess("1.1.1.1");
  assert.equal(lim.check("1.1.1.1").lockedBy, "global");
  assert.equal(lim.stats().globalAttemptsInWindow, 5);
  // window slides: everything expires
  clock.advance(60_001);
  assert.equal(lim.check("4.4.4.4").allowed, true);
  assert.equal(lim.stats().globalAttemptsInWindow, 0);
  assert.throws(() => new CodeAttemptLimiter({ maxGlobalAttempts: 0 }));
  assert.throws(() => new CodeAttemptLimiter({ windowMs: 0 }));
});

// ---------------------------------------------------------------------------
// Security headers / CSP
// ---------------------------------------------------------------------------

test("contentSecurityPolicy: strict defaults", () => {
  const csp = contentSecurityPolicy();
  assert.ok(csp.includes("default-src 'self'"));
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(!csp.includes("'unsafe-inline'") || csp.split("script-src")[1].split(";")[0].includes("'unsafe-inline'") === false);
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("base-uri 'self'"));
  assert.ok(csp.includes("connect-src 'self' ws: wss:"));
  assert.ok(csp.includes("worker-src 'self'"));
  assert.ok(csp.includes("img-src 'self' data: blob:"));
  assert.ok(!csp.includes("upgrade-insecure-requests"));
});

test("contentSecurityPolicy: nonce, extras, upgrade-insecure-requests", () => {
  const csp = contentSecurityPolicy({
    nonce: "abc123",
    extraConnectSrc: ["wss://relay.example:8787"],
    extraImgSrc: ["https://thumb.example"],
    upgradeInsecureRequests: true,
  });
  assert.ok(csp.includes("script-src 'self' 'nonce-abc123'"));
  assert.ok(csp.includes("wss://relay.example:8787"));
  assert.ok(csp.includes("https://thumb.example"));
  assert.ok(csp.includes("upgrade-insecure-requests"));
});

test("buildSecurityHeaders: HSTS, nosniff, referrer, permissions, report-only", () => {
  const h = buildSecurityHeaders();
  assert.equal(h["X-Content-Type-Options"], "nosniff");
  assert.equal(h["Referrer-Policy"], "no-referrer");
  assert.equal(h["X-Frame-Options"], "DENY");
  assert.equal(h["Strict-Transport-Security"], "max-age=31536000; includeSubDomains");
  const pp = h["Permissions-Policy"];
  for (const token of ["camera=()", "microphone=(self)", "display-capture=(self)", "gamepad=(self)", "keyboard-map=(self)", "payment=()", "usb=()", "bluetooth=()"]) {
    assert.ok(pp.includes(token), `Permissions-Policy missing ${token}`);
  }
  assert.ok(h["Content-Security-Policy"].includes("default-src 'self'"));

  const ro = buildSecurityHeaders({ reportOnly: true });
  assert.ok(ro["Content-Security-Policy-Report-Only"]);
  assert.equal(ro["Content-Security-Policy"], undefined);

  const noHsts = buildSecurityHeaders({ hsts: false });
  assert.equal(noHsts["Strict-Transport-Security"], undefined);

  const coop = buildSecurityHeaders({ coop: true, corp: true });
  assert.equal(coop["Cross-Origin-Opener-Policy"], "same-origin");
  assert.equal(coop["Cross-Origin-Resource-Policy"], "same-origin");
});

test("applySecurityHeaders: sets every built header on a ServerResponse-like object", () => {
  const set = new Map<string, string>();
  applySecurityHeaders({ setHeader: (n: string, v: string) => void set.set(n, v) });
  assert.equal(set.get("X-Content-Type-Options"), "nosniff");
  assert.ok(set.has("Content-Security-Policy"));
  assert.ok(set.has("Permissions-Policy"));
});

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

test("isOriginAllowed + corsHeaders: exact, wildcard subdomain, fail-closed", () => {
  const exact = { allowedOrigins: ["https://app.example.com"] };
  assert.equal(isOriginAllowed("https://app.example.com", exact), true);
  assert.equal(isOriginAllowed("https://evil.example.com", exact), false);
  assert.equal(isOriginAllowed(null, exact), false);
  assert.equal(isOriginAllowed(undefined, exact), false);
  assert.equal(isOriginAllowed("not a url", exact), false);

  const wild = { allowedOrigins: ["https://*.example.com"] };
  assert.equal(isOriginAllowed("https://console.example.com", wild), true);
  assert.equal(isOriginAllowed("https://example.com", wild), false);
  assert.equal(isOriginAllowed("https://a.b.example.com", wild), false); // single label only
  assert.equal(isOriginAllowed("http://console.example.com", wild), false); // scheme must match
  assert.equal(isOriginAllowed("https://console.example.com.evil.com", wild), false);

  const ok = corsHeaders("https://app.example.com", { ...exact, allowCredentials: true });
  assert.equal(ok["Access-Control-Allow-Origin"], "https://app.example.com");
  assert.equal(ok["Access-Control-Allow-Credentials"], "true");
  assert.equal(ok["Vary"], "Origin");

  const deniedHeaders = corsHeaders("https://evil.example.com", exact);
  assert.deepEqual(deniedHeaders, { Vary: "Origin" });
  assert.deepEqual(corsHeaders(null, exact), {});
  assert.deepEqual(corsHeaders(undefined, exact), {});
});

test("corsHeaders: wildcard * never combined with credentials", () => {
  const star = corsHeaders("https://anything.example", { allowedOrigins: ["*"] });
  assert.equal(star["Access-Control-Allow-Origin"], "*");
  assert.equal(star["Access-Control-Allow-Credentials"], undefined);
  const starCreds = corsHeaders("https://anything.example", { allowedOrigins: ["*"], allowCredentials: true });
  assert.equal(starCreds["Access-Control-Allow-Origin"], "https://anything.example");
});

// ---------------------------------------------------------------------------
// WsRateGuard
// ---------------------------------------------------------------------------

test("WsRateGuard: frame sizes, message rate, connection cap", () => {
  const clock = fakeClock();
  const guard = new WsRateGuard({
    now: clock.now,
    maxTextBytes: 10,
    maxBinaryBytes: 20,
    maxMessagesPerWindow: 3,
    windowMs: 10_000,
    maxConnectionsPerIp: 2,
  });
  assert.equal(guard.checkFrameSize(10, false), true);
  assert.equal(guard.checkFrameSize(11, false), false);
  assert.equal(guard.checkFrameSize(20, true), true);
  assert.equal(guard.checkFrameSize(21, true), false);
  assert.equal(guard.checkFrameSize(Number.NaN, false), false);

  assert.deepEqual(guard.accept("s1", 11, false), { allowed: false, reason: "too-large" });
  assert.equal(guard.accept("s1", 5, false).allowed, true);
  assert.equal(guard.accept("s1", 5, false).allowed, true);
  assert.equal(guard.accept("s1", 5, false).allowed, true);
  const limited = guard.accept("s1", 5, false);
  assert.equal(limited.allowed, false);
  assert.equal(limited.reason, "rate-limited");
  assert.ok((limited.retryAfterMs ?? 0) > 0);
  assert.equal(guard.accept("s2", 5, false).allowed, true); // per-socket, not global
  clock.advance(10_001);
  assert.equal(guard.accept("s1", 5, false).allowed, true);

  assert.equal(guard.trackConnection("1.1.1.1"), true);
  assert.equal(guard.trackConnection("1.1.1.1"), true);
  assert.equal(guard.trackConnection("1.1.1.1"), false);
  guard.releaseConnection("1.1.1.1");
  assert.equal(guard.trackConnection("1.1.1.1"), true);
  guard.forgetSocket("s1");
  assert.equal(guard.accept("s1", 5, false).allowed, true);

  const uncapped = new WsRateGuard({});
  for (let i = 0; i < 10; i++) assert.equal(uncapped.trackConnection("2.2.2.2"), true);
  assert.throws(() => new WsRateGuard({ maxTextBytes: 0 }));
});

// ---------------------------------------------------------------------------
// TokenRegistry
// ---------------------------------------------------------------------------

test("TokenRegistry: issue/resolve/expiry with fake clock", () => {
  const clock = fakeClock();
  const reg = new TokenRegistry({ now: clock.now, defaultTtlMs: 60_000 });
  const issued = reg.issue("alice");
  assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/); // 32 bytes, base64url
  assert.match(issued.sessionId, /^[0-9a-f]{32}$/);
  assert.equal(issued.expiresAt, 1_000_000 + 60_000);
  const resolved = reg.resolve(issued.token);
  assert.equal(resolved?.userId, "alice");
  assert.equal(resolved?.sessionId, issued.sessionId);
  const second = reg.issue("alice");
  assert.notEqual(second.token, issued.token);
  assert.equal(reg.countForUser("alice"), 2);
  assert.equal(reg.resolve("nonsense-token"), null);
  assert.equal(reg.resolve(null), null);
  assert.equal(reg.resolve(undefined), null);

  const short = reg.issue("bob", { ttlMs: 1_000 });
  clock.advance(1_000);
  assert.equal(reg.resolve(short.token), null); // expired at boundary
});

test("TokenRegistry: fingerprint binding", () => {
  const reg = new TokenRegistry({});
  const { token } = reg.issue("alice", { fingerprint: "ua+ip=v1" });
  assert.equal(reg.resolve(token, "ua+ip=v1")?.userId, "alice");
  assert.equal(reg.resolve(token), null);
  assert.equal(reg.resolve(token, "ua+ip=v2"), null);
});

test("TokenRegistry: revoke by token/session, revokeAllForUser, rotate, sweep", () => {
  const clock = fakeClock();
  const reg = new TokenRegistry({ now: clock.now, defaultTtlMs: 100_000 });
  const a = reg.issue("alice");
  const b = reg.issue("alice");
  const c = reg.issue("bob");
  assert.equal(reg.revoke(a.token), true);
  assert.equal(reg.resolve(a.token), null);
  assert.equal(reg.revoke(b.sessionId), true);
  assert.equal(reg.resolve(b.token), null);
  assert.equal(reg.revoke("no-such-thing"), false);
  assert.equal(reg.revokeAllForUser("bob"), 1);
  assert.equal(reg.resolve(c.token), null);
  assert.equal(reg.countForUser("alice"), 0);

  const d = reg.issue("carol", { metadata: { scope: "device:1" } });
  const rotated = reg.rotate(d.token);
  assert.ok(rotated);
  assert.notEqual(rotated?.token, d.token);
  assert.equal(reg.resolve(d.token), null); // old token dead immediately
  assert.equal(reg.resolve(rotated!.token)?.userId, "carol");
  assert.equal(reg.resolve(rotated!.token)?.metadata?.scope, "device:1");
  assert.equal(reg.rotate("garbage"), null);
  assert.equal(reg.revokeAllForUser("carol"), 1);

  const e = reg.issue("dave", { ttlMs: 500 });
  clock.advance(501);
  const pruned = reg.sweep();
  assert.ok(pruned >= 3, `expected revoked/expired pruned, got ${pruned}`);
  assert.equal(reg.countForUser("dave"), 0);
  assert.throws(() => new TokenRegistry({ defaultTtlMs: 0 }));
  assert.throws(() => reg.issue("x", { ttlMs: 0 }));
});

// ---------------------------------------------------------------------------
// Path jail
// ---------------------------------------------------------------------------

test("safeJoinPath: inside paths resolve, escapes and absolutes throw", () => {
  const root = mkdtempSync(join(tmpdir(), "v13sec-jail-"));
  try {
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "file.txt"), "x");
    assert.equal(safeJoinPath(root, "sub/file.txt"), join(root, "sub", "file.txt"));
    assert.equal(safeJoinPath(root, "."), root);
    assert.equal(safeJoinPath(root, "sub/../sub/file.txt"), join(root, "sub", "file.txt"));
    // backslashes are separators on every platform
    assert.equal(safeJoinPath(root, "sub\\file.txt"), join(root, "sub", "file.txt"));

    denied(() => safeJoinPath(root, "../escape"));
    denied(() => safeJoinPath(root, "sub/../../escape"));
    denied(() => safeJoinPath(root, "a\\..\\..\\escape"));
    denied(() => safeJoinPath(root, "/etc/passwd"));
    denied(() => safeJoinPath(root, "//server/share"));
    denied(() => safeJoinPath(root, "C:/Windows/win.ini"));
    denied(() => safeJoinPath(root, "C:\\Windows\\win.ini"));
    denied(() => safeJoinPath(root, "a\0b"));
    denied(() => safeJoinPath(root, 42));
    denied(() => safeJoinPath(root, null));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("safeJoinPath: symlink escape rejected, internal symlink allowed", () => {
  const base = mkdtempSync(join(tmpdir(), "v13sec-link-"));
  const root = join(base, "root");
  const outside = join(base, "outside");
  mkdirSync(join(root, "real"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "s");
  writeFileSync(join(root, "real", "ok.txt"), "o");
  try {
    symlinkSync(outside, join(root, "escape-link"), "dir");
    symlinkSync(join(root, "real"), join(root, "inner-link"), "dir");
    denied(() => safeJoinPath(root, "escape-link/secret.txt"));
    assert.equal(safeJoinPath(root, "inner-link/ok.txt"), join(root, "inner-link", "ok.txt"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("isPathInside: lexical containment without prefix tricks", () => {
  assert.equal(isPathInside("/srv/files", "/srv/files"), true);
  assert.equal(isPathInside("/srv/files", "/srv/files/a/b"), true);
  assert.equal(isPathInside("/srv/files", "/srv/files-evil"), false);
  assert.equal(isPathInside("/srv/files", "/srv/files/../other"), false);
  assert.equal(isPathInside("/srv/files", "/etc/passwd"), false);
});

// ---------------------------------------------------------------------------
// Output encoding + hashing helpers
// ---------------------------------------------------------------------------

test("escapeHtml: escapes the five HTML-special characters", () => {
  assert.equal(escapeHtml(`<a href="x">'&'`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;");
  assert.equal(escapeHtml("plain"), "plain");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(42), "42");
  // ampersand first: pre-existing entities are double-escaped, never passed through
  assert.equal(escapeHtml("&lt;"), "&amp;lt;");
});

test("sanitizeText: strips controls and bidi spoofers, truncates by code points", () => {
  assert.equal(sanitizeText("a\0b\x07c\x1fd\x7fe"), "abcde");
  assert.equal(sanitizeText("keep\ttab\nnewline"), "keep\ttab\nnewline");
  assert.equal(sanitizeText("evil\u202Etxt\u200F\uFEFF"), "eviltxt");
  assert.equal(sanitizeText("a😀bc", { maxLength: 2 }), "a😀");
  assert.equal(sanitizeText("x".repeat(2_000)).length, 1024);
  assert.equal(sanitizeText(null), "");
  assert.equal(sanitizeText(123), "123");
});

test("safeDataImageUrl: raster base64 only, SVG and oversize rejected", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(safeDataImageUrl(png), png);
  assert.equal(safeDataImageUrl(`  ${png}  `), png);
  assert.equal(safeDataImageUrl("data:image/jpeg;base64,/9j/4AAQ"), "data:image/jpeg;base64,/9j/4AAQ");
  assert.equal(safeDataImageUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), null);
  assert.equal(safeDataImageUrl("data:text/html;base64,PHNjcmlwdD4="), null);
  assert.equal(safeDataImageUrl("data:image/png,raw-not-base64"), null);
  assert.equal(safeDataImageUrl("data:image/png;base64,not*valid*b64!"), null);
  assert.equal(safeDataImageUrl("https://example.com/x.png"), null);
  assert.equal(safeDataImageUrl(42), null);
  // "ABCD" is 4 decoded bytes
  assert.equal(safeDataImageUrl("data:image/png;base64,QUJDRA==", { maxBytes: 3 }), null);
  assert.equal(safeDataImageUrl("data:image/png;base64,QUJDRA==", { maxBytes: 4 }), "data:image/png;base64,QUJDRA==");
});

test("safeEqual + hashToken", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
  assert.equal(hashToken(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.match(hashToken("yoyoremote"), /^[0-9a-f]{64}$/);
  assert.notEqual(hashToken("a"), hashToken("b"));
});
