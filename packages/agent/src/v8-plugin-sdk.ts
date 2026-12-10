/**
 * YoYoRemote Agent v8 — Extensible Agent/Controller Plugin SDK.
 *
 * Hardened design (fixing every flaw observed in UU's `uuycbridge.js` /
 * WebView plugin surface, see `.re/evidence/v8/10-webview-plugin-updater.md`):
 *
 *  - Declarative, signed `PluginManifest`s: schema validation + SHA-256
 *    content digest (timing-safe compare) + optional Ed25519 / HMAC-SHA256
 *    signature over a canonical manifest encoding. Verification FAILS
 *    CLOSED: a signature with no configured key/secret, or `requireSignature`
 *    with no signature, is a hard error — never a silent pass.
 *  - Permission sandboxing: every lifecycle hook and every privileged
 *    context call is gated by a declarative permission
 *    (`session:read`, `input:observe`, `file:hook`, `command:register`,
 *    `ui:panel`). Denials are recorded per-plugin, never thrown into the host.
 *  - Fault isolation: a crashing or rejecting plugin hook can never crash
 *    the host. Errors are counted per plugin; at `maxHookErrors` the plugin
 *    is quarantined (auto-disabled) while the host and all other plugins
 *    keep running. Host callbacks (`onError`/`onLog`) are isolated too.
 *  - Runtime lifecycle: register (verified, fail-closed), enable, disable,
 *    and unload at runtime, with command registration/dispatch and panel
 *    tracking back through the plugin context.
 */

import crypto from "node:crypto";
import type { KeyObject } from "node:crypto";

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

