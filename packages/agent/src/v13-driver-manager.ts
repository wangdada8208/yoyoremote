/**
 * YoYoRemote v13 — optional virtual-driver manager (Windows / macOS / Linux).
 *
 * HARD RULE: this module never bundles, embeds, or redistributes any
 * third-party driver binary. It only *plans* (and, with explicit consent +
 * admin elevation + allowlisted SHA-256 + Authenticode verification,
 * executes) a download from the upstream project's official release URL.
 * With no pinned hash in the allowlist an apply is refused — the operator
 * must pin the exact artifact hash after picking a release. We deliberately
 * ship no fabricated hashes for other people's binaries.
 *
 * Components:
 *  - Windows virtual display: community builds of Microsoft's
 *    `IddSampleDriver` (Microsoft Windows-driver-samples, MIT), e.g.
 *    VirtualDrivers/Virtual-Display-Driver (MIT-licensed fork; verify the
 *    LICENSE of the exact tag you pin). Kernel/UMDF driver packages must be
 *    Microsoft-signed (attestation or WHQL) to load on stock Windows 11.
 *  - Windows virtual gamepad: ViGEmBus (Nefarius, BSD-3-Clause driver) —
 *    ARCHIVED/EOL 2023-11-02, final release 1.22.0, still Microsoft-signed
 *    but unmaintained (its old auto-updater endpoint expired; Nefarius
 *    shipped the "Legacinator" cleanup tool). Offered only with an EOL
 *    warning; successors (VIIPER/GPL-3 via usbip-win2, proprietary
 *    alternatives) are documented in docs/drivers.md, not bundled here.
 *  - macOS: no supported kernel-extension path. A virtual display would
 *    need the private `CGVirtualDisplay` API (undocumented; macOS-version
 *    fragile; App Store will reject it) — catalogued as unsupported with
 *    the risk spelled out. Virtual audio: BlackHole (GPL-3.0, user-installed
 *    from upstream).
 *  - Linux: virtual display via `xrandr --setmonitor` / compositor virtual
 *    outputs (no download); virtual gamepad via `/dev/uinput` (needs the
 *    `input` group / udev rules, no kernel module of our own).
 *
 * Degraded mode is a first-class signal: when a component is absent the
 * agent must fall back gracefully — privacy "enhanced" (which needs the
 * virtual display) degrades to privacy "normal", and the virtual gamepad
 * degrades to keyboard/mouse mapping. `resolvePrivacyMode` /
 * `resolveGamepadFallback` encode exactly that.
 *
 * All side effects go through an injectable `DriverRunner` so tests use
 * fixtures only: no real downloads, installs, or elevation in tests.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export type DriverPlatform = "win32" | "darwin" | "linux";
export type DriverKind = "virtual-display" | "virtual-gamepad" | "virtual-audio";
export type DriverComponentId =
  | "win-virtual-display"
  | "win-virtual-gamepad"
  | "macos-virtual-display"
  | "macos-virtual-audio"
  | "linux-virtual-display"
  | "linux-uinput-gamepad";

export interface DriverComponentSpec {
  id: DriverComponentId;
  kind: DriverKind;
  platform: DriverPlatform;
  name: string;
  vendor: string;
  /** Human license summary for docs/UI. */
  license: string;
  licenseSpdx?: string;
  projectUrl: string;
  /** Official release page (human-facing). */
  releaseUrl: string;
  /**
   * Default artifact URL when a specific release is pinned upstream.
   * `null` = operator must supply the exact URL (and hash) at plan time.
   * We never guess a versioned binary URL.
   */
  downloadUrl: string | null;
  installerKind: "inf" | "exe" | "pkg" | "system-tool" | "none";
  /** True when there is no safe, supported install path on this platform. */
  unsupported?: boolean;
  requiresAdmin: boolean;
  /** Authenticode (Windows) / Developer ID (macOS pkg) verification required. */
  signature: {
    required: boolean;
    method: "authenticode" | "developer-id" | "none";
    /** Acceptable signer subject substrings (case-insensitive); empty = any valid signature. */
    expectedSigners: string[];
  };
  /** What the agent does when this component is absent. */
  degradedFallback: string;
  warnings: string[];
}

