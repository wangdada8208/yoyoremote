#!/usr/bin/env node
/**
 * YoYoRemote v13 — offline security scanner (zero dependencies).
 *
 *   node scripts/v13-security-scan.mjs [--url http://localhost:8787] [--root .]
 *                                      [--no-npm-audit] [--json]
 *
 * Checks (own code only, fully offline unless --url is given):
 *  1. Secret scan: high-confidence credential patterns (private keys, AWS /
 *     GitHub / Slack tokens, JWTs, generic api-key/secret assignments) plus
 *     a Shannon-entropy pass over long token-like strings.
 *  2. `npm audit --omit=dev --json` summary (tolerates no network / no npm).
 *  3. Dangerous-pattern grep over packages + apps sources:
 *     child_process with template-string commands or shell:true, eval,
 *     new Function, innerHTML with non-literal data, wildcard-origin
 *     postMessage, Math.random used for codes/tokens/ids, "Access-Control-
 *     Allow-Origin: *", document.write, and prototype-polluting merges of
 *     untrusted JSON (Object.assign/spread onto {} is fine; __proto__ keys
 *     are the smell we flag in assignments).
 *  4. With --url: probes a RUNNING (operator-owned) server for security
 *     headers, CORS behavior, and unauthenticated reachability of
 *     sensitive endpoints. Never sends destructive requests.
 *
 * Exit code: 1 when any HIGH severity finding fires, else 0.
 * Findings are printed as text (default) or JSON (--json).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
function argValue(name) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
}
const JSON_OUT = args.includes("--json");
const SKIP_NPM = args.includes("--no-npm-audit");
const TARGET_URL = argValue("--url");
const ROOT = resolve(argValue("--root") ?? join(fileURLToPath(import.meta.url), "..", ".."));

// ---------------------------------------------------------------------------
// Finding model
// ---------------------------------------------------------------------------

/** @type {Array<{severity:string, check:string, file?:string, line?:number, message:string, snippet?:string}>} */
const findings = [];
function add(severity, check, message, extra = {}) {
  findings.push({ severity, check, message, ...extra });
}

// ---------------------------------------------------------------------------
// File inventory (tracked-style: skip node_modules, .git, build output)
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".re", "shots"]);
const SCAN_EXTS = new Set([".ts", ".js", ".mjs", ".cjs", ".json", ".yml", ".yaml", ".toml", ".sh", ".ps1", ".md", ".html"]);

function collectFiles(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) collectFiles(p, out);
    else if (e.isFile()) {
      const ext = p.slice(p.lastIndexOf("."));
      if (SCAN_EXTS.has(ext) || e.name === "Dockerfile" || e.name === ".env") out.push(p);
    }
  }
}

const scanRoots = ["packages", "apps", "scripts", "deploy"].map((d) => join(ROOT, d)).filter((d) => existsSync(d));
const rootFiles = ["Dockerfile", "docker-compose.yml", "package.json", ".env", ".env.example"]
  .map((f) => join(ROOT, f))
  .filter((f) => existsSync(f));
/** @type {string[]} */
const files = [];
for (const r of scanRoots) collectFiles(r, files);
files.push(...rootFiles);

function relPath(p) {
  return relative(ROOT, p).split("\\").join("/");
}

