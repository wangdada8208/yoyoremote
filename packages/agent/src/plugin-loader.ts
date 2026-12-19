/**
 * YoYoRemote Agent — Safe Opt-In Runtime Plugin Loader.
 *
 * Scans a configured plugins directory for subdirectories containing a
 * `plugin.json` manifest and an entry module (`.mjs` / `.js` / `.ts`),
 * validates the manifest + entry path + SHA-256 digest + optional
 * HMAC-SHA256 / Ed25519 signature (when `YOYO_PLUGIN_TRUST_KEY` or
 * `options.trustKey` is configured) BEFORE dynamically importing any code,
 * then registers and enables each plugin on {@link PluginHost}.
 *
 * Every per-plugin failure is isolated so a single malformed, untrusted, or
 * throwing plugin never prevents other plugins or the host agent from starting.
 */

import crypto, { type KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PluginHost,
  PluginManifestVerifier,
  sha256Hex,
  type PluginManifest,
  type PluginManifestVerifierOptions,
  type YoYoPluginInput,
  type YoYoPluginModule,
} from "./v8-plugin-sdk.ts";

const ALLOWED_ENTRY_EXTENSIONS = new Set([".mjs", ".js", ".ts"]);
const DEFAULT_ENTRY_CANDIDATES = ["index.mjs", "index.js", "index.ts"] as const;
const PLUGIN_HOOK_NAMES = [
  "activate",
  "deactivate",
  "onUnload",
  "dispose",
  "onConnect",
  "onDisconnect",
  "onCommand",
  "onFileTransfer",
  "onHealth",
] as const;

/** SPKI DER header for raw 32-byte Ed25519 public keys (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface LoadedPluginSummaryItem {
  id: string;
  name: string;
  version: string;
  permissions: string[];
  entry: string;
  dir: string;
}

export interface FailedPluginSummaryItem {
  dir: string;
  id?: string;
  error: string;
}

export interface PluginLoadSummary {
  pluginsDir: string;
  loaded: LoadedPluginSummaryItem[];
  failed: FailedPluginSummaryItem[];
}

export interface LoadPluginsOptions {
  pluginsDir: string;
  /**
   * Optional trust key string (same format as `YOYO_PLUGIN_TRUST_KEY`):
   *  - `ed25519:<pem|base64-spki|hex32|base64-32>` or PEM `-----BEGIN PUBLIC KEY-----...`
   *  - `hmac:<secret>` or any non-PEM secret string for HMAC-SHA256
   *
   * When non-empty, signature verification is strictly enforced (fail-closed).
   */
  trustKey?: string;
  /** Optional logger for diagnostic messages. */
  log?: (message: string) => void;
}

export interface PluginListEntry {
  id: string;
  name: string;
  version: string;
  state: string;
  permissions: string[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isWithinDir(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function parseEd25519PublicKey(raw: string): KeyObject {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("ERR_TRUST_KEY_INVALID: empty Ed25519 public key");
  }
  if (trimmed.includes("-----BEGIN")) {
    return crypto.createPublicKey(trimmed);
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(trimmed, "hex")]);
    return crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  }
  const decoded = Buffer.from(trimmed.replace(/\s+/g, ""), "base64");
  if (decoded.length === 32) {
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, decoded]);
    return crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  }
  if (
    decoded.length === ED25519_SPKI_PREFIX.length + 32 &&
    decoded.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  ) {
    return crypto.createPublicKey({ key: decoded, format: "der", type: "spki" });
  }
  throw new Error("ERR_TRUST_KEY_INVALID: unable to parse Ed25519 public key");
}

/**
 * Parse `YOYO_PLUGIN_TRUST_KEY` into {@link PluginManifestVerifierOptions}.
 *
 * Supported formats:
 *  - Empty / undefined -> `{}` (signatures optional)
 *  - `hmac:<secret>` -> HMAC-SHA256 secret, `requireSignature: true`
 *  - `ed25519:<key>` -> Ed25519 public key (PEM / base64 SPKI / 32-byte hex or base64), `requireSignature: true`
 *  - PEM (`-----BEGIN ...`) or 44-byte SPKI Ed25519 DER base64 -> Ed25519 public key, `requireSignature: true`
 *  - Any other non-empty string -> HMAC-SHA256 secret, `requireSignature: true`
 */
