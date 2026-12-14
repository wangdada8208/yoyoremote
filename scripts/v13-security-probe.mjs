#!/usr/bin/env node
/**
 * YoYoRemote v13 — standalone black-box security probe.
 *
 * Runs read-only checks against a LIVE server (staging or local):
 * ops endpoints, metrics auth, security headers, CORS, request-id,
 * assist/info leak, and anonymous-surface checks. Prints a PASS/FAIL table
 * and exits non-zero if any check fails.
 *
 * Usage:
 *   node scripts/v13-security-probe.mjs --url http://localhost:8787 \
 *     [--metrics-token TOKEN] [--allowed-origin https://app.example.com] \
 *     [--device-id <uuid>] [--timeout-ms 8000]
 *
 * Notes:
 *  - --metrics-token: when given, /metrics + /api/metrics must return 200 with
 *    it (and 401/403 without). When omitted, only the anonymous-rejection side
 *    is asserted IF the server has a token configured; a 200 anon result is
 *    reported as FAIL with a hint to pass --metrics-token (a server with no
 *    token configured that still exposes metrics anonymously is a finding).
 *  - --allowed-origin: origin expected to be allowlisted via YOYO_CORS_ORIGINS.
 *    Default: https://allowed.example (matches tests); adjust to your deploy.
 *  - --device-id: when given, checks assist/info does not leak deviceCode/PIN.
 */
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    "metrics-token": { type: "string" },
    "allowed-origin": { type: "string", default: "https://allowed.example" },
    "device-id": { type: "string" },
    "timeout-ms": { type: "string", default: "8000" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help || !values.url) {
  console.error(`Usage: node scripts/v13-security-probe.mjs --url <baseUrl> [--metrics-token T] [--allowed-origin O] [--device-id UUID]`);
  process.exit(values.help ? 0 : 2);
}
const BASE = values.url.replace(/\/+$/, "");
const TIMEOUT = Number(values["timeout-ms"]) || 8000;
const results = [];
function report(name, pass, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
async function req(path, init = {}) {
  const r = await fetch(`${BASE}${path}`, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
  const text = await r.text().catch(() => "");
  return { status: r.status, headers: r.headers, text };
}
function deepHasKey(value, keys) {
  if (Array.isArray(value)) return value.some((v) => deepHasKey(v, keys));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([k, v]) => keys.includes(k) || deepHasKey(v, keys));
  }
  return false;
}

// --- A. Ops ---------------------------------------------------------------
try {
  const hz = await req("/healthz");
  report("A1 GET /healthz == 200", hz.status === 200, `status=${hz.status}`);
} catch (e) { report("A1 GET /healthz == 200", false, String(e)); }
try {
  const rz = await req("/readyz");
  report("A2 GET /readyz == 200", rz.status === 200, `status=${rz.status}`);
} catch (e) { report("A2 GET /readyz == 200", false, String(e)); }

const metricsToken = values["metrics-token"];
try {
  const anon = await req("/metrics");
  report("A3 /metrics anonymous rejected (401/403)", anon.status === 401 || anon.status === 403, `status=${anon.status}`);
  if (metricsToken) {
    const ok = await req("/metrics", { headers: { authorization: `Bearer ${metricsToken}` } });
    const prom = /^# (HELP|TYPE) /m.test(ok.text) && /^yoyoremote_\w+/m.test(ok.text);
    report("A4 /metrics with token == 200 Prometheus text", ok.status === 200 && prom && /text\/plain/.test(ok.headers.get("content-type") ?? ""),
      `status=${ok.status} ct=${ok.headers.get("content-type")}`);
  } else {
    report("A4 /metrics with token == 200 Prometheus text", false, "skipped: pass --metrics-token");
  }
} catch (e) { report("A3/A4 /metrics", false, String(e)); }

try {
  const legacy = await req("/api/metrics");
  report("A5 legacy /api/metrics not anonymous (401/403)", legacy.status === 401 || legacy.status === 403, `status=${legacy.status}`);
} catch (e) { report("A5 legacy /api/metrics not anonymous", false, String(e)); }

