#!/usr/bin/env node
/**
 * YoYoRemote v13 — network-impairment E2E wrapper (Linux only).
 *
 * Applies Linux `tc netem` impairment profiles on the loopback device and,
 * for each profile, runs the REAL Chromium E2E (scripts/v11-real-chromium-e2e.mjs)
 * as a child process, then records whether WebRTC reached p2p_direct or fell
 * back (turn_relay / ws_relay), plus p2pFramesReceived / decodedVideoFrames
 * and the handshake time parsed from the child's metrics JSON.
 *
 * Profiles (see buildNetemParams):
 *   lan      1ms delay, no loss
 *   4g       40ms +/- 10ms jitter, 0.5% loss
 *   wifi     80ms +/- 30ms jitter, 2% loss   (congested Wi-Fi)
 *   lossy10  60ms, 10% loss
 *   3g       150ms, 1% loss, 2 Mbit/s rate limit
 *
 * ICE caveat (important): netem on `lo` sits on the path of EVERY loopback
 * packet, including ICE/STUN/TURN/DTLS and the WS signalling TCP. Two scopes:
 *   --scope udp (default): HTB root; only UDP traffic to ephemeral/STUN/TURN
 *     destination ports goes through the impaired netem class; TCP signalling
 *     rides an unimpaired default class. ICE can still negotiate, the media
 *     plane is what actually gets hurt.
 *   --scope all: root netem on all of `lo` (TCP included). This is the harsh
 *     version: expect ICE timeouts and ws_relay fallback on the bad profiles.
 *     Prefer --scope udp for media-path evidence.
 *
 * Requires Linux + root (or passwordless sudo: `sudo -n`). Refuses to run
 * otherwise. The qdisc is always removed afterwards (finally + SIGINT/SIGTERM).
 *
 * Run on the Instabox Linux VM:
 *   node scripts/v13-netem-e2e.mjs --profiles all --scope udp \
 *     --json-out /tmp/v13-netem.json --log-dir /tmp/v13-netem-logs
 *   node scripts/v13-netem-e2e.mjs --profiles 3g,lossy10 --relay 1   # forced TURN relay
 *
 * Exit codes: 0 = measurements collected for every profile (fallback under
 * impairment is a *result*, not a failure), 1 = a profile failed to execute
 * (tc error / child timeout / no metrics), 2 = setup error (not Linux, no
 * root/sudo, no tc). With --strict, exit 1 unless every profile reached the
 * expected transport (p2p_direct, or turn_relay when --relay 1).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const E2E_SCRIPT = join(ROOT, "scripts/v11-real-chromium-e2e.mjs");

// ---------------------------------------------------------------------------
// Pure profile/command builders (unit-tested by test/v13-loadtools.test.ts)
// ---------------------------------------------------------------------------

export const NETEM_PROFILES = Object.freeze({
  lan: Object.freeze({ label: "LAN", delayMs: 1, jitterMs: 0, lossPct: 0, rateMbit: null, note: "wired LAN baseline" }),
  "4g": Object.freeze({ label: "4G", delayMs: 40, jitterMs: 10, lossPct: 0.5, rateMbit: null, note: "LTE typical" }),
  wifi: Object.freeze({ label: "Congested Wi-Fi", delayMs: 80, jitterMs: 30, lossPct: 2, rateMbit: null, note: "congested 2.4GHz Wi-Fi" }),
  lossy10: Object.freeze({ label: "Lossy 10%", delayMs: 60, jitterMs: 0, lossPct: 10, rateMbit: null, note: "10% packet loss stress" }),
  "3g": Object.freeze({ label: "3G-like", delayMs: 150, jitterMs: 0, lossPct: 1, rateMbit: 2, note: "150ms, 1% loss, 2 Mbit/s cap" }),
});
export const NETEM_PROFILE_NAMES = Object.freeze(Object.keys(NETEM_PROFILES));

/** netem parameter string for a profile (without the rate limit). */
export function buildNetemParams(profile) {
  const p = typeof profile === "string" ? NETEM_PROFILES[profile] : profile;
  if (!p) throw new Error(`unknown netem profile: ${profile}`);
  const parts = [];
  if (p.delayMs > 0) parts.push(p.jitterMs > 0 ? `delay ${p.delayMs}ms ${p.jitterMs}ms` : `delay ${p.delayMs}ms`);
  if (p.lossPct > 0) parts.push(`loss ${p.lossPct}%`);
  return parts.join(" ");
}