export function parsePluginTrustKey(rawKey?: string): PluginManifestVerifierOptions {
  const raw = (rawKey ?? "").trim();
  if (!raw) return {};

  const lower = raw.toLowerCase();
  if (lower.startsWith("hmac:")) {
    const secret = raw.slice(5);
    if (!secret) {
      throw new Error("ERR_TRUST_KEY_INVALID: empty hmac: secret");
    }
    return {
      hmacSecret: secret,
      requireSignature: true,
      requireContentDigest: true,
    };
  }

  if (lower.startsWith("ed25519:")) {
    const publicKey = parseEd25519PublicKey(raw.slice(8));
    return {
      publicKey,
      requireSignature: true,
      requireContentDigest: true,
    };
  }

  if (raw.includes("-----BEGIN")) {
    const publicKey = crypto.createPublicKey(raw);
    return {
      publicKey,
      requireSignature: true,
      requireContentDigest: true,
    };
  }

  // Detect standard 44-byte Ed25519 SPKI DER base64 without mistaking arbitrary HMAC secrets.
  const compact = raw.replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    const decoded = Buffer.from(compact, "base64");
    if (
      decoded.length === ED25519_SPKI_PREFIX.length + 32 &&
      decoded.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
    ) {
      const publicKey = crypto.createPublicKey({ key: decoded, format: "der", type: "spki" });
      return {
        publicKey,
        requireSignature: true,
        requireContentDigest: true,
      };
    }
  }

  return {
    hmacSecret: raw,
    requireSignature: true,
    requireContentDigest: true,
  };
}

function resolveEntryPath(realPluginDir: string, entryField: unknown): { entryRel: string; realEntryPath: string } {
  if (entryField !== undefined) {
    if (typeof entryField !== "string" || entryField.trim() === "") {
      throw new Error("ERR_MANIFEST_ENTRY: entry must be a non-empty string");
    }
    const rawEntry = entryField.trim();
    if (rawEntry.includes("\0")) {
      throw new Error("ERR_MANIFEST_ENTRY: entry contains null byte");
    }
    if (path.isAbsolute(rawEntry) || rawEntry.startsWith("\\")) {
      throw new Error(`ERR_MANIFEST_ENTRY: absolute path not allowed (${rawEntry})`);
    }
    const segments = rawEntry.split(/[\\/]+/);
    if (segments.includes("..")) {
      throw new Error(`ERR_MANIFEST_ENTRY: path traversal not allowed (${rawEntry})`);
    }
    const ext = path.extname(rawEntry).toLowerCase();
    if (!ALLOWED_ENTRY_EXTENSIONS.has(ext)) {
      throw new Error(
        `ERR_MANIFEST_ENTRY: unsupported entry extension "${ext}" (allowed: ${[...ALLOWED_ENTRY_EXTENSIONS].join(", ")})`,
      );
    }
    const resolved = path.resolve(realPluginDir, rawEntry);
    if (!isWithinDir(realPluginDir, resolved)) {
      throw new Error(`ERR_MANIFEST_ENTRY: entry resolves outside plugin directory (${rawEntry})`);
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`ERR_PLUGIN_ENTRY_NOT_FOUND: entry module not found (${rawEntry})`);
    }
    const realEntryPath = fs.realpathSync(resolved);
    if (!isWithinDir(realPluginDir, realEntryPath)) {
      throw new Error(`ERR_MANIFEST_ENTRY: symlink escapes plugin directory (${rawEntry})`);
    }
    const stat = fs.statSync(realEntryPath);
    if (!stat.isFile()) {
      throw new Error(`ERR_MANIFEST_ENTRY: entry is not a regular file (${rawEntry})`);
    }
    return { entryRel: path.relative(realPluginDir, realEntryPath), realEntryPath };
  }

  for (const candidate of DEFAULT_ENTRY_CANDIDATES) {
    const resolved = path.resolve(realPluginDir, candidate);
    if (!fs.existsSync(resolved)) continue;
    const realEntryPath = fs.realpathSync(resolved);
    if (!isWithinDir(realPluginDir, realEntryPath)) {
      throw new Error(`ERR_MANIFEST_ENTRY: symlink escapes plugin directory (${candidate})`);
    }
    const stat = fs.statSync(realEntryPath);
    if (!stat.isFile()) continue;
    return { entryRel: candidate, realEntryPath };
  }

  throw new Error(
    `ERR_PLUGIN_ENTRY_NOT_FOUND: no entry module found (expected ${DEFAULT_ENTRY_CANDIDATES.join(", ")})`,
  );
}

