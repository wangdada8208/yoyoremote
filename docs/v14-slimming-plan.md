# YoYoRemote v14 — Ruthless Slimming & Dead-Code Audit (Wave 1, read-only)

> **Verdict up front: deleting half the codebase without breaking anything is arithmetically
> impossible under the stated constraints.** The honest, evidence-backed safe target is
> **11,698 LOC strict-safe (5.8% of all code, 7.8% of non-test code)**, or **12,155 LOC (6.0% / 8.1%)**
> including one documented-but-untested security script. A further ~3,194–6,992 LOC is available only as
> cosmetic comment-trimming (Tier 2b). Everything else is locked by tests, runtime wiring, or CI.
> No code was deleted in this wave; this document is the Wave-2 execution plan.

Baseline = tracked code at HEAD `7d237d5` (`git ls-files packages apps scripts test`, extensions
`.ts .js .mjs .css .html .c .h .m .sh .ps1`; `node_modules/`, `dist/`, `.git/` excluded).
Untracked peer files (`packages/server/src/v14-arena-*.ts`, `scripts/v14-*.mjs` — in-flight arena
candidates created by sibling Wave-1 agents during this audit) are **excluded** from all baseline
numbers below; baseline is `git ls-files` tracked content only, so it is immune to their arrival.

## 0. Baseline inventory (exact)

| Area | LOC | Files |
|---|---:|---:|
| `packages/server/` | 19,954 | — |
| `packages/agent/` | 49,454 | — |
| `packages/protocol/` | 7,390 | 9 |
| `packages/cli/` | 2,603 | 2 |
| `packages/desktop/` | 3,541 | 6 |
| `packages/native-core/` | 6,624 | 14 |
| **packages/ subtotal** | **89,566** | **97** |
| `apps/controller/` | 41,895 | 39 |
| `apps/mobile-android/` | 221 | 1 |
| **apps/ subtotal** | **42,116** | **40** |
| `scripts/` | 18,417 | 40 |
| **Non-test code** | **150,099** | **177** |
| `test/` (`test/**/*.test.ts`, 98 files) | 52,481 | 98 |
| **TOTAL code** | **202,580** | **275** |

By extension (working tree, same shape): `.ts` 145,611 · `.js` 36,530 · `.mjs` 10,637 ·
`.css` 4,604 · `.c` 3,715 · `.sh` 979 · `.m` 913 · `.html` 765 · `.ps1` 484.

Method: static import graph (regex over `from/import()/require` + HTML `src/href`) rooted at the
5 runtime entries (`server/index.ts`, `agent/index.ts`, `cli/index.ts`, `desktop/index.ts`,
`controller/index.html`); word-boundary "is this exported name mentioned in any *other* file"
search over the full corpus (code + Markdown + JSON + YAML — deliberately conservative: a doc
mention counts as a use); helper-definition census; comment/blank census. No tests were run
(read-only wave, per brief). Span estimates for dead definitions measure definition → next
top-level declaration (capped at 600 lines) and carry roughly ±20% error; Wave 2 must re-verify
each one individually before deleting.

## 1. Tier 1 — Zero-risk deletions (11,463 LOC strict + 457 conditional)

### 1a. Legacy scripts referenced only by `package.json` (or by nothing) — 11,044 LOC

Every file below was checked for references in `test/`, `.github/`, `packages/`, `apps/`, and
sibling scripts. **None is imported, executed, or asserted by any test or CI job.** Their only
reference is a `package.json` npm-script entry (21 entries, listed in §5) or nothing at all.
Deleting them + their npm entries cannot break `test/**/*.test.ts`,
`scripts/v11-real-chromium-e2e.mjs`, `scripts/v13-xplat-smoke.mjs`, or any shipped runtime feature.
Caveat, honestly stated: these are manual dev/benchmark harnesses — deleting them removes manual
regression coverage outside the test suite, which is precisely why they are *safe*, not *free*.