/**
 * Full ordered tc command list (argv arrays, WITHOUT any sudo prefix) to
 * apply a profile. The runner executes each entry; teardown always starts
 * with a best-effort `qdisc del`.
 *
 * scope "all" + rate: netem's native `rate` option (kernel TBF under the hood).
 * scope "udp" + rate: HTB class rate on the impaired class (TBF cannot parent
 * a netem child; HTB rate is the classful equivalent).
 */
export function buildQdiscCommands(profileName, { device = "lo", scope = "udp" } = {}) {
  const profile = NETEM_PROFILES[profileName];
  if (!profile) throw new Error(`unknown netem profile: ${profileName}`);
  if (scope !== "udp" && scope !== "all") throw new Error(`unknown scope: ${scope} (expected udp|all)`);
  const netem = buildNetemParams(profile);

  if (scope === "all") {
    const rate = profile.rateMbit ? ` rate ${profile.rateMbit}mbit` : "";
    const impaired = netem || rate ? netem + rate : "delay 0ms";
    return [
      ["qdisc", "replace", "dev", device, "root", "netem", ...impaired.trim().split(/\s+/)],
    ];
  }

  // scope "udp": HTB root. Class 1:1 = unimpaired default (TCP signalling,
  // HTTP API, CDP). Class 1:2 = impaired (UDP media/ICE ports) + netem child.
  const impairedRate = profile.rateMbit ? `${profile.rateMbit}mbit` : "1000mbit";
  const cmds = [
    ["qdisc", "replace", "dev", device, "root", "handle", "1:", "htb", "default", "1"],
    ["class", "add", "dev", device, "parent", "1:", "classid", "1:1", "htb", "rate", "1000mbit", "ceil", "1000mbit"],
    ["class", "add", "dev", device, "parent", "1:", "classid", "1:2", "htb", "rate", impairedRate, "ceil", impairedRate],
  ];
  cmds.push([
    "qdisc", "add", "dev", device, "parent", "1:2", "handle", "10:", "netem",
    ...(netem ? netem.split(/\s+/) : ["delay", "0ms"]),
  ]);
  // UDP to ephemeral ports (32768-65535, mask 0x8000 => high bit set) ...
  cmds.push(["filter", "add", "dev", device, "protocol", "ip", "parent", "1:0", "prio", "1", "u32",
    "match", "ip", "protocol", "17", "0xff", "match", "u16", "dest-port", "0x8000", "0x8000", "flowid", "1:2"]);
  // ... and UDP to the default STUN/TURN port 3478.
  cmds.push(["filter", "add", "dev", device, "protocol", "ip", "parent", "1:0", "prio", "2", "u32",
    "match", "ip", "protocol", "17", "0xff", "match", "ip", "dport", "3478", "0xffff", "flowid", "1:2"]);
  return cmds;
}

/** Teardown commands (best-effort; run in finally and on signals). */
export function buildTeardownCommands(device = "lo") {
  return [["qdisc", "del", "dev", device, "root"]];
}

export const NETEM_DEFAULTS = Object.freeze({
  profiles: ["lan", "4g", "wifi", "lossy10", "3g"],
  relay: 0,
  device: "lo",
  scope: "udp",
  timeoutMs: 600000,
  strict: false,
  json: false,
  jsonOut: null,
  logDir: null,
  dryRun: false,
});