export const PLUGIN_PERMISSIONS = [
  "session:read",
  "input:observe",
  "file:hook",
  "command:register",
  "ui:panel",
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

/** Alias kept for discoverability. */
export const ALL_PLUGIN_PERMISSIONS = PLUGIN_PERMISSIONS;

const PERMISSION_SET: ReadonlySet<string> = new Set<string>(PLUGIN_PERMISSIONS);

export function isKnownPermission(value: unknown): value is PluginPermission {
  return typeof value === "string" && PERMISSION_SET.has(value);
}

// ---------------------------------------------------------------------------
// Manifest & plugin types
// ---------------------------------------------------------------------------

export type PluginSignatureAlgorithm = "ed25519" | "hmac-sha256";

export interface PluginManifest {
  id: string;
  version: string;
  permissions: string[];
  sha256: string;
  name?: string;
  description?: string;
  author?: string;
  /** Entry point identifier; must not contain `..` path segments. */
  entry?: string;
  minAgentVersion?: string;
  capabilities?: string[];
  signature?: string;
  signatureAlgorithm?: PluginSignatureAlgorithm;
  /** Forward-compatible extras are allowed and covered by the signature. */
  [key: string]: unknown;
}

export interface PluginSessionInfo {
  sessionId?: string;
  [key: string]: unknown;
}

export interface FileTransferInfo {
  transferId?: string;
  path?: string;
  direction?: string;
  [key: string]: unknown;
}

export interface PluginHealthInfo {
  status?: string;
  [key: string]: unknown;
}

export interface PluginCommand {
  name: string;
  params?: unknown;
  [key: string]: unknown;
}

export type PluginCommandHandler = (
  params: any,
  command: PluginCommand,
  ctx: PluginContext,
) => unknown;

export interface PluginContext {
  readonly pluginId: string;
  readonly manifest: PluginManifest;
  readonly permissions: readonly string[];
  hasPermission(permission: string): boolean;
  /** Throws {@link PluginPermissionError} when the permission is missing. */
  requirePermission(permission: string): void;
  log(level: string, ...args: unknown[]): void;
  log(message: unknown, ...args: unknown[]): void;
  /** Requires `command:register`. Returns an unregister function. */
  registerCommand(name: string, handler: PluginCommandHandler): () => void;
  unregisterCommand(name: string): boolean;
  /** Requires `session:read`; returns a defensive clone of the session. */
  readSession<T>(session: T): T;
  /** Requires `input:observe`. */
  observeInput<T>(event: T): T;
  /** Requires `file:hook`. */
  hookFileTransfer<T>(transfer: T): T;
  /** Requires `ui:panel`; records the panel against the plugin. */
  showPanel<T>(panel: T): T;
}

export interface YoYoPluginModule {
  activate?(ctx: PluginContext): void | Promise<void>;
  deactivate?(ctx: PluginContext): void | Promise<void>;
  onUnload?(ctx: PluginContext): void | Promise<void>;
  dispose?(ctx: PluginContext): void | Promise<void>;
  onConnect?(ctx: PluginContext, session: PluginSessionInfo): unknown;
  onDisconnect?(ctx: PluginContext, session: PluginSessionInfo): unknown;
  onCommand?(ctx: PluginContext, command: PluginCommand): unknown;
  onFileTransfer?(ctx: PluginContext, transfer: FileTransferInfo): unknown;
  onHealth?(ctx: PluginContext, health: PluginHealthInfo): unknown;
}

export type YoYoPluginFactory = (
  ctx: PluginContext,
) => YoYoPluginModule | void | Promise<YoYoPluginModule | void>;

export type YoYoPluginInput = YoYoPluginModule | YoYoPluginFactory;

export type PluginState = "registered" | "enabled" | "disabled" | "failed";

export interface PluginLogEntry {
  level: string;
  args: unknown[];
  at: number;
}

export interface PluginRecord {
  id: string;
  manifest: PluginManifest;
  state: PluginState;
  enabled: boolean;
  errorCount: number;
  deniedCount: number;
  lastError: string | null;
  quarantined: boolean;
  commands: string[];
  panels: unknown[];
  logs: PluginLogEntry[];
  registeredAt: number;
}

export interface PluginHookErrorInfo {
  pluginId: string;
  hook: string;
  error: unknown;
  message: string;
  errorCount: number;
}

export interface HookDispatchResult {
  pluginId: string;
  hook: string;
  status: "ok" | "error" | "denied";
  value?: unknown;
  error?: string;
}

export interface HookDispatchReport {
  hook: string;
  results: HookDispatchResult[];
}

export interface CommandDispatchReport {
  ok: boolean;
  pluginId?: string;
  method: string;
  value?: unknown;
  error?: string;
  results: HookDispatchResult[];
}

export interface LifecycleResult {
  ok: boolean;
  pluginId?: string;
  errors: string[];
  warnings: string[];
  record?: PluginRecord;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class PluginPermissionError extends Error {
  readonly code = "ERR_PLUGIN_PERMISSION";
  readonly pluginId: string;
  readonly permission: string;
  constructor(pluginId: string, permission: string) {
    super(
      `plugin "${pluginId}" lacks required permission "${permission}"`,
    );
    this.name = "PluginPermissionError";
    this.pluginId = pluginId;
    this.permission = permission;
  }
}

/** Alias. */
export { PluginPermissionError as PermissionDeniedError };

export class PluginNotFoundError extends Error {
  readonly code = "ERR_PLUGIN_NOT_FOUND";
  readonly pluginId: string;
  constructor(pluginId: string) {
    super(`plugin "${pluginId}" is not registered`);
    this.name = "PluginNotFoundError";
    this.pluginId = pluginId;
  }
}

// ---------------------------------------------------------------------------
// Hashing / canonical encoding / signing helpers
// ---------------------------------------------------------------------------

type ByteContent = string | Uint8Array;

export function sha256Hex(content: ByteContent): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/** Deterministic JSON encoding: sorted object keys, `undefined` dropped. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

function manifestWithoutSignature(manifest: PluginManifest): Record<string, unknown> {
  const { signature: _sig, signatureAlgorithm: _alg, ...rest } = manifest;
  return rest;
}

/** Canonical bytes that signatures are computed over (signature fields excluded). */
export function canonicalManifestString(manifest: PluginManifest): string {
  return stableStringify(manifestWithoutSignature(manifest));
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function decodeSignature(signature: string): Buffer {
  const trimmed = signature.trim();
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    return Buffer.from(trimmed, "hex");
  }
  return Buffer.from(trimmed, "base64");
}

function loadPublicKey(input: string | Buffer | KeyObject): KeyObject {
  if (typeof input === "object" && !Buffer.isBuffer(input)) {
    return input as KeyObject;
  }
  if (Buffer.isBuffer(input)) {
    try {
      return crypto.createPublicKey({ key: input, format: "der", type: "spki" });
    } catch {
      return crypto.createPublicKey(input.toString("utf8"));
    }
  }
  try {
    return crypto.createPublicKey(input);
  } catch {
    return crypto.createPublicKey({
      key: Buffer.from(input, "base64"),
      format: "der",
      type: "spki",
    });
  }
}

function loadPrivateKey(input: string | Buffer | KeyObject): KeyObject {
  if (typeof input === "object" && !Buffer.isBuffer(input)) {
    return input as KeyObject;
  }
  if (Buffer.isBuffer(input)) {
    try {
      return crypto.createPrivateKey({ key: input, format: "der", type: "pkcs8" });
    } catch {
      return crypto.createPrivateKey(input.toString("utf8"));
    }
  }
  try {
    return crypto.createPrivateKey(input);
  } catch {
    return crypto.createPrivateKey({
      key: Buffer.from(input, "base64"),
      format: "der",
      type: "pkcs8",
    });
  }
}

/** Sign a manifest (signature fields excluded) with Ed25519. Returns base64. */
export function signManifestEd25519(
  manifest: PluginManifest,
  privateKey: string | Buffer | KeyObject,
): string {
  const key = loadPrivateKey(privateKey);
  const sig = crypto.sign(
    null,
    Buffer.from(canonicalManifestString(manifest), "utf8"),
    key,
  );
  return sig.toString("base64");
}

/** Sign a manifest (signature fields excluded) with HMAC-SHA256. Returns hex. */
export function signManifestHmac(
  manifest: PluginManifest,
  secret: string | Buffer,
): string {
  return crypto
    .createHmac("sha256", secret)
    .update(canonicalManifestString(manifest), "utf8")
    .digest("hex");
}

// ---------------------------------------------------------------------------
// PluginManifestVerifier
// ---------------------------------------------------------------------------

export interface ManifestVerificationResult {
  ok: boolean;
  /** Alias of `ok`. */
  valid: boolean;
  errors: string[];
  warnings: string[];
  /** Computed SHA-256 of the supplied content, when content was supplied. */
  digest?: string;
  pluginId?: string;
}

export interface PluginManifestVerifierOptions {
  publicKey?: string | Buffer | KeyObject;
  hmacSecret?: string | Buffer;
  requireSignature?: boolean;
  requireContentDigest?: boolean;
}

const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION_RE =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;

export class PluginManifestVerifier {
  readonly requireSignature: boolean;
  readonly requireContentDigest: boolean;
  private readonly publicKeyInput?: string | Buffer | KeyObject;
  private readonly hmacSecret?: string | Buffer;

  constructor(opts: PluginManifestVerifierOptions = {}) {
    this.publicKeyInput = opts.publicKey;
    this.hmacSecret = opts.hmacSecret;
    this.requireSignature = opts.requireSignature ?? false;
    this.requireContentDigest = opts.requireContentDigest ?? false;
  }

  /** Schema-only validation (no digest, no signature). */
  verifySchema(manifest: unknown): ManifestVerificationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      return {
        ok: false,
        valid: false,
        errors: ["ERR_MANIFEST_SCHEMA: manifest must be an object"],
        warnings,
      };
    }
    const m = manifest as PluginManifest;

    if (typeof m.id !== "string" || !PLUGIN_ID_RE.test(m.id)) {
      errors.push(
        `ERR_MANIFEST_ID: id must match ${PLUGIN_ID_RE} (got ${JSON.stringify(m.id)})`,
      );
    }
    if (typeof m.version !== "string" || !VERSION_RE.test(m.version)) {
      errors.push(
        `ERR_MANIFEST_VERSION: version must be semver x.y.z (got ${JSON.stringify(m.version)})`,
      );
    }
    if (!Array.isArray(m.permissions)) {
      errors.push("ERR_MANIFEST_PERMISSIONS: permissions must be an array");
    } else {
      for (const p of m.permissions) {
        if (!isKnownPermission(p)) {
          errors.push(
            `ERR_MANIFEST_PERMISSION: unknown permission ${JSON.stringify(p)} (allowed: ${PLUGIN_PERMISSIONS.join(", ")})`,
          );
        }
      }
    }
    if (typeof m.sha256 !== "string" || !SHA256_RE.test(m.sha256)) {
      errors.push(
        "ERR_MANIFEST_SHA256: sha256 must be a 64-character hex digest",
      );
    }
    for (const field of ["name", "description", "author", "entry"] as const) {
      const v = m[field];
      if (v !== undefined && typeof v !== "string") {
        errors.push(`ERR_MANIFEST_SCHEMA: ${field} must be a string`);
      }
    }
    if (typeof m.entry === "string") {
      const segments = m.entry.split(/[\\/]+/);
      if (segments.includes("..")) {
        errors.push(
          "ERR_MANIFEST_ENTRY: entry must not contain '..' path segments",
        );
      }
    }
    if (
      m.signatureAlgorithm !== undefined &&
      m.signatureAlgorithm !== "ed25519" &&
      m.signatureAlgorithm !== "hmac-sha256"
    ) {
      errors.push(
        `ERR_MANIFEST_SIGNATURE_ALGORITHM: unsupported signatureAlgorithm ${JSON.stringify(m.signatureAlgorithm)}`,
      );
    }
    if (
      m.signature !== undefined &&
      (typeof m.signature !== "string" || m.signature.trim() === "")
    ) {
      errors.push("ERR_MANIFEST_SIGNATURE: signature must be a non-empty string");
    }

    return {
      ok: errors.length === 0,
      valid: errors.length === 0,
      errors,
      warnings,
      pluginId: typeof m.id === "string" ? m.id : undefined,
    };
  }

  /** Timing-safe SHA-256 digest check of `content` against the manifest. */
  verifyDigest(manifest: PluginManifest, content: ByteContent): boolean {
    if (typeof manifest.sha256 !== "string") return false;
    return timingSafeHexEqual(sha256Hex(content), manifest.sha256.toLowerCase());
  }

  /**
   * Full verification: schema + (when content supplied) SHA-256 digest +
   * signature. Fails closed: a signature that cannot be checked (no key or
   * secret configured) is an error, and `requireSignature` without a
   * signature is an error.
   */
  verify(
    manifest: unknown,
    content?: ByteContent,
  ): ManifestVerificationResult {
    const schema = this.verifySchema(manifest);
    const errors = [...schema.errors];
    const warnings = [...schema.warnings];
    let digest: string | undefined;

    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      return { ...schema, digest };
    }
    const m = manifest as PluginManifest;

    // SHA-256 content digest.
    if (content !== undefined) {
      digest = sha256Hex(content);
      if (
        typeof m.sha256 === "string" &&
        SHA256_RE.test(m.sha256) &&
        !this.verifyDigest(m, content)
      ) {
        errors.push(
          `ERR_MANIFEST_DIGEST_MISMATCH: content sha256 ${digest} does not match manifest sha256 ${m.sha256.toLowerCase()}`,
        );
      }
    } else if (this.requireContentDigest) {
      errors.push(
        "ERR_MANIFEST_DIGEST_MISSING: content is required but was not supplied",
      );
    } else {
      warnings.push("sha256 digest not checked: no content supplied");
    }

    // Signature (Ed25519 or HMAC-SHA256 over the canonical manifest).
    const hasSignature =
      typeof m.signature === "string" && m.signature.trim() !== "";
    if (hasSignature) {
      const alg =
        m.signatureAlgorithm ??
        (this.publicKeyInput !== undefined
          ? "ed25519"
          : this.hmacSecret !== undefined
            ? "hmac-sha256"
            : undefined);
      if (alg === "ed25519") {
        if (this.publicKeyInput === undefined) {
          errors.push(
            "ERR_MANIFEST_SIGNATURE_UNVERIFIABLE: Ed25519 signature present but no trusted public key configured (failing closed)",
          );
        } else if (!this.verifyEd25519(m)) {
          errors.push(
            "ERR_MANIFEST_SIGNATURE_INVALID: Ed25519 signature verification failed",
          );
        }
      } else if (alg === "hmac-sha256") {
        if (this.hmacSecret === undefined) {
          errors.push(
            "ERR_MANIFEST_SIGNATURE_UNVERIFIABLE: HMAC signature present but no shared secret configured (failing closed)",
          );
        } else if (!this.verifyHmac(m)) {
          errors.push(
            "ERR_MANIFEST_SIGNATURE_INVALID: HMAC-SHA256 signature verification failed",
          );
        }
      } else {
        errors.push(
          "ERR_MANIFEST_SIGNATURE_UNVERIFIABLE: signature present but no verification key/secret configured (failing closed)",
        );
      }
    } else if (this.requireSignature) {
      errors.push(
        "ERR_MANIFEST_SIGNATURE_MISSING: a signature is required but none is present",
      );
    }

    return {
      ok: errors.length === 0,
      valid: errors.length === 0,
      errors,
      warnings,
      digest,
      pluginId: schema.pluginId,
    };
  }

  private verifyEd25519(manifest: PluginManifest): boolean {
    try {
      const key = loadPublicKey(this.publicKeyInput as string | Buffer | KeyObject);
      const sig = decodeSignature(manifest.signature as string);
      if (sig.length !== 64) return false;
      return crypto.verify(
        null,
        Buffer.from(canonicalManifestString(manifest), "utf8"),
        key,
        sig,
      );
    } catch {
      return false;
    }
  }

  private verifyHmac(manifest: PluginManifest): boolean {
    try {
      const expected = crypto
        .createHmac("sha256", this.hmacSecret as string | Buffer)
        .update(canonicalManifestString(manifest), "utf8")
        .digest();
      const actual = decodeSignature(manifest.signature as string);
      return (
        actual.length === expected.length &&
        crypto.timingSafeEqual(actual, expected)
      );
    } catch {
      return false;
    }
  }
}

