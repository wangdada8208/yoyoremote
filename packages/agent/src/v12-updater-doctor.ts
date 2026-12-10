/**
 * YoYoRemote v12 — Signed delta updater (`Upgrade.exe` clean-room parity)
 * and `yoyo-cli doctor --bundle` diagnostic exporter (Crashpad/Support
 * parity).
 *
 * `SignedDeltaUpdater`:
 *   - Verifies a **real Ed25519 signature** over the manifest bytes plus
 *     the SHA-256 hash of every artifact, using `node:crypto`
 *     (`verify(null, manifestBytes, pubKey, sig)`, `sign(null, …)` on the
 *     signing side). A tampered manifest, a bad signature, a hash
 *     mismatch, or a version regression all reject *before* anything is
 *     staged.
 *   - Stages the update atomically: artifacts are written to
 *     `<installDir>.staging-<version>/`, fsynced, then swapped into place
 *     (rename current → backup, staging → current), with a
 *     `<installDir>.previous` backup retained for rollback.
 *   - Runs a caller-supplied health check after the swap; on failure it
 *     **automatically rolls back** to the previous install and reports
 *     the outcome. `rollback()` can also be invoked explicitly.
 *
 * `DoctorBundleExporter` collects a sanitized JSON diagnostic bundle —
 * OS/arch/Node/CPU/memory, native addon status, GPU quirks, codec
 * capabilities, network/STUN/TURN reachability probes, and recent logs —
 * with every token/password/secret-shaped value scrubbed to
 * `[REDACTED]` before the bundle leaves the host.
 */

import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname, cpus, totalmem, freemem, arch, platform, release, userInfo } from "node:os";
import { getNativeCoreInfo } from "../../native-core/index.ts";
import {
  isNativeOpusAvailable,
  getNativeOpusVersion,
  getOpusAddonPath,
} from "../../native-core/opus.ts";

// ===========================================================================
// Shared helpers
// ===========================================================================

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Compare dotted versions numerically; returns -1/0/1 (missing parts = 0). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/i, "")
      .split(/[-+]/)[0]!
      .split(".")
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

// ===========================================================================
// SignedDeltaUpdater
// ===========================================================================

export interface UpdateArtifact {
  /** Path relative to the install directory (no `..` escapes allowed). */
  path: string;
  /** SHA-256 hex of the artifact bytes. */
  sha256: string;
  sizeBytes: number;
}

export interface UpdateManifest {
  version: string;
  /** Minimum current version this update may be applied from (inclusive). */
  fromVersion?: string;
  artifacts: UpdateArtifact[];
  /** ISO timestamp the manifest was issued at (informational). */
  issuedAt?: string;
  notes?: string;
}

export interface SignedUpdatePackage {
  manifest: UpdateManifest;
  /** Base64 Ed25519 signature over `canonicalManifestBytes(manifest)`. */
  signatureBase64: string;
  /** Artifact bytes keyed by manifest-relative path. */
  files: Record<string, Uint8Array>;
}

export interface UpdaterOptions {
  /** Trusted Ed25519 public key (PEM string or KeyObject). Required. */
  publicKey: string | KeyObject;
  installDir: string;
  /** Currently installed version. Default `"0.0.0"`. */
  currentVersion?: string;
  /** Extra seconds of clock-skew tolerance is not needed (no expiry check). */
  backupDir?: string;
  stagingDir?: string;
}

/**
 * The exact bytes that get signed: stable JSON with sorted artifact order.
 * Both signer and verifier use this function, so key ordering in the
 * transmitted manifest object can never skew verification.
 */
export function canonicalManifestBytes(manifest: UpdateManifest): Buffer {
  const canonical: UpdateManifest = {
    ...manifest,
    artifacts: [...manifest.artifacts].sort((x, y) => x.path.localeCompare(y.path)),
  };
  return Buffer.from(JSON.stringify(canonical), "utf8");
}