| LOC | File | Only reference |
|---:|---|---|
| 1,217 | `scripts/v10-real-chromium-e2e.mjs` | `e2e:v10:chromium` (superseded by v11 kept harness) |
| 1,052 | `scripts/v8-security-fuzz.ts` | `test:v8:fuzz` |
| 1,032 | `scripts/v9-e2e.ts` | `e2e:v9` |
| 1,014 | `scripts/v8-e2e.ts` | `e2e:v8` |
| 880 | `scripts/ui-v9-test.mjs` | `ui:test:v9` |
| 847 | `scripts/ui-v8-test.mjs` | `ui:test:v8` |
| 523 | `scripts/v10-native-bench.ts` | `bench:v10` |
| 420 | `scripts/v3-e2e.ts` | `e2e:v3` |
| 410 | `scripts/ui-dom-test.mjs` | `ui:test` |
| 383 | `scripts/v2-e2e.ts` | `e2e:v2` |
| 378 | `scripts/v6-e2e.ts` | `e2e:v6` |
| 323 | `scripts/ui-v6-test.mjs` | `ui:test:v6` |
| 312 | `scripts/v4-e2e.ts` | `e2e:v4` |
| 304 | `scripts/v5-e2e.ts` | `e2e:v5` |
| 282 | `scripts/e2e.ts` | `e2e` |
| 270 | `scripts/ui-v3-test.mjs` | `ui:test:v3` |
| 252 | `scripts/benchmark.ts` | `bench` |
| 245 | `scripts/ui-v2-test.mjs` | `ui:test:v2` |
| 238 | `scripts/ui-v5-test.mjs` | `ui:test:v5` |
| 207 | `scripts/v9-weaknet-bench.ts` | `bench:v9` |
| 160 | `scripts/v13-security-probe.mjs` | **nothing** (no pkgjson/test/CI/docs; overlaps 1b) |
| 111 | `scripts/session.ts` | **nothing** |
| 108 | `scripts/reconnect-test.mjs` | `test:reconnect` |
| 76 | `scripts/smoke.ts` | **nothing** |
| **11,044** | **24 files** | |

### 1b. Conditional — 457 LOC, needs a human decision

| LOC | File | Why conditional |
|---:|---|---|
| 457 | `scripts/v13-security-scan.mjs` | Zero test/CI/pkgjson references, **but** it is the documented release gate in 4 docs (`docs/security/SECURITY.md` "HIGH = block… run before release", `PENTEST-CHECKLIST.md`, `AUDIT-v13.md`, `THREAT-MODEL.md`, `HARDENING.md`). Deleting it is test-safe but silently downgrades a documented security process. Delete only together with a docs update naming its replacement (e.g. `v13-security-probe.mjs` + `test/v13-security*.test.ts`). |

### 1c. Truly dead definitions inside `packages/` — 97 exports, ≈419 LOC

Of 1,212 exported names in `packages/`+`apps/` never mentioned in any other file, refinement by
kind × in-file use shows most are **not** deletable (§3). The genuinely dead subset — mentioned
exactly once in the whole corpus (their own definition):

| Class | Exports | ≈LOC (span) |
|---|---:|---:|
| Value exports (function/const/class), single-mention | 78 | 351 |
| Type/interface exports, single-mention | 19 | 68 |
| **Total** | **97** | **419** |

Largest proven-dead examples (file:line): `protocol/src/types.ts` 8 values ≈65 LOC;
`agent/v11-display-privacy-wol.ts` 25 values ≈53 LOC; `server/v10-turn-server.ts` 9 ≈32 LOC;
`agent/ability-map.ts` 1 ≈31 LOC; `agent/input.ts` `isNativeWin32InputAvailable:465`,
`isNativeMacOsInputAvailable:649`; `agent/capture.ts` `isNativeWin32CaptureAvailable:733`,
`isNativeMacOsCaptureAvailable:880`; `agent/encoder.ts` `getLoadedNativeCore:72`.
Wave 2 must delete these one file at a time under the test suite — the span estimator, not
`tsc`, produced these numbers.

## 2. Tier 2 — Safe deduplication & consolidation (≈235 LOC, runtime only)

Counts below exclude Tier-1-deleted scripts (their copies vanish with §1a — never double-count)
and exclude `test/` (test code stays byte-identical by constraint).