/** Convenience one-shot verification. */
export function verifyPluginManifest(
  manifest: unknown,
  content?: ByteContent,
  opts: PluginManifestVerifierOptions = {},
): ManifestVerificationResult {
  return new PluginManifestVerifier(opts).verify(manifest, content);
}

// ---------------------------------------------------------------------------
// PluginHost
// ---------------------------------------------------------------------------

export interface PluginHostOptions extends PluginManifestVerifierOptions {
  verifier?: PluginManifestVerifier;
  /** Total hook errors tolerated before a plugin is quarantined. Default 5. */
  maxHookErrors?: number;
  onError?: (info: PluginHookErrorInfo) => void;
  onLog?: (info: {
    pluginId: string;
    level: string;
    args: unknown[];
  }) => void;
}

export interface RegisterPluginOptions {
  /** Plugin payload whose SHA-256 must match `manifest.sha256`. */
  content?: ByteContent;
  /** Enabled immediately after a successful load. Default true. */
  enabled?: boolean;
  /** Replace an already-registered plugin with the same id. Default false. */
  replace?: boolean;
}

interface InternalPluginRecord {
  id: string;
  manifest: PluginManifest;
  pluginInput: YoYoPluginInput;
  module: YoYoPluginModule | null;
  ctx: PluginContext;
  state: PluginState;
  enabled: boolean;
  commands: Map<string, PluginCommandHandler>;
  errorCount: number;
  deniedCount: number;
  lastError: string | null;
  quarantined: boolean;
  panels: unknown[];
  logs: PluginLogEntry[];
  registeredAt: number;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cloneJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value)) as T;
    } catch {
      return value;
    }
  }
}

