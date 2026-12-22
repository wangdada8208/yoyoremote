/**
 * YoYoRemote v8 — Guest Quick-Assist Engine tests.
 *
 * Coverage (per UU 4.50 clean-room evidence §4.5 + Wave 2B brief):
 *  - 9-digit device code generation, formatting, normalized lookup, refresh
 *  - Dual PIN modes (temporary rotating / custom scrypt / both / none)
 *  - Brute-force lockout: 5 failures -> 60s cooldown
 *  - Signed single-use invite links with TTL (Plane B)
 *  - Zero-account guest principals (Plane C)
 *  - Host confirmation state machine: accept / reject / countdown expiry,
 *    by_password | by_confirmation | by_both policies (Plane D)
 *  - Live control_mode switching (view | control | disabled)
 *  - cancelRemoteAssist revoking all guest tickets for a room/device
 *  - Atomic JSON snapshot/restore round-trip
 *
 * Run via: node --test test/v8-guest-assist.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GuestAssistEngine,
  formatDeviceCode,
  normalizeDeviceCode,
  validateCustomPin,
} from "../packages/server/src/v8-guest-assist.ts";

const NOW = 1_700_000_000_000;

/** Deterministic engine: codes 111222333, 444555666, ... PINs cycle. */
function makeEngine() {
  const codes = ["111222333", "444555666", "777888999", "123456789", "987654321", "555666777"];
  let codeIdx = 0;
  const pins = ["ABC234", "DEF567", "GHI890", "JKL345", "MNO678", "PQR901", "STU234", "VWX567"];
  let pinIdx = 0;
  const engine = new GuestAssistEngine({
    inviteSecret: "test-secret",
    codeGenerator: () => codes[codeIdx++ % codes.length] + "",
    pinGenerator: () => pins[pinIdx++ % pins.length],
  });
  return engine;
}

// ---------------------------------------------------------------------------
// 9-digit device code
// ---------------------------------------------------------------------------

test("registerIdentity allocates a unique 9-digit code (XXX-XXX-XXX)", () => {
  const engine = makeEngine();
  const a = engine.registerIdentity({ deviceId: "dev-a", hostName: "Alpha", platform: "windows", nowMs: NOW });
  assert.equal(a.deviceCode, "111222333");
  assert.match(a.deviceCode, /^[0-9]{9}$/);
  assert.equal(a.formattedCode, "111-222-333");
  const b = engine.registerIdentity({ deviceId: "dev-b", nowMs: NOW });
  assert.equal(b.deviceCode, "444555666");
  assert.notEqual(a.deviceCode, b.deviceCode);
});

test("registerIdentity is idempotent per device (same code retained)", () => {
  const engine = makeEngine();
  const first = engine.registerIdentity({ deviceId: "dev-1", nowMs: NOW });
  const again = engine.registerIdentity({ deviceId: "dev-1", nowMs: NOW + 1000 });
  assert.equal(again.deviceCode, first.deviceCode);
});

test("normalize/format helpers accept spaced, dashed, and bare input", () => {
  assert.equal(normalizeDeviceCode("111-222-333"), "111222333");
  assert.equal(normalizeDeviceCode("111 222 333"), "111222333");
  assert.equal(normalizeDeviceCode("111222333"), "111222333");
  assert.equal(normalizeDeviceCode("111-222"), null);
  assert.equal(normalizeDeviceCode(""), null);
  assert.equal(normalizeDeviceCode("abcdefghi"), null);
  assert.equal(formatDeviceCode("111222333"), "111-222-333");
  assert.equal(formatDeviceCode("111-222-333"), "111-222-333");
  assert.equal(formatDeviceCode("12"), null);
});

test("lookupByCode resolves bare and formatted codes; rejects malformed", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-look", nowMs: NOW });
  assert.equal(engine.lookupByCode("111222333")?.deviceId, "dev-look");
  assert.equal(engine.lookupByCode("111-222-333")?.deviceId, "dev-look");
  assert.equal(engine.lookupByCode("111 222 333")?.deviceId, "dev-look");
  assert.equal(engine.lookupByCode("999999999"), undefined);
  assert.equal(engine.lookupByCode("not-a-code"), undefined);
  assert.equal(engine.getFormattedCode("dev-look"), "111-222-333");
  assert.equal(engine.getFormattedCode("nope"), null);
});

test("refreshDeviceCode rotates the code; old code stops resolving", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-ref", nowMs: NOW });
  const refreshed = engine.refreshDeviceCode("dev-ref", NOW + 10);
  assert.equal(refreshed.deviceCode, "444555666");
  assert.equal(engine.lookupByCode("111222333"), undefined);
  assert.equal(engine.lookupByCode("444-555-666")?.deviceId, "dev-ref");
});