let healthBody = null;
try {
  const h = await req("/api/health");
  try { healthBody = JSON.parse(h.text); } catch {}
  report("A6 /api/health has x-request-id", Boolean(h.headers.get("x-request-id")), `status=${h.status}`);
  const flags = ["v10", "v11", "v12", "v13"].filter((f) => healthBody?.[f] === true);
  report("A7 /api/health v10..v13 flags true", flags.length === 4 && h.status === 200, `flags=${flags.join(",") || "none"}`);
} catch (e) { report("A6/A7 /api/health", false, String(e)); }

// --- B. Headers + CORS ------------------------------------------------------
const REQUIRED_HEADERS = ["content-security-policy", "strict-transport-security", "x-content-type-options", "referrer-policy", "permissions-policy"];
for (const [label, path] of [["B1 /", "/"], ["B2 /api/health", "/api/health"]]) {
  try {
    const r = await req(path);
    const missing = REQUIRED_HEADERS.filter((n) => !r.headers.get(n));
    report(`${label} security headers present`, r.status === 200 && missing.length === 0,
      missing.length ? `missing=${missing.join(",")}` : `status=${r.status}`);
  } catch (e) { report(`${label} security headers present`, false, String(e)); }
}
try {
  const evil = await req("/api/health", { headers: { origin: "https://evil.example" } });
  const acao = evil.headers.get("access-control-allow-origin");
  report("B3 CORS never '*'/evil-reflected", acao === null || (acao !== "*" && acao !== "https://evil.example"), `acao=${acao}`);
  const allowed = values["allowed-origin"];
  const ok = await req("/api/health", { headers: { origin: allowed } });
  report("B4 CORS allowed origin echoed exactly", ok.headers.get("access-control-allow-origin") === allowed,
    `acao=${ok.headers.get("access-control-allow-origin")} (origin=${allowed})`);
  const preBad = await req("/api/login", {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
  });
  const acaoBad = preBad.headers.get("access-control-allow-origin");
  report("B5 preflight from disallowed origin rejected", preBad.status === 403 || acaoBad === null || (acaoBad !== "*" && acaoBad !== "https://evil.example"),
    `status=${preBad.status} acao=${acaoBad}`);
} catch (e) { report("B3-B5 CORS", false, String(e)); }

// --- C/D anonymous-surface spot checks --------------------------------------
try {
  const audit = await req("/api/v1/security/audit/export");
  report("C1 audit export requires auth (401)", audit.status === 401 || audit.status === 403, `status=${audit.status}`);
} catch (e) { report("C1 audit export requires auth", false, String(e)); }

if (values["device-id"]) {
  try {
    const r = await req(`/api/v1/assist/info/${encodeURIComponent(values["device-id"])}`);
    let body = null;
    try { body = JSON.parse(r.text); } catch {}
    const leaked = body && deepHasKey(body, ["deviceCode", "temporaryPin", "formattedCode"]);
    report("C2 assist/info does not leak deviceCode/PIN anonymously", !leaked, `status=${r.status}`);
  } catch (e) { report("C2 assist/info leak check", false, String(e)); }
} else {
  report("C2 assist/info does not leak deviceCode/PIN anonymously", false, "skipped: pass --device-id <uuid>");
}

try {
  const qa = await req("/api/v1/quick-assist/connect", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "000000000", guestName: "probe" }),
  });
  report("C3 quick-assist connect rejects garbage code (not 200/202)", ![200, 202].includes(qa.status), `status=${qa.status}`);
} catch (e) { report("C3 quick-assist connect rejects garbage code", false, String(e)); }

// --- Summary ------------------------------------------------------------------
const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} checks passed against ${BASE}`);
if (passed !== results.length) {
  console.log("FAILURES:");
  for (const r of results.filter((r) => !r.pass)) console.log(`  - ${r.name}${r.detail ? ` (${r.detail})` : ""}`);
  process.exit(1);
}
process.exit(0);