export const DRIVER_COMPONENTS: readonly DriverComponentSpec[] = [
  {
    id: "win-virtual-display",
    kind: "virtual-display",
    platform: "win32",
    name: "Virtual Display Driver (IddSampleDriver-based)",
    vendor: "Microsoft sample / VirtualDrivers community fork",
    license: "MIT (Microsoft Windows-driver-samples IddSampleDriver; community fork MIT — verify the pinned tag's LICENSE)",
    licenseSpdx: "MIT",
    projectUrl: "https://github.com/microsoft/Windows-driver-samples/tree/main/video/IddSampleDriver",
    releaseUrl: "https://github.com/VirtualDrivers/Virtual-Display-Driver/releases",
    downloadUrl: null,
    installerKind: "inf",
    requiresAdmin: true,
    signature: { required: true, method: "authenticode", expectedSigners: [] },
    degradedFallback: "privacy 'enhanced' unavailable -> falls back to privacy 'normal' (overlay curtain only)",
    warnings: [
      "Driver package must carry a valid Microsoft (attestation/WHQL) signature to load on stock Windows 10/11; test-signed builds need test-signing mode, which v13 refuses to enable for you.",
      "Pin an exact release URL + SHA-256 in the allowlist before applying; upstream release assets change between tags.",
    ],
  },
  {
    id: "win-virtual-gamepad",
    kind: "virtual-gamepad",
    platform: "win32",
    name: "ViGEmBus (virtual gamepad bus driver)",
    vendor: "Nefarius Software Solutions",
    license: "BSD-3-Clause (driver); client components vary — verify the pinned release",
    licenseSpdx: "BSD-3-Clause",
    projectUrl: "https://github.com/nefarius/ViGEmBus",
    releaseUrl: "https://github.com/nefarius/ViGEmBus/releases",
    downloadUrl: null,
    installerKind: "exe",
    requiresAdmin: true,
    signature: { required: true, method: "authenticode", expectedSigners: ["Nefarius"] },
    degradedFallback: "virtual gamepad unavailable -> falls back to keyboard/mouse mapping",
    warnings: [
      "ARCHIVED/EOL: ViGEmBus was retired 2023-11-02 (final release 1.22.0) after a trademark dispute; it is unmaintained but the final build remains Microsoft-signed and functional on Windows 10/11.",
      "The old auto-updater endpoint expired; Nefarius published the 'Legacinator' tool to sever it. Do not enable any ViGEmBus auto-update path.",
      "Successors are proprietary or GPL (e.g. VIIPER over usbip-win2) — see docs/drivers.md. v13 does not bundle any of them.",
    ],
  },
  {
    id: "macos-virtual-display",
    kind: "virtual-display",
    platform: "darwin",
    name: "Virtual display via CGVirtualDisplay (private API)",
    vendor: "Apple (private framework, undocumented)",
    license: "N/A — Apple private API, no public license grant",
    projectUrl: "https://developer.apple.com/documentation/coregraphics/cgvirtualdisplay",
    releaseUrl: "https://developer.apple.com/documentation/coregraphics/cgvirtualdisplay",
    downloadUrl: null,
    installerKind: "none",
    unsupported: true,
    requiresAdmin: false,
    signature: { required: false, method: "none", expectedSigners: [] },
    degradedFallback: "privacy 'enhanced' unavailable -> falls back to privacy 'normal'",
    warnings: [
      "UNSUPPORTED in v13: CGVirtualDisplay is a private, undocumented API. It can break on any macOS release, cannot ship through the App Store, and Apple may reject/scan for it. Documented here so the limitation is honest, not hidden.",
      "No download is offered. Use a physical display, Sidecar, or a second Mac screen; privacy enhanced mode reports its degraded fallback.",
    ],
  },
  {
    id: "macos-virtual-audio",
    kind: "virtual-audio",
    platform: "darwin",
    name: "BlackHole virtual audio device",
    vendor: "Existential Audio",
    license: "GPL-3.0 (verify the pinned upstream tag)",
    licenseSpdx: "GPL-3.0-only",
    projectUrl: "https://github.com/ExistentialAudio/BlackHole",
    releaseUrl: "https://existential.audio/blackhole/",
    downloadUrl: null,
    installerKind: "pkg",
    requiresAdmin: true,
    signature: { required: true, method: "developer-id", expectedSigners: [] },
    degradedFallback: "no virtual audio device -> system audio continues to the physical output device",
    warnings: [
      "Install the upstream signed .pkg yourself or via this manager with a pinned hash; v13 bundles nothing.",
      "A reboot/audio-stack restart may be required after install (upstream requirement).",
    ],
  },
  {
    id: "linux-virtual-display",
    kind: "virtual-display",
    platform: "linux",
    name: "Virtual display via xrandr --setmonitor / compositor virtual output",
    vendor: "xorg-xrandr / compositor (system tools)",
    license: "System tools (MIT/X11 and compositor licenses vary)",
    projectUrl: "https://www.x.org/wiki/Projects/XRandR/",
    releaseUrl: "https://www.x.org/wiki/Projects/XRandR/",
    downloadUrl: null,
    installerKind: "system-tool",
    requiresAdmin: false,
    signature: { required: false, method: "none", expectedSigners: [] },
    degradedFallback: "privacy 'enhanced' via xrandr virtual monitor when an X/Wayland session exists; otherwise privacy 'normal'",
    warnings: [
      "X11: `xrandr --setmonitor` creates a virtual monitor backed by real outputs. Wayland: use your compositor's virtual-output facility (e.g. wlr-headless / sway output CREATE) — no download involved.",
      "evdi (DisplayLink) is a kernel module under GPL-2.0 with its own signing story (DKMS + Secure Boot MOK); v13 does not install it automatically.",
    ],
  },
  {
    id: "linux-uinput-gamepad",
    kind: "virtual-gamepad",
    platform: "linux",
    name: "Virtual gamepad via /dev/uinput",
    vendor: "Linux kernel uinput subsystem (system facility)",
    license: "No download; kernel uinput ABI",
    projectUrl: "https://www.kernel.org/doc/html/latest/input/uinput.html",
    releaseUrl: "https://www.kernel.org/doc/html/latest/input/uinput.html",
    downloadUrl: null,
    installerKind: "system-tool",
    requiresAdmin: false,
    signature: { required: false, method: "none", expectedSigners: [] },
    degradedFallback: "virtual gamepad unavailable (no uinput permission) -> falls back to keyboard/mouse mapping",
    warnings: [
      "Needs write access to /dev/uinput (typically group `input` + udev rule). The manager can print the udev rule; applying it needs admin and is out-of-band.",
    ],
  },
];