/** Parse netem CLI args. Throws on unknown flags / invalid values. */
export function parseNetemArgs(argv) {
  const opts = { ...NETEM_DEFAULTS, profiles: [...NETEM_DEFAULTS.profiles] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--strict") { opts.strict = true; continue; }
    if (arg === "--json") { opts.json = true; continue; }
    if (arg === "--dry-run") { opts.dryRun = true; continue; }
    if (["--profiles", "--relay", "--device", "--scope", "--timeout-ms", "--json-out", "--log-dir"].includes(arg)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--profiles") {
        opts.profiles = v === "all" ? [...NETEM_PROFILE_NAMES] : v.split(",").map((s) => s.trim()).filter(Boolean);
        for (const p of opts.profiles) if (!NETEM_PROFILES[p]) throw new Error(`unknown profile: ${p} (known: ${NETEM_PROFILE_NAMES.join(", ")})`);
        if (opts.profiles.length === 0) throw new Error("--profiles needs at least one profile");
      } else if (arg === "--relay") {
        if (v !== "0" && v !== "1") throw new Error("--relay must be 0 or 1");
        opts.relay = Number(v);
      } else if (arg === "--device") opts.device = v;
      else if (arg === "--scope") {
        if (v !== "udp" && v !== "all") throw new Error("--scope must be udp or all");
        opts.scope = v;
      } else if (arg === "--timeout-ms") {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) throw new Error("--timeout-ms must be a positive number");
        opts.timeoutMs = n;
      } else if (arg === "--json-out") opts.jsonOut = v;
      else if (arg === "--log-dir") opts.logDir = v;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

export const NETEM_USAGE = `Usage: node scripts/v13-netem-e2e.mjs [options]
  --profiles lan,4g,wifi,lossy10,3g   comma list or "all" (default: all five)
  --relay 0|1                          YOYO_REAL_E2E_RELAY for the child (default 0 = direct-or-fallback)
  --scope udp|all                      udp = impair only UDP media ports (default); all = whole lo device
  --device DEV                         tc device (default lo)
  --timeout-ms N                       per-profile child timeout (default 600000)
  --strict                             exit 1 unless every profile reaches the expected transport
  --json                               print JSON only (no markdown table)
  --json-out PATH                      also write the JSON report to PATH
  --log-dir DIR                        write per-profile child logs to DIR
  --dry-run                            print tc commands + child command, run nothing (still requires Linux checks skipped)
Requires: Linux, root or passwordless sudo (sudo -n), iproute2 (tc).
Exit: 0 measurements collected, 1 a profile failed to execute (--strict: expected transport not reached), 2 setup error.`;

// ---------------------------------------------------------------------------
// Child-output parsing (pure)
// ---------------------------------------------------------------------------

/**
 * Parse one v11-real-chromium-e2e run's captured output.
 * The child prints a metrics JSON object (console.log(JSON.stringify(metrics)))
 * just before its summary, plus check lines like
 * `Check 3: ... handshake=1234ms transport=p2p_direct`.
 */
export function parseE2eRun({ stdout = "", stderr = "", exitCode = null, timedOut = false } = {}) {
  const text = `${stdout}\n${stderr}`;
  const numField = (name) => {
    const m = text.match(new RegExp(`"${name}"\\s*:\\s*(-?\\d+)`));
    return m ? Number(m[1]) : null;
  };
  const strField = (name) => {
    const m = text.match(new RegExp(`"${name}"\\s*:\\s*"([^"]+)"`));
    return m ? m[1] : null;
  };
  let activeTransport = strField("activeTransport");
  if (!activeTransport) {
    const m = text.match(/transport=([a-z0-9_]+)/i);
    if (m) activeTransport = m[1];
  }
  let handshakeMs = numField("handshakeMs");
  if (handshakeMs === null) {
    const m = text.match(/handshake=(\d+)ms/);
    if (m) handshakeMs = Number(m[1]);
  }
  const p2pFramesReceived = numField("p2pFramesReceived");
  const decodedVideoFrames = numField("decodedVideoFrames");
  const webrtcState = strField("webrtcState");
  const summary = text.match(/\[v11-real\] (\d+) passed, (\d+) failed/);
  const passed = summary ? Number(summary[1]) : null;
  const failed = summary ? Number(summary[2]) : null;
  const fatalMatch = text.match(/\[fatal\] ([^\n]+)/);
  const fatal = fatalMatch ? fatalMatch[1].trim() : null;

  // Transport wins: a run whose media rode TURN or the WS relay may still
  // report p2pFramesReceived counters (the page counts arrivals regardless
  // of path) — only call it p2p_direct when the transport itself says so.
  const hasP2pFrames = (p2pFramesReceived ?? 0) > 0 && webrtcState === "connected";
  let outcome;
  if (activeTransport === "turn_relay" || activeTransport === "turn-relay-forced") outcome = "turn_relay";
  else if (activeTransport === "ws_relay") outcome = "ws_relay";
  else if (activeTransport === "p2p_direct" && (p2pFramesReceived === null || p2pFramesReceived > 0)) outcome = "p2p_direct";
  else if (hasP2pFrames) outcome = "p2p_direct";
  else if (activeTransport) outcome = activeTransport;
  else outcome = "unknown";

  return {
    exitCode,
    timedOut,
    outcome,
    reachedP2pDirect: outcome === "p2p_direct",
    activeTransport: activeTransport ?? null,
    webrtcState: webrtcState ?? null,
    p2pFramesReceived,
    decodedVideoFrames,
    handshakeMs,
    passed,
    failed,
    fatal,
    executed: !timedOut && passed !== null && p2pFramesReceived !== null,
  };
}

/** Expected transport for a run given the relay flag. */
export function expectedTransport(relayFlag) {
  return relayFlag === 1 ? "turn_relay" : "p2p_direct";
}

/** Markdown table for a netem report (pure; unit-tested). */
export function formatNetemMarkdown(results) {
  const head = "| Profile | Scope | Relay | Outcome | p2pFrames | decodedFrames | Handshake ms | E2E pass/fail |";
  const sep = "|---|---|---|---|---|---|---|---|";
  const rows = results.map((r) => {
    const hs = r.handshakeMs === null || r.handshakeMs === undefined ? "n/a" : String(r.handshakeMs);
    const pf = r.p2pFramesReceived === null || r.p2pFramesReceived === undefined ? "n/a" : String(r.p2pFramesReceived);
    const df = r.decodedVideoFrames === null || r.decodedVideoFrames === undefined ? "n/a" : String(r.decodedVideoFrames);
    const pf2 = r.passed === null || r.passed === undefined ? "n/a" : `${r.passed}/${r.failed ?? "?"}`;
    return `| ${r.profile} (${r.label}) | ${r.scope} | ${r.relay} | ${r.error ? `ERROR: ${r.error}` : r.outcome} | ${pf} | ${df} | ${hs} | ${pf2} |`;
  });
  return [head, sep, ...rows].join("\n");
}

// ---------------------------------------------------------------------------
// Runner (Linux + privileges; NOT exercised by unit tests)
// ---------------------------------------------------------------------------

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function findTcBinary() {
  for (const bin of ["tc", "/sbin/tc", "/usr/sbin/tc"]) {
    const r = spawnSync(bin, ["-V"], { encoding: "utf8" });
    if (!r.error && r.status === 0) return bin;
  }
  return null;
}

export function checkPrivileges() {
  if (process.platform !== "linux") {
    return { ok: false, reason: `netem requires Linux (got ${process.platform}). Run this on the Instabox Linux VM or a VPS.` };
  }
  const tcBin = findTcBinary();
  if (!tcBin) {
    return { ok: false, reason: "iproute2 `tc` not found or not executable. Install it: sudo apt-get install -y iproute2" };
  }
  if (typeof process.getuid === "function" && process.getuid() === 0) return { ok: true, via: "root", tcBin };
  const sudo = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" });
  if (sudo.status === 0) return { ok: true, via: "sudo -n", tcBin };
  return { ok: false, reason: "needs root or passwordless sudo (sudo -n true failed). Grant the test user NOPASSWD for tc, e.g. on the VM: echo \"$USER ALL=(root) NOPASSWD: /usr/sbin/tc\" | sudo tee /etc/sudoers.d/yoyo-netem (check the actual tc path first)." };
}

function runTc(argv, { device } = {}) {
  const tcBin = findTcBinary() || "/sbin/tc";
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const cmd = isRoot ? tcBin : "sudo";
  const args = isRoot ? argv : ["-n", tcBin, ...argv];
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 15000 });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error?.message ?? null };
}