test("deterministic code collision throws instead of double-allocating", () => {
  const engine = new GuestAssistEngine({
    codeGenerator: () => "123123123",
    pinGenerator: () => "ABC234",
  });
  engine.registerIdentity({ deviceId: "dev-x", nowMs: NOW });
  assert.throws(() => engine.registerIdentity({ deviceId: "dev-y", nowMs: NOW }), /冲突/);
});

// ---------------------------------------------------------------------------
// Temporary PIN rotation
// ---------------------------------------------------------------------------

test("temporary PIN: 6 chars issued at registration, verifiable, rotatable", () => {
  const engine = makeEngine();
  const identity = engine.registerIdentity({ deviceId: "dev-pin", pinMode: "temporary", nowMs: NOW });
  assert.equal(identity.temporaryPin?.length, 6);
  const pin = engine.getTemporaryPin("dev-pin")!;
  assert.equal(pin, "ABC234");
  const ok = engine.verifyPin("dev-pin", pin, NOW);
  assert.equal(ok.ok, true);
  assert.equal(ok.matched, "temporary");

  const rotated = engine.rotateTemporaryPin("dev-pin", NOW + 1000);
  assert.equal(rotated, "DEF567");
  assert.notEqual(rotated, pin);
  // Old pin no longer verifies.
  assert.equal(engine.verifyPin("dev-pin", pin, NOW + 2000).ok, false);
  assert.equal(engine.verifyPin("dev-pin", rotated, NOW + 2000).ok, true);
});

test("after_each_remote rotation: successful join mints a fresh temporary PIN", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-rot", pinMode: "temporary", joinPolicy: "by_password", rotationPolicy: "after_each_remote", nowMs: NOW });
  const firstPin = engine.getTemporaryPin("dev-rot")!;
  const join = engine.requestJoin({ deviceCode: "111222333", pin: firstPin, guestId: "guest-1", nowMs: NOW + 100 });
  assert.equal(join.ok, true);
  // PIN rotated after the remote session started.
  const nextPin = engine.getTemporaryPin("dev-rot")!;
  assert.notEqual(nextPin, firstPin);
  assert.equal(engine.verifyPin("dev-rot", firstPin, NOW + 200).ok, false);
  assert.equal(engine.verifyPin("dev-rot", nextPin, NOW + 200).ok, true);
});

test("hourly rotation policy sets an expiry; expired PIN is re-minted on verify", () => {
  const engine = makeEngine();
  const identity = engine.registerIdentity({ deviceId: "dev-hourly", pinMode: "temporary", rotationPolicy: "hourly", nowMs: NOW });
  assert.ok(identity.temporaryPinExpiresAt !== undefined);
  assert.equal(identity.temporaryPinExpiresAt, NOW + 60 * 60_000);
  const stalePin = engine.getTemporaryPin("dev-hourly")!;
  // Jump past the hour: verify re-mints, so the stale pin fails but the
  // fresh one (returned by rotation) works.
  const afterExpiry = NOW + 61 * 60_000;
  assert.equal(engine.verifyPin("dev-hourly", stalePin, afterExpiry).ok, false);
  const fresh = engine.getTemporaryPin("dev-hourly")!;
  assert.notEqual(fresh, stalePin);
  assert.equal(engine.verifyPin("dev-hourly", fresh, afterExpiry).ok, true);
});

// ---------------------------------------------------------------------------
// Custom PIN (scrypt, never plaintext)
// ---------------------------------------------------------------------------

test("custom PIN: 4–12 char validation, scrypt-hashed, never stored plaintext", () => {
  assert.equal(validateCustomPin("").ok, false);
  assert.equal(validateCustomPin("ab1").ok, false);
  assert.equal(validateCustomPin("1234567890123").ok, false);
  assert.equal(validateCustomPin("1234").ok, true);
  assert.equal(validateCustomPin("abcdefgh1234").ok, true);

  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-custom", pinMode: "custom", nowMs: NOW });
  engine.setCustomPin("dev-custom", "s3cret99");
  const identity = engine.getIdentity("dev-custom")!;
  assert.ok(identity.customPinHash && identity.customPinHash.length > 0);
  assert.ok(identity.customPinSalt && identity.customPinSalt.length > 0);
  const serialized = JSON.stringify(identity);
  assert.equal(serialized.includes("s3cret99"), false);
  assert.equal(engine.verifyPin("dev-custom", "s3cret99", NOW).ok, true);
  assert.equal(engine.verifyPin("dev-custom", "s3cret98", NOW).ok, false);
});

test("custom PIN rejects too-short input at set time", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-short", pinMode: "custom", nowMs: NOW });
  assert.throws(() => engine.setCustomPin("dev-short", "ab"), /长度|4/);
  assert.throws(() => engine.setCustomPin("dev-short", ""), /不能为空|长度/);
});

