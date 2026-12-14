#!/usr/bin/env node
/**
 * v13-brand-audit.mjs — scan for third-party marks in user-visible surfaces.
 * NEEDS COUNSEL REVIEW — engineering aid only, not legal advice.
 *
 * Usage:
 *   node scripts/v13-brand-audit.mjs [--json] [--root DIR] [--dry-run] [--fixtures DIR]
 *   --dry-run  print summary only, do not write report files, exit 0 unless --strict
 * Exits non-zero if any user-visible hit remains (unless --dry-run without --strict).
 */
import { readdirSync, readFileSync, existsSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join, relative, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARKS = [
  { re: /UU[\s-]?Remote/i, mark: "UU Remote", replacement: "a reference remote-desktop product" },
  { re: /UU远程/, mark: "UU远程", replacement: "远程桌面" },
  { re: /网易UU/, mark: "网易UU", replacement: "远程桌面" },
  { re: /网易/, mark: "网易", replacement: "(remove vendor name)" },
  { re: /NetEase/i, mark: "NetEase", replacement: "(remove vendor name)" },
  { re: /\buuyc\b/i, mark: "uuyc", replacement: "yoyo" },
  { re: /\buuyc-/i, mark: "uuyc-", replacement: "yoyo-" },
  { re: /\buuyc_/i, mark: "uuyc_", replacement: "yoyo_" },
  { re: /GameViewer/i, mark: "GameViewer", replacement: "the reference viewer" },
  { re: /\bNemu\b/, mark: "Nemu", replacement: "(remove third-party emulator mark)" },
  { re: /uuremote/i, mark: "uuremote", replacement: "yoyoremote" },
  { re: /UUYCBridge/i, mark: "UUYCBridge", replacement: "YoYoBridge" },
  { re: /UURemoteHelper/i, mark: "UURemoteHelper", replacement: "(remove vendor helper name)" },
];

const SKIP_DIRS = new Set([".git", ".re", "node_modules", "shots", ".opencode", ".data", "dist", "build", ".gradle", "www"]);
const TEXT_EXT = new Set([".ts", ".js", ".mjs", ".cjs", ".json", ".md", ".html", ".css", ".txt", ".yml", ".yaml", ".sh", ".ps1", ".nsi", ".plist", ".service", ".toml", ".xml", ".svg", ".webmanifest", ""]);
const USER_VISIBLE_PATHS = [/^apps\/controller\//, /^apps\/desktop-shell\//, /^packages\/cli\//, /^packages\/desktop\//, /^deploy\//, /^README/, /^scripts\/install-/, /manifest/, /electron-builder/];

// internal: comment-only lines, test assertions about absence, evidence references
function classify(file, lineText, lineNo) {
  const rel = file;
  // wire-protocol identifier: event names, protocol type strings, custom events
  if (/CustomEvent\(|dispatchEvent\(|"[a-z_]*uuyc|event.*uuyc|uuyc_theme|uuyc_/.test(lineText)) return "wire-protocol";
  if (/packages\/protocol\//.test(rel) && !/\/\*/.test(lineText.trim()) && !lineText.trim().startsWith("*") && !lineText.trim().startsWith("//"))
    return "wire-protocol";
  const trimmed = lineText.trim();
  const isCommentOnly = trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") || trimmed.startsWith("#") || trimmed.startsWith("<!--");
  const isTestAbsence = /^test\//.test(rel) && (/assert\.ok\(!/.test(lineText) || /must not/.test(lineText));
  const isDocInternal = /^docs\/(?!legal\/)/.test(rel) && !/^docs\/legal\//.test(rel);
  const isUserVisiblePath = USER_VISIBLE_PATHS.some((r) => r.test(rel));

  // Runtime error/help/tray/window strings in packages/cli, desktop, controller UI code (non-comment)
  if (isUserVisiblePath && !isCommentOnly) {
    // Strings likely shown: template literals with error/help/title, manifest fields, tray text
    if (/manifest/.test(rel) || /electron-builder/.test(rel) || /\.(nsi|plist|service)$/.test(rel))
      return "user-visible";
    if (/throw new Error|console\.|usage|help|title|label|textContent|innerHTML|placeholder|aria-label|description/.test(lineText))
      return "user-visible";
    // In controller JS, non-comment string literals are generally user-visible or wire; mark user-visible for UI files
    if (/^apps\/controller\//.test(rel) && /["'`]/.test(lineText)) return "user-visible";
    if (/^packages\/(cli|desktop)\//.test(rel)) return "user-visible";
    if (/^README/.test(rel) || /^deploy\//.test(rel) || /^scripts\/install-/.test(rel)) return "user-visible";
    return "internal";
  }
  if (isTestAbsence) return "internal";
  if (isCommentOnly) return "internal";
  if (isDocInternal) return "internal";
  // Default: in shipped code paths, treat non-comment as review; tests/internal docs ok
  if (/^(test|scripts\/.*test)/.test(rel)) return "internal";
  // packages/agent server etc: error strings can leak to users via protocol reason fields
  if (/reason:|message:|throw new Error/.test(lineText)) return "user-visible";
  return "internal";
}

export function scanRoot(root, opts = {}) {
  const hits = [];
  function walk(dir, relBase) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (rel === "docs/legal") continue;
        if (rel.startsWith("shots")) continue;
        walk(join(dir, e.name), rel);
      } else if (e.isFile()) {
        if (rel.startsWith("docs/re-deep-audit")) continue;
        if (rel.startsWith("docs/legal")) continue;
        if (rel === "scripts/v13-brand-audit.mjs" || rel === "scripts/v13-license-scan.mjs") continue;
        if (rel === "test/v13-legal.test.ts") continue;
        if (rel === "docs/legal/brand-audit-report.md" || rel === "docs/legal/brand-fix-patches.md") continue;
        const ext = extname(e.name).toLowerCase();
        if (!TEXT_EXT.has(ext) && e.name !== "NOTICE" && e.name !== "THIRD_PARTY_LICENSES.md") continue;
        let text;
        try { text = readFileSync(join(dir, e.name), "utf8"); } catch { continue; }
        if (text.includes("\0")) continue;
        const lines = text.split(/\r?\n/);
        lines.forEach((line, idx) => {
          for (const m of MARKS) {
            if (m.re.test(line)) {
              const cls = classify(rel, line, idx + 1);
              hits.push({ file: rel, line: idx + 1, mark: m.mark, classification: cls, text: line.trim().slice(0, 240), replacement: m.replacement });
              break; // one hit per line
            }
          }
        });
      }
    }
  }
  walk(root, "");
  hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const summary = {};
  for (const h of hits) summary[h.classification] = (summary[h.classification] || 0) + 1;
  return { hits, summary, total: hits.length };
}

export function buildPatchList(hits) {
  const byFile = new Map();
  for (const h of hits.filter((x) => x.classification === "user-visible" || x.classification === "wire-protocol")) {
    if (!byFile.has(h.file)) byFile.set(h.file, []);
    byFile.get(h.file).push(h);
  }
  let md = `# Brand fix patches — NEEDS COUNSEL REVIEW\n\n> Generated by \`scripts/v13-brand-audit.mjs\`. Apply per-file; do not blanket-replace wire-protocol identifiers without a protocol version bump + compat plan.\n\n`;
  if (!byFile.size) md += "_No user-visible or wire-protocol hits._\n";
  for (const [file, list] of [...byFile.entries()].sort()) {
    md += `## ${file}\n\n`;
    for (const h of list) {
      md += `- L${h.line} [${h.classification}] mark: \`${h.mark}\` → suggested: \`${h.replacement}\`\n  \`\`\`\n  ${h.text}\n  \`\`\`\n`;
    }
    md += "\n";
  }
  return md;
}

export function buildReport(result) {
  const uv = result.hits.filter((h) => h.classification === "user-visible");
  let md = `# Brand audit report — NEEDS COUNSEL REVIEW\n\nGenerated by \`scripts/v13-brand-audit.mjs\`. Engineering aid only; not legal advice. Confirm every replacement with counsel before shipping.\n\n`;
  md += `Total hits: ${result.total} | user-visible: ${result.summary["user-visible"] || 0} | internal: ${result.summary["internal"] || 0} | wire-protocol: ${result.summary["wire-protocol"] || 0}\n\n`;
  md += `## User-visible (must fix)\n\n`;
  if (!uv.length) md += "_None._\n\n";
  for (const h of uv) md += `- \`${h.file}:${h.line}\` [${h.mark}] → \`${h.replacement}\` — ${h.text}\n`;
  md += `\n## Wire-protocol (review — compat risk)\n\n`;
  const wp = result.hits.filter((h) => h.classification === "wire-protocol");
  if (!wp.length) md += "_None._\n\n";
  for (const h of wp) md += `- \`${h.file}:${h.line}\` [${h.mark}] — ${h.text}\n`;
  md += `\n## Internal (evidence/comments/tests — generally ok, keep out of shipped UI)\n\n`;
  for (const h of result.hits.filter((x) => x.classification === "internal")) md += `- \`${h.file}:${h.line}\` [${h.mark}] — ${h.text}\n`;
  return md;
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const dry = args.includes("--dry-run");
  const strict = args.includes("--strict");
  const rootIdx = args.indexOf("--root");
  const root = rootIdx >= 0 ? resolve(args[rootIdx + 1]) : resolve(join(fileURLToPath(import.meta.url), "..", ".."));
  const result = scanRoot(root);
  const uvCount = result.summary["user-visible"] || 0;
  if (json) console.log(JSON.stringify(result, null, 2));
  else console.log(`brand-audit: total=${result.total} user-visible=${uvCount} internal=${result.summary["internal"] || 0} wire-protocol=${result.summary["wire-protocol"] || 0}`);
  if (!dry) {
    const legalDir = join(root, "docs/legal");
    mkdirSync(legalDir, { recursive: true });
    writeFileSync(join(legalDir, "brand-audit-report.md"), buildReport(result));
    writeFileSync(join(legalDir, "brand-fix-patches.md"), buildPatchList(result.hits));
    console.log(`wrote docs/legal/brand-audit-report.md and docs/legal/brand-fix-patches.md`);
  }
  if (uvCount > 0 && (strict || !dry)) process.exit(1);
  if (uvCount > 0 && dry && strict) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) main();