| Duplicated helper | Copies (runtime) | Saving |
|---|---|---:|
| Protocol validators `isPlainObject/isString/isFiniteNumber/isNonEmptyString/isIntInRange/isNumInRange/hasV1/isHexSha256/opt*` — identical in `v6-types.ts:431`, `v7-types.ts:526`, `v8-types.ts:793`, `v9-types.ts:432`, `v11-types.ts:670` (~30–40 LOC each) | 5 files | **≈130** (one shared internal module + 5 import lines) |
| `sha256Hex` (`agent/v8-file-manager:1357`, `v12-updater-doctor:49`, `clipboard:53`, `v11-rich-clipboard:67`, `v8-plugin-sdk:242`, `v12-device-thumbnail:203`, `server/v8-guest-assist:380`, `server/v8-zero-trust:49`) | 8 | ≈24 |
| `clamp` (6 agent/server copies) + `clampInt` (4) | 10 | ≈28 |
| `safeEqual` (`server/auth:110`, `v13-security:56`, `v8-zero-trust:58`, `desktop/tray-daemon:51`) | 4 | ≈18 |
| `percentile` (`agent/v11-chroma444-abr:2058`, `v9-weaknet-harness:60`, controller `v11-perf-hud-pro:119`) | 3 | ≈20 |
| `authHeaders` runtime copies (`controller/app.js:272`, `v3-pro.js:64`) | 2 | ≈8 |
| Misc (`mulberry32` ×2 in agent, `readJson` has only 1 runtime copy at `server/index.ts:2709`) | — | ≈7 |
| **Tier 2 total** | | **≈235 LOC (0.2% of non-test)** |

Checked and **not** duplicated: `encodeFrame` — one `encodeMediaFrame` (`protocol/frame.ts:250`);
the lookalike `encodeFrameOnceWithFfmpeg` (`agent/v9-hw-encoder.ts:952`) is a different function.
CSS duplicate selectors are trivial: `style.css` `.hud-row` ×2, `v9-styles.css` `.v9-hw-card` ×3
(≈5 LOC). CSS files total 4,604 LOC with no cross-file duplication worth touching.

**Blocked Tier 2 (real duplication, but NOT counted safe):** controller v8 modules repeat DOM
helpers (`elOf/on/setAttr/docOf`, ~35 LOC × 5 files ≈140 LOC) — but UI tests load individual
controller files in isolation (`createEnv`/`loadUmdCjs` harnesses in 6 test files), so extracting
a shared global breaks those tests unless the harness changes; that violates "tests intact".
Likewise `sleep` (12 defs), `freePort` (8), `waitFor` (16), `connectWs` (10) are duplicated
across scripts/tests — Tier 1 removes the script copies; the test copies stay.

**Zero-LOC hygiene (not counted):** 281 value exports + 834 type exports are used *inside* their
own file but never outside it. Dropping the `export` keyword on those 1,115 names shrinks public
API surface for **0 LOC** — worth doing for cleanliness, claimed as 0 in all totals.
The 853 externally-unused type exports (≈8,291 span LOC) are mostly this internal-use set plus
the `@yoyoremote/protocol` barrel surface (`protocol/src/index.ts` is `export *`; consumers and
future tests import types from it) — deleting those definitions breaks internal code or the
protocol API. They are Tier 3, not savings.

### Tier 2b (conditional, cosmetic — excluded from core totals): comment trimming

Comment-start lines: `packages/` 10,647 · `apps/` 3,336 · `scripts/` 1,740 · `test/` 3,684.
Trimming verbose narrative headers in the giant files (§4) could yield ≈3,194 LOC at 30% of
packages comments, up to ≈6,992 LOC at 50% of packages+apps. **Not zero-risk:** 42 test files
use `readFileSync`, and UI tests substring-assert controller source text — every trimmed comment
in `apps/controller/` needs a per-string check first. Counted separately, never in Tier 1/2.

## 3. Tier 3 — Cannot be deleted without breaking tests/features (≈190,425 LOC)

Partition of the 202,580 baseline: Tier 1 strict 11,463 + Tier 2 ≈235 + remainder below =
202,580. The remainder **must stay** under the brief's constraints:

| Locked block | LOC | Evidence |
|---|---:|---|
| `test/**/*.test.ts` | 52,481 | Must stay 100% by definition — the single largest locked block. |
| Runtime-reachable `packages/`+`apps/` | ≈122,854 reachable from the 5 entries | Import graph from `server/agent/cli/desktop/index.ts` + `controller/index.html`. Includes every module `agent/index.ts` (~30 imports) and `server/index.ts` wire in. |
| Keep-scripts | 6,916 | `v11-real-chromium-e2e.mjs` 1,589 + `v13-xplat-smoke.mjs` 796 (brief keepers); `bundle-runtime.mjs`/`gen-icons.mjs` (CI `release-desktop.yml` + asserted by `v13-release-pipeline.test.ts`); `yrp-dissector.ts` 643 (imported by `v5-dissector`/`v10-live-codec-stream` tests); `v13-load-test/netem/soak/license-scan/brand-audit/build-apk-remote` (imported/executed by `v13-loadtools`, `v13-legal`, `v13-mobile` tests); `install-{linux,macos,windows}` (asserted by `v9-installers.test.ts`); `install-drivers-win.ps1` (operator tool documented in `docs/drivers.md`, driven by `v13-driver-manager`). |
| Test-only-imported, test-locked modules | 3,361 | `desktop/installer-engine.ts` 998, `autostart.ts` 771, `tcc-permissions.ts` 663 — **not imported by `desktop/index.ts` at all** (only tray-daemon/tray-ui are), but imported directly by `v9-installers`/`v9-desktop-os` tests. Deleting them breaks those tests; wiring them in is feature work. Same class: `native-core/x11-hid.ts` 311, `win32.ts` 328, `macos.ts` 290 (test-imported wrappers over the C addons). |
| Protocol version types | 5,060 | `v6-types` 693 + `v7-types` 876 + `v8-types` 1,425 + `v9-types` 782 + `v11-types` 1,284 — all barrel-exported, each with a dedicated test (`v6/v7/v8/v9/v11-protocol.test.ts`). Wire-compat surface, not legacy dead code. |
| Controller (all 39 files) | 41,895 | **No orphan found:** every JS/CSS file is `<script>/<link>`-loaded by `index.html`, `sw.js` is registered at `app.js:2742`, both manifests are linked (`index.html:10-11`; the duplicate pair 53+100 LOC differs in content and both are asserted by PWA tests — consolidation is a product call, ≈53 LOC at stake). |
| Native C/ObjC + build scripts | 6,624 | `src/*.c/.m` (4,628) are string-referenced by `build.mjs`/`build-win32.mjs`/`build-macos.mjs` + `package.json build:native` + CI — unreachable by TS import graph by design, alive at build time. |
| Dual implementations, both wired | — | `store.ts` 895 wraps `v13-store.ts` 1,801 (legacy-JSON fallback backend — deleting either changes default storage); `pty-mux.ts` 293+`pty.ts` 69 **and** `v8-pty-mux.ts` 531 both imported by `agent/index.ts:56,181`; `abr.ts` 139 **and** `v11-chroma444-abr.ts` 2,447 both imported; `capture.ts` 1,066 **and** `v9-native-capture.ts` 1,345 both imported. Consolidating any pair is a feature/risk decision, not a safe deletion. |
| Internal-use types/values | ≈8,642 span | 834 types + 281 values used inside their own files (§2) — definitions must stay even though the `export` can go. |

Also **not** dead despite zero TS-import reachability: `apps/mobile-android/build-apk.sh` 221
(`build:mobile:dry-run` + 19 test references) and the arena files (excluded from baseline, §0).

## 4. Top-10 giant files: safe cut vs must-stay

| LOC | File | Comment lines | Safe cut (≈50% comments + proven-dead defs) | Must stay |
|---:|---|---:|---:|---|
| 6,761 | `packages/agent/src/index.ts` | 703 | ≈350 (comments) + ~0 dead | ≈6,411 (94.8%) — runtime root wiring ~30 modules; covered by agent-wiring tests |
| 5,671 | `apps/controller/app.js` | 486 | ≈243 (comments, test-string-check first) | ≈5,428 (95.7%) — loaded last by `index.html`, registers `sw.js`, globals for all controller modules |
| 3,022 | `packages/server/src/hub.ts` | 250 | ≈125 (comments) | ≈2,897 (95.9%) — wired by `server/index.ts`; its 672 LOC of "unused-external" exports are internal-use types/options |
| 2,906 | `packages/agent/src/v11-display-privacy-wol.ts` | 319 | ≈160 + 53 dead values + 3 dead types | ≈2,690 (92.6%) — imported by agent index, `v11-display-privacy-wol.test.ts` (911 LOC) |
| 2,729 | `packages/server/src/index.ts` | 166 | ≈85 (comments) | ≈2,644 (96.9%) — server entry root; sole runtime `readJson` |
| 2,447 | `packages/agent/src/v11-chroma444-abr.ts` | 230 | ≈115 + 4 dead | ≈2,328 (95.1%) — agent-wired, dedicated test |
| 2,290 | `packages/agent/src/v11-input-pen-macro.ts` | 225 | ≈112 + 8 dead types | ≈2,170 (94.7%) |
| 2,220 | `packages/agent/src/v9-native-io-bridge.ts` | 224 | ≈112 + 18 dead | ≈2,090 (94.1%) |
| 2,169 | `packages/agent/src/v8-audio-edid-hw.ts` | 217 | ≈108 + 22 dead | ≈2,039 (94.0%) |
| 2,156 | `packages/agent/src/v8-host-daemon.ts` | 156 | ≈78 (comments) | ≈2,078 (96.4%) — 393 LOC of "unused-external" are internal-use types |