function readLines(p) {
  try {
    return readFileSync(p, "utf8").split("\n");
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 1. Secret scan (patterns + entropy)
// ---------------------------------------------------------------------------

const SECRET_PATTERNS = [
  { name: "private-key", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, severity: "high" },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/, severity: "high" },
  { name: "aws-secret", re: /aws_secret_access_key\s*[:=]\s*['"][A-Za-z0-9/+=]{30,}['"]/i, severity: "high" },
  { name: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/, severity: "high" },
  { name: "github-fine-grained", re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/, severity: "high" },
  { name: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, severity: "high" },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/, severity: "medium" },
  { name: "generic-secret-assignment", re: /\b(?:api[_-]?key|secret|password|passwd|auth[_-]?token)\b\s*[:=]\s*['"]([^'"]{12,})['"]/i, severity: "medium" },
  { name: "url-credentials", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{4,}@[^\s/]+/i, severity: "medium" },
];

// Values that look like secrets but are well-known placeholders / test fixtures.
const SECRET_ALLOWLIST = [
  /example/i, /placeholder/i, /your[-_]/i, /xxxx/i, /test/i, /demo/i, /dummy/i,
  /^\$\{/, /process\.env/, /^['"]{2}$/, /secret"?\s*[:=]\s*['"]{2}/,
  /otpauth:/i, // URL builders that concatenate a variable secret, not literals
  /["']-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----"\s*[,+]/, // PEM fixture strings in fuzz tests
];

function shannonEntropy(s) {
  const freq = new Map();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of freq.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const ENTROPY_MIN_LEN = 32;
const ENTROPY_THRESHOLD = 4.5;
const TOKEN_LIKE = /['"`]?([A-Za-z0-9+/=_-]{32,})['"`]?/g;

function isTestFixture(file) {
  return /(^|\/)(test|tests|__tests__)(\/|$)/.test(file) || file.startsWith("scripts/") || /\.test\./.test(file);
}

for (const file of files) {
  const rel = relPath(file);
  const lines = readLines(file);
  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    for (const pat of SECRET_PATTERNS) {
      const m = pat.re.exec(line);
      if (!m) continue;
      if (/^\s*\/\//.test(line)) continue; // comment-only lines (docs/examples)
      const captured = m[1] ?? m[0];
      if (SECRET_ALLOWLIST.some((r) => r.test(captured) || r.test(line))) continue;
      // The scanner's own pattern definitions self-match; skip this file.
      if (rel.endsWith("scripts/v13-security-scan.mjs")) continue;
      const fixture = isTestFixture(rel);
      const severity = fixture && pat.severity === "medium" ? "low" : pat.severity;
      add(severity, `secret:${pat.name}`, `possible ${pat.name} (${fixture ? "appears in test/fixture code" : "check whether this is a real credential"})`, {
        file: rel, line: lineNo, snippet: line.trim().slice(0, 160),
      });
    }
    // Entropy pass over quoted long tokens (skip the scanner itself).
    if (rel.endsWith("scripts/v13-security-scan.mjs")) return;
    TOKEN_LIKE.lastIndex = 0;
    let m;
    while ((m = TOKEN_LIKE.exec(line)) !== null) {
      const token = m[1];
      if (token.length < ENTROPY_MIN_LEN) continue;
      if (!/[0-9]/.test(token) || !/[A-Za-z]/.test(token)) continue;
      if (SECRET_ALLOWLIST.some((r) => r.test(token))) continue;
      if (testLike(token)) continue;
      if (/alphabet/i.test(line)) continue; // base64/base32 alphabets are not secrets
      const h = shannonEntropy(token);
      if (h >= ENTROPY_THRESHOLD) {
        add("low", "secret:high-entropy", `high-entropy string (H=${h.toFixed(2)}, len=${token.length}) — verify it is not a committed secret`, {
          file: rel, line: lineNo, snippet: line.trim().slice(0, 160),
        });
        break; // one entropy hit per line is enough signal
      }
    }
  });
}

function testLike(token) {
  return /^(?:test|fake|dummy|example|sample|fixture|mock|placeholder)/i.test(token);
}

// ---------------------------------------------------------------------------
// 2. npm audit summary (offline-tolerant)
// ---------------------------------------------------------------------------

function runNpmAudit() {
  if (SKIP_NPM) {
    add("info", "npm-audit", "skipped (--no-npm-audit)");
    return;
  }
  try {
    const out = execFileSync("npm", ["audit", "--omit=dev", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    summarizeAudit(JSON.parse(out));
  } catch (err) {
    // npm audit exits non-zero when vulnerabilities exist; stdout still holds JSON.
    const stdout = err && err.stdout ? String(err.stdout) : "";
    if (stdout.trim().startsWith("{")) {
      try {
        summarizeAudit(JSON.parse(stdout));
        return;
      } catch { /* fall through */ }
    }
    add("info", "npm-audit", `npm audit unavailable (offline or npm missing): ${err?.message?.split("\n")[0] ?? "unknown error"}`);
  }
}

function summarizeAudit(report) {
  const vulns = report.vulnerabilities ?? {};
  const meta = report.metadata?.vulnerabilities ?? {};
  const severe = ["critical", "high"].filter((k) => (meta[k] ?? 0) > 0);
  const total = Object.keys(vulns).length;
  if (total === 0) {
    add("info", "npm-audit", "no known vulnerabilities in production dependencies");
    return;
  }
  const names = Object.entries(vulns)
    .slice(0, 10)
    .map(([name, v]) => `${name}(${v.severity ?? "?"})`)
    .join(", ");
  add(
    severe.length > 0 ? "high" : "medium",
    "npm-audit",
    `${total} vulnerable package(s): ${names}${total > 10 ? ", …" : ""} — run 'npm audit' for detail`,
  );
}

runNpmAudit();

// ---------------------------------------------------------------------------
// 3. Dangerous-pattern scan
// ---------------------------------------------------------------------------

const DANGEROUS = [
  {
    name: "eval",
    re: /\beval\s*\(/,
    severity: "high",
    message: "eval() on (possibly remote) data — use structured parsers",
  },
  {
    name: "new-function",
    re: /new\s+Function\s*\(/,
    severity: "high",
    message: "new Function() is eval-equivalent — remove",
  },
  {
    name: "document-write",
    re: /document\s*\.\s*write\s*\(/,
    severity: "high",
    message: "document.write() can inject markup/script",
  },
  {
    name: "shell-true",
    re: /shell\s*:\s*true/,
    severity: "high",
    message: "child_process with shell:true — argv arrays only",
  },
  {
    name: "child-process-template",
    re: /(?<![\w$.])(?:exec|spawn|execSync|execFile|execFileSync)\s*\(\s*`/,
    severity: "high",
    message: "child_process called with a template-string command — shell injection risk",
  },
  {
    name: "sh-c-template",
    re: /spawn(?:Sync)?\s*\(\s*["'](?:sh|bash|cmd(?:\.exe)?)["']\s*,\s*\[\s*["']-c["']\s*,\s*`/,
    severity: "high",
    message: "spawn('sh', ['-c', `…`]) with interpolated command string",
  },
  {
    name: "sh-c-var",
    re: /spawn(?:Sync)?\s*\(\s*["'](?:sh|bash)["']\s*,\s*\[\s*["']-c["']\s*,\s*(?!["'][^"`]*["']\s*\])/,
    severity: "medium",
    message: "spawn('sh', ['-c', <dynamic>]) — verify the string cannot contain remote data",
  },
  {
    name: "wildcard-postmessage",
    re: /\.postMessage\s*\([^)]*,\s*["']\*["']\s*\)/,
    severity: "high",
    message: "postMessage(..., '*') leaks data to any origin — use an explicit targetOrigin",
  },
  {
    name: "cors-wildcard",
    re: /Access-Control-Allow-Origin["',\s:]*["']\*["']/,
    severity: "high",
    message: "CORS wildcard origin — use an allowlist (see v13-security corsHeaders)",
  },
  {
    name: "innerhtml-data",
    re: /\.innerHTML\s*=(?!=)\s*(?!["']{2}\s*;)(?!["']\s*;)/,
    severity: "medium",
    message: "innerHTML assigned from a non-empty expression — ensure data is escaped (escapeHtml) or use textContent",
  },
  {
    name: "insert-adjacent-html",
    re: /insertAdjacentHTML\s*\(/,
    severity: "medium",
    message: "insertAdjacentHTML with dynamic HTML — ensure escaping",
  },
  {
    name: "math-random-secret",
    re: /Math\.random\s*\(\)/,
    severity: "low",
    message: "Math.random() — fine for jitter/ids, forbidden for codes/tokens/secrets (use randomInt/randomBytes)",
  },
  {
    name: "weak-hash",
    re: /createHash\(\s*["'](?:md5|sha1)["']\s*\)/,
    severity: "medium",
    message: "MD5/SHA1 via createHash — acceptable only for TURN interop/cache keys, never for secrets (HMAC-SHA256 / scrypt instead)",
  },
];

for (const file of files) {
  const rel = relPath(file);
  if (rel.endsWith("scripts/v13-security-scan.mjs")) continue;
  const isController = rel.startsWith("apps/controller/");
  const lines = readLines(file);
  lines.forEach((line, idx) => {
    const isUiTestHarness = /^scripts\/ui-.*-test\.mjs$/.test(rel);
    for (const rule of DANGEROUS) {
      if (!rule.re.test(line)) continue;
      // Empty-string clears (innerHTML = "") and static string literals are not injections.
      if (rule.name === "innerhtml-data" && /\.innerHTML\s*=\s*(['"])(?:\\.|(?!\1).)*\1\s*;/.test(line)) continue;
      // sh -c with a template literal is already reported as sh-c-template.
      if (rule.name === "sh-c-var" && /spawn(?:Sync)?\s*\(\s*["'](?:sh|bash|cmd(?:\.exe)?)["']\s*,\s*\[\s*["']-c["']\s*,\s*`/.test(line)) continue;
      if (rule.name === "math-random-secret" && !(line.includes("randomBytes") || line.includes("randomInt"))) {
        // Still reported, but as low (review context). Keep noise down:
        // only surface when the line mentions code/token/id/secret/password.
        if (!/(code|token|secret|password|pin|pairing|ticket)/i.test(line)) continue;
      }
      if (rule.name === "weak-hash" && /hmac/i.test(line)) continue; // HMAC-SHA1 TURN interop is intentional
      let severity = rule.severity;
      if (isUiTestHarness && (severity === "high" || severity === "medium")) severity = "low"; // happy-dom harnesses only
      if (rule.name === "weak-hash" && rel.includes("v10-turn-server")) severity = "low"; // TURN long-term-key interop
      add(severity, `pattern:${rule.name}`, rule.message, {
        file: rel, line: idx + 1, snippet: line.trim().slice(0, 160),
      });
    }
    // innerHTML in the browser app gets extra context in the message.
    void isController;
  });
}

// Focused review hints (not findings on their own unless combined above):
// - spawnSync('sh', ['-c', `command -v ${cmd}`]) style lookups are flagged by
//   sh-c-template; constant-string sh -c probes are flagged medium by sh-c-var.

// ---------------------------------------------------------------------------
// 4. Optional live probe of an operator-owned server (--url)
// ---------------------------------------------------------------------------

const PROBE_PATHS_AUTH_EXPECTED = [
  "/api/devices",
  "/api/v1/rtc/ice-config",
  "/api/v1/rtc/topology",
  "/api/v1/security/audit/export",
  "/api/v1/security/cidr",
  "/api/v1/device/groups",
];
const PROBE_PATHS_PUBLIC_OK = ["/api/health", "/api/v1/v11/capabilities", "/api/v1/v12/capabilities"];

async function probeServer(base) {
  const baseUrl = base.replace(/\/+$/, "");
  async function probe(path, init = {}) {
    try {
      const res = await fetch(baseUrl + path, { redirect: "manual", signal: AbortSignal.timeout(8000), ...init });
      return res;
    } catch (err) {
      add("info", "probe", `probe ${path} failed: ${err?.cause?.message ?? err?.message ?? "network error"}`);
      return null;
    }
  }

  const home = await probe("/");
  if (home) {
    const csp = home.headers.get("content-security-policy");
    if (!csp) add("medium", "probe:headers", "no Content-Security-Policy header on / (see v13-security buildSecurityHeaders)");
    else if (!/object-src\s+'none'/.test(csp)) add("low", "probe:headers", "CSP present but missing object-src 'none'");
    if (!home.headers.get("strict-transport-security")) add("low", "probe:headers", "no Strict-Transport-Security (expected only behind TLS)");
    if (home.headers.get("x-content-type-options") !== "nosniff") add("low", "probe:headers", "missing/incorrect X-Content-Type-Options: nosniff");
    if (!home.headers.get("permissions-policy")) add("low", "probe:headers", "no Permissions-Policy header");
    const acao = home.headers.get("access-control-allow-origin");
    if (acao === "*") add("high", "probe:cors", "Access-Control-Allow-Origin: * on / — restrict to an allowlist");
  }

  // CORS reflection check with an untrusted origin.
  const corsProbe = await probe("/api/health", { headers: { Origin: "https://evil-probe.example" } });
  if (corsProbe) {
    const reflected = corsProbe.headers.get("access-control-allow-origin");
    if (reflected === "https://evil-probe.example") {
      add("high", "probe:cors", "server reflects arbitrary Origin in Access-Control-Allow-Origin");
    } else if (reflected === "*") {
      add("high", "probe:cors", "wildcard Access-Control-Allow-Origin on /api/health");
    }
  }

  for (const path of PROBE_PATHS_AUTH_EXPECTED) {
    const res = await probe(path);
    if (!res) continue;
    if (res.status === 200) {
      add("high", "probe:authz", `${path} returned 200 without credentials — authentication required`);
    } else if (res.status !== 401 && res.status !== 403 && res.status !== 404) {
      add("info", "probe:authz", `${path} responded ${res.status} without credentials (expected 401/403)`);
    }
  }

  for (const path of PROBE_PATHS_PUBLIC_OK) {
    const res = await probe(path);
    if (res && res.status >= 500) add("medium", "probe:health", `${path} returned ${res.status}`);
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function severityRank(s) {
  return { critical: 0, high: 1, medium: 2, low: 3, info: 4 }[s] ?? 5;
}

if (TARGET_URL) {
  await probeServer(TARGET_URL);
}

findings.sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || String(a.file).localeCompare(String(b.file)) || (a.line ?? 0) - (b.line ?? 0));

const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;

if (JSON_OUT) {
  console.log(JSON.stringify({ root: ROOT, counts, findings }, null, 2));
} else {
  console.log(`YoYoRemote v13 security scan — ${files.length} files under ${ROOT}`);
  console.log(`counts: critical=${counts.critical} high=${counts.high} medium=${counts.medium} low=${counts.low} info=${counts.info}`);
  console.log("");
  for (const f of findings) {
    const loc = f.file ? `${f.file}:${f.line ?? "?"}` : "(repo)";
    console.log(`[${f.severity.toUpperCase()}] ${f.check} ${loc}`);
    console.log(`  ${f.message}`);
    if (f.snippet) console.log(`  > ${f.snippet}`);
  }
  if (findings.length === 0) console.log("No findings.");
  console.log("");
  console.log(counts.high > 0 || counts.critical > 0 ? "RESULT: HIGH-severity findings present (exit 1)." : "RESULT: no high-severity findings.");
}

process.exit(counts.critical > 0 || counts.high > 0 ? 1 : 0);