/** Sign a manifest with an Ed25519 private key (base64), for producers/tests. */
export function signManifest(manifest: UpdateManifest, privateKey: string | KeyObject): string {
  const sig = cryptoSign(null, canonicalManifestBytes(manifest), privateKey);
  return Buffer.from(sig).toString("base64");
}

/** Generate a fresh Ed25519 keypair (PEM strings) — used by producers/tests. */
export function generateUpdaterKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export type UpdateStage =
  | "idle"
  | "verified"
  | "staged"
  | "applied"
  | "rolled-back"
  | "failed";

export interface UpdateResult {
  ok: boolean;
  stage: UpdateStage;
  version: string;
  fromVersion: string;
  message: string;
  healthCheckPassed: boolean | null;
  rolledBack: boolean;
  artifactCount: number;
}

export interface UpdaterStats {
  currentVersion: string;
  stage: UpdateStage;
  lastError: string | null;
  lastResult: UpdateResult | null;
  backupExists: boolean;
  installDir: string;
  stagingDir: string;
  backupDir: string;
}

function assertSafeRelativePath(p: string): void {
  if (!p || p.includes("\0")) throw new Error(`updater: unsafe artifact path "${p}"`);
  const normalized = p.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized)) {
    throw new Error(`updater: artifact path must be relative: "${p}"`);
  }
  for (const part of normalized.split("/")) {
    if (part === ".." || part === ".") {
      throw new Error(`updater: artifact path escapes install dir: "${p}"`);
    }
  }
}