function extractPluginInput(ns: Record<string, unknown>): YoYoPluginInput {
  const def = ns.default;
  if (typeof def === "function") {
    return def as YoYoPluginInput;
  }
  if (def && typeof def === "object" && !Array.isArray(def)) {
    return def as YoYoPluginModule;
  }
  const named = ns.plugin;
  if (typeof named === "function") {
    return named as YoYoPluginInput;
  }
  if (named && typeof named === "object" && !Array.isArray(named)) {
    return named as YoYoPluginModule;
  }
  const hasHook = PLUGIN_HOOK_NAMES.some((h) => typeof ns[h] === "function");
  if (hasHook) {
    const mod: YoYoPluginModule = {};
    for (const h of PLUGIN_HOOK_NAMES) {
      if (typeof ns[h] === "function") {
        (mod as Record<string, unknown>)[h] = ns[h];
      }
    }
    return mod;
  }
  throw new Error(
    "ERR_PLUGIN_EXPORT: module must export a default plugin object/factory, named `plugin`, or lifecycle hook functions",
  );
}

/**
 * Scan `options.pluginsDir` for plugin subdirectories, validate manifests and
 * optional signatures, dynamically import each verified module, and register +
 * enable it on `pluginHost`.
 *
 * Never throws: all per-plugin errors are isolated and returned in `summary.failed`.
 */