test("both mode accepts either the custom PIN or the temporary PIN", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-both", pinMode: "both", nowMs: NOW });
  engine.setCustomPin("dev-both", "pass1234");
  const tempPin = engine.getTemporaryPin("dev-both")!;
  assert.equal(engine.verifyPin("dev-both", "pass1234", NOW).matched, "custom");
  assert.equal(engine.verifyPin("dev-both", tempPin, NOW).matched, "temporary");
});

test("clearCustomPin removes the permanent credential", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-clear", pinMode: "both", nowMs: NOW });
  engine.setCustomPin("dev-clear", "pass1234");
  engine.clearCustomPin("dev-clear");
  assert.equal(engine.getIdentity("dev-clear")?.customPinHash, undefined);
  assert.equal(engine.verifyPin("dev-clear", "pass1234", NOW).ok, false);
});

test("none mode + by_confirmation policy needs no PIN at all", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-nopin", pinMode: "none", joinPolicy: "by_confirmation", nowMs: NOW });
  assert.equal(engine.verifyPin("dev-nopin", "", NOW).ok, true);
});

// ---------------------------------------------------------------------------
// Brute-force lockout
// ---------------------------------------------------------------------------

test("5 wrong PIN attempts trigger a 60s lockout; correct PIN still rejected while locked", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-lock", pinMode: "custom", nowMs: NOW });
  engine.setCustomPin("dev-lock", "right123");

  for (let i = 0; i < 4; i++) {
    const r = engine.verifyPin("dev-lock", `wrong-${i}`, NOW + i);
    assert.equal(r.ok, false);
    assert.equal(r.code, "PIN_INCORRECT");
    assert.equal(r.failedAttempts, i + 1);
  }
  const fifth = engine.verifyPin("dev-lock", "wrong-4", NOW + 4);
  assert.equal(fifth.ok, false);
  assert.equal(fifth.code, "PIN_LOCKED");
  assert.equal(engine.isPinLocked("dev-lock", NOW + 5), true);
  assert.ok(engine.pinLockRemainingSec("dev-lock", NOW + 5) > 0);
  assert.ok(engine.pinLockRemainingSec("dev-lock", NOW + 5) <= 60);

  // Even the correct PIN is refused during cooldown.
  const lockedAttempt = engine.verifyPin("dev-lock", "right123", NOW + 6);
  assert.equal(lockedAttempt.ok, false);
  assert.equal(lockedAttempt.code, "PIN_LOCKED");

  // After 60s the window lapses and the correct PIN works again.
  const afterCooldown = NOW + 61_000;
  assert.equal(engine.isPinLocked("dev-lock", afterCooldown), false);
  assert.equal(engine.verifyPin("dev-lock", "right123", afterCooldown).ok, true);
});

test("successful verification resets the failure counter", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-reset", pinMode: "custom", nowMs: NOW });
  engine.setCustomPin("dev-reset", "right123");
  engine.verifyPin("dev-reset", "bad-a", NOW);
  engine.verifyPin("dev-reset", "bad-b", NOW);
  assert.equal(engine.verifyPin("dev-reset", "right123", NOW).ok, true);
  // Counter was reset: 4 more failures must not lock.
  for (let i = 0; i < 4; i++) {
    assert.equal(engine.verifyPin("dev-reset", `bad-${i}`, NOW).code, "PIN_INCORRECT");
  }
  assert.equal(engine.isPinLocked("dev-reset", NOW), false);
});

// ---------------------------------------------------------------------------
// Invite links (Plane B)
// ---------------------------------------------------------------------------

test("createInviteLink mints a signed token bound to the device + mode, expiry respected", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-inv", defaultControlMode: "view", nowMs: NOW });
  const invite = engine.createInviteLink({ deviceId: "dev-inv", ttlMs: 60_000, nowMs: NOW });
  assert.ok(invite.token.includes("."), "token is payload.signature");
  assert.ok(invite.joinUrl.includes("/join?invite="));
  assert.ok(invite.joinUrl.includes("d=111222333"));
  assert.equal(invite.payload.deviceId, "dev-inv");
  assert.equal(invite.payload.deviceCode, "111222333");
  assert.equal(invite.payload.controlMode, "view");
  assert.equal(invite.expiresAtMs, NOW + 60_000);
  // The custom PIN must never ride inside an invite token.
  engine.setCustomPin("dev-inv", "topsecret1");
  const invite2 = engine.createInviteLink({ deviceId: "dev-inv", nowMs: NOW });
  assert.equal(JSON.stringify(invite2.payload).includes("topsecret1"), false);
  assert.equal(invite2.token.includes("topsecret1"), false);
});

test("resolveInviteToken: valid token mints a ticket exactly once (single-use)", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-inv1", nowMs: NOW });
  const invite = engine.createInviteLink({ deviceId: "dev-inv1", nowMs: NOW });
  const first = engine.resolveInviteToken(invite.token, { nowMs: NOW + 1000, guestId: "guest-inv" });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.ticket.deviceId, "dev-inv1");
    assert.equal(first.ticket.via, "invite");
    assert.equal(first.ticket.revoked, false);
  }
  const second = engine.resolveInviteToken(invite.token, { nowMs: NOW + 2000 });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "INVITE_USED");
});