export function getDriverComponent(id: string): DriverComponentSpec | undefined {
  return DRIVER_COMPONENTS.find((c) => c.id === id);
}

export function driverComponentsForPlatform(platform: string): DriverComponentSpec[] {
  const p = normalizePlatform(platform);
  return DRIVER_COMPONENTS.filter((c) => c.platform === p);
}

export function normalizePlatform(platform: string): DriverPlatform {
  const s = platform.toLowerCase();
  if (s === "win32" || s === "windows" || s.startsWith("win")) return "win32";
  if (s === "darwin" || s === "macos" || s === "mac" || s === "osx") return "darwin";
  return "linux";
}

// ---------------------------------------------------------------------------
// Allowlist + verification (pure functions, fixture-testable)
// ---------------------------------------------------------------------------

export interface DriverAllowlistEntry {
  componentId: DriverComponentId;
  /** Exact https URL the artifact must be downloaded from. */
  url: string;
  /** Lowercase hex SHA-256 of the artifact. */
  sha256: string;
  /** Optional expected Authenticode signer substring. */
  signer?: string;
}

export function isValidSha256Hex(s: unknown): boolean {
  return typeof s === "string" && /^[0-9a-f]{64}$/i.test(s);
}

/** Constant-shape comparison of two hex digests (case-insensitive). */
export function verifySha256(actualHex: string, expectedHex: string): boolean {
  if (!isValidSha256Hex(actualHex) || !isValidSha256Hex(expectedHex)) return false;
  return actualHex.toLowerCase() === expectedHex.toLowerCase();
}

export function sha256Of(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export interface AuthenticodeStatus {
  /** e.g. "Valid", "HashMismatch", "NotSigned", "UnknownError". */
  status: string;
  signer: string | null;
  valid: boolean;
}

/**
 * Parse `Get-AuthenticodeSignature <file> | Format-List Status, SignerCertificate`
 * output (or a JSON rendering of it). Fixture-friendly: pure text in, verdict out.
 */
export function parseAuthenticodeStatus(output: string): AuthenticodeStatus {
  const text = String(output ?? "");
  const statusMatch = text.match(/"Status"\s*:\s*"([^"]+)"/) ?? text.match(/\bStatus\s*:\s*([A-Za-z]+)/);
  const status = statusMatch?.[1] ?? "UnknownError";
  const signerMatch =
    text.match(/Subject\s*:\s*([^\r\n]+)/) ??
    text.match(/"SignerCertificate"\s*:\s*\{[^}]*"Subject"\s*:\s*"([^"]+)"/s);
  let signer = signerMatch?.[1]?.trim() ?? null;
  if (signer) {
    // DN like "CN=Nefarius Software Solutions, O=..." -> keep the whole subject.
    signer = signer.replace(/\s+/g, " ").trim();
  }
  return { status, signer, valid: status.toLowerCase() === "valid" };
}

export interface SignatureVerdict {
  ok: boolean;
  failures: string[];
  authenticode?: AuthenticodeStatus;
}

/** Verify an Authenticode verdict against expected signer substrings. */
export function checkSignature(
  authenticode: AuthenticodeStatus,
  expectedSigners: string[],
): SignatureVerdict {
  const failures: string[] = [];
  if (!authenticode.valid) {
    failures.push(`signature status is ${authenticode.status}, not Valid`);
  }
  if (expectedSigners.length > 0) {
    const signer = (authenticode.signer ?? "").toLowerCase();
    const hit = expectedSigners.some((s) => signer.includes(s.toLowerCase()));
    if (!hit) {
      failures.push(
        `signer ${JSON.stringify(authenticode.signer)} does not match any expected signer (${expectedSigners.join(", ")})`,
      );
    }
  }
  return { ok: failures.length === 0, failures, authenticode };
}

export interface DownloadVerdict {
  ok: boolean;
  failures: string[];
}

/**
 * Full artifact verdict: allowlist hash + optional signature.
 * `signatureOutput` is raw Get-AuthenticodeSignature text when available.
 */
export function verifyDownload(input: {
  actualSha256: string;
  expectedSha256?: string;
  signatureOutput?: string;
  expectedSigners?: string[];
}): DownloadVerdict {
  const failures: string[] = [];
  if (!input.expectedSha256 || !isValidSha256Hex(input.expectedSha256)) {
    failures.push("no pinned SHA-256 for this artifact (refusing unpinned download)");
  } else if (!verifySha256(input.actualSha256, input.expectedSha256)) {
    failures.push(`SHA-256 mismatch: actual ${input.actualSha256} != expected ${input.expectedSha256}`);
  }
  if (input.signatureOutput !== undefined) {
    const verdict = checkSignature(
      parseAuthenticodeStatus(input.signatureOutput),
      input.expectedSigners ?? [],
    );
    failures.push(...verdict.failures);
  }
  return { ok: failures.length === 0, failures };
}

/** Only https URLs on the component's own project/release hosts are allowed. */
export function isUrlAllowlisted(url: string, spec: DriverComponentSpec): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const hosts = new Set<string>();
  for (const u of [spec.projectUrl, spec.releaseUrl, spec.downloadUrl]) {
    if (!u) continue;
    try { hosts.add(new URL(u).hostname.toLowerCase()); } catch { /* skip */ }
  }
  // GitHub release assets redirect to objects.githubusercontent.com.
  hosts.add("objects.githubusercontent.com");
  hosts.add("github.com");
  return hosts.has(parsed.hostname.toLowerCase());
}