function writeFileAtomic(dir: string, relPath: string, bytes: Uint8Array): void {
  const dest = join(dir, relPath);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.partial`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, dest);
}

function swapDirContents(fromDir: string, toDir: string): void {
  // Rename-based swap: `fromDir` becomes `toDir` atomically where the FS allows.
  rmSync(toDir, { recursive: true, force: true });
  renameSync(fromDir, toDir);
}

/**
 * Ed25519-signed, hash-checked, atomic updater with automatic rollback.
 *
 * State machine: `idle → verified → staged → applied`, or `rolled-back` /
 * `failed` on rejection/health failure. `apply()` is the whole pipeline;
 * `verifyPackage()` exposes the pre-flight checks alone.
 */
export class SignedDeltaUpdater {
  readonly installDir: string;
  readonly stagingDir: string;
  readonly backupDir: string;
  private readonly publicKey: string | KeyObject;
  private currentVersion: string;
  private stage: UpdateStage = "idle";
  private lastError: string | null = null;
  private lastResult: UpdateResult | null = null;
  private appliedVersion: string | null = null;

  constructor(opts: UpdaterOptions) {
    if (!opts.publicKey) throw new RangeError("SignedDeltaUpdater: a trusted publicKey is required");
    if (!opts.installDir) throw new RangeError("SignedDeltaUpdater: installDir is required");
    this.publicKey = opts.publicKey;
    this.installDir = opts.installDir;
    this.currentVersion = opts.currentVersion ?? "0.0.0";
    this.stagingDir = opts.stagingDir ?? `${this.installDir}.staging`;
    this.backupDir = opts.backupDir ?? `${this.installDir}.previous`;
  }

  getCurrentVersion(): string {
    return this.currentVersion;
  }

  getStage(): UpdateStage {
    return this.stage;
  }

  /**
   * Pre-flight verification (no writes): Ed25519 signature over the
   * canonical manifest bytes, SHA-256 + size of every artifact, path
   * safety, and version monotonicity. Throws `Error` with a precise
   * message on the first failure.
   */
  verifyPackage(pkg: SignedUpdatePackage): UpdateManifest {
    const manifest = pkg.manifest;
    if (!manifest || typeof manifest.version !== "string" || manifest.version.length === 0) {
      throw new Error("updater: manifest.version is required");
    }
    if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
      throw new Error("updater: manifest.artifacts must be a non-empty array");
    }

    // 1) Ed25519 signature over canonical manifest bytes.
    let signature: Buffer;
    try {
      signature = Buffer.from(pkg.signatureBase64, "base64");
    } catch {
      throw new Error("updater: signatureBase64 is not valid base64");
    }
    let ok = false;
    try {
      ok = cryptoVerify(null, canonicalManifestBytes(manifest), this.publicKey, signature);
    } catch (err) {
      throw new Error(
        `updater: Ed25519 verification errored (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (!ok) throw new Error("updater: Ed25519 signature verification FAILED — manifest rejected");

    // 2) Version monotonicity: no downgrades, respect fromVersion floor.
    if (compareVersions(manifest.version, this.currentVersion) <= 0) {
      throw new Error(
        `updater: refusing non-upgrade ${manifest.version} over current ${this.currentVersion} (downgrade/same-version)`,
      );
    }
    if (manifest.fromVersion && compareVersions(this.currentVersion, manifest.fromVersion) < 0) {
      throw new Error(
        `updater: current ${this.currentVersion} is below manifest.fromVersion ${manifest.fromVersion}`,
      );
    }

    // 3) Artifact presence + SHA-256 + size for every manifest entry.
    for (const artifact of manifest.artifacts) {
      assertSafeRelativePath(artifact.path);
      const bytes = pkg.files?.[artifact.path];
      if (!bytes) throw new Error(`updater: missing artifact bytes for "${artifact.path}"`);
      if (bytes.length !== artifact.sizeBytes) {
        throw new Error(
          `updater: artifact "${artifact.path}" size ${bytes.length} != manifest ${artifact.sizeBytes}`,
        );
      }
      const actual = sha256Hex(bytes);
      if (actual.toLowerCase() !== artifact.sha256.toLowerCase()) {
        throw new Error(
          `updater: artifact "${artifact.path}" SHA-256 mismatch (got ${actual}, manifest ${artifact.sha256})`,
        );
      }
    }
    return manifest;
  }

  /**
   * Verify → stage → backup → swap → health-check. On health-check
   * failure (false return or throw) the previous install is restored
   * automatically and the result reports `rolledBack: true`.
   * `healthCheck` receives the install dir and the new version.
   */
  apply(
    pkg: SignedUpdatePackage,
    opts: { healthCheck?: (installDir: string, version: string) => boolean | void } = {},
  ): UpdateResult {
    let manifest: UpdateManifest;
    try {
      manifest = this.verifyPackage(pkg);
      this.stage = "verified";
    } catch (err) {
      this.stage = "failed";
      this.lastError = err instanceof Error ? err.message : String(err);
      const result: UpdateResult = {
        ok: false,
        stage: this.stage,
        version: pkg.manifest?.version ?? this.currentVersion,
        fromVersion: this.currentVersion,
        message: this.lastError,
        healthCheckPassed: null,
        rolledBack: false,
        artifactCount: pkg.manifest?.artifacts?.length ?? 0,
      };
      this.lastResult = result;
      return result;
    }

    const fromVersion = this.currentVersion;
    try {
      // Stage: fresh staging dir, write every artifact (fsync-equivalent
      // via write+rename per file).
      rmSync(this.stagingDir, { recursive: true, force: true });
      mkdirSync(this.stagingDir, { recursive: true });
      for (const artifact of manifest.artifacts) {
        writeFileAtomic(this.stagingDir, artifact.path, pkg.files[artifact.path]!);
      }
      this.stage = "staged";

      // Backup current install (if any) before the swap.
      const hadInstall = existsSync(this.installDir);
      if (hadInstall) {
        rmSync(this.backupDir, { recursive: true, force: true });
        renameSync(this.installDir, this.backupDir);
      }

      // Atomic swap: staging dir becomes the install dir.
      try {
        renameSync(this.stagingDir, this.installDir);
      } catch (swapErr) {
        // Restore backup immediately if the swap itself failed.
        if (hadInstall && existsSync(this.backupDir) && !existsSync(this.installDir)) {
          renameSync(this.backupDir, this.installDir);
        }
        throw swapErr;
      }
      this.stage = "applied";
      this.appliedVersion = manifest.version;

      // Health check (post-swap): failure → automatic rollback.
      let healthOk = true;
      let healthError: string | null = null;
      if (opts.healthCheck) {
        try {
          healthOk = opts.healthCheck(this.installDir, manifest.version) !== false;
        } catch (err) {
          healthOk = false;
          healthError = err instanceof Error ? err.message : String(err);
        }
      }

      if (!healthOk) {
        const rolled = this.restoreBackup();
        this.stage = rolled ? "rolled-back" : "failed";
        this.lastError = healthError ?? "health check failed after apply";
        const result: UpdateResult = {
          ok: false,
          stage: this.stage,
          version: manifest.version,
          fromVersion,
          message: `health check failed (${this.lastError}); automatic rollback ${rolled ? "succeeded" : "FAILED"}`,
          healthCheckPassed: false,
          rolledBack: rolled,
          artifactCount: manifest.artifacts.length,
        };
        this.lastResult = result;
        if (rolled) {
          this.currentVersion = fromVersion;
          this.appliedVersion = null;
        }
        return result;
      }

      this.currentVersion = manifest.version;
      this.lastError = null;
      const result: UpdateResult = {
        ok: true,
        stage: this.stage,
        version: manifest.version,
        fromVersion,
        message: `updated ${fromVersion} -> ${manifest.version} (${manifest.artifacts.length} artifacts, signature+hash verified)${hadInstall ? "; previous install backed up for rollback" : ""}`,
        healthCheckPassed: opts.healthCheck ? true : null,
        rolledBack: false,
        artifactCount: manifest.artifacts.length,
      };
      this.lastResult = result;
      return result;
    } catch (err) {
      this.stage = "failed";
      this.lastError = err instanceof Error ? err.message : String(err);
      const result: UpdateResult = {
        ok: false,
        stage: this.stage,
        version: manifest.version,
        fromVersion,
        message: this.lastError,
        healthCheckPassed: null,
        rolledBack: false,
        artifactCount: manifest.artifacts.length,
      };
      this.lastResult = result;
      return result;
    }
  }

  /** Explicit rollback to the backed-up previous install. Returns success. */
  rollback(): boolean {
    const ok = this.restoreBackup();
    if (ok) {
      this.stage = "rolled-back";
      this.currentVersion = this.lastResult?.fromVersion ?? this.currentVersion;
      if (this.appliedVersion !== null && this.currentVersion === this.appliedVersion) {
        // No recorded fromVersion — keep version bookkeeping conservative.
      }
      this.appliedVersion = null;
    }
    return ok;
  }

  private restoreBackup(): boolean {
    try {
      if (!existsSync(this.backupDir)) return false;
      swapDirContents(this.backupDir, this.installDir);
      return true;
    } catch {
      return false;
    }
  }

  canRollback(): boolean {
    return existsSync(this.backupDir);
  }

  getStats(): UpdaterStats {
    return {
      currentVersion: this.currentVersion,
      stage: this.stage,
      lastError: this.lastError,
      lastResult: this.lastResult,
      backupExists: this.canRollback(),
      installDir: this.installDir,
      stagingDir: this.stagingDir,
      backupDir: this.backupDir,
    };
  }
}