export async function loadPluginsFromDir(
  pluginHost: PluginHost,
  options: LoadPluginsOptions,
): Promise<PluginLoadSummary> {
  const pluginsDir = (options.pluginsDir ?? "").trim();
  const summary: PluginLoadSummary = {
    pluginsDir,
    loaded: [],
    failed: [],
  };
  if (!pluginsDir) return summary;

  let realPluginsDir: string;
  try {
    if (!fs.existsSync(pluginsDir)) {
      options.log?.(`[plugin-loader] plugins directory does not exist: ${pluginsDir}`);
      return summary;
    }
    realPluginsDir = fs.realpathSync(pluginsDir);
    if (!fs.statSync(realPluginsDir).isDirectory()) {
      summary.failed.push({
        dir: pluginsDir,
        error: `ERR_PLUGINS_DIR: path is not a directory (${pluginsDir})`,
      });
      return summary;
    }
  } catch (err) {
    summary.failed.push({
      dir: pluginsDir,
      error: `ERR_PLUGINS_DIR: ${errorMessage(err)}`,
    });
    return summary;
  }

  // Parse optional trust key (fail closed if malformed).
  const rawTrustKey = (options.trustKey ?? "").trim();
  let trustVerifier: PluginManifestVerifier | null = null;
  let trustKeyError: string | null = null;
  if (rawTrustKey) {
    try {
      const verifierOpts = parsePluginTrustKey(rawTrustKey);
      trustVerifier = new PluginManifestVerifier(verifierOpts);
    } catch (err) {
      trustKeyError = errorMessage(err);
    }
  }

  let entries: fs.Dirent[];
  try {
    entries = fs
      .readdirSync(realPluginsDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (err) {
    summary.failed.push({
      dir: realPluginsDir,
      error: `ERR_PLUGINS_DIR: failed to read directory: ${errorMessage(err)}`,
    });
    return summary;
  }

  for (const dirent of entries) {
    const candidateDir = path.join(realPluginsDir, dirent.name);
    let isDir = dirent.isDirectory();
    if (dirent.isSymbolicLink()) {
      try {
        isDir = fs.statSync(candidateDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;

    let pluginId: string | undefined;
    try {
      const realPluginDir = fs.realpathSync(candidateDir);
      if (!isWithinDir(realPluginsDir, realPluginDir)) {
        throw new Error(`ERR_PLUGIN_TRAVERSAL: plugin directory symlink escapes plugins root (${dirent.name})`);
      }

      const manifestPath = path.join(realPluginDir, "plugin.json");
      if (!fs.existsSync(manifestPath)) {
        // Skip non-plugin subdirectories (e.g. .git, shared assets) that lack plugin.json.
        continue;
      }
      const realManifestPath = fs.realpathSync(manifestPath);
      if (!isWithinDir(realPluginDir, realManifestPath)) {
        throw new Error("ERR_PLUGIN_TRAVERSAL: plugin.json symlink escapes plugin directory");
      }

      if (trustKeyError) {
        throw new Error(trustKeyError);
      }

      let rawManifest: unknown;
      try {
        rawManifest = JSON.parse(fs.readFileSync(realManifestPath, "utf8"));
      } catch (err) {
        throw new Error(`ERR_MANIFEST_JSON: invalid plugin.json (${errorMessage(err)})`);
      }

      if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
        throw new Error("ERR_MANIFEST_SCHEMA: plugin.json must be a JSON object");
      }

      const manifestObj = { ...(rawManifest as Record<string, unknown>) };
      if (typeof manifestObj.id === "string" && manifestObj.id.trim() !== "") {
        pluginId = manifestObj.id;
      }

      // Loader requires non-empty `name` in addition to PluginManifestVerifier's id/version/permissions checks.
      if (typeof manifestObj.name !== "string" || manifestObj.name.trim() === "") {
        throw new Error("ERR_MANIFEST_NAME: name must be a non-empty string");
      }

      // Resolve and verify entry module path (strictly inside realPluginDir) before reading or importing.
      const { entryRel, realEntryPath } = resolveEntryPath(realPluginDir, manifestObj.entry);
      const entryBytes = fs.readFileSync(realEntryPath);

      // When no trust key and no signature are configured, allow omitting `sha256` in local manifests
      // by computing the actual entry digest; if `sha256` IS specified, never overwrite it so mismatches fail closed.
      const hasSignature =
        typeof manifestObj.signature === "string" && manifestObj.signature.trim() !== "";
      if (!trustVerifier && !hasSignature && manifestObj.sha256 === undefined) {
        manifestObj.sha256 = sha256Hex(entryBytes);
      }

      const manifest = manifestObj as PluginManifest;

      // Verify manifest schema, SHA-256 digest, and optional signature BEFORE importing any code.
      const activeVerifier = trustVerifier ?? pluginHost.verifier;
      const verification = activeVerifier.verify(manifest, entryBytes);
      if (!verification.ok) {
        throw new Error(verification.errors.join("; "));
      }

      // Dynamically import the verified module.
      const moduleUrl = pathToFileURL(realEntryPath).href;
      const imported = (await import(moduleUrl)) as Record<string, unknown>;
      const pluginInput = extractPluginInput(imported);

      // If the loader verified a signature with an explicit `options.trustKey` that wasn't
      // configured on `pluginHost.verifier`, register with the verified manifest minus signature
      // fields so `pluginHost.register()` doesn't fail with ERR_MANIFEST_SIGNATURE_UNVERIFIABLE.
      let manifestForHost: PluginManifest = manifest;
      if (trustVerifier && hasSignature) {
        const hostCheck = pluginHost.verifyManifest(manifest, entryBytes);
        if (
          !hostCheck.ok &&
          hostCheck.errors.every((e) => e.startsWith("ERR_MANIFEST_SIGNATURE_UNVERIFIABLE"))
        ) {
          const { signature: _s, signatureAlgorithm: _a, ...rest } = manifest;
          manifestForHost = rest as PluginManifest;
        }
      }

      // Register (disabled) then explicitly enable via PluginHost lifecycle.
      const reg = await pluginHost.register(manifestForHost, pluginInput, {
        enabled: false,
        content: entryBytes,
      });
      if (!reg.ok) {
        throw new Error(reg.errors.join("; ") || "ERR_PLUGIN_REGISTER: registration failed");
      }

      const en = await pluginHost.enable(manifest.id);
      if (!en.ok) {
        throw new Error(en.errors.join("; ") || "ERR_PLUGIN_ENABLE: enable failed");
      }

      summary.loaded.push({
        id: manifest.id,
        name: manifest.name ?? manifest.id,
        version: manifest.version,
        permissions: [...manifest.permissions],
        entry: entryRel,
        dir: realPluginDir,
      });
    } catch (err) {
      const msg = errorMessage(err);
      summary.failed.push({
        dir: candidateDir,
        ...(pluginId ? { id: pluginId } : {}),
        error: msg,
      });
      options.log?.(`[plugin-loader] failed to load "${dirent.name}": ${msg}`);
    }
  }

  return summary;
}

/**
 * Serialize registered plugins from {@link PluginHost} into the wire shape
 * expected by `plugin.list.res`.
 */
export function buildPluginListRecords(pluginHost: PluginHost): PluginListEntry[] {
  return pluginHost.listPlugins().map((rec) => ({
    id: rec.id,
    name: rec.manifest.name ?? rec.id,
    version: rec.manifest.version,
    state: rec.state,
    permissions: [...rec.manifest.permissions],
  }));
}