function normalizeManifest(manifest: PluginManifest): PluginManifest {
  const copy = cloneJson(manifest) as PluginManifest;
  copy.permissions = [...new Set(copy.permissions ?? [])];
  return copy;
}

/** Permission required before each lifecycle hook is dispatched. */
const HOOK_PERMISSIONS: Record<string, string | null> = {
  onConnect: "session:read",
  onDisconnect: "session:read",
  onCommand: "command:register",
  onFileTransfer: "file:hook",
  onHealth: "session:read",
};

export class PluginHost {
  readonly verifier: PluginManifestVerifier;
  readonly maxHookErrors: number;
  private readonly onErrorHook?: PluginHostOptions["onError"];
  private readonly onLogHook?: PluginHostOptions["onLog"];
  private readonly records = new Map<string, InternalPluginRecord>();

  constructor(opts: PluginHostOptions = {}) {
    this.verifier =
      opts.verifier ??
      new PluginManifestVerifier({
        publicKey: opts.publicKey,
        hmacSecret: opts.hmacSecret,
        requireSignature: opts.requireSignature,
        requireContentDigest: opts.requireContentDigest,
      });
    this.maxHookErrors =
      opts.maxHookErrors !== undefined && opts.maxHookErrors > 0
        ? Math.floor(opts.maxHookErrors)
        : 5;
    this.onErrorHook = opts.onError;
    this.onLogHook = opts.onLog;
  }