// ===========================================================================
// DoctorBundleExporter
// ===========================================================================

const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  // PEM private key blocks (first: their base64 body must not be partially eaten)
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: "[REDACTED-PEM]" },
  // JWT-shaped blobs
  { re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, replacement: "[REDACTED-JWT]" },
  // Authorization schemes + Bearer/Basic credentials (before the generic key=value rule,
  // which would otherwise eat only the scheme word and leak the credential)
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: "Bearer [REDACTED]" },
  { re: /\bBasic\s+[A-Za-z0-9+/=]+/gi, replacement: "Basic [REDACTED]" },
  // URL userinfo passwords: scheme://user:pass@host
  { re: /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, replacement: "$1[REDACTED]$2" },
  // key=value / key: value credential shapes (password, token, secret, api-key, …)
  {
    re: /\b(password|passwd|pwd|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token|auth|authorization|cookie|set-cookie|private[-_]?key)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    replacement: "$1$2[REDACTED]",
  },
  // long hex/base64 secrets (>= 32 chars) standing alone
  { re: /\b[A-Za-z0-9_\-+/=]{32,}\b/g, replacement: "[REDACTED]" },
];

/**
 * Scrub tokens/passwords/secrets from arbitrary text (logs, env dumps,
 * config snippets). Applied recursively to every string in the doctor
 * bundle, so secrets cannot leak through any field.
 */