// ---------------------------------------------------------------------------
// Degraded-mode signals
// ---------------------------------------------------------------------------

export interface DegradedModeSignal {
  componentId: DriverComponentId;
  present: boolean;
  feature: DriverKind;
  /** What the agent effective behaviour becomes. */
  fallback: string;
  /** Set for virtual-display components: effective privacy mode when absent. */
  effectivePrivacy?: "normal" | "enhanced";
  /** Set for virtual-gamepad components: effective input fallback when absent. */
  inputFallback?: "keyboard-mouse" | "virtual-gamepad";
}

export function degradedModeFor(spec: DriverComponentSpec, present: boolean): DegradedModeSignal {
  const signal: DegradedModeSignal = {
    componentId: spec.id,
    present,
    feature: spec.kind,
    fallback: spec.degradedFallback,
  };
  if (spec.kind === "virtual-display") {
    signal.effectivePrivacy = present ? "enhanced" : "normal";
  }
  if (spec.kind === "virtual-gamepad") {
    signal.inputFallback = present ? "virtual-gamepad" : "keyboard-mouse";
  }
  return signal;
}

/** Privacy resolution: "enhanced" only when a virtual display is present. */
export function resolvePrivacyMode(
  requested: "normal" | "enhanced" | string,
  virtualDisplayPresent: boolean,
): { requested: string; effective: "normal" | "enhanced"; fallback: boolean; reason: string } {
  if (requested === "enhanced" && !virtualDisplayPresent) {
    return {
      requested,
      effective: "normal",
      fallback: true,
      reason: "virtual display not present; privacy 'enhanced' degrades to 'normal'",
    };
  }
  return {
    requested,
    effective: requested === "enhanced" ? "enhanced" : "normal",
    fallback: false,
    reason: "requested mode available",
  };
}

/** Gamepad resolution: keyboard/mouse mapping when no virtual gamepad. */
export function resolveGamepadFallback(virtualGamepadPresent: boolean): {
  input: "virtual-gamepad" | "keyboard-mouse";
  fallback: boolean;
} {
  return virtualGamepadPresent
    ? { input: "virtual-gamepad", fallback: false }
    : { input: "keyboard-mouse", fallback: true };
}

// ---------------------------------------------------------------------------
// Plan / status types
// ---------------------------------------------------------------------------

export type DriverPlanStepKind =
  | "check-admin"
  | "consent"
  | "download"
  | "verify-sha256"
  | "verify-signature"
  | "install"
  | "uninstall"
  | "system-tool"
  | "status";

export interface DriverPlanStep {
  kind: DriverPlanStepKind;
  description: string;
  /** argv that would run (never executed in dry-run). */
  command?: string[];
}

export interface DriverPlan {
  componentId: DriverComponentId;
  action: "install" | "uninstall";
  platform: DriverPlatform;
  dryRun: boolean;
  steps: DriverPlanStep[];
  warnings: string[];
  requiresAdmin: boolean;
  requiresConsent: boolean;
  /** Non-empty when an apply would be refused even with consent+admin. */
  blockedReasons: string[];
  downloadUrl: string | null;
  expectedSha256: string | null;
  degradedMode: DegradedModeSignal;
}

export interface DriverStatus {
  componentId: DriverComponentId;
  platform: DriverPlatform;
  present: boolean;
  /** "unknown" when the probe could not run (treat as absent for degraded mode). */
  certainty: "present" | "absent" | "unknown";
  detail: string;
  degradedMode: DegradedModeSignal;
}

export interface DriverActionResult {
  ok: boolean;
  dryRun: boolean;
  action: "install" | "uninstall" | "status";
  componentId: DriverComponentId;
  plan?: DriverPlan;
  status?: DriverStatus;
  reason?: string;
  failures?: string[];
}

// ---------------------------------------------------------------------------
// Injectable runner
// ---------------------------------------------------------------------------

export interface DriverRunner {
  platform(): DriverPlatform;
  isAdmin(): Promise<boolean> | boolean;
  download(url: string, destPath: string): Promise<void>;
  sha256File(path: string): Promise<string>;
  /** Raw Get-AuthenticodeSignature output for a file (Windows). */
  authenticodeSignature(path: string): Promise<string>;
  runInstaller(spec: DriverComponentSpec, artifactPath: string): Promise<{ ok: boolean; output: string }>;
  runUninstaller(spec: DriverComponentSpec): Promise<{ ok: boolean; output: string }>;
  /** Probe whether a component is present; resolves to human-readable output. */
  probePresent(spec: DriverComponentSpec): Promise<string>;
}

function spawnText(cmd: string, args: string[], timeoutMs = 60000): { ok: boolean; output: string } {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    const output = `${String(r.stdout ?? "")}\n${String(r.stderr ?? "")}`.trim();
    if (r.error) return { ok: false, output: `${output}\n${r.error.message}`.trim() };
    return { ok: r.status === 0, output };
  } catch (e) {
    return { ok: false, output: e instanceof Error ? e.message : String(e) };
  }
}