  // -- verification ---------------------------------------------------------

  verifyManifest(
    manifest: unknown,
    content?: ByteContent,
  ): ManifestVerificationResult {
    return this.verifier.verify(manifest, content);
  }

  // -- registration ---------------------------------------------------------

  /**
   * Verify and register a plugin. Registration FAILS CLOSED: any schema,
   * digest, or signature problem means the plugin is not registered.
   * A plugin whose factory/`activate` throws is recorded as `failed`
   * (disabled) — the host itself never throws for plugin faults.
   */
  async registerPlugin(
    manifest: PluginManifest,
    plugin: YoYoPluginInput,
    opts: RegisterPluginOptions = {},
  ): Promise<LifecycleResult> {
    const pluginId =
      manifest && typeof manifest.id === "string" ? manifest.id : undefined;
    const verification = this.verifier.verify(manifest, opts.content);
    if (!verification.ok) {
      return {
        ok: false,
        pluginId,
        errors: verification.errors,
        warnings: verification.warnings,
      };
    }
    const normalized = normalizeManifest(manifest);

    if (this.records.has(normalized.id)) {
      if (!opts.replace) {
        return {
          ok: false,
          pluginId: normalized.id,
          errors: [
            `ERR_PLUGIN_DUPLICATE: plugin "${normalized.id}" is already registered (pass { replace: true } to replace it)`,
          ],
          warnings: verification.warnings,
        };
      }
      await this.unloadPlugin(normalized.id);
    }

    const record = {
      id: normalized.id,
      manifest: normalized,
      pluginInput: plugin,
      module: null,
      ctx: undefined as unknown as PluginContext,
      state: "registered" as PluginState,
      enabled: false,
      commands: new Map<string, PluginCommandHandler>(),
      errorCount: 0,
      deniedCount: 0,
      lastError: null,
      quarantined: false,
      panels: [] as unknown[],
      logs: [] as PluginLogEntry[],
      registeredAt: Date.now(),
    } as InternalPluginRecord;
    record.ctx = this.createContext(record);
    this.records.set(record.id, record);

    const wantsEnabled = opts.enabled ?? true;
    if (wantsEnabled) {
      const enabled = await this.enablePlugin(record.id);
      if (!enabled.ok) {
        return {
          ok: false,
          pluginId: record.id,
          errors: enabled.errors,
          warnings: verification.warnings,
          record: this.snapshot(record),
        };
      }
    }
    return {
      ok: true,
      pluginId: record.id,
      errors: [],
      warnings: verification.warnings,
      record: this.snapshot(record),
    };
  }

  /** Alias of {@link registerPlugin}. */
  register(
    manifest: PluginManifest,
    plugin: YoYoPluginInput,
    opts?: RegisterPluginOptions,
  ): Promise<LifecycleResult> {
    return this.registerPlugin(manifest, plugin, opts);
  }

  /** Alias of {@link registerPlugin}. */
  loadPlugin(
    manifest: PluginManifest,
    plugin: YoYoPluginInput,
    opts?: RegisterPluginOptions,
  ): Promise<LifecycleResult> {
    return this.registerPlugin(manifest, plugin, opts);
  }

  // -- lifecycle --------------------------------------------------------------

