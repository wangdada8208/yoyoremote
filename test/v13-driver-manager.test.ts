/**
 * v13 driver manager — fixture tests only (no real downloads/installs/admin).
 *
 * Covers: catalog honesty (licenses, no bundled binaries, Windows specs
 * require admin+signature), dry-run-first planning, allowlist/SHA-256/
 * Authenticode verification gates with PowerShell-output fixtures, the
 * consent + admin + EOL gates, degraded-mode signals (privacy enhanced ->
 * normal, gamepad -> keyboard/mouse), macOS/Linux equivalents, and CLI
 * argument parsing (--dry-run default, --apply opt-in).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DRIVER_COMPONENTS,
  DriverManager,
  checkSignature,
  degradedModeFor,
  getDriverComponent,
  interpretProbeOutput,
  isUrlAllowlisted,
  parseAuthenticodeStatus,
  parseDriverManagerArgs,
  resolveGamepadFallback,
  resolvePrivacyMode,
  runDriverManagerCli,
  sha256Of,
  verifyDownload,
  verifySha256,
  type DriverRunner,
  type DriverAllowlistEntry,
} from "../packages/agent/src/v13-driver-manager.ts";

// --- fake runner ------------------------------------------------------------

const GOOD_URL = "https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/fixture.msi";
const GOOD_SHA = sha256Of(Buffer.from("fixture-vigem-bus-bytes"));
const SIG_VALID_NEFARIUS = [
  "Status        : Valid",
  "SignerCertificate : Subject  : CN=Nefarius Software Solutions, O=Nefarius Software Solutions",
].join("\n");
const SIG_HASH_MISMATCH = "Status        : HashMismatch\nSignerCertificate : Subject  : CN=Nefarius Software Solutions";

interface FakeState {
  calls: string[];
  admin: boolean;
  signatureOutput: string;
  probeOutput: string;
  artifactBytes: Buffer;
  installed: boolean;
}

function fakeRunner(state: FakeState): DriverRunner {
  return {
    platform: () => "win32",
    isAdmin: () => state.admin,
    download: async (_url, _dest) => { state.calls.push("download"); },
    sha256File: async () => { state.calls.push("sha256File"); return sha256Of(state.artifactBytes); },
    authenticodeSignature: async () => { state.calls.push("authenticode"); return state.signatureOutput; },
    runInstaller: async () => { state.calls.push("runInstaller"); state.installed = true; return { ok: true, output: "installed" }; },
    runUninstaller: async () => { state.calls.push("runUninstaller"); return { ok: true, output: "removed" }; },
    probePresent: async () => { state.calls.push("probePresent"); return state.probeOutput; },
  };
}

function allowlist(): DriverAllowlistEntry[] {
  return [{ componentId: "win-virtual-gamepad", url: GOOD_URL, sha256: GOOD_SHA, signer: "Nefarius" }];
}

function manager(state: Partial<FakeState> = {}, extra: { allowlist?: DriverAllowlistEntry[] } = {}): { mgr: DriverManager; state: FakeState } {
  const s: FakeState = {
    calls: [],
    admin: true,
    signatureOutput: SIG_VALID_NEFARIUS,
    probeOutput: "",
    artifactBytes: Buffer.from("fixture-vigem-bus-bytes"),
    installed: false,
    ...state,
  };
  return { mgr: new DriverManager({ runner: fakeRunner(s), allowlist: extra.allowlist ?? allowlist() }), state: s };
}

// --- catalog honesty ---------------------------------------------------------

test("catalog: every component has license, upstream URLs, degraded fallback; nothing bundled", () => {
  assert.ok(DRIVER_COMPONENTS.length >= 6);
  for (const c of DRIVER_COMPONENTS) {
    assert.ok(c.license.length > 0, `${c.id} license`);
    assert.ok(c.projectUrl.startsWith("https://"), `${c.id} projectUrl`);
    assert.ok(c.releaseUrl.startsWith("https://"), `${c.id} releaseUrl`);
    assert.ok(c.degradedFallback.length > 0, `${c.id} degradedFallback`);
    // No bundled binaries: downloadUrl is either null (pin at plan time) or an https URL.
    assert.ok(c.downloadUrl === null || c.downloadUrl.startsWith("https://"), `${c.id} downloadUrl not bundled`);
    assert.ok(!/\.sys$|\.inf$|\.msi$|\.exe$/.test(c.id), "ids are not binary filenames");
  }
});

test("catalog: windows components require admin + Authenticode; ViGEmBus flagged EOL/BSD", () => {
  const display = getDriverComponent("win-virtual-display")!;
  const pad = getDriverComponent("win-virtual-gamepad")!;
  for (const c of [display, pad]) {
    assert.equal(c.requiresAdmin, true);
    assert.equal(c.signature.required, true);
    assert.equal(c.signature.method, "authenticode");
  }
  assert.match(display.license, /MIT/);
  assert.equal(pad.licenseSpdx, "BSD-3-Clause");
  assert.ok(pad.warnings.some((w) => /EOL|archived/i.test(w)), "ViGEmBus EOL warning present");
  assert.deepEqual(pad.signature.expectedSigners, ["Nefarius"]);
});

test("catalog: macOS display unsupported (private API), linux uses system tools, mac audio = BlackHole", () => {
  const macDisplay = getDriverComponent("macos-virtual-display")!;
  assert.equal(macDisplay.unsupported, true);
  assert.equal(macDisplay.installerKind, "none");
  const macAudio = getDriverComponent("macos-virtual-audio")!;
  assert.match(macAudio.name, /BlackHole/);
  assert.equal(macAudio.installerKind, "pkg");
  const linuxDisplay = getDriverComponent("linux-virtual-display")!;
  assert.equal(linuxDisplay.installerKind, "system-tool");
  assert.equal(linuxDisplay.downloadUrl, null);
  const linuxPad = getDriverComponent("linux-uinput-gamepad")!;
  assert.equal(linuxPad.installerKind, "system-tool");
});

// --- verification primitives ---------------------------------------------------

test("verifySha256 + sha256Of: match, mismatch, malformed", () => {
  const h = sha256Of(Buffer.from("abc"));
  assert.equal(h.length, 64);
  assert.equal(verifySha256(h, h), true);
  assert.equal(verifySha256(h.toUpperCase(), h), true);
  assert.equal(verifySha256(h, sha256Of(Buffer.from("abd"))), false);
  assert.equal(verifySha256("not-hex", h), false);
  assert.equal(verifySha256(h, "short"), false);
});

test("parseAuthenticodeStatus: Valid+Nefarius and HashMismatch fixtures", () => {
  const good = parseAuthenticodeStatus(SIG_VALID_NEFARIUS);
  assert.equal(good.valid, true);
  assert.equal(good.status, "Valid");
  assert.match(good.signer ?? "", /Nefarius/);
  const bad = parseAuthenticodeStatus(SIG_HASH_MISMATCH);
  assert.equal(bad.valid, false);
  assert.equal(bad.status, "HashMismatch");
  assert.equal(parseAuthenticodeStatus("").valid, false);
});

test("checkSignature: signer allowlist enforced case-insensitively", () => {
  const good = parseAuthenticodeStatus(SIG_VALID_NEFARIUS);
  assert.equal(checkSignature(good, ["Nefarius"]).ok, true);
  assert.equal(checkSignature(good, ["nefarius"]).ok, true);
  assert.equal(checkSignature(good, ["Microsoft Corporation"]).ok, false);
  assert.equal(checkSignature(parseAuthenticodeStatus(SIG_HASH_MISMATCH), ["Nefarius"]).ok, false);
  assert.equal(checkSignature(good, []).ok, true); // any valid signer
});

test("verifyDownload: unpinned hash refused, mismatch refused, good passes", () => {
  assert.equal(verifyDownload({ actualSha256: GOOD_SHA }).ok, false);
  assert.equal(verifyDownload({ actualSha256: GOOD_SHA, expectedSha256: "zz" }).ok, false);
  assert.equal(verifyDownload({ actualSha256: sha256Of(Buffer.from("other")), expectedSha256: GOOD_SHA }).ok, false);
  assert.equal(
    verifyDownload({ actualSha256: GOOD_SHA, expectedSha256: GOOD_SHA, signatureOutput: SIG_VALID_NEFARIUS, expectedSigners: ["Nefarius"] }).ok,
    true,
  );
  assert.equal(
    verifyDownload({ actualSha256: GOOD_SHA, expectedSha256: GOOD_SHA, signatureOutput: SIG_HASH_MISMATCH, expectedSigners: ["Nefarius"] }).ok,
    false,
  );
});

test("isUrlAllowlisted: https upstream hosts only", () => {
  const spec = getDriverComponent("win-virtual-gamepad")!;
  assert.equal(isUrlAllowlisted(GOOD_URL, spec), true);
  assert.equal(isUrlAllowlisted("http://github.com/x/y.msi", spec), false);
  assert.equal(isUrlAllowlisted("https://evil.example.com/payload.msi", spec), false);
  assert.equal(isUrlAllowlisted("not a url", spec), false);
});

// --- planning --------------------------------------------------------------------

test("plan defaults to dry-run with consent/download/verify/install steps", () => {
  const { mgr } = manager();
  const plan = mgr.plan("win-virtual-gamepad", { url: GOOD_URL, sha256: GOOD_SHA });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.action, "install");
  assert.equal(plan.requiresAdmin, true);
  assert.equal(plan.requiresConsent, true);
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    ["check-admin", "consent", "download", "verify-sha256", "verify-signature", "install", "status"],
  );
  assert.deepEqual(plan.blockedReasons, []);
});

test("plan blocks apply without a pinned, allowlisted url+sha256", () => {
  const { mgr } = manager();
  const noPin = mgr.plan("win-virtual-display");
  assert.ok(noPin.blockedReasons.some((r) => /no pinned download URL/i.test(r)));
  assert.ok(noPin.blockedReasons.some((r) => /no pinned SHA-256/i.test(r)));
  const wrongPin = mgr.plan("win-virtual-gamepad", { url: GOOD_URL, sha256: sha256Of(Buffer.from("nope")) });
  assert.ok(wrongPin.blockedReasons.some((r) => /not in the allowlist/i.test(r)));
  const evil = mgr.plan("win-virtual-gamepad", { url: "https://evil.example.com/x.msi", sha256: GOOD_SHA });
  assert.ok(evil.blockedReasons.length >= 1);
});

test("plan for linux system-tool component has no download step", () => {
  const { mgr } = manager();
  const plan = mgr.plan("linux-uinput-gamepad");
  assert.ok(!plan.steps.some((s) => s.kind === "download"));
  assert.ok(plan.steps.some((s) => s.kind === "system-tool"));
  assert.deepEqual(plan.blockedReasons, []);
});

test("plan for macos virtual display is blocked as unsupported", () => {
  const { mgr } = manager();
  const plan = mgr.plan("macos-virtual-display");
  assert.ok(plan.blockedReasons.some((r) => /unsupported in v13/i.test(r)));
});

test("planUninstall is pure and consent/admin gated in its steps", () => {
  const { mgr } = manager();
  const plan = mgr.planUninstall("win-virtual-display");
  assert.equal(plan.action, "uninstall");
  assert.ok(plan.steps.some((s) => s.kind === "uninstall"));
  assert.ok(plan.steps.some((s) => s.kind === "consent"));
});

// --- install gates -----------------------------------------------------------------

test("install dry-run (default): zero runner side effects", async () => {
  const { mgr, state } = manager();
  const res = await mgr.install("win-virtual-gamepad", { url: GOOD_URL, sha256: GOOD_SHA });
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.deepEqual(state.calls, []);
  assert.equal(state.installed, false);
});

test("install apply refuses without consent, without admin, and without EOL ack", async () => {
  const a = manager();
  const noConsent = await a.mgr.install("win-virtual-gamepad", { url: GOOD_URL, sha256: GOOD_SHA, dryRun: false, acknowledgeEol: true });
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.reason, "consent-required");
  assert.deepEqual(a.state.calls, []);

  const b = manager({ admin: false });
  const noAdmin = await b.mgr.install("win-virtual-gamepad", { url: GOOD_URL, sha256: GOOD_SHA, dryRun: false, consent: true, acknowledgeEol: true });
  assert.equal(noAdmin.ok, false);
  assert.equal(noAdmin.reason, "admin-required");

  const c = manager();
  const noEol = await c.mgr.install("win-virtual-gamepad", { url: GOOD_URL, sha256: GOOD_SHA, dryRun: false, consent: true });
  assert.equal(noEol.ok, false);
  assert.equal(noEol.reason, "eol-acknowledgment-required");
  assert.deepEqual(c.state.calls, []);
});

test("install apply refuses unpinned artifact even with consent+admin", async () => {
  const { mgr, state } = manager({}, { allowlist: [] });
  const res = await mgr.install("win-virtual-gamepad", { url: GOOD_URL, sha256: GOOD_SHA, dryRun: false, consent: true, acknowledgeEol: true });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "blocked");
  assert.deepEqual(state.calls, []);
});

test("install happy path (fixtures): download -> hash -> signature -> installer, in order", async () => {
  const { mgr, state } = manager({ probeOutput: "ViGEmBus service Running" }, { allowlist: allowlist() });
  const res = await mgr.install("win-virtual-gamepad", {
    url: GOOD_URL, sha256: GOOD_SHA, dryRun: false, consent: true, acknowledgeEol: true,
  });
  assert.equal(res.ok, true);
  assert.equal(state.installed, true);
  assert.deepEqual(state.calls.slice(0, 4), ["download", "sha256File", "authenticode", "runInstaller"]);
  assert.equal(res.status?.present, true);
});

test("install refuses on SHA-256 mismatch fixture (installer never runs)", async () => {
  const { mgr, state } = manager({ artifactBytes: Buffer.from("tampered-bytes") });
  const res = await mgr.install("win-virtual-gamepad", {
    url: GOOD_URL, sha256: GOOD_SHA, dryRun: false, consent: true, acknowledgeEol: true,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "verification-failed");
  assert.equal(state.installed, false);
  assert.ok(!state.calls.includes("runInstaller"));
});

test("install refuses on Authenticode HashMismatch fixture", async () => {
  const { mgr, state } = manager({ signatureOutput: SIG_HASH_MISMATCH });
  const res = await mgr.install("win-virtual-gamepad", {
    url: GOOD_URL, sha256: GOOD_SHA, dryRun: false, consent: true, acknowledgeEol: true,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "verification-failed");
  assert.ok((res.failures ?? []).some((f) => /HashMismatch/.test(f)));
  assert.equal(state.installed, false);
});

test("uninstall dry-run does nothing; apply needs consent", async () => {
  const { mgr, state } = manager();
  const dry = await mgr.uninstall("win-virtual-gamepad");
  assert.equal(dry.dryRun, true);
  assert.deepEqual(state.calls, []);
  const noConsent = await mgr.uninstall("win-virtual-gamepad", { dryRun: false });
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.reason, "consent-required");
  const applied = await mgr.uninstall("win-virtual-gamepad", { dryRun: false, consent: true });
  assert.equal(applied.ok, true);
  assert.ok((state.calls as string[]).includes("runUninstaller"));
});

// --- status + degraded mode ---------------------------------------------------------

test("status absent -> degraded signals: privacy enhanced->normal, gamepad->keyboard/mouse", async () => {
  const { mgr } = manager({ probeOutput: "nothing here" });
  const pad = await mgr.status("win-virtual-gamepad");
  assert.equal(pad.present, false);
  assert.equal(pad.degradedMode.inputFallback, "keyboard-mouse");
  const disp = await mgr.status("win-virtual-display");
  assert.equal(disp.present, false);
  assert.equal(disp.degradedMode.effectivePrivacy, "normal");
});

test("status present -> degraded signals flip to the real feature", async () => {
  const { mgr } = manager({ probeOutput: "ViGEmBus Running" });
  const pad = await mgr.status("win-virtual-gamepad");
  assert.equal(pad.present, true);
  assert.equal(pad.degradedMode.inputFallback, "virtual-gamepad");
  const spec = getDriverComponent("win-virtual-display")!;
  assert.equal(degradedModeFor(spec, true).effectivePrivacy, "enhanced");
  assert.equal(degradedModeFor(spec, false).effectivePrivacy, "normal");
});

test("resolvePrivacyMode / resolveGamepadFallback encode the graceful degradation", () => {
  assert.deepEqual(resolvePrivacyMode("enhanced", false), {
    requested: "enhanced", effective: "normal", fallback: true,
    reason: "virtual display not present; privacy 'enhanced' degrades to 'normal'",
  });
  assert.equal(resolvePrivacyMode("enhanced", true).effective, "enhanced");
  assert.equal(resolvePrivacyMode("normal", false).fallback, false);
  assert.deepEqual(resolveGamepadFallback(false), { input: "keyboard-mouse", fallback: true });
  assert.deepEqual(resolveGamepadFallback(true), { input: "virtual-gamepad", fallback: false });
});

test("interpretProbeOutput: uinput absent vs present, empty output unknown", () => {
  const uinput = getDriverComponent("linux-uinput-gamepad")!;
  assert.equal(interpretProbeOutput(uinput, "uinput: present").present, true);
  assert.equal(interpretProbeOutput(uinput, "uinput: absent (ENOENT)").present, false);
  assert.equal(interpretProbeOutput(uinput, "").certainty, "unknown");
  const macDisplay = getDriverComponent("macos-virtual-display")!;
  assert.equal(interpretProbeOutput(macDisplay, "anything").present, false);
});

// --- CLI ------------------------------------------------------------------------------

test("CLI args: dry-run is the default, --apply opts in, --consent/--acknowledge-eol parsed", () => {
  const def = parseDriverManagerArgs(["install", "win-virtual-gamepad"]);
  assert.equal(def.action, "install");
  assert.equal(def.componentId, "win-virtual-gamepad");
  assert.equal(def.dryRun, true);
  assert.equal(def.consent, false);
  const applied = parseDriverManagerArgs(["install", "win-virtual-gamepad", "--apply", "--consent", "--acknowledge-eol", "--url", GOOD_URL, "--sha256", GOOD_SHA]);
  assert.equal(applied.dryRun, false);
  assert.equal(applied.consent, true);
  assert.equal(applied.acknowledgeEol, true);
  assert.equal(applied.url, GOOD_URL);
  assert.equal(applied.sha256, GOOD_SHA);
  assert.equal(parseDriverManagerArgs(["list"]).action, "list");
});

test("CLI run: list works; install without component exits 2; dry-run install exits 0 with no side effects", async () => {
  const { mgr, state } = manager();
  const list = await runDriverManagerCli(["list"], mgr);
  assert.equal(list.exitCode, 0);
  assert.ok(list.lines.some((l) => l.includes("win-virtual-gamepad")));
  const missing = await runDriverManagerCli(["install"], mgr);
  assert.equal(missing.exitCode, 2);
  const dry = await runDriverManagerCli(["install", "win-virtual-gamepad", "--dry-run"], mgr);
  assert.equal(dry.exitCode, 0);
  assert.deepEqual(state.calls, []);
});