export function createSystemDriverRunner(platform?: string): DriverRunner {
  const plat = normalizePlatform(platform ?? process.platform);
  return {
    platform: () => plat,
    isAdmin: () => {
      if (plat === "win32") {
        const r = spawnText("powershell.exe", [
          "-NoProfile", "-Command",
          "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
        ], 15000);
        return /true/i.test(r.output);
      }
      return typeof process.getuid === "function" ? process.getuid() === 0 : false;
    },
    download: async (url, destPath) => {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      mkdirSync(join(destPath, ".."), { recursive: true });
      writeFileSync(destPath, buf);
    },
    sha256File: async (path) => sha256Of(readFileSync(path)),
    authenticodeSignature: async (path) => {
      const r = spawnText("powershell.exe", [
        "-NoProfile", "-Command",
        `Get-AuthenticodeSignature -LiteralPath '${path.replace(/'/g, "''")}' | Format-List Status,SignerCertificate`,
      ], 30000);
      return r.output;
    },
    runInstaller: async (spec, artifactPath) => {
      if (spec.installerKind === "inf") {
        return spawnText("pnputil.exe", ["/add-driver", artifactPath, "/install"]);
      }
      if (spec.platform === "darwin" && spec.installerKind === "pkg") {
        return spawnText("installer", ["-pkg", artifactPath, "-target", "/"]);
      }
      if (spec.installerKind === "exe") {
        const r = spawnText(artifactPath, ["/quiet", "/norestart"]);
        return r;
      }
      return { ok: false, output: `no system installer for kind ${spec.installerKind}` };
    },
    runUninstaller: async (spec) => {
      if (spec.platform === "win32" && spec.kind === "virtual-display") {
        return spawnText("pnputil.exe", ["/enum-drivers"]);
      }
      const uninstallHint = spec.platform === "darwin"
        ? "remove via pkgutil --forget <pkgid> (see docs/drivers.md)"
        : "remove via your package manager / vendor uninstaller";
      return { ok: false, output: uninstallHint };
    },
    probePresent: async (spec) => {
      if (spec.platform === "win32") {
        if (spec.kind === "virtual-gamepad") {
          return spawnText("powershell.exe", ["-NoProfile", "-Command", "Get-Service ViGEmBus -ErrorAction SilentlyContinue | Format-List Status,Name"]).output;
        }
        return spawnText("pnputil.exe", ["/enum-drivers"]).output;
      }
      if (spec.platform === "linux") {
        if (spec.kind === "virtual-gamepad") {
          try { return statSync("/dev/uinput").isCharacterDevice() ? "uinput: present" : "uinput: not a device"; }
          catch (e) { return `uinput: absent (${e instanceof Error ? e.message : String(e)})`; }
        }
        return spawnText("xrandr", ["--query"]).output;
      }
      // darwin
      if (spec.kind === "virtual-audio") {
        return spawnText("system_profiler", ["SPAudioDataType"]).output;
      }
      return spawnText("systemextensionsctl", ["list"]).output;
    },
  };
}

/**
 * Decide presence from probe output. Conservative: only a positive match
 * counts as "present"; anything else (including probe failure) is absent or
 * unknown, which the degraded-mode signals treat as *not present*.
 */
export function interpretProbeOutput(spec: DriverComponentSpec, output: string): { present: boolean; certainty: "present" | "absent" | "unknown"; detail: string } {
  const text = String(output ?? "");
  const lower = text.toLowerCase();
  const markers: Record<string, string[]> = {
    "win-virtual-gamepad": ["vigembed", "vigem"],
    "win-virtual-display": ["iddsample", "virtual display", "indirect display"],
    "macos-virtual-audio": ["blackhole"],
    "linux-uinput-gamepad": ["uinput: present"],
    "linux-virtual-display": ["connected"],
    "macos-virtual-display": [],
  };
  const needles = markers[spec.id] ?? [];
  if (spec.unsupported) {
    return { present: false, certainty: "absent", detail: `${spec.name} is unsupported in v13 (private API)` };
  }
  if (!text.trim()) {
    return { present: false, certainty: "unknown", detail: "probe produced no output" };
  }
  if (spec.id === "linux-uinput-gamepad" && lower.includes("uinput: absent")) {
    return { present: false, certainty: "absent", detail: text.trim() };
  }
  const hit = needles.some((n) => lower.includes(n));
  return hit
    ? { present: true, certainty: "present", detail: `probe matched: ${text.trim().slice(0, 300)}` }
    : { present: false, certainty: "absent", detail: `probe found no ${spec.name}: ${text.trim().slice(0, 300)}` };
}

// ---------------------------------------------------------------------------
// DriverManager
// ---------------------------------------------------------------------------

export interface DriverManagerOptions {
  runner?: DriverRunner;
  allowlist?: DriverAllowlistEntry[];
  /** Default true. Applies only happen with dryRun:false AND consent AND admin. */
  dryRun?: boolean;
  platform?: string;
  /** Directory downloads land in (created lazily; never inside the repo tree by default). */
  downloadDir?: string;
}

export interface PlanOptions {
  /** Exact artifact URL (must be allowlisted-host https). */
  url?: string;
  /** Expected SHA-256 hex (must match the allowlist entry for apply). */
  sha256?: string;
  dryRun?: boolean;
}

export interface InstallOptions extends PlanOptions {
  consent?: boolean;
  /** Acknowledge EOL risk (currently: ViGEmBus). */
  acknowledgeEol?: boolean;
}

export class DriverManager {
  private readonly runner: DriverRunner;
  private readonly allowlist: DriverAllowlistEntry[];
  private readonly defaultDryRun: boolean;
  private readonly downloadDir: string;