  async enablePlugin(id: string): Promise<LifecycleResult> {
    const record = this.records.get(id);
    if (!record) {
      return {
        ok: false,
        pluginId: id,
        errors: [`ERR_PLUGIN_NOT_FOUND: plugin "${id}" is not registered`],
        warnings: [],
      };
    }
    record.errorCount = 0;
    record.quarantined = false;
    try {
      const mod = await this.resolveModule(record);
      if (typeof mod.activate === "function") {
        await mod.activate(record.ctx);
      }
    } catch (err) {
      record.state = "failed";
      record.enabled = false;
      this.recordHookError(record, "activate", err);
      return {
        ok: false,
        pluginId: id,
        errors: [`ERR_PLUGIN_ACTIVATE: ${errorMessage(err)}`],
        warnings: [],
        record: this.snapshot(record),
      };
    }
    record.enabled = true;
    record.state = "enabled";
    return {
      ok: true,
      pluginId: id,
      errors: [],
      warnings: [],
      record: this.snapshot(record),
    };
  }

  async disablePlugin(id: string): Promise<LifecycleResult> {
    const record = this.records.get(id);
    if (!record) {
      return {
        ok: false,
        pluginId: id,
        errors: [`ERR_PLUGIN_NOT_FOUND: plugin "${id}" is not registered`],
        warnings: [],
      };
    }
    await this.callTeardown(record, "deactivate");
    record.enabled = false;
    if (record.state !== "failed") record.state = "disabled";
    return {
      ok: true,
      pluginId: id,
      errors: [],
      warnings: [],
      record: this.snapshot(record),
    };
  }

  async unloadPlugin(id: string): Promise<LifecycleResult> {
    const record = this.records.get(id);
    if (!record) {
      return {
        ok: false,
        pluginId: id,
        errors: [`ERR_PLUGIN_NOT_FOUND: plugin "${id}" is not registered`],
        warnings: [],
      };
    }
    await this.callTeardown(record, "deactivate");
    await this.callTeardown(record, "onUnload");
    await this.callTeardown(record, "dispose");
    record.commands.clear();
    record.enabled = false;
    this.records.delete(id);
    return { ok: true, pluginId: id, errors: [], warnings: [] };
  }

  /** Alias of {@link enablePlugin}. */
  enable(id: string): Promise<LifecycleResult> {
    return this.enablePlugin(id);
  }

  /** Alias of {@link disablePlugin}. */
  disable(id: string): Promise<LifecycleResult> {
    return this.disablePlugin(id);
  }

  /** Alias of {@link unloadPlugin}. */
  unload(id: string): Promise<LifecycleResult> {
    return this.unloadPlugin(id);
  }

  /** Alias of {@link unloadPlugin}. */
  removePlugin(id: string): Promise<LifecycleResult> {
    return this.unloadPlugin(id);
  }

  // -- queries ------------------------------------------------------------------

  getPlugin(id: string): PluginRecord | undefined {
    const record = this.records.get(id);
    return record ? this.snapshot(record) : undefined;
  }

  listPlugins(): PluginRecord[] {
    return [...this.records.values()].map((r) => this.snapshot(r));
  }

  hasPlugin(id: string): boolean {
    return this.records.has(id);
  }

  isEnabled(id: string): boolean {
    return this.records.get(id)?.enabled ?? false;
  }

  listPanels(pluginId?: string): unknown[] {
    if (pluginId !== undefined) {
      return [...(this.records.get(pluginId)?.panels ?? [])];
    }
    return [...this.records.values()].flatMap((r) => r.panels);
  }

  hasPermission(pluginId: string, permission: string): boolean {
    const record = this.records.get(pluginId);
    return record ? record.manifest.permissions.includes(permission) : false;
  }

  /** Throws {@link PluginNotFoundError} / {@link PluginPermissionError}. */
  requirePermission(pluginId: string, permission: string): void {
    const record = this.records.get(pluginId);
    if (!record) throw new PluginNotFoundError(pluginId);
    if (!record.manifest.permissions.includes(permission)) {
      throw new PluginPermissionError(pluginId, permission);
    }
  }

  // -- commands -----------------------------------------------------------------

  /**
   * Register a command handler for a plugin. Requires `command:register`;
   * throws {@link PluginPermissionError} otherwise. Returns an unregister fn.
   */
  registerCommand(
    pluginId: string,
    name: string,
    handler: PluginCommandHandler,
  ): () => void {
    if (typeof name !== "string" || name.trim() === "") {
      throw new TypeError("command name must be a non-empty string");
    }
    if (typeof handler !== "function") {
      throw new TypeError("command handler must be a function");
    }
    this.requirePermission(pluginId, "command:register");
    const record = this.records.get(pluginId) as InternalPluginRecord;
    record.commands.set(name, handler);
    return () => {
      record.commands.delete(name);
    };
  }

  unregisterCommand(pluginId: string, name: string): boolean {
    return this.records.get(pluginId)?.commands.delete(name) ?? false;
  }