export function teardownDevice(device) {
  for (const argv of buildTeardownCommands(device)) {
    try { runTc(argv, { device }); } catch { /* best effort */ }
  }
}

function runChildE2e({ relay, timeoutMs, onLine = null }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [E2E_SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, TMPDIR: "/tmp", YOYO_REAL_E2E_RELAY: String(relay) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    const MAX_CAPTURE = 32 * 1024 * 1024;
    let timedOut = false;
    let killTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 10000);
    }, timeoutMs);
    const pump = (isErr) => (chunk) => {
      const s = chunk.toString();
      if (isErr) { if (stderr.length < MAX_CAPTURE) stderr += s; }
      else if (stdout.length < MAX_CAPTURE) stdout += s;
      if (onLine) for (const line of s.split("\n")) if (line) onLine(line, isErr);
    };
    child.stdout.on("data", pump(false));
    child.stderr.on("data", pump(true));
    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ stdout, stderr: `${stderr}\n[spawn error] ${err.message}`, exitCode: null, timedOut, spawnError: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ stdout, stderr, exitCode: code, timedOut });
    });
    // Exposed so a signal handler can kill the child too.
    runChildE2e.currentChild = child;
  });
}

export async function runNetemSuite(opts, { log = (...a) => console.error(...a) } = {}) {
  const priv = checkPrivileges();
  if (!priv.ok) {
    throw Object.assign(new Error(priv.reason), { setupExitCode: 2 });
  }
  if (!existsSync(E2E_SCRIPT)) {
    throw Object.assign(new Error(`child E2E not found: ${E2E_SCRIPT}`), { setupExitCode: 2 });
  }
  log(`[netem] privileges OK via ${priv.via}; device=${opts.device} scope=${opts.scope} relay=${opts.relay}`);
  if (opts.logDir) mkdirSync(opts.logDir, { recursive: true });

  const shown = runTc(["qdisc", "show", "dev", opts.device]);
  log(`[netem] current qdisc on ${opts.device}: ${(shown.stdout || shown.stderr).trim().split("\n")[0] ?? "(none)"}`);

  const results = [];
  let aborted = false;
  const onSig = () => {
    aborted = true;
    log("[netem] signal received — tearing down qdisc and killing child E2E");
    teardownDevice(opts.device);
    try { runChildE2e.currentChild?.kill("SIGTERM"); } catch {}
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  try {
    for (const profileName of opts.profiles) {
      if (aborted) break;
      const profile = NETEM_PROFILES[profileName];
      const startedAt = Date.now();
      log(`\n[netem] === profile ${profileName} (${profile.label}): ${buildNetemParams(profile) || "(no impairment)"}${profile.rateMbit ? ` rate ${profile.rateMbit}mbit` : ""} ===`);
      teardownDevice(opts.device);
      const cmds = buildQdiscCommands(profileName, { device: opts.device, scope: opts.scope });
      let applyError = null;
      for (const argv of cmds) {
        const r = runTc(argv);
        if (r.status !== 0) { applyError = `tc ${argv.join(" ")} -> exit ${r.status}: ${(r.stderr || r.stdout || r.error || "").trim().slice(0, 300)}`; break; }
      }
      if (applyError) {
        log(`[netem] FAILED to apply profile ${profileName}: ${applyError}`);
        teardownDevice(opts.device);
        results.push({ profile: profileName, label: profile.label, scope: opts.scope, relay: opts.relay, error: applyError, executed: false, outcome: "setup_failed", reachedP2pDirect: false, activeTransport: null, webrtcState: null, p2pFramesReceived: null, decodedVideoFrames: null, handshakeMs: null, passed: null, failed: null, fatal: null, durationSec: null });
        continue;
      }
      const verify = runTc(["qdisc", "show", "dev", opts.device]);
      log(`[netem] applied: ${(verify.stdout || "").trim().replace(/\s+/g, " ").slice(0, 300)}`);

      const { stdout, stderr, exitCode, timedOut } = await runChildE2e({
        relay: opts.relay,
        timeoutMs: opts.timeoutMs,
        onLine: (line) => {
          // Live progress in human mode (the E2E takes minutes per profile);
          // captured output is still parsed into metrics regardless.
          if (!opts.json) process.stderr.write(`[e2e:${profileName}] ${line}\n`);
        },
      });
      teardownDevice(opts.device);
      const parsed = parseE2eRun({ stdout, stderr, exitCode, timedOut });
      if (opts.logDir) {
        writeFileSync(join(opts.logDir, `${profileName}-relay${opts.relay}.log`), `--- STDOUT ---\n${stdout}\n--- STDERR ---\n${stderr}\n`);
      }
      const result = {
        profile: profileName, label: profile.label, scope: opts.scope, relay: opts.relay,
        ...parsed,
        durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        params: buildNetemParams(profile),
        rateMbit: profile.rateMbit,
      };
      results.push(result);
      log(`[netem] profile ${profileName}: outcome=${parsed.outcome} p2pFrames=${parsed.p2pFramesReceived} decoded=${parsed.decodedVideoFrames} handshakeMs=${parsed.handshakeMs} e2e=${parsed.passed} passed/${parsed.failed} failed exit=${exitCode}${timedOut ? " TIMED OUT" : ""}`);
      await sleep(1000);
    }
  } finally {
    teardownDevice(opts.device);
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
  }

  const allExecuted = results.length === opts.profiles.length && results.every((r) => r.executed && !r.error);
  const expected = expectedTransport(opts.relay);
  const strictOk = results.every((r) => r.outcome === expected);
  const report = {
    tool: "v13-netem-e2e",
    device: opts.device, scope: opts.scope, relay: opts.relay,
    profiles: opts.profiles,
    results,
    allExecuted,
    expectedTransport: expected,
    strictOk,
    aborted,
  };
  return report;
}

async function main() {
  let opts;
  try { opts = parseNetemArgs(process.argv.slice(2)); }
  catch (e) { console.error(`${e.message}\n\n${NETEM_USAGE}`); process.exit(2); }

  if (opts.dryRun) {
    for (const p of opts.profiles) {
      const profile = NETEM_PROFILES[p];
      console.log(`# profile ${p} (${profile.label}): netem ${buildNetemParams(profile) || "(none)"}${profile.rateMbit ? ` rate ${profile.rateMbit}mbit` : ""} scope=${opts.scope}`);
      for (const argv of buildQdiscCommands(p, { device: opts.device, scope: opts.scope })) console.log(`sudo -n tc ${argv.join(" ")}`);
      console.log(`sudo -n tc ${buildTeardownCommands(opts.device)[0].join(" ")}`);
      console.log(`YOYO_REAL_E2E_RELAY=${opts.relay} TMPDIR=/tmp node scripts/v11-real-chromium-e2e.mjs`);
      console.log("");
    }
    process.exit(0);
  }

  try {
    const report = await runNetemSuite(opts);
    const md = formatNetemMarkdown(report.results);
    if (opts.jsonOut) writeFileSync(opts.jsonOut, JSON.stringify(report, null, 2) + "\n");
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n${md}`);
      console.log(`\n${JSON.stringify(report, null, 2)}`);
      if (opts.jsonOut) console.error(`[netem] JSON report written to ${opts.jsonOut}`);
    }
    const failedToExecute = !report.allExecuted;
    if (failedToExecute) process.exit(1);
    if (opts.strict && !report.strictOk) {
      console.error(`[netem] --strict: expected ${report.expectedTransport} for every profile, got ${report.results.map((r) => `${r.profile}=${r.outcome}`).join(", ")}`);
      process.exit(1);
    }
    process.exit(report.aborted ? 1 : 0);
  } catch (e) {
    console.error(`[netem] fatal: ${e.stack || e.message}`);
    try { teardownDevice(opts.device); } catch {}
    process.exit(e.setupExitCode === 2 ? 2 : 1);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await main();
}