test("resolveInviteToken rejects expired, tampered, and malformed tokens", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-inv2", nowMs: NOW });
  const invite = engine.createInviteLink({ deviceId: "dev-inv2", ttlMs: 30_000, nowMs: NOW });
  const expired = engine.resolveInviteToken(invite.token, { nowMs: NOW + 31_000 });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, "INVITE_EXPIRED");

  const fresh = engine.createInviteLink({ deviceId: "dev-inv2", nowMs: NOW });
  const [payloadPart, sigPart] = fresh.token.split(".");
  // Tampered payload (flip a char) must fail the HMAC check.
  const tamperedPayload = payloadPart.slice(0, -1) + (payloadPart.endsWith("A") ? "B" : "A") + "." + sigPart;
  assert.equal(engine.resolveInviteToken(tamperedPayload, { nowMs: NOW }).ok, false);
  // Truncated signature.
  assert.equal(engine.resolveInviteToken(`${payloadPart}.${sigPart.slice(0, 8)}`, { nowMs: NOW }).ok, false);
  // Garbage / no dot / empty.
  assert.equal(engine.resolveInviteToken("garbage", { nowMs: NOW }).ok, false);
  assert.equal(engine.resolveInviteToken("", { nowMs: NOW }).ok, false);
  assert.equal(engine.resolveInviteToken("a.b.c", { nowMs: NOW }).ok, false);
});

test("invite tokens signed with a different secret do not verify", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-inv3", nowMs: NOW });
  const invite = engine.createInviteLink({ deviceId: "dev-inv3", secret: "other-secret", nowMs: NOW });
  const resolved = engine.resolveInviteToken(invite.token, { nowMs: NOW });
  assert.equal(resolved.ok, false);
  if (!resolved.ok) assert.equal(resolved.code, "INVITE_INVALID");
});

// ---------------------------------------------------------------------------
// Zero-account guest principal (Plane C)
// ---------------------------------------------------------------------------

test("createGuestPrincipal mints a zero-account bearer that validates until expiry", () => {
  const engine = makeEngine();
  const issued = engine.createGuestPrincipal(NOW);
  assert.ok(issued.guestId);
  assert.ok(issued.guestToken.length >= 32);
  assert.equal(issued.tokenHash.includes(issued.guestToken), false);
  assert.equal(engine.validateGuestPrincipal(issued.guestId, issued.guestToken, NOW + 1000), true);
  assert.equal(engine.validateGuestPrincipal(issued.guestId, "wrong-token", NOW + 1000), false);
  assert.equal(engine.validateGuestPrincipal("unknown-id", issued.guestToken, NOW), false);
  // 2h default TTL lapse.
  assert.equal(engine.validateGuestPrincipal(issued.guestId, issued.guestToken, NOW + 2 * 60 * 60_000 + 1), false);
});

test("revokeGuestPrincipal kills the bearer immediately", () => {
  const engine = makeEngine();
  const issued = engine.createGuestPrincipal(NOW);
  assert.equal(engine.revokeGuestPrincipal(issued.guestId), true);
  assert.equal(engine.validateGuestPrincipal(issued.guestId, issued.guestToken, NOW), false);
  assert.equal(engine.revokeGuestPrincipal(issued.guestId), false);
});

// ---------------------------------------------------------------------------
// Host confirmation state machine (Plane D)
// ---------------------------------------------------------------------------

test("by_password policy: correct PIN joins immediately with a live ticket", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-pw", pinMode: "temporary", joinPolicy: "by_password", defaultControlMode: "control", nowMs: NOW });
  const pin = engine.getTemporaryPin("dev-pw")!;
  const join = engine.requestJoin({ deviceCode: "111-222-333", pin, guestId: "guest-pw", guestName: "Pat", roomId: "room-1", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  assert.equal(join.state, "joined");
  assert.equal(join.ticket?.controlMode, "control");
  assert.equal(join.ticket?.via, "pin");
  assert.equal(engine.canGuestInput(join.ticket!.ticketId, NOW), true);
});

test("by_password policy: wrong or missing PIN is denied with machine-readable code", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-pw2", pinMode: "temporary", joinPolicy: "by_password", nowMs: NOW });
  const wrong = engine.requestJoin({ deviceCode: "111222333", pin: "ZZZZZZ", guestId: "g1", nowMs: NOW });
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.equal(wrong.code, "PIN_INCORRECT");
  const missing = engine.requestJoin({ deviceCode: "111222333", guestId: "g1", nowMs: NOW });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "PIN_REQUIRED");
  const unknown = engine.requestJoin({ deviceCode: "999888777", pin: "ABC234", guestId: "g1", nowMs: NOW });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, "DEVICE_NOT_FOUND");
});