  /**
   * Dispatch a command: first to a command handler registered via
   * `ctx.registerCommand` / {@link registerCommand}, otherwise fanned out
   * to enabled plugins' `onCommand` hooks (permission-gated, fault-isolated).
   */
  async dispatchCommand(
    command: string | PluginCommand,
  ): Promise<CommandDispatchReport> {
    const normalized: PluginCommand =
      typeof command === "string"
        ? { name: command }
        : {
            ...command,
            name:
              (command as PluginCommand).name ??
              (command as unknown as { method?: string }).method ??
              "",
          };
    const method = normalized.name;
    const results: HookDispatchResult[] = [];
    if (typeof method !== "string" || method === "") {
      return {
        ok: false,
        method: String(method ?? ""),
        error: "ERR_COMMAND_INVALID: command name must be a non-empty string",
        results,
      };
    }

    for (const record of [...this.records.values()]) {
      if (!record.enabled || record.state === "failed") continue;
      const handler = record.commands.get(method);
      if (!handler) continue;
      if (!record.manifest.permissions.includes("command:register")) {
        record.deniedCount += 1;
        results.push({
          pluginId: record.id,
          hook: "onCommand",
          status: "denied",
          error: `missing permission "command:register"`,
        });
        continue;
      }
      try {
        const value = await handler(
          normalized.params ?? null,
          normalized,
          record.ctx,
        );
        results.push({
          pluginId: record.id,
          hook: "onCommand",
          status: "ok",
          value,
        });
        return { ok: true, pluginId: record.id, method, value, results };
      } catch (err) {
        this.recordHookError(record, "onCommand", err);
        results.push({
          pluginId: record.id,
          hook: "onCommand",
          status: "error",
          error: errorMessage(err),
        });
        return {
          ok: false,
          pluginId: record.id,
          method,
          error: errorMessage(err),
          results,
        };
      }
    }

    const fanout = await this.dispatchHook("onCommand", normalized);
    results.push(...fanout.results);
    const firstOk = fanout.results.find((r) => r.status === "ok");
    if (firstOk) {
      return {
        ok: true,
        pluginId: firstOk.pluginId,
        method,
        value: firstOk.value,
        results,
      };
    }
    const firstError = fanout.results.find((r) => r.status === "error");
    const denied = fanout.results.some((r) => r.status === "denied");
    return {
      ok: false,
      method,
      error: firstError
        ? firstError.error
        : denied
          ? `ERR_PLUGIN_PERMISSION: no enabled plugin with "command:register" permission handled "${method}"`
          : `ERR_COMMAND_NOT_FOUND: no enabled plugin handles command "${method}"`,
      results,
    };
  }

  /**
   * Invoke one plugin's registered command handler directly. Unlike
   * {@link dispatchCommand}, handler errors propagate to the caller.
   */
  async invokeCommand(
    pluginId: string,
    name: string,
    params?: unknown,
  ): Promise<unknown> {
    const record = this.records.get(pluginId);
    if (!record) throw new PluginNotFoundError(pluginId);
    this.requirePermission(pluginId, "command:register");
    if (!record.enabled) {
      throw new Error(`plugin "${pluginId}" is disabled`);
    }
    const handler = record.commands.get(name);
    if (!handler) {
      throw new Error(
        `ERR_COMMAND_NOT_FOUND: plugin "${pluginId}" has no command "${name}"`,
      );
    }
    const command: PluginCommand = { name, params: params ?? null };
    return handler(params ?? null, command, record.ctx);
  }

  // -- lifecycle hook dispatch ----------------------------------------------------

  notifyConnect(session: PluginSessionInfo): Promise<HookDispatchReport> {
    return this.dispatchHook("onConnect", session);
  }

  emitConnect(session: PluginSessionInfo): Promise<HookDispatchReport> {
    return this.dispatchHook("onConnect", session);
  }

  notifyDisconnect(session: PluginSessionInfo): Promise<HookDispatchReport> {
    return this.dispatchHook("onDisconnect", session);
  }

  emitDisconnect(session: PluginSessionInfo): Promise<HookDispatchReport> {
    return this.dispatchHook("onDisconnect", session);
  }

  notifyFileTransfer(transfer: FileTransferInfo): Promise<HookDispatchReport> {
    return this.dispatchHook("onFileTransfer", transfer);
  }

  emitFileTransfer(transfer: FileTransferInfo): Promise<HookDispatchReport> {
    return this.dispatchHook("onFileTransfer", transfer);
  }

  notifyHealth(health: PluginHealthInfo): Promise<HookDispatchReport> {
    return this.dispatchHook("onHealth", health);
  }

  emitHealth(health: PluginHealthInfo): Promise<HookDispatchReport> {
    return this.dispatchHook("onHealth", health);
  }