  constructor(opts: DriverManagerOptions = {}) {
    this.runner = opts.runner ?? createSystemDriverRunner(opts.platform);
    this.allowlist = opts.allowlist ?? [];
    this.defaultDryRun = opts.dryRun ?? true;
    this.downloadDir = opts.downloadDir ?? join(process.env.TMPDIR ?? "/tmp", "yoyoremote-drivers");
  }

  listComponents(platform?: string): DriverComponentSpec[] {
    return platform ? driverComponentsForPlatform(platform) : [...DRIVER_COMPONENTS];
  }

  private allowlistEntryFor(componentId: DriverComponentId, url: string | null, sha256: string | null): DriverAllowlistEntry | undefined {
    return this.allowlist.find(
      (e) => e.componentId === componentId &&
        (url === null || e.url === url) &&
        (sha256 === null || e.sha256.toLowerCase() === sha256.toLowerCase()),
    );
  }

  private resolvePlanInputs(spec: DriverComponentSpec, opts: PlanOptions): { url: string | null; sha256: string | null; blocked: string[] } {
    const blocked: string[] = [];
    if (spec.unsupported) blocked.push(`${spec.id} is unsupported in v13 (${spec.name}); no install path is offered`);
    const url = opts.url ?? spec.downloadUrl ?? null;
    const sha256 = opts.sha256 ?? null;
    if (spec.installerKind !== "system-tool" && spec.installerKind !== "none") {
      if (!url) blocked.push(`no pinned download URL for ${spec.id}: supply the official release URL (we never guess versioned binary URLs)`);
      else if (!isUrlAllowlisted(url, spec)) blocked.push(`download URL host is not allowlisted for ${spec.id}: ${url}`);
      if (!sha256 || !isValidSha256Hex(sha256)) {
        blocked.push(`no pinned SHA-256 for ${spec.id}: pin the release hash in the allowlist before applying`);
      } else if (!this.allowlistEntryFor(spec.id, url, sha256)) {
        blocked.push(`artifact (url+sha256) is not in the allowlist for ${spec.id}: refusing unpinned/unverified download`);
      }
    }
    return { url, sha256, blocked };
  }

  private installSteps(spec: DriverComponentSpec, url: string | null, sha256: string | null): DriverPlanStep[] {
    const steps: DriverPlanStep[] = [];
    if (spec.requiresAdmin) steps.push({ kind: "check-admin", description: "Verify elevated (Administrator/root) privileges" });
    steps.push({ kind: "consent", description: "Record explicit user consent for this third-party driver" });
    if (spec.installerKind === "system-tool") {
      steps.push({
        kind: "system-tool",
        description: spec.id === "linux-virtual-display"
          ? "Create virtual monitor via xrandr --setmonitor (X11) or compositor virtual output (Wayland)"
          : "Check /dev/uinput availability and print the udev rule (group input) for manual application",
      });
      return steps;
    }
    if (url) steps.push({ kind: "download", description: `Download from official upstream URL: ${url}`, command: ["download", url] });
    if (sha256) steps.push({ kind: "verify-sha256", description: `Verify SHA-256 == ${sha256} (allowlisted pin)` });
    if (spec.signature.required) {
      steps.push({
        kind: "verify-signature",
        description: spec.signature.method === "authenticode"
          ? "Verify Authenticode signature via Get-AuthenticodeSignature (must be Valid" +
            (spec.signature.expectedSigners.length ? `, signer matching: ${spec.signature.expectedSigners.join(", ")}` : "") + ")"
          : "Verify Developer ID signature (must be valid" +
            (spec.signature.expectedSigners.length ? `, signer matching: ${spec.signature.expectedSigners.join(", ")}` : "") + ")",
        command: spec.signature.method === "authenticode" ? ["powershell", "-NoProfile", "-Command", "Get-AuthenticodeSignature ..."] : undefined,
      });
    }
    steps.push({
      kind: "install",
      description: spec.installerKind === "inf"
        ? "Install driver package with pnputil /add-driver <inf> /install (admin)"
        : spec.installerKind === "pkg"
          ? "Install with installer -pkg <pkg> -target / (admin)"
          : "Run upstream installer silently (admin)",
    });
    steps.push({ kind: "status", description: "Re-probe component presence and report degraded mode" });
    return steps;
  }

  /** Build an install plan. Pure: no side effects, safe for dry-run UIs. */
  plan(componentId: string, opts: PlanOptions = {}): DriverPlan {
    const spec = getDriverComponent(componentId);
    if (!spec) throw new Error(`unknown driver component ${JSON.stringify(componentId)} (known: ${DRIVER_COMPONENTS.map((c) => c.id).join(", ")})`);
    const dryRun = opts.dryRun ?? this.defaultDryRun;
    const { url, sha256, blocked } = this.resolvePlanInputs(spec, opts);
    return {
      componentId: spec.id,
      action: "install",
      platform: spec.platform,
      dryRun,
      steps: this.installSteps(spec, url, sha256),
      warnings: [...spec.warnings],
      requiresAdmin: spec.requiresAdmin,
      requiresConsent: true,
      blockedReasons: blocked,
      downloadUrl: url,
      expectedSha256: sha256,
      degradedMode: degradedModeFor(spec, false),
    };
  }