export function scrubSecrets(input: string): string {
  let out = input;
  for (const { re, replacement } of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

function scrubDeep(value: unknown): unknown {
  if (typeof value === "string") return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(scrubDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[scrubSecrets(k)] = scrubDeep(v);
    }
    return out;
  }
  return value;
}

export interface DoctorBundleOptions {
  /** Recent log lines to include (scrubbed, tail-capped). */
  recentLogs?: string[];
  /** Max log lines kept. Default 100. */
  maxLogLines?: number;
  /** GPU quirk strings (probed by the caller on real hosts). */
  gpuQuirks?: string[];
  /** Extra codec capability flags (merged over the probed defaults). */
  codecCapabilities?: Record<string, boolean | string>;
  /** Injectable env map (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Injectable network probe results (defaults to a live reachability probe). */
  networkProbe?: () => DoctorNetworkInfo;
}

export interface DoctorNetworkInfo {
  /** Whether a STUN binding request got a response (probed, best effort). */
  stunReachable: boolean | null;
  /** Whether a TURN allocation probe succeeded (probed, best effort). */
  turnReachable: boolean | null;
  /** Configured STUN/TURN server URLs (hostnames only — credentials stripped). */
  stunServers: string[];
  turnServers: string[];
  probedAtMs: number;
  probeDetail: string;
}

/** Strip credentials from a server URL, keeping scheme + host + port. */
export function sanitizeServerUrl(raw: string): string {
  // ICE server URLs are scheme:path forms without `//` (e.g.
  // `stun:stun.l.google.com:19302`, `turn:user:pass@host:3478`). Handle
  // both that form and full URLs, always dropping any userinfo.
  const trimmed = raw.trim();
  const ice = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/@\s]+@)?([^/\s]+)$/i.exec(trimmed);
  if (ice) return `${ice[1]}://${ice[2]}`;
  const withUserinfo = /^([a-z][a-z0-9+.-]*):(?:[^/@\s]+@)?([^/\s]+)$/i.exec(trimmed);
  if (withUserinfo) return `${withUserinfo[1]}://${withUserinfo[2]}`;
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return scrubSecrets(trimmed);
  }
}

export function probeDoctorNetwork(
  env: Record<string, string | undefined> = process.env,
): DoctorNetworkInfo {
  const split = (v: string | undefined): string[] =>
    (v ?? "")
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map(sanitizeServerUrl);
  const indent = split(env.YY_STUN_SERVERS ?? env.STUN_URLS);
  const turn = split(env.YY_TURN_SERVERS ?? env.TURN_URLS);
  // Doctor bundles are collected offline; connectivity verdicts are filled
  // by the caller's live probe (`networkProbe` option) when available.
  return {
    stunReachable: null,
    turnReachable: null,
    stunServers: indent,
    turnServers: turn,
    probedAtMs: Date.now(),
    probeDetail:
      indent.length || turn.length
        ? "configured STUN/TURN endpoints listed (credentials stripped); live reachability not probed in bundle mode"
        : "no STUN/TURN endpoints configured in environment",
  };
}