test("by_confirmation policy: parks in pending_confirm, host accept mints ticket (mode honoured)", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-conf", pinMode: "none", joinPolicy: "by_confirmation", confirmTimeoutSec: 30, nowMs: NOW });
  const join = engine.requestJoin({ deviceCode: "111222333", guestId: "guest-c", guestName: "Chris", roomId: "room-c", requestedMode: "control", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  assert.equal(join.state, "pending_confirm");
  assert.ok(join.pending);
  assert.equal(join.pending!.state, "pending_confirm");
  assert.equal(join.pending!.countdownSec, 30);
  assert.equal(join.pending!.expiresAtMs, NOW + 30_000);

  const accepted = engine.acceptPending(join.pending!.requestId, { expectedDeviceId: "dev-conf", mode: "view", nowMs: NOW + 5000 });
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  // Host downgraded control -> view.
  assert.equal(accepted.ticket.controlMode, "view");
  assert.equal(accepted.ticket.via, "confirmation");
  assert.equal(accepted.pending.state, "accepted");
  assert.equal(engine.canGuestView(accepted.ticket.ticketId, NOW + 5000), true);
  assert.equal(engine.canGuestInput(accepted.ticket.ticketId, NOW + 5000), false);
  // Double-accept is refused.
  assert.equal(engine.acceptPending(join.pending!.requestId, { expectedDeviceId: "dev-conf", nowMs: NOW + 6000 }).ok, false);
});

test("by_both policy: PIN verified first, then host confirmation required", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-both2", pinMode: "custom", joinPolicy: "by_both", nowMs: NOW });
  engine.setCustomPin("dev-both2", "pass1234");
  // No PIN -> denied before any pending is created.
  const noPin = engine.requestJoin({ deviceCode: "111222333", guestId: "g-both", nowMs: NOW });
  assert.equal(noPin.ok, false);
  if (!noPin.ok) assert.equal(noPin.code, "PIN_REQUIRED");
  assert.equal(engine.listPendingByDevice("dev-both2", NOW).length, 0);
  // Wrong PIN -> denied, no pending.
  const wrongPin = engine.requestJoin({ deviceCode: "111222333", pin: "nope1234", guestId: "g-both", nowMs: NOW });
  assert.equal(wrongPin.ok, false);
  assert.equal(engine.listPendingByDevice("dev-both2", NOW).length, 0);
  // Correct PIN -> pending, then accept -> ticket via pin+confirmation.
  const join = engine.requestJoin({ deviceCode: "111222333", pin: "pass1234", guestId: "g-both", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  assert.equal(join.state, "pending_confirm");
  const accepted = engine.acceptPending(join.pending!.requestId, { expectedDeviceId: "dev-both2", nowMs: NOW + 1000 });
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.ticket.via, "pin+confirmation");
});

test("host reject discards the pending request (no ticket minted)", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-rej", pinMode: "none", joinPolicy: "by_confirmation", nowMs: NOW });
  const join = engine.requestJoin({ deviceCode: "111222333", guestId: "guest-r", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  const rejected = engine.rejectPending(join.pending!.requestId, { expectedDeviceId: "dev-rej", nowMs: NOW + 1000 });
  assert.equal(rejected.ok, true);
  assert.equal(engine.getPending(join.pending!.requestId)?.state, "rejected");
  assert.equal(engine.acceptPending(join.pending!.requestId, { expectedDeviceId: "dev-rej", nowMs: NOW + 2000 }).ok, false);
  assert.equal(engine.listLiveTicketsByDevice("dev-rej", NOW + 2000).length, 0);
});

test("pending confirmation expires on countdown: sweep marks timed_out, late accept fails", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-exp", pinMode: "none", joinPolicy: "by_confirmation", confirmTimeoutSec: 10, nowMs: NOW });
  const join = engine.requestJoin({ deviceCode: "111222333", guestId: "guest-e", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  const requestId = join.pending!.requestId;
  // Still pending at +5s with a live countdown.
  const midList = engine.listPendingByDevice("dev-exp", NOW + 5000);
  assert.equal(midList.length, 1);
  assert.ok(midList[0].countdownSec > 0 && midList[0].countdownSec <= 10);
  // Past the 10s window: sweep times it out.
  const timedOut = engine.sweepExpiredPendings(NOW + 11_000);
  assert.equal(timedOut.some((p) => p.requestId === requestId), true);
  assert.equal(engine.getPending(requestId)?.state, "timed_out");
  assert.equal(engine.listPendingByDevice("dev-exp", NOW + 11_000).length, 0);
  // Late host decisions fail.
  assert.equal(engine.acceptPending(requestId, { expectedDeviceId: "dev-exp", nowMs: NOW + 12_000 }).ok, false);
  assert.equal(engine.rejectPending(requestId, { expectedDeviceId: "dev-exp", nowMs: NOW + 12_000 }).ok, false);
});

test("accept after expiry (no sweep yet) still times out instead of admitting", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-exp2", pinMode: "none", joinPolicy: "by_confirmation", confirmTimeoutSec: 5, nowMs: NOW });
  const join = engine.requestJoin({ deviceCode: "111222333", guestId: "guest-e2", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  const late = engine.acceptPending(join.pending!.requestId, { expectedDeviceId: "dev-exp2", nowMs: NOW + 6000 });
  assert.equal(late.ok, false);
  assert.equal(engine.getPending(join.pending!.requestId)?.state, "timed_out");
});

test("requestJoinByInvite: by_password invite joins immediately; confirmation policy parks", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-jpw", pinMode: "temporary", joinPolicy: "by_password", defaultControlMode: "view", nowMs: NOW });
  const invitePw = engine.createInviteLink({ deviceId: "dev-jpw", nowMs: NOW });
  const joined = engine.requestJoinByInvite(invitePw.token, { guestId: "guest-jpw", nowMs: NOW + 100 });
  assert.equal(joined.ok, true);
  if (joined.ok) assert.equal(joined.state, "joined");

  engine.registerIdentity({ deviceId: "dev-jconf", pinMode: "none", joinPolicy: "by_confirmation", nowMs: NOW });
  const inviteConf = engine.createInviteLink({ deviceId: "dev-jconf", nowMs: NOW });
  const parked = engine.requestJoinByInvite(inviteConf.token, { guestId: "guest-jconf", nowMs: NOW + 100 });
  assert.equal(parked.ok, true);
  if (!parked.ok) return;
  assert.equal(parked.state, "pending_confirm");
  // Pre-minted invite ticket was superseded (revoked) — only accept mints live.
  assert.equal(engine.listLiveTicketsByDevice("dev-jconf", NOW + 200).length, 0);
  const accepted = engine.acceptPending(parked.pending!.requestId, { expectedDeviceId: "dev-jconf", nowMs: NOW + 300 });
  assert.equal(accepted.ok, true);
  assert.equal(engine.listLiveTicketsByDevice("dev-jconf", NOW + 400).length, 1);
});

test("maxGuests caps simultaneous live guests (GUEST_FULL)", () => {
  const engine = makeEngine();
  const identity = engine.registerIdentity({ deviceId: "dev-cap", pinMode: "temporary", joinPolicy: "by_password", maxGuests: 1, nowMs: NOW });
  const pin1 = engine.getTemporaryPin("dev-cap")!;
  const first = engine.requestJoin({ deviceCode: identity.deviceCode, pin: pin1, guestId: "g-cap-1", nowMs: NOW });
  assert.equal(first.ok, true);
  // after_each_remote rotated the PIN; the fresh one is for the next guest,
  // but the room is already full.
  const pin2 = engine.getTemporaryPin("dev-cap")!;
  const second = engine.requestJoin({ deviceCode: identity.deviceCode, pin: pin2, guestId: "g-cap-2", nowMs: NOW + 100 });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "GUEST_FULL");
  // After the first guest leaves, joining works again.
  if (first.ok) engine.revokeTicket(first.ticket!.ticketId, "guest_left");
  const third = engine.requestJoin({ deviceCode: identity.deviceCode, pin: engine.getTemporaryPin("dev-cap")!, guestId: "g-cap-3", nowMs: NOW + 200 });
  assert.equal(third.ok, true);
});

test("assistEnabled=false blocks joins with ASSIST_DISABLED", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-off", pinMode: "temporary", joinPolicy: "by_password", assistEnabled: false, nowMs: NOW });
  const pin = engine.getTemporaryPin("dev-off")!;
  const join = engine.requestJoin({ deviceCode: "111222333", pin, guestId: "g-off", nowMs: NOW });
  assert.equal(join.ok, false);
  if (!join.ok) assert.equal(join.code, "ASSIST_DISABLED");
  // Re-enabling restores joins.
  engine.setAssistEnabled("dev-off", true);
  // NOTE: no rotation happened on the denied attempt, pin still valid.
  const retry = engine.requestJoin({ deviceCode: "111222333", pin: engine.getTemporaryPin("dev-off")!, guestId: "g-off", nowMs: NOW + 100 });
  assert.equal(retry.ok, true);
});

// ---------------------------------------------------------------------------
// Live control_mode switching
// ---------------------------------------------------------------------------

test("setControlMode switches view/control/disabled live and reports previous mode", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-cm", pinMode: "temporary", joinPolicy: "by_password", defaultControlMode: "view", nowMs: NOW });
  const pin = engine.getTemporaryPin("dev-cm")!;
  const join = engine.requestJoin({ deviceCode: "111222333", pin, guestId: "g-cm", roomId: "room-cm", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  const ticketId = join.ticket!.ticketId;
  assert.equal(engine.canGuestView(ticketId, NOW), true);
  assert.equal(engine.canGuestInput(ticketId, NOW), false);

  const upgraded = engine.setControlMode(ticketId, "control");
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.previousMode, "view");
  assert.equal(engine.canGuestInput(ticketId, NOW), true);

  const disabled = engine.setControlMode(ticketId, "disabled");
  assert.equal(disabled.ok, true);
  assert.equal(disabled.previousMode, "control");
  assert.equal(engine.canGuestView(ticketId, NOW), false);
  assert.equal(engine.canGuestInput(ticketId, NOW), false);

  const backToView = engine.setControlMode(ticketId, "view");
  assert.equal(backToView.ticket?.controlMode, "view");

  const missing = engine.setControlMode("no-such-ticket", "control");
  assert.equal(missing.ok, false);
});

test("bindTicketToRoom attaches a ticket to a room for room-scoped operations", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-bind", pinMode: "temporary", joinPolicy: "by_password", nowMs: NOW });
  const pin = engine.getTemporaryPin("dev-bind")!;
  const join = engine.requestJoin({ deviceCode: "111222333", pin, guestId: "g-bind", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  assert.equal(engine.bindTicketToRoom(join.ticket!.ticketId, "room-bound"), true);
  assert.equal(engine.listLiveTicketsByRoom("room-bound", NOW).length, 1);
  assert.equal(engine.bindTicketToRoom("missing", "room-x"), false);
});

// ---------------------------------------------------------------------------
// cancelRemoteAssist
// ---------------------------------------------------------------------------

test("cancelRemoteAssist revokes every live ticket for the room/device + cancels pendings", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-cancel", pinMode: "temporary", joinPolicy: "by_password", maxGuests: 4, nowMs: NOW });
  engine.registerIdentity({ deviceId: "dev-cancel2", pinMode: "temporary", joinPolicy: "by_password", maxGuests: 4, nowMs: NOW });

  const pinA = engine.getTemporaryPin("dev-cancel")!;
  const joinA = engine.requestJoin({ deviceCode: "111222333", pin: pinA, guestId: "g-ca", roomId: "room-shared", nowMs: NOW });
  assert.equal(joinA.ok, true);
  const pinB = engine.getTemporaryPin("dev-cancel")!;
  const joinB = engine.requestJoin({ deviceCode: "111222333", pin: pinB, guestId: "g-cb", roomId: "room-shared", nowMs: NOW + 10 });
  assert.equal(joinB.ok, true);
  const pinC = engine.getTemporaryPin("dev-cancel2")!;
  const joinC = engine.requestJoin({ deviceCode: "444555666", pin: pinC, guestId: "g-cc", roomId: "room-other", nowMs: NOW });
  assert.equal(joinC.ok, true);

  // Room-scoped cancel kills both room-shared tickets, spares the other room.
  const roomCancel = engine.cancelRemoteAssist({ roomId: "room-shared", reason: "host_cancelled", nowMs: NOW + 100 });
  assert.equal(roomCancel.ok, true);
  assert.equal(roomCancel.revokedTickets, 2);
  if (joinA.ok) assert.equal(engine.getTicket(joinA.ticket!.ticketId)?.revoked, true);
  if (joinB.ok) assert.equal(engine.getTicket(joinB.ticket!.ticketId)?.revoked, true);
  if (joinC.ok) assert.equal(engine.getTicket(joinC.ticket!.ticketId)?.revoked, false);

  // Device-scoped cancel kills the remaining device ticket.
  const deviceCancel = engine.cancelRemoteAssist({ deviceId: "dev-cancel2", nowMs: NOW + 200 });
  assert.equal(deviceCancel.revokedTickets, 1);
  assert.equal(engine.listLiveTicketsByDevice("dev-cancel2", NOW + 300).length, 0);

  // Scope-less cancel is refused.
  assert.equal(engine.cancelRemoteAssist({ nowMs: NOW }).ok, false);
});

test("cancelRemoteAssist cancels pending confirmations for the device", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-cp", pinMode: "none", joinPolicy: "by_confirmation", nowMs: NOW });
  const join = engine.requestJoin({ deviceCode: "111222333", guestId: "g-cp", roomId: "room-cp", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  assert.equal(engine.resolveDeviceIdByRoom("room-cp"), "dev-cp");
  const result = engine.cancelRemoteAssist({ deviceId: "dev-cp", nowMs: NOW + 100 });
  assert.equal(result.cancelledPendings, 1);
  assert.equal(engine.resolveDeviceIdByRoom("room-cp"), undefined);
  assert.equal(engine.getPending(join.pending!.requestId)?.state, "cancelled");
  assert.equal(engine.acceptPending(join.pending!.requestId, { expectedDeviceId: "dev-cp", nowMs: NOW + 200 }).ok, false);
});

test("resolveDeviceIdByRoom resolves live tickets and ignores revoked or unknown rooms", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-res", pinMode: "temporary", joinPolicy: "by_password", nowMs: NOW });
  const pin = engine.getTemporaryPin("dev-res")!;
  const join = engine.requestJoin({ deviceCode: "111222333", pin, guestId: "g-res", roomId: "room-res", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  assert.equal(engine.resolveDeviceIdByRoom("room-res"), "dev-res");
  assert.equal(engine.resolveDeviceIdByRoom("room-missing"), undefined);
  assert.equal(engine.resolveDeviceIdByRoom(""), undefined);
  assert.equal(engine.revokeTicket(join.ticket!.ticketId), true);
  assert.equal(engine.resolveDeviceIdByRoom("room-res"), undefined);
});

test("revokeTicket kills a single live ticket; canGuest* reflect revocation", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-revoke", pinMode: "temporary", joinPolicy: "by_password", defaultControlMode: "control", nowMs: NOW });
  const pin = engine.getTemporaryPin("dev-revoke")!;
  const join = engine.requestJoin({ deviceCode: "111222333", pin, guestId: "g-rv", nowMs: NOW });
  assert.equal(join.ok, true);
  if (!join.ok) return;
  const ticketId = join.ticket!.ticketId;
  assert.equal(engine.canGuestInput(ticketId, NOW), true);
  assert.equal(engine.revokeTicket(ticketId, "kicked"), true);
  assert.equal(engine.canGuestInput(ticketId, NOW), false);
  assert.equal(engine.canGuestView(ticketId, NOW), false);
  assert.equal(engine.revokeTicket(ticketId), false);
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

test("snapshot/restore round-trips identities, tickets, lockout, and used invites", () => {
  const engine = makeEngine();
  engine.registerIdentity({ deviceId: "dev-snap", pinMode: "both", joinPolicy: "by_password", maxGuests: 4, nowMs: NOW });
  engine.setCustomPin("dev-snap", "snap1234");
  const pin = engine.getTemporaryPin("dev-snap")!;
  const join = engine.requestJoin({ deviceCode: "111222333", pin, guestId: "g-snap", roomId: "room-snap", nowMs: NOW });
  assert.equal(join.ok, true);
  const invite = engine.createInviteLink({ deviceId: "dev-snap", nowMs: NOW });
  const resolvedInvite = engine.resolveInviteToken(invite.token, { nowMs: NOW + 100, guestId: "g-snap2" });
  assert.equal(resolvedInvite.ok, true);
  // Drive the device into lockout so attempts round-trip too.
  for (let i = 0; i < 5; i++) engine.verifyPin("dev-snap", `bad-${i}`, NOW + 200);

  const snapshot = engine.exportSnapshot();
  const restored = makeEngine();
  restored.importSnapshot(snapshot);

  const identity = restored.getIdentity("dev-snap")!;
  assert.equal(identity.deviceCode, "111222333");
  assert.equal(identity.formattedCode, "111-222-333");
  // Custom PIN still verifies after restore (hash-only survival).
  assert.equal(restored.verifyPin("dev-snap", "snap1234", NOW + 61_000).ok, true);
  // Snapshot strips temporary-PIN plaintext.
  const identityJson = JSON.stringify(snapshot.identities);
  assert.equal(identityJson.includes(pin), false);
  // Ticket survived.
  assert.ok(join.ok && restored.getTicket(join.ticket!.ticketId));
  // Lockout state survived (checked before the successful verify above
  // could clear it — re-import to observe pristine locked state).
  const restored2 = makeEngine();
  restored2.importSnapshot(snapshot);
  assert.equal(restored2.isPinLocked("dev-snap", NOW + 300), true);
  // Single-use invite burn survived.
  const replay = restored.resolveInviteToken(invite.token, { nowMs: NOW + 300 });
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.code, "INVITE_USED");
});

test("saveToFile/loadFromFile round-trip via atomic JSON file", () => {
  const dir = mkdtempSync(join(tmpdir(), "yoyo-guest-"));
  try {
    const file = join(dir, "guest-assist.json");
    const engine = makeEngine();
    engine.registerIdentity({ deviceId: "dev-file", pinMode: "custom", nowMs: NOW });
    engine.setCustomPin("dev-file", "file1234");
    engine.saveToFile(file);
    const raw = readFileSync(file, "utf8");
    assert.equal(JSON.parse(raw).version, 1);

    const restored = makeEngine();
    assert.equal(restored.loadFromFile(file), true);
    assert.equal(restored.lookupByCode("111-222-333")?.deviceId, "dev-file");
    assert.equal(restored.verifyPin("dev-file", "file1234", NOW).ok, true);

    // Missing file -> false + empty engine (no throw).
    const empty = makeEngine();
    assert.equal(empty.loadFromFile(join(dir, "missing.json")), false);
    assert.equal(empty.getIdentity("dev-file"), undefined);

    // Corrupt file -> false + empty engine (no throw).
    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{not json", "utf8");
    const corrupt = makeEngine();
    assert.equal(corrupt.loadFromFile(corruptPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