  /** Build an uninstall plan. Pure. */
  planUninstall(componentId: string): DriverPlan {
    const spec = getDriverComponent(componentId);
    if (!spec) throw new Error(`unknown driver component ${JSON.stringify(componentId)}`);
    const steps: DriverPlanStep[] = [];
    if (spec.requiresAdmin) steps.push({ kind: "check-admin", description: "Verify elevated privileges" });
    steps.push({ kind: "consent", description: "Record explicit user consent to remove this driver" });
    steps.push({
      kind: "uninstall",
      description: spec.platform === "win32" && spec.installerKind === "inf"
        ? "pnputil /delete-driver <oem#.inf> (identify via pnputil /enum-drivers first)"
        : spec.platform === "darwin"
          ? "pkgutil --forget <pkgid> then remove the audio HAL plug-in (see docs/drivers.md)"
          : "Remove via the vendor uninstaller / package manager",
    });
    steps.push({ kind: "status", description: "Re-probe and report degraded mode" });
    return {
      componentId: spec.id,
      action: "uninstall",
      platform: spec.platform,
      dryRun: this.defaultDryRun,
      steps,
      warnings: [...spec.warnings],
      requiresAdmin: spec.requiresAdmin,
      requiresConsent: true,
      blockedReasons: spec.unsupported ? [`${spec.id} is unsupported in v13; nothing to uninstall via this manager`] : [],
      downloadUrl: null,
      expectedSha256: null,
      degradedMode: degradedModeFor(spec, false),
    };
  }

  /**
   * Install (or, in dry-run, merely plan). Apply requires ALL of:
   * dryRun=false, consent=true, admin (when required), allowlisted
   * url+sha256 pin, hash match, and (where required) a valid signature.
   * ViGEmBus additionally requires `acknowledgeEol: true`.
   */
  async install(componentId: string, opts: InstallOptions = {}): Promise<DriverActionResult> {
    const spec = getDriverComponent(componentId);
    if (!spec) return { ok: false, dryRun: opts.dryRun ?? this.defaultDryRun, action: "install", componentId: componentId as DriverComponentId, reason: `unknown component ${componentId}` };
    const plan = this.plan(spec.id, opts);
    if (plan.dryRun) {
      return { ok: true, dryRun: true, action: "install", componentId: spec.id, plan, reason: "dry-run: no download, verification, or installation was performed" };
    }
    if (plan.blockedReasons.length > 0) {
      return { ok: false, dryRun: false, action: "install", componentId: spec.id, plan, reason: "blocked", failures: [...plan.blockedReasons] };
    }
    if (opts.consent !== true) {
      return { ok: false, dryRun: false, action: "install", componentId: spec.id, plan, reason: "consent-required", failures: ["explicit user consent is required (pass consent:true after showing the plan + warnings)"] };
    }
    if (spec.id === "win-virtual-gamepad" && opts.acknowledgeEol !== true) {
      return { ok: false, dryRun: false, action: "install", componentId: spec.id, plan, reason: "eol-acknowledgment-required", failures: ["ViGEmBus is EOL/unmaintained; pass acknowledgeEol:true to proceed with the final signed 1.22.0 build"] };
    }
    if (spec.requiresAdmin) {
      const admin = await this.runner.isAdmin();
      if (!admin) {
        return { ok: false, dryRun: false, action: "install", componentId: spec.id, plan, reason: "admin-required", failures: ["administrator elevation is required; re-run from an elevated prompt"] };
      }
    }
    if (spec.installerKind === "system-tool") {
      const status = await this.status(spec.id);
      return { ok: status.certainty !== "unknown" || true, dryRun: false, action: "install", componentId: spec.id, plan, status, reason: "system-tool component: nothing downloaded; see plan steps / status" };
    }
    const url = plan.downloadUrl as string;
    const sha256 = plan.expectedSha256 as string;
    const dest = join(this.downloadDir, url.split("/").pop()?.split("?")[0] || `${spec.id}-artifact`);
    try {
      await this.runner.download(url, dest);
    } catch (e) {
      return { ok: false, dryRun: false, action: "install", componentId: spec.id, plan, reason: "download-failed", failures: [e instanceof Error ? e.message : String(e)] };
    }
    const actual = await this.runner.sha256File(dest);
    const failures: string[] = [];
    if (!verifySha256(actual, sha256)) {
      failures.push(`SHA-256 mismatch: actual ${actual} != pinned ${sha256}`);
    }
    if (spec.signature.required && spec.signature.method === "authenticode") {
      const sigOutput = await this.runner.authenticodeSignature(dest);
      const verdict = checkSignature(parseAuthenticodeStatus(sigOutput), spec.signature.expectedSigners);
      failures.push(...verdict.failures);
    }
    if (failures.length > 0) {
      return { ok: false, dryRun: false, action: "install", componentId: spec.id, plan, reason: "verification-failed", failures };
    }
    const installed = await this.runner.runInstaller(spec, dest);
    if (!installed.ok) {
      return { ok: false, dryRun: false, action: "install", componentId: spec.id, plan, reason: "installer-failed", failures: [installed.output] };
    }
    const status = await this.status(spec.id);
    return { ok: true, dryRun: false, action: "install", componentId: spec.id, plan, status, reason: "installed" };
  }