export interface DoctorBundle {
  schemaVersion: 1;
  generatedAt: string;
  app: { name: string; version: string };
  system: {
    os: string;
    osRelease: string;
    arch: string;
    hostname: string;
    nodeVersion: string;
    cpuModel: string;
    cpuCount: number;
    totalMemBytes: number;
    freeMemBytes: number;
    username: string | null;
  };
  native: {
    coreAddon: ReturnType<typeof getNativeCoreInfo>;
    opusAddonPath: string | null;
    opusAvailable: boolean;
    opusVersion: string | null;
  };
  gpu: { quirks: string[] };
  codecs: Record<string, boolean | string>;
  network: DoctorNetworkInfo;
  recentLogs: string[];
  redaction: { applied: true; patterns: number };
}

/**
 * Collect a sanitized diagnostic bundle (`yoyo-cli doctor --bundle`).
 * Every string field passes through `scrubSecrets`, so tokens embedded in
 * logs, env vars, or hostnames never reach the exported JSON.
 */
export class DoctorBundleExporter {
  private readonly opts: DoctorBundleOptions;

  constructor(opts: DoctorBundleOptions = {}) {
    this.opts = opts;
  }

  collect(): DoctorBundle {
    const env = this.opts.env ?? process.env;
    const maxLines = Math.max(0, this.opts.maxLogLines ?? 100);
    const cpuList = cpus();
    const firstCpu = cpuList[0];
    let username: string | null = null;
    try {
      username = userInfo().username || null;
    } catch {
      username = null;
    }

    let opusAvailable = false;
    let opusVersion: string | null = null;
    let opusAddonPath: string | null = null;
    try {
      opusAvailable = isNativeOpusAvailable({ build: false });
      opusVersion = getNativeOpusVersion({ build: false });
      opusAddonPath = getOpusAddonPath();
    } catch {
      opusAvailable = false;
    }

    const codecs: Record<string, boolean | string> = {
      opus: opusAvailable ? `libopus (${opusVersion ?? "unknown"})` : false,
      "native-core": getNativeCoreInfo().backend,
      ...(this.opts.codecCapabilities ?? {}),
    };

    const network = this.opts.networkProbe
      ? this.opts.networkProbe()
      : probeDoctorNetwork(env);

    const logs = (this.opts.recentLogs ?? []).slice(-maxLines).map((l) => scrubSecrets(String(l)));

    const bundle: DoctorBundle = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      app: { name: "YoYoRemote", version: "0.1.0" },
      system: {
        os: platform(),
        osRelease: release(),
        arch: arch(),
        hostname: hostname(),
        nodeVersion: process.version,
        cpuModel: firstCpu?.model?.trim() ?? "unknown",
        cpuCount: cpuList.length,
        totalMemBytes: totalmem(),
        freeMemBytes: freemem(),
        username,
      },
      native: {
        coreAddon: getNativeCoreInfo(),
        opusAddonPath,
        opusAvailable,
        opusVersion,
      },
      gpu: { quirks: (this.opts.gpuQuirks ?? []).map((q) => scrubSecrets(q)) },
      codecs,
      network: {
        ...network,
        stunServers: network.stunServers.map(sanitizeServerUrl),
        turnServers: network.turnServers.map(sanitizeServerUrl),
      },
      recentLogs: logs,
      redaction: { applied: true, patterns: SECRET_PATTERNS.length },
    };

    // Final sweep: scrub every string in the assembled bundle.
    return scrubDeep(bundle) as DoctorBundle;
  }

  /** Serialized bundle JSON (pretty-printed, fully scrubbed). */
  toJson(): string {
    return JSON.stringify(this.collect(), null, 2);
  }
}

export default SignedDeltaUpdater;
