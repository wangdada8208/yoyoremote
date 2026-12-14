/**
 * v13 legal/brand audit tests. Run: TMPDIR=/tmp node --test test/v13-legal.test.ts
 * NEEDS COUNSEL REVIEW — engineering checks only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

test("license classification logic", async () => {
  const mod: any = await import(pathToFileURL(join(root, "scripts/v13-license-scan.mjs")).href);
  assert.equal(mod.classifyLicense("MIT"), "permissive");
  assert.equal(mod.classifyLicense("Apache-2.0"), "permissive");
  assert.equal(mod.classifyLicense("BSD-3-Clause"), "permissive");
  assert.equal(mod.classifyLicense("MPL-2.0"), "weak-copyleft");
  assert.equal(mod.classifyLicense("LGPL-2.1"), "weak-copyleft");
  assert.equal(mod.classifyLicense("GPL-3.0"), "strong-copyleft");
  assert.equal(mod.classifyLicense("AGPL-3.0"), "strong-copyleft");
  assert.equal(mod.classifyLicense("SSPL-1.0"), "strong-copyleft");
  assert.equal(mod.classifyLicense(undefined), "unknown");
  assert.equal(mod.classifyLicense("SomeCustomLicense"), "unknown");
});

test("brand scan fixtures classify user-visible vs internal vs wire", async () => {
  const mod: any = await import(pathToFileURL(join(root, "scripts/v13-brand-audit.mjs")).href);
  const dir = mkdtempSync(join(tmpdir(), "v13-brand-"));
  try {
    mkdirSync(join(dir, "apps/controller"), { recursive: true });
    writeFileSync(join(dir, "apps/controller/manifest.json"), JSON.stringify({ description: "Based on UU Remote 4.50 parity" }) + "\n");
    writeFileSync(join(dir, "apps/controller/app.js"), "// UU Remote parity comment\nconst x = 1;\n");
    mkdirSync(join(dir, "packages/protocol/src"), { recursive: true });
    writeFileSync(join(dir, "packages/protocol/src/x.ts"), "export const EV = \"uuyc_theme_changed\";\n");
    const res = mod.scanRoot(dir);
    const uv = res.hits.filter((h: any) => h.classification === "user-visible");
    const internal = res.hits.filter((h: any) => h.classification === "internal");
    assert.ok(uv.length >= 1, "manifest hit is user-visible");
    assert.ok(uv.some((h: any) => h.file.includes("manifest")), "manifest flagged");
    assert.ok(internal.length >= 1, "comment hit is internal");
    const report = mod.buildReport(res);
    assert.match(report, /NEEDS COUNSEL REVIEW/);
    assert.match(report, /User-visible/);
    const patches = mod.buildPatchList(res.hits);
    assert.match(patches, /brand-fix|UU Remote|manifest/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("both scripts run in dry mode on real repo", () => {
  const env = { ...process.env, TMPDIR: "/tmp" };
  const b = execFileSync("node", [join(root, "scripts/v13-brand-audit.mjs"), "--dry-run"], { cwd: root, env, encoding: "utf8", timeout: 60000 });
  assert.match(b, /brand-audit:/);
  const l = execFileSync("node", [join(root, "scripts/v13-license-scan.mjs"), "--dry-run"], { cwd: root, env, encoding: "utf8", timeout: 60000 });
  assert.match(l, /license-scan:/);
  assert.match(l, /strong=/);
});

test("generated legal artifacts exist", () => {
  for (const f of [
    "THIRD_PARTY_LICENSES.md", "NOTICE",
    "docs/legal/brand-audit-report.md", "docs/legal/brand-fix-patches.md",
    "docs/legal/CLEAN-ROOM-STATEMENT.md", "docs/legal/TERMS-OF-SERVICE.template.md",
    "docs/legal/PRIVACY-POLICY.template.md", "docs/legal/ACCEPTABLE-USE.template.md",
    "docs/legal/TRADEMARK-NOTES.md", "docs/legal/EXPORT-AND-ENCRYPTION.md",
    "docs/legal/LAUNCH-LEGAL-CHECKLIST.md",
  ]) assert.ok(existsSync(join(root, f)), `${f} exists`);
  const tpl = readFileSync(join(root, "THIRD_PARTY_LICENSES.md"), "utf8");
  assert.match(tpl, /NEEDS COUNSEL REVIEW/);
  assert.match(tpl, /ffmpeg/i);
  assert.match(tpl, /H\.264/);
});

test("license scan on fixture flags GPL", async () => {
  const mod: any = await import(pathToFileURL(join(root, "scripts/v13-license-scan.mjs")).href);
  const dir = mkdtempSync(join(tmpdir(), "v13-lic-"));
  try {
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "": { name: "x" }, "node_modules/foo": { name: "foo", version: "1.0.0", license: "GPL-3.0" }, "node_modules/bar": { name: "bar", version: "2.0.0", license: "MIT" } } }));
    const res = mod.scanLicenses(dir);
    assert.equal(res.summary["strong-copyleft"], 1);
    assert.equal(res.summary["permissive"], 1);
    const md = mod.buildThirdPartyMd(res);
    assert.match(md, /Flagged/);
    assert.match(md, /foo/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