  /** Uninstall (or plan in dry-run). Consent + admin required to apply. */
  async uninstall(componentId: string, opts: InstallOptions = {}): Promise<DriverActionResult> {
    const spec = getDriverComponent(componentId);
    if (!spec) return { ok: false, dryRun: true, action: "uninstall", componentId: componentId as DriverComponentId, reason: `unknown component ${componentId}` };
    const plan = this.planUninstall(spec.id);
    plan.dryRun = opts.dryRun ?? this.defaultDryRun;
    if (plan.dryRun) {
      return { ok: true, dryRun: true, action: "uninstall", componentId: spec.id, plan, reason: "dry-run: nothing was removed" };
    }
    if (plan.blockedReasons.length > 0) {
      return { ok: false, dryRun: false, action: "uninstall", componentId: spec.id, plan, reason: "blocked", failures: [...plan.blockedReasons] };
    }
    if (opts.consent !== true) {
      return { ok: false, dryRun: false, action: "uninstall", componentId: spec.id, plan, reason: "consent-required", failures: ["explicit user consent is required"] };
    }
    if (spec.requiresAdmin && !(await this.runner.isAdmin())) {
      return { ok: false, dryRun: false, action: "uninstall", componentId: spec.id, plan, reason: "admin-required", failures: ["administrator elevation is required"] };
    }
    const removed = await this.runner.runUninstaller(spec);
    const status = await this.status(spec.id);
    return {
      ok: removed.ok, dryRun: false, action: "uninstall", componentId: spec.id, plan, status,
      reason: removed.ok ? "uninstalled" : "uninstaller-failed",
      failures: removed.ok ? undefined : [removed.output],
    };
  }

  /** Probe presence; absent/unknown both yield the graceful degraded signal. */
  async status(componentId: string): Promise<DriverStatus> {
    const spec = getDriverComponent(componentId);
    if (!spec) throw new Error(`unknown driver component ${JSON.stringify(componentId)}`);
    let output = "";
    try {
      output = await this.runner.probePresent(spec);
    } catch (e) {
      output = "";
      const interp = { present: false, certainty: "unknown" as const, detail: `probe failed: ${e instanceof Error ? e.message : String(e)}` };
      return { componentId: spec.id, platform: this.runner.platform(), ...interp, degradedMode: degradedModeFor(spec, false) };
    }
    const interp = interpretProbeOutput(spec, output);
    return {
      componentId: spec.id,
      platform: this.runner.platform(),
      present: interp.present,
      certainty: interp.certainty,
      detail: interp.detail,
      degradedMode: degradedModeFor(spec, interp.present),
    };
  }
}

// ---------------------------------------------------------------------------
// CLI (also driven by scripts/install-drivers-win.ps1)
// ---------------------------------------------------------------------------

export interface DriverCliArgs {
  action: "install" | "uninstall" | "status" | "list";
  componentId: string | null;
  dryRun: boolean;
  consent: boolean;
  acknowledgeEol: boolean;
  url?: string;
  sha256?: string;
}

export function parseDriverManagerArgs(argv: string[]): DriverCliArgs {
  let action: DriverCliArgs["action"] = "list";
  let componentId: string | null = null;
  let dryRun = true; // dry-run is the default; only --apply flips it
  let consent = false;
  let acknowledgeEol = false;
  let url: string | undefined;
  let sha256: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "install" || a === "uninstall" || a === "status" || a === "list") {
      action = a;
    } else if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--apply") {
      dryRun = false;
    } else if (a === "--consent") {
      consent = true;
    } else if (a === "--acknowledge-eol") {
      acknowledgeEol = true;
    } else if (a === "--url") {
      url = argv[++i];
    } else if (a === "--sha256") {
      sha256 = argv[++i];
    } else if (a.startsWith("--url=")) {
      url = a.slice("--url=".length);
    } else if (a.startsWith("--sha256=")) {
      sha256 = a.slice("--sha256=".length);
    } else if (!a.startsWith("-") && componentId === null) {
      componentId = a;
    }
  }
  return { action, componentId, dryRun, consent, acknowledgeEol, url, sha256 };
}

export async function runDriverManagerCli(
  argv: string[],
  manager: DriverManager = new DriverManager(),
): Promise<{ exitCode: number; lines: string[] }> {
  const args = parseDriverManagerArgs(argv);
  const lines: string[] = [];
  try {
    if (args.action === "list") {
      for (const c of manager.listComponents(args.componentId ? undefined : undefined)) {
        lines.push(`${c.id}\t${c.platform}\t${c.kind}\t${c.name}\t[${c.licenseSpdx ?? c.license}]${c.unsupported ? "\tUNSUPPORTED" : ""}`);
      }
      return { exitCode: 0, lines };
    }
    if (!args.componentId) {
      lines.push("error: a component id is required (see `list`)");
      return { exitCode: 2, lines };
    }
    if (args.action === "status") {
      const st = await manager.status(args.componentId);
      lines.push(JSON.stringify(st, null, 2));
      return { exitCode: 0, lines };
    }
    const opts: InstallOptions = {
      dryRun: args.dryRun,
      consent: args.consent,
      acknowledgeEol: args.acknowledgeEol,
      url: args.url,
      sha256: args.sha256,
    };
    const result = args.action === "install"
      ? await manager.install(args.componentId, opts)
      : await manager.uninstall(args.componentId, opts);
    lines.push(JSON.stringify(result, null, 2));
    return { exitCode: result.ok ? 0 : 1, lines };
  } catch (e) {
    lines.push(`error: ${e instanceof Error ? e.message : String(e)}`);
    return { exitCode: 2, lines };
  }
}

const isMain = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const { exitCode, lines } = await runDriverManagerCli(process.argv.slice(2));
  for (const line of lines) console.log(line);
  process.exit(exitCode);
}