  /**
   * Dispatch one lifecycle hook to every enabled plugin that implements it.
   * Permission-gated and fault-isolated: this never rejects because a
   * plugin threw — failures land in the report and the plugin's counters.
   */
  async dispatchHook(
    hook: string,
    arg: unknown,
  ): Promise<HookDispatchReport> {
    const permission = HOOK_PERMISSIONS[hook] ?? null;
    const results: HookDispatchResult[] = [];
    for (const record of [...this.records.values()]) {
      if (!record.enabled || record.state === "failed") continue;
      const mod = record.module;
      const fn = mod ? (mod as unknown as Record<string, unknown>)[hook] : undefined;
      if (typeof fn !== "function") continue;
      if (permission && !record.manifest.permissions.includes(permission)) {
        record.deniedCount += 1;
        results.push({
          pluginId: record.id,
          hook,
          status: "denied",
          error: `missing permission "${permission}"`,
        });
        continue;
      }
      try {
        const value = await (fn as (...a: unknown[]) => unknown).call(
          mod,
          record.ctx,
          arg,
        );
        results.push({ pluginId: record.id, hook, status: "ok", value });
      } catch (err) {
        this.recordHookError(record, hook, err);
        results.push({
          pluginId: record.id,
          hook,
          status: "error",
          error: errorMessage(err),
        });
      }
    }
    return { hook, results };
  }

  // -- internals ------------------------------------------------------------------

  private snapshot(record: InternalPluginRecord): PluginRecord {
    return {
      id: record.id,
      manifest: cloneJson(record.manifest),
      state: record.state,
      enabled: record.enabled,
      errorCount: record.errorCount,
      deniedCount: record.deniedCount,
      lastError: record.lastError,
      quarantined: record.quarantined,
      commands: [...record.commands.keys()],
      panels: [...record.panels],
      logs: record.logs.map((l) => ({ ...l, args: [...l.args] })),
      registeredAt: record.registeredAt,
    };
  }

  private async resolveModule(
    record: InternalPluginRecord,
  ): Promise<YoYoPluginModule> {
    if (record.module) return record.module;
    const input = record.pluginInput;
    if (typeof input === "function") {
      const produced = await (input as YoYoPluginFactory)(record.ctx);
      record.module =
        produced && typeof produced === "object" ? produced : {};
    } else {
      record.module = (input as YoYoPluginModule) ?? {};
    }
    return record.module;
  }

  private async callTeardown(
    record: InternalPluginRecord,
    hook: "deactivate" | "onUnload" | "dispose",
  ): Promise<void> {
    const mod = record.module;
    const fn = mod?.[hook];
    if (typeof fn !== "function") return;
    try {
      await fn.call(mod, record.ctx);
    } catch (err) {
      this.recordHookError(record, hook, err);
    }
  }

  private recordHookError(
    record: InternalPluginRecord,
    hook: string,
    err: unknown,
  ): void {
    record.errorCount += 1;
    record.lastError = errorMessage(err);
    if (this.onErrorHook) {
      try {
        this.onErrorHook({
          pluginId: record.id,
          hook,
          error: err,
          message: record.lastError,
          errorCount: record.errorCount,
        });
      } catch {
        // A throwing host callback must never crash the host either.
      }
    }
    if (record.errorCount >= this.maxHookErrors && record.enabled) {
      // Quarantine: stop dispatching to a repeatedly-crashing plugin.
      record.enabled = false;
      record.state = "disabled";
      record.quarantined = true;
    }
  }

  private createContext(record: InternalPluginRecord): PluginContext {
    const host = this;
    const frozenManifest = Object.freeze({
      ...cloneJson(record.manifest),
      permissions: Object.freeze([...record.manifest.permissions]),
    }) as PluginManifest;

    const ctx: PluginContext = {
      pluginId: record.id,
      manifest: frozenManifest,
      permissions: frozenManifest.permissions as readonly string[],

      hasPermission(permission: string): boolean {
        return record.manifest.permissions.includes(permission);
      },

      requirePermission(permission: string): void {
        if (!record.manifest.permissions.includes(permission)) {
          throw new PluginPermissionError(record.id, permission);
        }
      },

      log(levelOrMessage: unknown, ...rest: unknown[]): void {
        const level = rest.length > 0 ? String(levelOrMessage) : "info";
        const args = rest.length > 0 ? rest : [levelOrMessage];
        record.logs.push({ level, args: [...args], at: Date.now() });
        if (record.logs.length > 200) record.logs.shift();
        if (host.onLogHook) {
          try {
            host.onLogHook({ pluginId: record.id, level, args: [...args] });
          } catch {
            // Isolated: logging callbacks never crash the host.
          }
        }
      },

      registerCommand(
        name: string,
        handler: PluginCommandHandler,
      ): () => void {
        return host.registerCommand(record.id, name, handler);
      },

      unregisterCommand(name: string): boolean {
        return host.unregisterCommand(record.id, name);
      },

      readSession<T>(session: T): T {
        ctx.requirePermission("session:read");
        return cloneJson(session);
      },

      observeInput<T>(event: T): T {
        ctx.requirePermission("input:observe");
        return event;
      },

      hookFileTransfer<T>(transfer: T): T {
        ctx.requirePermission("file:hook");
        return transfer;
      },

      showPanel<T>(panel: T): T {
        ctx.requirePermission("ui:panel");
        record.panels.push(panel);
        return panel;
      },
    };
    return ctx;
  }
}