Even in the largest files, ≥92% is live code by this audit's measures. Giant ≠ dead; these files
are large because they are the wiring roots and feature modules the tests import directly.

## 5. Wave-2 execution checklist (in order, each step independently verifiable)

1. **Tier 1a scripts:** delete the 24 files in §1a; remove 21 `package.json` entries:
   `e2e`, `e2e:v2`, `e2e:v3`, `e2e:v4`, `e2e:v5`, `e2e:v6`, `e2e:v8`, `e2e:v9`, `e2e:v10:chromium`,
   `ui:test`, `ui:test:v2`, `ui:test:v3`, `ui:test:v5`, `ui:test:v6`, `ui:test:v8`, `ui:test:v9`,
   `test:reconnect`, `test:v8:fuzz`, `bench`, `bench:v9`, `bench:v10`.
   Verify: `node --test "test/**/*.test.ts"`, `node scripts/v11-real-chromium-e2e.mjs`,
   `node scripts/v13-xplat-smoke.mjs`.
2. **Tier 1c dead defs:** delete the 97 single-mention definitions file-by-file under the test
   suite (re-verify each span by eye first — the estimator is approximate).
3. **Tier 2 dedup:** protocol validators first (one shared internal module), then the §2 table.
4. **Tier 1b decision:** either keep `v13-security-scan.mjs`, or delete it *with* the 4 security
   docs updated in the same commit.
5. **Tier 2b (optional, last):** comment trims per-file, each grepped against test
   substring-assertions before touching.

## 6. The honest arithmetic vs "delete half"

| Bucket | LOC | % of 202,580 | % of 150,099 non-test |
|---|---:|---:|---:|
| Tier 1 strict (11,044 scripts + 419 dead defs) | 11,463 | 5.7% | 7.6% |
| Tier 1b conditional (`v13-security-scan.mjs`) | 457 | 0.2% | 0.3% |
| Tier 2 dedup | ≈235 | 0.1% | 0.2% |
| **Core safe total** | **11,698 strict / 12,155 with 1b** | **5.8% / 6.0%** | **7.8% / 8.1%** |
| Tier 2b comment trim (conditional ceiling) | 3,194–6,992 | +1.6–3.5% | +2.1–4.7% |
| **Absolute ceiling incl. 2b** | **≈14,900–19,100** | **≈7.4–9.5%** | **≈9.9–12.8%** |
| Tier 3 locked remainder | ≈190,425 | 94.0% | — |

Proof that 50% is unreachable without breaking the constraints: half of non-test code is 75,050
LOC. Tier 1+2 strict gives 11,698. Adding *every* comment-start line in packages+apps (13,983),
*every* keep-script (6,916, including the two brief-mandated harnesses), and the conditional scan
(457) reaches only ≈33,054 — still far short, and that is before counting the 52,481 test LOC
that must also stay to reach half of the *total* codebase (101,290). Reaching 50% necessarily
means deleting shipped runtime features
(§3 dual implementations, desktop test-only modules, protocol versions) **and** their tests.
That is a product-scope decision for the user, not a slimming audit finding.

## 7. Caveats

- Read-only audit: no tests were executed; "safe" means *statically unreferenced*, verified by
  import graph + full-corpus word search + manual checks of the desktop/native/script wiring.
  Wave 2 must run the full suite at each step (§5) — that run is the actual proof.
- Word-search used-ness is conservative (doc/comment mentions count as uses), so Tier 1c may
  *understate* dead code; span LOC may *overstate* individual deletions. Both errors are small
  against the 11,044 LOC of exact file deletions that dominate Tier 1.
- Controller/test-harness coupling (vm-loaded files, substring assertions on source text) is the
  main reason apps/ deduplication and comment trimming are classified conditional rather than safe.
