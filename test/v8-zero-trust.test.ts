/**
 * YoYoRemote v8 — Enterprise Zero-Trust Security Engine tests.
 *
 * Covers packages/server/src/v8-zero-trust.ts:
 *  - RFC 6238 TOTP vectors (SHA1/SHA256/SHA512), ±1 window, replay rejection
 *  - Recovery codes (SHA-256 hashed, single-use, regenerate invalidates)
 *  - Revocable sessions (hashing, revoke/revoke-all, idle + absolute TTL,
 *    device-fingerprint binding)
 *  - IPv4/IPv6 CIDR matching + trusted-proxy XFF extraction (spoof rejection)
 *  - Hash-chained audit log (tamper / deletion / reorder detection, CSV+JSON)
 *  - HKDF-SHA256 rekey coordinator (e2ee.rekey / e2ee.rekey.ack state machine)
 *  - Watermark template interpolation + protocol-valid config messages
 *  - ZeroTrustEngine facade wiring
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  CidrAllowlistEngine,
  E2eeRekeyCoordinator,
  HashChainedAuditLog,
  RevocableSessionStore,
  TotpEngine,
  WatermarkPolicyEngine,
  ZeroTrustEngine,
  base32Decode,
  base32Encode,
  canonicalStringify,
  deriveEpochKey,
  extractClientIp,
  hkdfSha256,
  ipInCidr,
  normalizeIp,
  parseCidr,
  parseIp,
  verifyAuditEntries,
} from "../packages/server/src/v8-zero-trust.ts";
import { isE2eeRekeyAckMsg, isE2eeRekeyMsg } from "../packages/protocol/src/index.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------------------
// TOTP — RFC 6238 vectors
// ---------------------------------------------------------------------------

describe("TotpEngine RFC 6238 vectors", () => {
  // Seeds are the ASCII strings from RFC 6238 Appendix B.
  const SHA1_SEED_B32 = base32Encode(Buffer.from("12345678901234567890", "ascii")); // 20 bytes
  const SHA256_SEED_B32 = base32Encode(Buffer.from("12345678901234567890123456789012", "ascii")); // 32 bytes
  const SHA512_SEED_B32 = base32Encode(
    Buffer.from("1234567890123456789012345678901234567890123456789012345678901234", "ascii"),
  ); // 64 bytes

  const vectors: Array<{ timeSec: number; sha1: string; sha256: string; sha512: string }> = [
    { timeSec: 59, sha1: "94287082", sha256: "46119246", sha512: "90693936" },
    { timeSec: 1111111109, sha1: "07081804", sha256: "68084774", sha512: "25091201" },
    { timeSec: 1111111111, sha1: "14050471", sha256: "67062674", sha512: "99943326" },
    { timeSec: 1234567890, sha1: "89005924", sha256: "91819424", sha512: "93441116" },
    { timeSec: 2000000000, sha1: "69279037", sha256: "90698825", sha512: "38618901" },
    { timeSec: 20000000000, sha1: "65353130", sha256: "77737706", sha512: "47863826" },
  ];

  it("matches all RFC 6238 8-digit vectors for SHA1/SHA256/SHA512", () => {
    const engine = new TotpEngine({ digits: 8 });
    for (const v of vectors) {
      const t = v.timeSec * 1000;
      assert.equal(engine.totp(SHA1_SEED_B32, t, { algorithm: "sha1" }), v.sha1, `SHA1 @ ${v.timeSec}`);
      assert.equal(engine.totp(SHA256_SEED_B32, t, { algorithm: "sha256" }), v.sha256, `SHA256 @ ${v.timeSec}`);
      assert.equal(engine.totp(SHA512_SEED_B32, t, { algorithm: "sha512" }), v.sha512, `SHA512 @ ${v.timeSec}`);
    }
  });

  it("matches the well-known 6-digit SHA1 code at T=59", () => {
    const engine = new TotpEngine(); // default 6 digits
    assert.equal(engine.totp(SHA1_SEED_B32, 59_000), "287082");
  });

  it("round-trips base32 encode/decode and tolerates spaces/hyphens/padding", () => {
    const original = Buffer.from("Hello!\xde\xad\xbe\xef", "latin1");
    const encoded = base32Encode(original);
    assert.deepEqual([...base32Decode(encoded)], [...original]);
    assert.deepEqual([...base32Decode(encoded.toLowerCase())], [...original]);
    assert.deepEqual([...base32Decode(`${encoded.slice(0, 4)} ${encoded.slice(4)}====`)], [...original]);
    assert.throws(() => base32Decode("not!base32"));
  });

  it("generates correctly-sized secrets per algorithm", () => {
    const engine = new TotpEngine();
    assert.equal(base32Decode(engine.generateSecret("sha1")).length, 20);
    assert.equal(base32Decode(engine.generateSecret("sha256")).length, 32);
    assert.equal(base32Decode(engine.generateSecret("sha512")).length, 64);
    assert.notEqual(engine.generateSecret("sha1"), engine.generateSecret("sha1"));
  });

  it("builds otpauth:// URIs with issuer, algorithm, digits and period", () => {
    const engine = new TotpEngine({ issuer: "YoYoRemote" });
    const uri = engine.otpauthUri({ secret: "JBSWY3DPEHPK3PXP", account: "alice@example.com", algorithm: "sha256" });
    assert.ok(uri.startsWith("otpauth://totp/YoYoRemote:alice%40example.com?"), uri);
    assert.ok(uri.includes("secret=JBSWY3DPEHPK3PXP"));
    assert.ok(uri.includes("algorithm=SHA256"));
    assert.ok(uri.includes("digits=6"));
    assert.ok(uri.includes("period=30"));
  });

  it("accepts codes in the ±1 step window and rejects steps outside it", () => {
    const engine = new TotpEngine({ window: 1 });
    const secret = engine.generateSecret("sha1");
    const t0 = 1_700_000_000_000; // on a 30s boundary
    const prev = engine.totp(secret, t0 - 30_000);
    const current = engine.totp(secret, t0);
    const next = engine.totp(secret, t0 + 30_000);
    const twoAhead = engine.totp(secret, t0 + 60_000);
    const twoBehind = engine.totp(secret, t0 - 60_000);
    assert.equal(engine.verifyCode(secret, prev, t0), true);
    assert.equal(engine.verifyCode(secret, current, t0), true);
    assert.equal(engine.verifyCode(secret, next, t0), true);
    assert.equal(engine.verifyCode(secret, twoAhead, t0), false);
    assert.equal(engine.verifyCode(secret, twoBehind, t0), false);
    assert.equal(engine.verifyCode(secret, "000000", t0), current === "000000");
    assert.equal(engine.verifyCode(secret, "12345", t0), false); // wrong length
  });

  it("with window=0 rejects neighbouring steps", () => {
    const engine = new TotpEngine({ window: 0 });
    const secret = SHA1_SEED_B32;
    const t0 = 59_000;
    assert.equal(engine.verifyCode(secret, engine.totp(secret, t0), t0), true);
    assert.equal(engine.verifyCode(secret, engine.totp(secret, t0 + 30_000), t0), false);
  });

  it("rejects replayed codes and older in-window codes after acceptance", () => {
    const engine = new TotpEngine({ window: 1 });
    engine.setSecret("alice", SHA1_SEED_B32);
    const t0 = 1_700_000_010_000;
    const code = engine.totp(SHA1_SEED_B32, t0);
    assert.equal(engine.verify("alice", code, t0), true);
    // Same code again — even in the same step — must fail (replay).
    assert.equal(engine.verify("alice", code, t0), false);
    // Previous-step code was in-window but its counter is now stale.
    const prevCode = engine.totp(SHA1_SEED_B32, t0 - 30_000);
    assert.equal(engine.verify("alice", prevCode, t0), false);
    // Next step still works, then the original code is replay-blocked too.
    const nextCode = engine.totp(SHA1_SEED_B32, t0 + 30_000);
    assert.equal(engine.verify("alice", nextCode, t0 + 30_000), true);
    assert.equal(engine.verify("alice", code, t0 + 30_000), false);
    // Unknown user never verifies.
    assert.equal(engine.verify("mallory", nextCode, t0 + 30_000), false);
  });

  it("enrolls users with otpauth URI + 8 recovery codes by default", () => {
    const engine = new TotpEngine({ algorithm: "sha256" });
    const enrolled = engine.enroll("bob", { account: "bob@corp.io" });
    assert.ok(enrolled.secret.length > 0);
    assert.ok(enrolled.otpauthUri.startsWith("otpauth://totp/"));
    assert.ok(enrolled.otpauthUri.includes("algorithm=SHA256"));
    assert.equal(enrolled.recoveryCodes.length, 8);
    for (const code of enrolled.recoveryCodes) assert.match(code, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.equal(engine.isEnrolled("bob"), true);
    assert.equal(engine.remainingRecoveryCodes("bob"), 8);
    assert.equal(engine.verify("bob", engine.totp(enrolled.secret)), true);
  });

  it("recovery codes are single-use, case/space-insensitive, and regeneration invalidates all", () => {
    const engine = new TotpEngine();
    const enrolled = engine.enroll("carol");
    const [first, second] = enrolled.recoveryCodes;
    assert.equal(engine.verifyRecoveryCode("carol", first), true);
    assert.equal(engine.verifyRecoveryCode("carol", first), false); // spent
    assert.equal(engine.verifyRecoveryCode("carol", first.toLowerCase()), false);
    assert.equal(engine.verifyRecoveryCode("carol", second.replace(/-/g, " ").toLowerCase()), true);
    assert.equal(engine.verifyRecoveryCode("carol", "DEAD-BEEF-DEAD-BEEF"), false);
    assert.equal(engine.remainingRecoveryCodes("carol"), 6);

    const fresh = engine.generateRecoveryCodes("carol", 8);
    assert.equal(engine.remainingRecoveryCodes("carol"), 8);
    // Old unused codes no longer work; new ones do.
    assert.equal(engine.verifyRecoveryCode("carol", enrolled.recoveryCodes[2]), false);
    assert.equal(engine.verifyRecoveryCode("carol", fresh[0]), true);
    assert.throws(() => engine.generateRecoveryCodes("ghost"));
  });
});

// ---------------------------------------------------------------------------
// Revocable sessions
// ---------------------------------------------------------------------------

describe("RevocableSessionStore", () => {
  it("issues opaque tokens, stores only SHA-256 hashes, and resolves sessions", () => {
    const store = new RevocableSessionStore();
    const created = store.createSession({ userId: "alice", deviceId: "dev-1", ip: "203.0.113.9" });
    assert.ok(created.token.length >= 32);
    assert.equal(created.tokenHash, sha256(created.token));
    assert.notEqual(created.tokenHash, created.token);
    const resolved = store.resolve(created.token);
    assert.ok(resolved);
    assert.equal(resolved?.userId, "alice");
    assert.equal(resolved?.sessionId, created.sessionId);
    assert.equal("token" in (resolved as object), false); // raw token never exposed
    assert.equal(store.resolve("bogus-token"), null);
    assert.equal(store.resolve(null), null);
    assert.equal(store.resolve(""), null);
    assert.equal(store.activeCount(), 1);
  });

  it("revokes a single session and refuses the token afterwards", () => {
    const store = new RevocableSessionStore();
    const a = store.createSession({ userId: "alice" });
    const b = store.createSession({ userId: "alice" });
    assert.equal(store.revoke(a.token), true);
    assert.equal(store.resolve(a.token), null);
    assert.ok(store.resolve(b.token));
    assert.equal(store.revoke(a.token), false); // already gone
  });

  it("revokeAllForUser kills every session of that user only", () => {
    const store = new RevocableSessionStore();
    const a1 = store.createSession({ userId: "alice" });
    const a2 = store.createSession({ userId: "alice" });
    const b1 = store.createSession({ userId: "bob" });
    assert.equal(store.revokeAllForUser("alice"), 2);
    assert.equal(store.resolve(a1.token), null);
    assert.equal(store.resolve(a2.token), null);
    assert.ok(store.resolve(b1.token));
    assert.equal(store.sessionsForUser("alice").length, 0);
    assert.equal(store.sessionsForUser("bob").length, 1);
  });

  it("enforces idle TTL: activity keeps the session alive, idleness kills it", () => {
    const store = new RevocableSessionStore({ idleTtlMs: 1000, absoluteTtlMs: 60_000 });
    const s = store.createSession({ userId: "alice", now: 0 });
    assert.ok(store.resolve(s.token, { now: 900 })); // touches lastSeenAt
    assert.ok(store.resolve(s.token, { now: 1500 })); // 600ms after touch
    assert.equal(store.resolve(s.token, { now: 2600, touch: false }), null); // 1100ms idle
  });

  it("enforces absolute TTL even when the session stays active", () => {
    const store = new RevocableSessionStore({ idleTtlMs: 10_000, absoluteTtlMs: 5000 });
    const s = store.createSession({ userId: "alice", now: 0 });
    assert.ok(store.resolve(s.token, { now: 4000 }));
    assert.equal(store.resolve(s.token, { now: 5001 }), null);
    assert.equal(store.activeCount(5001), 0);
  });

  it("binds sessions to device fingerprints when both sides present one", () => {
    const fp = RevocableSessionStore.fingerprintDevice("windows", "laptop-1");
    assert.match(fp, /^[0-9a-f]{64}$/);
    assert.equal(fp, RevocableSessionStore.fingerprintDevice("windows", "laptop-1"));
    const store = new RevocableSessionStore();
    const s = store.createSession({ userId: "alice", deviceFingerprint: fp });
    assert.ok(store.resolve(s.token, { deviceFingerprint: fp }));
    assert.equal(store.resolve(s.token, { deviceFingerprint: sha256("other-device") }), null);
    assert.ok(store.resolve(s.token)); // caller supplied none -> not checked
  });

  it("sweeps expired sessions", () => {
    const store = new RevocableSessionStore({ absoluteTtlMs: 1000, idleTtlMs: 0 });
    store.createSession({ userId: "a", now: 0 });
    store.createSession({ userId: "b", now: 0 });
    assert.equal(store.activeCount(500), 2);
    assert.equal(store.sweep(2000), 2);
    assert.equal(store.activeCount(2000), 0);
  });
});

// ---------------------------------------------------------------------------
// CIDR allowlist + trusted-proxy extraction
// ---------------------------------------------------------------------------

describe("CidrAllowlistEngine IPv4/IPv6 matching", () => {
  it("matches IPv4 CIDR boundaries (/0, /32, mid-prefix)", () => {
    assert.equal(ipInCidr("192.168.1.5", "192.168.1.0/24"), true);
    assert.equal(ipInCidr("192.168.2.5", "192.168.1.0/24"), false);
    assert.equal(ipInCidr("10.1.2.3", "10.0.0.0/8"), true);
    assert.equal(ipInCidr("10.1.2.3", "10.1.2.3/32"), true);
    assert.equal(ipInCidr("10.1.2.4", "10.1.2.3/32"), false);
    assert.equal(ipInCidr("203.0.113.9", "0.0.0.0/0"), true);
    assert.equal(ipInCidr("192.168.1.5", "192.168.1.5"), true); // bare = host route
    assert.equal(ipInCidr("192.168.1.6", "192.168.1.5"), false);
    assert.equal(ipInCidr("bogus", "192.168.1.0/24"), false);
    assert.equal(ipInCidr("192.168.1.5", "bogus/24"), false);
  });

  it("matches IPv6 CIDRs incl. :: compression and v4-mapped addresses", () => {
    assert.equal(ipInCidr("2001:db8:abcd:12::1", "2001:db8:abcd::/48"), true);
    assert.equal(ipInCidr("2001:db8:abce::1", "2001:db8:abcd::/48"), false);
    assert.equal(ipInCidr("::1", "::1/128"), true);
    assert.equal(ipInCidr("fe80::1", "fe80::/10"), true);
    assert.equal(ipInCidr("2001:db8::1", "::/0"), true);
    assert.equal(ipInCidr("::ffff:192.168.1.5", "192.168.1.0/24"), true); // mapped folds to v4
    assert.equal(ipInCidr("::ffff:192.168.2.5", "192.168.1.0/24"), false);
    assert.equal(ipInCidr("::ffff:c0a8:0105", "192.168.1.0/24"), true); // mapped hex form
    assert.equal(ipInCidr("192.168.1.5", "2001:db8::/32"), false); // family mismatch
  });

  it("parses and validates CIDRs, rejecting junk at construction", () => {
    assert.equal(parseCidr("10.0.0.0/8").prefix, 8);
    assert.equal(parseCidr("2001:db8::/32").bits, 128);
    assert.equal(parseCidr("10.0.0.1").prefix, 32);
    assert.throws(() => parseCidr("999.0.0.0/8"));
    assert.throws(() => parseCidr("10.0.0.0/33"));
    assert.throws(() => parseCidr("2001:db8::/129"));
    assert.throws(() => parseCidr("not-an-ip/8"));
    assert.throws(() => new CidrAllowlistEngine({ allowlist: ["nope/8"] }));
    assert.equal(parseIp("2001:db8::1")?.version, 6);
    assert.equal(normalizeIp("::ffff:192.168.1.5"), "192.168.1.5");
  });

  it("evaluates allowlist/denylist with denylist winning and deny-unlisted default", () => {
    const engine = new CidrAllowlistEngine({
      allowlist: ["203.0.113.0/24", "2001:db8:c001::/48"],
      denylist: ["203.0.113.66/32"],
    });
    assert.equal(engine.evaluate("203.0.113.10").reason, "allowlist");
    assert.equal(engine.evaluate("203.0.113.10").allowed, true);
    assert.equal(engine.evaluate("203.0.113.66").reason, "denylist");
    assert.equal(engine.evaluate("203.0.113.66").allowed, false);
    assert.equal(engine.evaluate("198.51.100.7").reason, "not-in-allowlist");
    assert.equal(engine.evaluate("2001:db8:c001::5").allowed, true);
    assert.equal(engine.evaluate("not-an-ip").reason, "invalid-ip");

    const open = new CidrAllowlistEngine({});
    assert.equal(open.evaluate("198.51.100.7").reason, "default-allow");
    const strict = new CidrAllowlistEngine({ defaultAllow: false });
    assert.equal(strict.evaluate("198.51.100.7").reason, "default-deny");
    assert.equal(strict.evaluate("198.51.100.7").allowed, false);
  });
});

describe("trusted-proxy client IP extraction (XFF spoof fix)", () => {
  it("ignores X-Forwarded-For from untrusted direct peers (v7 flaw)", () => {
    const engine = new CidrAllowlistEngine({ trustedProxies: ["10.0.0.0/8"] });
    const spoofed = engine.extractClientIp({
      headers: { "x-forwarded-for": "1.2.3.4" },
      socket: { remoteAddress: "203.0.113.99" },
    });
    assert.equal(spoofed, "203.0.113.99"); // NOT the spoofed 1.2.3.4
  });

  it("honors XFF only when the socket peer is a trusted proxy", () => {
    const engine = new CidrAllowlistEngine({ trustedProxies: ["10.0.0.0/8"] });
    assert.equal(
      engine.extractClientIp({
        headers: { "x-forwarded-for": "198.51.100.23, 10.0.0.9" },
        socket: { remoteAddress: "10.0.0.1" },
      }),
      "198.51.100.23",
    );
    // Chain of trusted hops: rightmost untrusted wins.
    assert.equal(
      engine.extractClientIp({
        headers: { "x-forwarded-for": "198.51.100.23, 10.1.1.1, 10.2.2.2" },
        socket: { remoteAddress: "10.0.0.1" },
      }),
      "198.51.100.23",
    );
  });

  it("falls back to the socket address when XFF is absent or malformed", () => {
    const engine = new CidrAllowlistEngine({ trustedProxies: ["10.0.0.0/8"] });
    assert.equal(engine.extractClientIp({ socket: { remoteAddress: "10.0.0.1" } }), "10.0.0.1");
    assert.equal(
      engine.extractClientIp({ headers: { "x-forwarded-for": "garbage" }, socket: { remoteAddress: "10.0.0.1" } }),
      "10.0.0.1",
    );
    assert.equal(engine.extractClientIp({}), "unknown");
    // Standalone helper defaults to trusting nobody.
    assert.equal(
      extractClientIp({ headers: { "x-forwarded-for": "1.2.3.4" }, socket: { remoteAddress: "203.0.113.1" } }),
      "203.0.113.1",
    );
    assert.equal(engine.isTrustedProxy("10.9.9.9"), true);
    assert.equal(engine.isTrustedProxy("203.0.113.9"), false);
  });

  it("supports IPv6 trusted proxies and v4-mapped peers", () => {
    const engine = new CidrAllowlistEngine({ trustedProxies: ["fd00::/8"] });
    assert.equal(
      engine.extractClientIp({
        headers: { "x-forwarded-for": "2001:db8:c11e::1" },
        socket: { remoteAddress: "fd00::1" },
      }),
      "2001:db8:c11e::1",
    );
    const v4 = new CidrAllowlistEngine({ trustedProxies: ["10.0.0.0/8"] });
    assert.equal(
      v4.extractClientIp({
        headers: { "x-forwarded-for": "198.51.100.1" },
        socket: { remoteAddress: "::ffff:10.0.0.5" },
      }),
      "198.51.100.1",
    );
  });
});

// ---------------------------------------------------------------------------
// Hash-chained audit log
// ---------------------------------------------------------------------------

describe("HashChainedAuditLog", () => {
  function seededLog() {
    const log = new HashChainedAuditLog({ serverId: "test-server" });
    let t = 1_700_000_000_000;
    for (let i = 0; i < 5; i++) {
      log.append({
        kind: i % 2 === 0 ? "auth.login.success" : "room.start",
        actor: i % 2 === 0 ? "alice" : "bob",
        deviceId: `dev-${i}`,
        ip: "203.0.113.5",
        result: "ok",
        at: (t += 1000),
      });
    }
    return log;
  }

  it("chains entries with seq continuity, prevHash links and a genesis anchor", () => {
    const log = seededLog();
    const entries = log.entries();
    assert.equal(entries.length, 5);
    assert.deepEqual(
      entries.map((e) => e.seq),
      [1, 2, 3, 4, 5],
    );
    assert.equal(entries[0].prevHash, sha256("yoyoremote-audit-genesis-v8test-server"));
    for (let i = 1; i < entries.length; i++) assert.equal(entries[i].prevHash, entries[i - 1].entryHash);
    assert.equal(log.headHash(), entries[4].entryHash);
    const result = log.verifyChain();
    assert.equal(result.ok, true);
    assert.equal(result.checked, 5);
  });

  it("is deterministic: identical inputs yield identical hashes", () => {
    const mk = () => {
      const log = new HashChainedAuditLog({ serverId: "s1" });
      log.append({ kind: "k", actor: "a", id: "fixed-id", at: 1234, detail: { b: 1, a: 2 } });
      return log.entries()[0].entryHash;
    };
    assert.equal(mk(), mk());
    // canonicalStringify sorts keys, so field order must not matter.
    assert.equal(canonicalStringify({ b: 1, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":1}');
  });

  it("detects a single-field tamper at the exact seq", () => {
    const log = seededLog();
    const entries = log.entries();
    entries[2].actor = "mallory";
    const result = log.verifyChain(entries);
    assert.equal(result.ok, false);
    assert.equal(result.error, "hash-mismatch");
    assert.equal(result.firstErrorSeq, 3);
  });

  it("detects deletion of a middle entry (seq gap)", () => {
    const log = seededLog();
    const entries = log.entries();
    entries.splice(2, 1); // remove seq 3
    const result = log.verifyChain(entries);
    assert.equal(result.ok, false);
    assert.equal(result.error, "seq-gap");
    assert.equal(result.firstErrorSeq, 4);
  });

  it("detects insertion and reordering", () => {
    const log = seededLog();
    const inserted = log.entries();
    inserted.splice(1, 0, { ...inserted[1], seq: 99 });
    assert.equal(log.verifyChain(inserted).ok, false);

    const reordered = log.entries();
    [reordered[1], reordered[2]] = [reordered[2], reordered[1]];
    const result = log.verifyChain(reordered);
    assert.equal(result.ok, false);
    assert.equal(result.firstErrorSeq, 3);
  });

  it("verifies filtered segments anchored at their first prevHash", () => {
    const log = seededLog();
    const tail = log.entries().slice(2); // seqs 3..5
    assert.equal(log.verifyChain(tail).ok, true);
    const tampered = tail.map((e) => ({ ...e }));
    tampered[0].detail = "evil";
    assert.equal(log.verifyChain(tampered).ok, false);
  });

  it("filters queries by kind/actor/device/result/range", () => {
    const log = seededLog();
    assert.equal(log.query({ kind: "auth.login.success" }).length, 3);
    assert.equal(log.query({ actor: "bob" }).length, 2);
    assert.equal(log.query({ deviceId: "dev-3" }).length, 1);
    assert.equal(log.query({ result: "ok" }).length, 5);
    assert.equal(log.query({ fromSeq: 2, toSeq: 4 }).length, 3);
    assert.equal(log.query({ limit: 2 }).length, 2);
    assert.equal(log.query({ limit: 2, offset: 3 }).length, 2);
    assert.equal(log.query({ kind: "nope" }).length, 0);
  });

  it("exports JSON that round-trips through external verification", () => {
    const log = seededLog();
    const json = JSON.parse(log.exportJson());
    assert.equal(json.format, "yoyoremote-audit-export-v8");
    assert.equal(json.count, 5);
    assert.equal(json.headHash, log.headHash());
    assert.equal(verifyAuditEntries(json.entries, json.genesisHash).ok, true);
    json.entries[1].result = "fail";
    assert.equal(verifyAuditEntries(json.entries, json.genesisHash).ok, false);
  });

  it("exports RFC4180 CSV with hash columns and proper quoting", () => {
    const log = new HashChainedAuditLog({ serverId: "csv-server" });
    log.append({ kind: "auth.login.fail", actor: "alice", ip: "203.0.113.1", result: "fail", at: 1000, detail: 'a,"b"\nc' });
    log.append({ kind: "auth.login.success", actor: "alice", ip: "203.0.113.1", result: "ok", at: 2000 });
    const csv = log.exportCsv();
    const lines = csv.trimEnd().split("\n");
    assert.equal(lines[0], "seq,id,at,kind,actor,deviceId,sessionId,ip,geo,authMethod,result,detail,prevHash,entryHash");
    assert.ok(csv.includes("auth.login.fail"));
    assert.ok(csv.includes('"a,""b""')); // RFC 4180: field quoted, inner quotes doubled
    assert.ok(csv.includes(log.headHash()));
    assert.equal(log.exportCsv({ result: "ok" }).trimEnd().split("\n").length, 2); // header + 1 row
  });

  it("stores defensive copies so callers cannot mutate the ledger", () => {
    const log = seededLog();
    const copy = log.entries();
    copy[0].actor = "mallory";
    assert.equal(log.verifyChain().ok, true);
    assert.equal(log.entries()[0].actor, "alice");
  });
});

// ---------------------------------------------------------------------------
// E2EE rekey coordinator
// ---------------------------------------------------------------------------

describe("E2eeRekeyCoordinator", () => {
  it("matches RFC 5869 HKDF-SHA256 test case 1", () => {
    // IKM = 0x0b*22, salt = 0x000102...0c, info = 0xf0f1...f9, L=42
    const ikm = Buffer.alloc(22, 0x0b);
    const salt = Buffer.from("000102030405060708090a0b0c", "hex");
    const info = Buffer.from("f0f1f2f3f4f5f6f7f8f9", "hex");
    assert.equal(
      hkdfSha256(ikm, salt, info, 42).toString("hex"),
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
  });

  it("derives byte-identical epoch keys on both peers", () => {
    const prev = Buffer.from("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex");
    const saltHex = "0123456789abcdeffedcba9876543210";
    const a = deriveEpochKey(prev, saltHex, "yoyoremote-e2ee-rekey:room-1:1");
    const b = E2eeRekeyCoordinator.deriveEpochKey(prev, saltHex, "yoyoremote-e2ee-rekey:room-1:1");
    assert.deepEqual([...a], [...b]);
    assert.equal(a.length, 32);
    assert.notDeepEqual([...a], [...prev]);
  });

  it("runs the full initiator/receiver handshake across two epochs", () => {
    const ikm = Buffer.from("shared-ecdh-secret-material-for-test", "utf8");
    const initiator = new E2eeRekeyCoordinator();
    const receiver = new E2eeRekeyCoordinator();
    initiator.establish("room-1", ikm);
    receiver.establish("room-1", ikm);
    assert.deepEqual([...initiator.getKey("room-1")!], [...receiver.getKey("room-1")!]);

    for (const epoch of [1, 2, 3]) {
      const msg = initiator.initiateRekey("room-1");
      assert.equal(isE2eeRekeyMsg(msg), true);
      assert.equal(msg.epoch, epoch);
      // Initiator still on the old key until the ack lands.
      assert.equal(initiator.getEpoch("room-1"), epoch - 1);
      assert.equal(initiator.getState("room-1")?.status, "rekey-pending");

      const ack = receiver.handleRekey("room-1", msg);
      assert.equal(isE2eeRekeyAckMsg(ack), true);
      assert.equal(ack.ok, true);
      assert.equal(receiver.getEpoch("room-1"), epoch);

      const applied = initiator.handleRekeyAck("room-1", ack);
      assert.equal(applied.ok, true);
      assert.equal(initiator.getEpoch("room-1"), epoch);
      assert.deepEqual([...initiator.getKey("room-1")!], [...receiver.getKey("room-1")!]);
    }
  });

  it("fails closed on wrong epoch, room mismatch and garbage messages", () => {
    const coord = new E2eeRekeyCoordinator();
    coord.establish("room-1", Buffer.from("ikm-material"));
    const saltHex = "00112233445566778899aabbccddeeff";
    assert.equal(coord.handleRekey("room-1", { v: 1, type: "e2ee.rekey", roomId: "room-1", epoch: 7, saltHex, hkdfInfo: "x" }).ok, false);
    assert.equal(coord.handleRekey("room-1", { v: 1, type: "e2ee.rekey", roomId: "room-2", epoch: 1, saltHex, hkdfInfo: "x" }).ok, false);
    assert.equal(coord.handleRekey("room-1", { nope: true }).ok, false);
    assert.equal(coord.handleRekey("room-1", null).ok, false);
    assert.equal(coord.getEpoch("room-1"), 0); // untouched
    assert.equal(coord.handleRekeyAck("room-1", { bogus: 1 }).ok, false);
    assert.equal(coord.handleRekeyAck("room-1", { v: 1, type: "e2ee.rekey.ack", roomId: "room-1", epoch: 1, ok: true }).ok, false); // nothing pending
  });

  it("discards pending state on a negative ack and keeps the old key", () => {
    const coord = new E2eeRekeyCoordinator();
    coord.establish("room-1", Buffer.from("ikm-material"));
    const before = coord.getKey("room-1")!;
    coord.initiateRekey("room-1");
    const result = coord.handleRekeyAck("room-1", {
      v: 1,
      type: "e2ee.rekey.ack",
      roomId: "room-1",
      epoch: 1,
      ok: false,
      message: "bad-salt",
    });
    assert.equal(result.ok, false);
    assert.equal(result.message, "bad-salt");
    assert.equal(coord.getEpoch("room-1"), 0);
    assert.deepEqual([...coord.getKey("room-1")!], [...before]);
    assert.equal(coord.getState("room-1")?.status, "established");
    // A fresh attempt is allowed after the failed one.
    assert.equal(coord.initiateRekey("room-1").epoch, 1);
  });

  it("derives distinct directional keys and binds epoch 0 to the room", () => {
    const coord = new E2eeRekeyCoordinator();
    const { key } = coord.establish("room-A", Buffer.from("same-ikm"));
    const dirs = E2eeRekeyCoordinator.deriveDirectionKeys(key, "yoyoremote-e2ee-v8:room-A");
    assert.notDeepEqual([...dirs.controllerToAgent], [...dirs.agentToController]);
    const other = new E2eeRekeyCoordinator();
    const { key: otherKey } = other.establish("room-B", Buffer.from("same-ikm"));
    assert.notDeepEqual([...key], [...otherKey]); // room-bound salt
    assert.equal(coord.closeRoom("room-A"), true);
    assert.equal(coord.getKey("room-A"), null);
  });
});

// ---------------------------------------------------------------------------
// Watermark policy
// ---------------------------------------------------------------------------

describe("WatermarkPolicyEngine", () => {
  it("interpolates user/ip/device/room/timestamp and leaves unknowns intact", () => {
    const engine = new WatermarkPolicyEngine();
    const text = engine.renderText(
      { user: "alice", ip: "203.0.113.7", deviceId: "dev-9", roomId: "room-1", timestamp: 0 },
      "{user}#{ip}#{deviceId}#{roomId}#{timestamp}#{unknown}#{username}",
    );
    assert.equal(text, "alice#203.0.113.7#dev-9#room-1#1970-01-01T00:00:00.000Z#{unknown}#alice");
  });

  it("builds protocol-valid security.watermark.config messages", () => {
    const engine = new WatermarkPolicyEngine({ opacity: 0.15, density: 0.4, rotateDeg: -25 });
    const msg = engine.buildConfig("room-42", {
      user: "bob",
      ip: "198.51.100.3",
      deviceId: "laptop-1",
      timestamp: new Date("2026-01-01T12:00:00Z"),
    });
    assert.equal(msg.v, 1);
    assert.equal(msg.type, "security.watermark.config");
    assert.equal(msg.roomId, "room-42");
    assert.equal(msg.enabled, true);
    assert.ok(msg.text?.includes("bob"));
    assert.ok(msg.text?.includes("198.51.100.3"));
    assert.ok(msg.text?.includes("laptop-1"));
    assert.ok(msg.text?.includes("room-42"));
    assert.ok(msg.text?.includes("2026-01-01T12:00:00"));
    assert.equal(msg.opacity, 0.15);
    assert.equal(msg.density, 0.4);
    assert.equal(msg.rotateDeg, -25);
  });

  it("honors per-call policy overrides, clamps ranges and truncates to 128 chars", () => {
    const engine = new WatermarkPolicyEngine();
    const msg = engine.buildConfig(
      "r1",
      { user: "u".repeat(200), timestamp: "T" },
      { enabled: false, opacity: 7, density: -1, rotateDeg: 999, template: "{user}" },
    );
    assert.equal(msg.enabled, false);
    assert.equal(msg.opacity, 1);
    assert.equal(msg.density, 0);
    assert.equal(msg.rotateDeg, 180);
    assert.equal(msg.text?.length, 128);
  });

  it("defaults roomId from the message when the context omits it", () => {
    const engine = new WatermarkPolicyEngine({ template: "{user}@{roomId}" });
    const msg = engine.buildConfig("room-xyz", { user: "carol" });
    assert.equal(msg.text, "carol@room-xyz");
  });
});

// ---------------------------------------------------------------------------
// ZeroTrustEngine facade
// ---------------------------------------------------------------------------

describe("ZeroTrustEngine facade", () => {
  it("wires all components with friendly aliases", () => {
    const zt = new ZeroTrustEngine({
      serverId: "facade-test",
      trustedProxies: ["10.0.0.0/8"],
      allowlist: ["203.0.113.0/24"],
    });
    assert.ok(zt.totp instanceof TotpEngine);
    assert.ok(zt.sessions instanceof RevocableSessionStore);
    assert.ok(zt.cidr instanceof CidrAllowlistEngine);
    assert.ok(zt.audit instanceof HashChainedAuditLog);
    assert.ok(zt.rekey instanceof E2eeRekeyCoordinator);
    assert.ok(zt.watermark instanceof WatermarkPolicyEngine);
    assert.equal(zt.totpEngine, zt.totp);
    assert.equal(zt.sessionStore, zt.sessions);
    assert.equal(zt.cidrEngine, zt.cidr);
    assert.equal(zt.auditLog, zt.audit);
    assert.equal(zt.rekeyCoordinator, zt.rekey);
    assert.equal(zt.watermarkEngine, zt.watermark);
  });

  it("supports an end-to-end login → 2FA → session → audit → revoke flow", () => {
    const zt = new ZeroTrustEngine({ serverId: "e2e-zt", trustedProxies: ["10.0.0.0/8"] });

    // Untrusted peer cannot spoof its IP into the audit trail / rate bucket.
    const ip = zt.clientIp({ headers: { "x-forwarded-for": "1.2.3.4" }, socket: { remoteAddress: "203.0.113.50" } });
    assert.equal(ip, "203.0.113.50");

    const enrolled = zt.totp.enroll("alice");
    const code = zt.totp.totp(enrolled.secret);
    assert.equal(zt.totp.verify("alice", code), true);
    assert.equal(zt.totp.verify("alice", code), false); // replay

    const session = zt.createSession({ userId: "alice", ip, deviceFingerprint: "fp-1" });
    assert.equal(zt.resolveSession(session.token)?.userId, "alice");
    assert.equal(zt.evaluateAccess("198.51.100.9").allowed, true); // no allowlist configured

    zt.auditEvent("auth.login.success", "alice", { ip, authMethod: "password+totp", result: "ok", sessionId: session.sessionId });
    const wm = zt.watermarkConfig(session.sessionId, { user: "alice", ip, deviceId: "dev-1" });
    assert.equal(wm.roomId, session.sessionId);
    assert.ok(wm.text?.includes("alice"));

    assert.equal(zt.audit.verifyChain().ok, true);
    assert.equal(zt.sessions.revokeAllForUser("alice"), 1);
    assert.equal(zt.resolveSession(session.token), null);
  });
});
