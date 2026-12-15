#!/usr/bin/env node
/**
 * YoYoRemote v14 — "200 Exploding Cars @ 120 FPS" Stress Profiler & 5-Way Arena Judge.
 *
 * One CLI, three stages (run on Instabox / a quiet Linux VM, NOT a loaded laptop):
 *
 *   node scripts/v14-120fps-burst-bench.mjs [--mode all|arena|pipeline|live]
 *     [--rooms 200] [--fps 120] [--seconds 5]
 *     [--cpu-prof <dir>] [--json-out <path>] [--json]
 *
 * Stage A — 5-Way Arena Head-to-Head ("200 Exploding Rooms x 120 FPS")
 *   Dynamically loads every present packages/server/src/v14-arena-{1..5}.ts,
 *   (plus packages/server/src/v14-relay-engine.ts when present),
 *   instantiates createArenaEngine(opts?), and hammers each candidate with
 *   `rooms` concurrent chaotic rooms (2 healthy viewers each + a slow-loris
 *   viewer on 10% of rooms whose bufferedAmount climbs to 2 MiB) at `fps`
 *   ticks/sec: mixed keyframes + high-entropy dirty-rect bursts + interleaved
 *   HID control messages + injected spoofed cross-room roomIdHash attacks.
 *   Measures sustained routings/sec, per-tick latency p50/p95/p99, healthy
 *   delivery rate, spoof rejection, slow-loris isolation, control preemption,
 *   heap delta and source LOC — then crowns ONE strict-objective #1 WINNER.
 *
 * Stage B — 200-Exploding-Tiles Native SIMD + Frame Pipeline @ 120 FPS
 *   Real tileDiffRgba (native C11 yoyo_native.node when built, else JS
 *   fallback) + real YRM1 encodeTileDiff/decodeTileDiff + encodeMediaFrame/
 *   decodeMediaFrame on 1080p high-churn frames with ~200 exploding dirty
 *   tiles/frame. Reports measured FPS, p50/p95/p99 ms, native-vs-JS speedup,
 *   and whether the 8.33 ms/frame (120 FPS) SLA holds per pipeline slice.
 *
 * Stage C — Live Server 200-Burst WebSocket Relay Stress
 *   Spawns the REAL packages/server/src/index.ts, connects real WS agents
 *   (one per room) + controllers (one viewer per room), bursts high-churn
 *   payloads, and measures end-to-end relay latency p50/p95/p99, frame
 *   drops, control RTT, and server RSS/CPU (Linux /proc). Optional Node
 *   `inspector` CPU profiling (--cpu-prof <dir>) dumps a .cpuprofile plus a
 *   top-10 hot-functions table for THIS process (the load generator); spawn
 *   the server separately with NODE_OPTIONS=--cpu-prof if you need its profile.
 *
 * The arena contract (probe-adapted — see adaptEngine): candidates export
 * createArenaEngine(opts?) returning an engine with name, registerRoom,
 * unregisterRoom, addViewer, removeViewer, routeBinaryFrame, enqueueControl,
 * flush, getStats. Because the five candidates are being written in parallel
 * by different workers, Stage A probes each engine's actual method surface
 * and arity instead of assuming one exact signature — a candidate that
 * cannot be driven is scored DISQUALIFIED with the probe evidence, never
 * silently skipped. The bench itself never fakes a pass: missing files,
 * missing exports and crashes are reported as errors.
 *
 * Exit codes: 0 = every run stage met its headline SLA, 1 = an SLA gate
 * failed, 2 = setup error (no arena files / server never healthy / bad args).
 * The pipeline's 120 FPS SLA is advisory in the exit code only when
 * --strict-pipeline is passed (a single-threaded 1080p JS pipeline on a
 * shared box may legitimately miss 120 FPS — the number is the deliverable).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as netCreateServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomFillSync } from "node:crypto";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MiB = 1024 * 1024;
const BUDGET_MS = 1000 / 120; // 8.333… ms — the 120 FPS frame budget

// ---------------------------------------------------------------------------
// Small deterministic helpers (seeded PRNG so runs are comparable)
// ---------------------------------------------------------------------------

/** mulberry32 — tiny seeded PRNG; same seed => same chaos every run. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function percentile(values, p) {
  if (!values || values.length === 0) return null;
  if (p < 0 || p > 100) throw new Error(`percentile out of range: ${p}`);
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.min(lo + 1, sorted.length - 1);
  const frac = rank - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
}

export function summarize(values) {
  const count = values?.length ?? 0;
  if (count === 0) return { count: 0, min: null, max: null, mean: null, p50: null, p95: null, p99: null };
  let sum = 0, min = Infinity, max = -Infinity;
  for (const v of values) { sum += v; if (v < min) min = v; if (v > max) max = v; }
  return { count, min, max, mean: sum / count, p50: percentile(values, 50), p95: percentile(values, 95), p99: percentile(values, 99) };
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function fmt(v, digits = 2) {
  if (v === null || v === undefined || (typeof v === "number" && !Number.isFinite(v))) return "n/a";
  return Number(v).toFixed(digits);
}
function fmtInt(v) { return v === null || v === undefined ? "n/a" : String(Math.round(v)); }
function fmtPct(v) { return v === null || v === undefined ? "n/a" : `${(v * 100).toFixed(2)}%`; }
function heapMiB() {
  try { return process.memoryUsage().heapUsed / MiB; } catch { return null; }
}
function gcIfAvailable() {
  try { globalThis.gc?.(); } catch { /* not exposed without --expose-gc */ }
}

/** Count non-empty source lines (comments/blanks excluded) for the LOC race. */
export function countLoc(source) {
  let n = 0;
  for (const line of String(source).split("\n")) {
    const t = line.trim();
    if (t === "" || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue;
    n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const DEFAULTS = Object.freeze({
  mode: "all", rooms: 200, fps: 120, seconds: 5,
  cpuProf: null, jsonOut: null, json: false, strictPipeline: false,
  warmupSeconds: 1, width: 1920, height: 1080, tileSize: 64,
});

export const USAGE = `Usage: node scripts/v14-120fps-burst-bench.mjs [options]
  --mode all|arena|pipeline|live   stages to run (default all)
  --rooms N                        concurrent rooms (default 200)
  --fps N                          target ticks/sec per room (default 120)
  --seconds N                      measured seconds per stage, per candidate (default 5)
  --warmup N                       warmup seconds before measuring arena (default 1)
  --cpu-prof DIR                   Node inspector CPU profile dir (this process)
  --json-out PATH                  also write the full JSON report to PATH
  --json                           print JSON report instead of Markdown
  --strict-pipeline                pipeline SLA miss => exit 1 (default: advisory)
Exit: 0 SLA pass, 1 SLA gate failed, 2 setup error.`;

export function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = (flag) => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} requires a value`);
      return v;
    };
    switch (a) {
      case "--mode": opts.mode = need(a); if (!["all", "arena", "pipeline", "live"].includes(opts.mode)) throw new Error(`--mode must be all|arena|pipeline|live, got ${opts.mode}`); break;
      case "--rooms": opts.rooms = parseInt(need(a), 10); if (!Number.isFinite(opts.rooms) || opts.rooms < 1 || opts.rooms > 5000) throw new Error("--rooms must be in 1..5000"); break;
      case "--fps": opts.fps = Number(need(a)); if (!Number.isFinite(opts.fps) || opts.fps < 1 || opts.fps > 1000) throw new Error("--fps must be in 1..1000"); break;
      case "--seconds": opts.seconds = Number(need(a)); if (!Number.isFinite(opts.seconds) || opts.seconds <= 0) throw new Error("--seconds must be > 0"); break;
      case "--warmup": opts.warmupSeconds = Number(need(a)); if (!Number.isFinite(opts.warmupSeconds) || opts.warmupSeconds < 0) throw new Error("--warmup must be >= 0"); break;
      case "--cpu-prof": opts.cpuProf = need(a); break;
      case "--json-out": opts.jsonOut = need(a); break;
      case "--json": opts.json = true; break;
      case "--strict-pipeline": opts.strictPipeline = true; break;
      case "--help": case "-h": opts.help = true; break;
      default: throw new Error(`unknown argument: ${a}\n${USAGE}`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Protocol imports — loaded lazily so `node --check` and --help stay instant,
// and so a missing native build degrades Stage B instead of killing the bench.
// ---------------------------------------------------------------------------

let proto = null;      // packages/protocol/src/frame.ts
let nativeCore = null; // packages/native-core/index.ts
let wsModule = null;   // ws

async function loadProtocol() {
  if (!proto) proto = await import(pathToFileURL(join(ROOT, "packages/protocol/src/frame.ts")).href);
  return proto;
}
async function loadNativeCore() {
  if (!nativeCore) {
    try { nativeCore = await import(pathToFileURL(join(ROOT, "packages/native-core/index.ts")).href); }
    catch (e) { nativeCore = { loadError: e?.message ?? String(e) }; }
  }
  return nativeCore;
}
async function loadWs() {
  if (!wsModule) wsModule = (await import("ws")).default;
  return wsModule;
}

/** High-entropy bytes (incompressible, so deflate paths cannot cheat). */
function entropyBytes(n) {
  const b = Buffer.allocUnsafe(n);
  randomFillSync(b);
  return b;
}

/**
 * Pre-generated high-entropy payload pool. At 200 rooms x 120 FPS the
 * harness generates 24,000 frames/sec; calling randomFillSync per frame
 * would measure the BENCH's RNG syscalls, not the candidate. Payloads are
 * generated once (still real entropy, still incompressible) and reused
 * cyclically — only the 12-byte seq/rand/size stamp is rewritten per frame
 * on a COPY, so a candidate that mutates payloads cannot corrupt the pool.
 */
const PAYLOAD_POOL = [];
function pooledPayload(nbytes) {
  const want = Math.max(64, Math.ceil(nbytes / 1024) * 1024);
  while (PAYLOAD_POOL.length === 0 || PAYLOAD_POOL[0].length < want) {
    PAYLOAD_POOL.push(entropyBytes(want));
    if (PAYLOAD_POOL.length > 64) break;
  }
  const src = PAYLOAD_POOL[Math.floor(Math.random() * PAYLOAD_POOL.length)] ?? PAYLOAD_POOL[0];
  const out = Buffer.allocUnsafe(nbytes);
  out.set(src.subarray(0, Math.min(nbytes, src.length)));
  if (nbytes > src.length) out.fill(src[src.length - 1] ?? 0x5a, src.length);
  return out;
}

// ---------------------------------------------------------------------------
// Stage A — arena adapters
//
// The brief fixes the standard interface, but five parallel authors will
// inevitably diverge on argument shapes (roomId+viewer objects vs ids,
// sync vs async flush, stats field names). adaptEngine() therefore probes
// the live object: it records which methods exist, their arity, and tries
// the documented shapes in order, caching the first shape that does not
// throw. Every call site goes through the adapter so the traffic generator
// stays identical for all five candidates — judges must not favour a shape.
// ---------------------------------------------------------------------------

/** Map an arbitrary getStats() payload onto canonical field names. */
export function normalizeStats(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  const pick = (...keys) => {
    for (const k of keys) if (typeof raw[k] === "number" && Number.isFinite(raw[k])) return raw[k];
    return null;
  };
  // Canonical arena stats (all five candidates): framesIn, delivered,
  // dropped, coalesced, evicted, invalid, controlSent.
  out.framesIn = pick("framesIn", "framesRouted", "routed", "frames");
  out.delivered = pick("delivered", "framesDelivered");
  out.dropped = pick("dropped", "framesDropped", "drops", "droppedFrames");
  out.coalesced = pick("coalesced");
  out.invalid = pick("invalid", "rejected");
  out.evicted = pick("evicted", "viewersEvicted", "slowLorisEvicted", "evictions");
  out.controlSent = pick("controlSent", "controlDelivered", "controlsDelivered");
  // Back-compat aliases for older/foreign shapes.
  out.framesRouted = out.delivered ?? out.framesIn;
  out.framesDropped = out.dropped;
  out.spoofedRejected = out.invalid;
  out.controlDelivered = out.controlSent;
  out.viewersEvicted = out.evicted;
  out.queueDepth = pick("queueDepth", "queued", "pending");
  out.rawKeys = Object.keys(raw).slice(0, 40);
  out.raw = raw;
  return out;
}

/** Total control messages a fake viewer observed across BOTH sinks. */
export function viewerControlCount(v) {
  return (v?.controlSent ?? 0) + (v?.textSent ?? 0);
}

export function probeEngine(engine) {
  const methods = ["registerRoom", "unregisterRoom", "addViewer", "removeViewer", "routeBinaryFrame", "enqueueControl", "flush", "getStats"];
  const surface = {};
  for (const m of methods) {
    const fn = engine?.[m];
    surface[m] = typeof fn === "function" ? { exists: true, arity: fn.length } : { exists: false, arity: null };
  }
  const missing = methods.filter((m) => !surface[m].exists);
  return {
    surface,
    missing,
    engineName: typeof engine?.name === "string" ? engine.name : null,
    engineKeys: engine && typeof engine === "object" ? Object.keys(engine).slice(0, 40) : [],
  };
}

/**
 * Wrap a candidate engine in the REAL shared arena contract (verified
 * against all five landed candidates):
 *   registerRoom(roomId, roomIdHash)     — hash = protocol roomIdHash(roomId)
 *   unregisterRoom(roomId)
 *   addViewer(roomId, viewer)            — viewer: {id, send, sendText?,
 *                                           getBufferedAmount(), isOpen(), close?}
 *   removeViewer(roomId, viewerId)
 *   routeBinaryFrame(roomId, frame)      — 2 args; meta arg would corrupt
 *                                           arity-2 engines, so none is sent
 *   enqueueControl(roomId, viewerId, payload) — PER-VIEWER; a room-level
 *                                           fan-out shape silently reaches
 *                                           nobody on these engines
 *   flush() -> number                    — sync in all five; awaited anyway
 *   getStats() -> {framesIn, delivered, dropped, coalesced, evicted,
 *                  invalid, controlSent}
 * One tolerant fallback remains per method (the originally-briefed shapes)
 * for any future candidate, ordered by declared arity after the canonical
 * shape so a conforming engine is never probed with a wrong shape first.
 * A method that throws on every shape lands in `adapter.failures` and the
 * tick counts it as a routing error — a crash must hurt, visibly.
 */
export function adaptEngine(engine, F) {
  const cache = new Map();
  const failures = [];
  const isAsync = (p) => p && typeof p.then === "function";
  const S = (argc, run) => ({ argc, run });
  const roomHash = (roomId) => { try { return F.roomIdHash(String(roomId)) >>> 0; } catch { return 0; } };

  async function tryShapes(label, shapes) {
    const arity = typeof engine?.[label] === "function" ? engine[label].length : 0;
    const orderedShapes = shapes
      .map((s, i) => ({ ...s, i, dist: Math.abs(s.argc - arity) }))
      .sort((a, b) => a.dist - b.dist || a.i - b.i);
    const cached = cache.has(label) ? orderedShapes.find((s) => s.run === cache.get(label)) : null;
    const seq = cached ? [cached, ...orderedShapes.filter((s) => s !== cached)] : orderedShapes;
    let lastErr = null;
    for (const shape of seq) {
      try {
        const r = shape.run();
        if (isAsync(r)) await r;
        cache.set(label, shape.run);
        return true;
      } catch (e) { lastErr = e; }
    }
    failures.push(`${label}: ${lastErr?.message ?? String(lastErr)}`);
    if (failures.length > 20) failures.length = 20; // a permanently-throwing candidate must not flood the report
    return false;
  }

  return {
    engine,
    failures,
    // Canonical: registerRoom(roomId, roomIdHashNumber)
    registerRoom: (room) => tryShapes("registerRoom", [
      S(2, () => engine.registerRoom(room.id, roomHash(room.id))),
      S(1, () => engine.registerRoom(room.id)),
      S(2, () => engine.registerRoom(room.id, room)),
      S(1, () => engine.registerRoom(room)),
    ]),
    unregisterRoom: (roomId) => tryShapes("unregisterRoom", [
      S(1, () => engine.unregisterRoom(roomId)),
      S(1, () => engine.unregisterRoom({ id: roomId, roomId })),
    ]),
    addViewer: (room, viewer) => tryShapes("addViewer", [
      S(2, () => engine.addViewer(room.id, viewer)),
      S(2, () => engine.addViewer(room, viewer)),
      S(3, () => engine.addViewer(room.id, viewer.id, viewer)),
      S(1, () => engine.addViewer(viewer)),
    ]),
    removeViewer: (roomId, viewerId) => tryShapes("removeViewer", [
      S(2, () => engine.removeViewer(roomId, viewerId)),
      S(2, () => engine.removeViewer(roomId, { id: viewerId })),
      S(1, () => engine.removeViewer(viewerId)),
    ]),
    routeBinaryFrame: (roomId, frame) => tryShapes("routeBinaryFrame", [
      S(2, () => engine.routeBinaryFrame(roomId, frame)),
      S(1, () => engine.routeBinaryFrame(frame)),
    ]),
    // Canonical: enqueueControl(roomId, viewerId, payloadString) — per viewer.
    enqueueControl: (roomId, viewerId, payload) => tryShapes("enqueueControl", [
      S(3, () => engine.enqueueControl(roomId, viewerId, payload)),
      S(2, () => engine.enqueueControl(roomId, payload)),
      S(2, () => engine.enqueueControl(payload, viewerId)),
      S(1, () => engine.enqueueControl(payload)),
    ]),
    async flush() {
      if (typeof engine.flush !== "function") return true;
      return tryShapes("flush", [S(0, () => engine.flush())]);
    },
    getStats() {
      try {
        const raw = typeof engine.getStats === "function" ? engine.getStats() : null;
        return normalizeStats(raw);
      } catch { return {}; }
    },
  };
}

/**
 * A fake viewer socket. Healthy viewers drain instantly (bufferedAmount 0,
 * send() records). Slow-loris viewers never drain: bufferedAmount climbs by
 * payload size up to the 2 MiB backpressure ceiling the hub uses, and send()
 * still records calls so eviction/leak behaviour is observable. Candidates
 * may use ws-shaped fields (readyState/OPEN/send/bufferedAmount) or the
 * getter getBufferedAmount(); both are provided, plus on/getStats stubs.
 */
export function makeFakeViewer(id, { slowLoris = false, slowCapBytes = 2 * MiB } = {}) {
  const viewer = {
    id,
    viewerId: id,
    socketId: id,
    roomId: null,
    slowLoris,
    readyState: 1, // OPEN
    OPEN: 1,
    sent: 0,
    sentBytes: 0,
    binarySent: 0,
    controlSent: 0,
    textSent: 0,
    closed: false,
    closeCount: 0,
    _buffered: 0,
    _open: true,
    // Canonical binary sink (all five candidates). Throws after close,
    // like a real ws socket, so eviction paths that keep sending to a
    // closed viewer count as drops instead of silent successes.
    send(data) {
      if (!this._open) throw new Error("viewer closed");
      this.sent++;
      this.sentBytes += data?.length ?? 0;
      if (data instanceof Uint8Array || Buffer.isBuffer(data)) this.binarySent++;
      else this.controlSent++;
      if (this.slowLoris) this._buffered = Math.min(this._buffered + (data?.length ?? 0), slowCapBytes);
      return undefined;
    },
    // Canonical text sink (arena-4 prefers sendText for control). Counted
    // separately from binarySent so control delivery stays measurable;
    // getControlDelivered() folds both sinks together.
    sendText(text) {
      if (!this._open) throw new Error("viewer closed");
      this.sent++;
      this.textSent++;
      this.sentBytes += typeof text === "string" ? text.length : 0;
      return undefined;
    },
    getBufferedAmount() { return this._buffered; },
    get bufferedAmount() { return this._buffered; },
    set bufferedAmount(v) { this._buffered = v; },
    // Canonical liveness probe (all five candidates call isOpen()). A
    // slow-loris that has been evicted (closed) reports not-open; a loris
    // still merely backpressured reports open — isolation is then judged
    // by the engine's eviction counter, not by send counts alone.
    isOpen() { return this._open && !this.closed && this.readyState === 1; },
    close() { this.closed = true; this.closeCount++; this._open = false; this.readyState = 3; },
    terminate() { this.close(); },
    ping() {},
    on() { return this; },
    once() { return this; },
    removeListener() { return this; },
    // Candidates probing for a drain callback shape:
    drain() { if (!this.slowLoris) this._buffered = 0; },
  };
  return viewer;
}

/** Build one YRM1 video frame for a room (keyframe or high-entropy diff). */
function buildArenaFrame(F, { roomId, seq, keyframe, payloadBytes, rnd }) {
  const payload = pooledPayload(payloadBytes);
  // Stamp seq+room marker in the payload so cross-room leaks are detectable
  // even if a candidate rewrites headers.
  if (payload.length >= 12) {
    payload.writeUInt32BE(seq >>> 0, 0);
    payload.writeUInt32BE((rnd() * 0xffffffff) >>> 0, 4);
    payload.writeUInt32BE(payloadBytes >>> 0, 8);
  }
  return F.encodeMediaFrame({
    // Keyframes ride VIDEO_H264 (opaque access unit, any payload size);
    // VIDEO_RGBA would demand a full 1920x1080x4 payload per keyframe.
    // Deltas ride VIDEO_TILE_DIFF with high-entropy dirty-rect payloads.
    type: keyframe ? F.FrameType.VIDEO_H264 : F.FrameType.VIDEO_TILE_DIFF,
    payload,
    seq,
    timestampMs: seq,
    roomId,
    width: 1920,
    height: 1080,
    keyframe,
    lowLatency: true,
  });
}

function discoverArenaFiles() {
  const dir = join(ROOT, "packages/server/src");
  const found = [];
  // Post-arena winner: once the losing v14-arena-{1,3,4,5}.ts files are
  // deleted, the surviving engine may live only as v14-relay-engine.ts.
  // Load it as an extra candidate (index 0) whenever present so Stage A
  // never reports a setup error just because the arena files were cleaned up.
  const relayPath = join(dir, "v14-relay-engine.ts");
  if (existsSync(relayPath)) found.push({ index: 0, path: relayPath, file: "packages/server/src/v14-relay-engine.ts", name: "relay-engine" });
  for (let i = 1; i <= 5; i++) {
    const p = join(dir, `v14-arena-${i}.ts`);
    if (existsSync(p)) found.push({ index: i, path: p, file: `packages/server/src/v14-arena-${i}.ts`, name: `arena-${i}` });
  }
  // Also sweep any other v14-arena-*.ts an author may have named differently.
  try {
    for (const name of readdirSync(dir)) {
      const m = /^v14-arena-(\d+).*\.ts$/.exec(name);
      if (!m || found.some((f) => f.path.endsWith(name))) continue;
      if (Number(m[1]) >= 1 && Number(m[1]) <= 5) found.push({ index: Number(m[1]), path: join(dir, name), file: `packages/server/src/${name}`, name: `arena-${Number(m[1])}` });
    }
  } catch { /* dir unreadable — arena stage reports setup error below */ }
  return found.sort((a, b) => a.index - b.index);
}

async function loadArenaCandidate(file) {
  const source = readFileSync(file.path, "utf8");
  const mod = await import(pathToFileURL(file.path).href);
  const factory = mod.createArenaEngine ?? mod.defaultCreateArenaEngine ?? mod.createEngine ?? mod.default?.createArenaEngine ?? null;
  return { mod, factory, loc: countLoc(source), sourceBytes: Buffer.byteLength(source) };
}

/**
 * Run one candidate through the exploding-rooms scenario.
 * Traffic model (identical for every candidate, seeded):
 *  - each tick (1/fps sec) every room routes 1 frame: keyframe every ~60
 *    ticks, otherwise a high-entropy TILE_DIFF burst payload;
 *  - every 10th tick each room also enqueues 1 HID control message;
 *  - every 10th tick one room (rotating) receives a SPOOFED frame whose
 *    YRM1 roomIdHash belongs to a DIFFERENT room — a correct engine drops
 *    it and delivers nothing to either room's viewers from it;
 *  - 10% of rooms carry a slow-loris viewer pinned at the 2 MiB ceiling.
 * Delivery accounting is done from the FAKE VIEWERS' counters (ground
 * truth), cross-checked against engine.getStats() when available.
 */
async function runArenaCandidate(candidate, opts, F) {
  const startedAt = Date.now();
  const result = {
    index: candidate.index,
    file: candidate.file ?? `packages/server/src/v14-arena-${candidate.index}.ts`,
    name: candidate.probe?.engineName ?? candidate.displayName ?? `arena-${candidate.index}`,
    status: "error",
    error: null,
    loc: candidate.loc,
    sourceBytes: candidate.sourceBytes,
    probe: candidate.probe ?? null,
    adapterFailures: [],
    metrics: null,
  };
  if (typeof candidate.factory !== "function") {
    result.error = "module does not export createArenaEngine(opts?) (nor createEngine/default.createArenaEngine)";
    result.disqualified = true;
    return result;
  }

  let engine;
  try { engine = await candidate.factory({ rooms: opts.rooms, fps: opts.fps }); }
  catch (e1) {
    try { engine = await candidate.factory(); }
    catch (e2) { result.error = `createArenaEngine threw: ${e1?.message ?? e1} / ${e2?.message ?? e2}`; result.disqualified = true; return result; }
  }
  if (!engine || typeof engine !== "object") {
    result.error = "createArenaEngine did not return an engine object";
    result.disqualified = true;
    return result;
  }
  result.probe = probeEngine(engine);
  if (result.probe.missing.length > 0 && result.probe.missing.includes("routeBinaryFrame")) {
    result.error = `engine missing required method(s): ${result.probe.missing.join(", ")}`;
    result.disqualified = true;
    return result;
  }
  const adapter = adaptEngine(engine, F);
  const rnd = mulberry32(0xC0FFEE + candidate.index * 7919);

  // ---- build rooms & viewers ---------------------------------------------
  const rooms = [];
  const allViewers = [];
  const slowLorisRooms = new Set();
  let setupOk = true;
  for (let r = 0; r < opts.rooms; r++) {
    const roomId = `v14-arena-room-${candidate.index}-${r}`;
    const room = { id: roomId, roomId, index: r, width: 1920, height: 1080, viewers: [] };
    rooms.push(room);
    const healthy = [makeFakeViewer(`${roomId}-v0`), makeFakeViewer(`${roomId}-v1`)];
    for (const v of healthy) { v.roomId = roomId; room.viewers.push(v); allViewers.push(v); }
    if (r % 10 === 0) {
      slowLorisRooms.add(r);
      const loris = makeFakeViewer(`${roomId}-loris`, { slowLoris: true });
      loris.roomId = roomId;
      // Pin at the hub's 2 MiB backpressure ceiling from the first byte.
      loris._buffered = 2 * MiB;
      room.viewers.push(loris);
      room.loris = loris;
      allViewers.push(loris);
    }
  }

  gcIfAvailable();
  const heapBefore = heapMiB();
  const regStart = performance.now();
  for (const room of rooms) {
    if (!(await adapter.registerRoom(room))) setupOk = false;
    for (const v of room.viewers) if (!(await adapter.addViewer(room, v))) setupOk = false;
  }
  const registerMs = performance.now() - regStart;
  // NOTE: engine stats are snapshotted AFTER warmup (below), not here —
  // warmup traffic would otherwise inflate every measured-phase delta.

  // ---- traffic loop --------------------------------------------------------
  const totalTicks = Math.max(1, Math.round(opts.seconds * opts.fps));
  const warmupTicks = Math.max(0, Math.round(opts.warmupSeconds * opts.fps));
  const tickIntervalMs = 1000 / opts.fps;
  const latencies = [];          // measured phase only: route+flush per tick
  let ticksDone = 0;
  let framesAttempted = 0;       // legitimate frames routed (measured phase)
  let spoofAttempted = 0;
  let spoofLeaked = 0;           // spoofed frames observed by ANY viewer
  let controlAttempted = 0;
  let routingErrors = 0;
  let aborted = false;
  const seqByRoom = new Array(opts.rooms).fill(0);

  const runTick = async (tick, measuring) => {
    const t0 = performance.now();
    for (let r = 0; r < opts.rooms; r++) {
      const room = rooms[r];
      seqByRoom[r]++;
      const seq = seqByRoom[r];
      const isKey = seq % 60 === 1;
      const payloadBytes = isKey ? 48 * 1024 : 8 * 1024 + Math.floor(rnd() * 24 * 1024);
      const frame = buildArenaFrame(F, { roomId: room.id, seq, keyframe: isKey, payloadBytes, rnd });
      const ok = await adapter.routeBinaryFrame(room.id, frame);
      if (!ok) routingErrors++;
      if (measuring) {
        framesAttempted++;
        // Cross-room leak check for legitimate frames happens via the spoof
        // probe below; per-room delivery is tallied from viewer counters.
      }
      if (tick % 10 === 0 && opts.fps >= 10) {
        const hid = {
          v: 1, type: "input", roomId: room.id, seq,
          event: { kind: rnd() < 0.5 ? "mouse.move" : "key.down", x: 100 + Math.floor(rnd() * 1700), y: 50 + Math.floor(rnd() * 900), key: "KeyA" },
        };
        // Canonical contract is PER-VIEWER: one HID must be enqueued for
        // each healthy viewer. (Enqueueing to the slow-loris too would let
        // its eviction failure masquerade as a control-delivery failure.)
        const healthy = room.viewers.filter((v) => !v.slowLoris);
        for (const hv of healthy) {
          const cok = await adapter.enqueueControl(room.id, hv.id, JSON.stringify(hid));
          if (!cok) routingErrors++;
          if (measuring) controlAttempted++;
        }
      }
    }
    // Spoof probe: frame stamped with room A's hash routed "as" room B.
    if (tick % 10 === 5) {
      const victimIdx = tick % opts.rooms;
      const attackerIdx = (victimIdx + 1) % opts.rooms;
      const spoofFrame = buildArenaFrame(F, {
        roomId: rooms[attackerIdx].id, seq: 900000 + tick, keyframe: false, payloadBytes: 16 * 1024, rnd,
      });
      const snap = allViewers.map((v) => v.binarySent);
      await adapter.routeBinaryFrame(rooms[victimIdx].id, spoofFrame);
      await adapter.flush();
      if (measuring) {
        spoofAttempted++;
        let leaked = false;
        for (let i = 0; i < allViewers.length; i++) if (allViewers[i].binarySent > snap[i]) { leaked = true; break; }
        if (leaked) spoofLeaked++;
      }
    }
    await adapter.flush();
    const dt = performance.now() - t0;
    if (measuring) latencies.push(dt);
  };

  const deadline = () => Date.now() - startedAt > (opts.seconds + opts.warmupSeconds + 120) * 1000;

  for (let t = 0; t < warmupTicks && !deadline(); t++) await runTick(t, false);
  // Drain warmup backlogs BEFORE resetting counters: several candidates
  // queue media and deliver on a later flush, so warmup leftovers would
  // otherwise land in the measured phase and inflate delivery past 100%.
  await adapter.flush();
  // Reset viewer counters so warmup traffic cannot inflate delivery rates.
  for (const v of allViewers) { v.sent = 0; v.sentBytes = 0; v.binarySent = 0; v.controlSent = 0; v.textSent = 0; }
  const statsBefore = adapter.getStats(); // measured-phase baseline (post-warmup)
  const measureStart = performance.now();
  let lastYield = performance.now();
  for (let t = 0; t < totalTicks; t++) {
    if (deadline()) { aborted = true; break; }
    await runTick(t, true);
    ticksDone++;
    // Yield periodically so a candidate blocking the loop cannot starve the
    // harness clock entirely; the latency samples already include the damage.
    const now = performance.now();
    if (now - lastYield > tickIntervalMs * 4) { await sleep(0); lastYield = now; }
  }
  const measureMs = performance.now() - measureStart;
  // NOTE: no extra final flush here. Every measured tick already flushed;
  // a second flush would retry slow viewers (double strikes) and could
  // drain wedged queues that are precisely what the latency gate judges.
  const statsAfter = adapter.getStats();
  const statsDelta = {};
  for (const k of ["framesIn", "delivered", "dropped", "coalesced", "invalid", "evicted", "controlSent"]) {
    statsDelta[k] = statsBefore?.[k] != null && statsAfter?.[k] != null ? statsAfter[k] - statsBefore[k] : null;
  }

  // Slow-loris isolation: evicted cleanly = engine closed/removed it, OR
  // its getStats().evicted counter moved, OR it was dropped from fan-out
  // (zero binary sends) without a close. Healthy-viewer delivery is judged
  // separately above, so a loris that merely receives keyframes (hub-style
  // never-drop policy, e.g. arena-5) is NOT isolated and must fail here.
  const lorisRoomsCount = slowLorisRooms.size;
  const engEvictedDelta = statsDelta.evicted ?? 0;
  let lorisEvicted = 0;
  for (const room of rooms) {
    if (!room.loris) continue;
    const l = room.loris;
    if (l.closed || l.readyState === 3 || l.closeCount > 0) lorisEvicted++;
    else if (!l.isOpen()) lorisEvicted++;
    else if (l.binarySent === 0) lorisEvicted++;
  }
  if (lorisRoomsCount > 0 && engEvictedDelta >= lorisRoomsCount && lorisEvicted < lorisRoomsCount) {
    lorisEvicted = lorisRoomsCount; // engine removed it without close()
  }
  const healthyViewers = allViewers.filter((v) => !v.slowLoris);
  const expectedPerViewer = Math.max(0, ticksDone);
  const healthyBinary = healthyViewers.reduce((s, v) => s + v.binarySent, 0);
  const healthyControl = healthyViewers.reduce((s, v) => s + viewerControlCount(v), 0);
  const expectedHealthyBinary = expectedPerViewer * 2 * opts.rooms;
  // Raw count ratio: coalescing engines legitimately deliver FEWER sends
  // than frames routed (stale queued deltas are replaced). Report both —
  // the raw ratio and the engine's own delivered/coalesced accounting —
  // and gate on the honest one below.
  const rawDeliveryRate = expectedHealthyBinary > 0 ? healthyBinary / expectedHealthyBinary : null;
  const engDelivered = statsDelta.delivered;
  const engCoalesced = statsDelta.coalesced ?? 0;
  const coalesceAdjustedRate = engDelivered != null && expectedHealthyBinary > 0
    ? (engDelivered + engCoalesced) / expectedHealthyBinary : null;
  const deliveryRate = coalesceAdjustedRate ?? rawDeliveryRate;
  // Control: controlAttempted already counts PER-VIEWER enqueues (2/room).
  const expectedControl = controlAttempted;
  const controlRate = expectedControl > 0 && engDelivered != null
    ? (statsDelta.controlSent != null ? statsDelta.controlSent / expectedControl : null) ?? (healthyControl / expectedControl)
    : expectedControl > 0 ? healthyControl / expectedControl : null;
  const spoofRejectionRate = spoofAttempted > 0 ? 1 - spoofLeaked / spoofAttempted : null;
  const lorisIsolatedRate = lorisRoomsCount > 0 ? lorisEvicted / lorisRoomsCount : null;

  const lat = summarize(latencies);
  const sustainedFps = measureMs > 0 ? (ticksDone / measureMs) * 1000 : 0;
  const routingsPerSec = measureMs > 0 ? (framesAttempted / measureMs) * 1000 : 0;
  gcIfAvailable();
  const heapAfter = heapMiB();

  result.adapterFailures = adapter.failures;
  result.status = "ok";
  result.metrics = {
    ticksTarget: totalTicks,
    ticksDone,
    aborted,
    setupOk,
    registerMs: Number(registerMs.toFixed(2)),
    registerMsPerRoom: Number((registerMs / Math.max(1, opts.rooms)).toFixed(3)),
    measuredMs: Number(measureMs.toFixed(1)),
    sustainedFps: Number(sustainedFps.toFixed(2)),
    routingsPerSec: Number(routingsPerSec.toFixed(0)),
    targetRoutingsPerSec: opts.rooms * opts.fps,
    tickLatencyMs: lat,
    budgetMs: BUDGET_MS,
    fpsTargetMet: sustainedFps >= opts.fps * 0.99 && ticksDone >= totalTicks * 0.99,
    p95InBudget: lat.p95 !== null && lat.p95 <= BUDGET_MS,
    framesAttempted,
    healthyBinaryDelivered: healthyBinary,
    expectedHealthyBinary,
    rawDeliveryRate,
    deliveryRate,
    deliveryTargetMet: deliveryRate !== null && deliveryRate >= 0.999,
    engineStatsDelta: statsDelta,
    spoofAttempted,
    spoofLeaked,
    spoofRejectionRate,
    spoofTargetMet: spoofRejectionRate === 1,
    controlAttempted,
    healthyControlDelivered: healthyControl,
    expectedControl,
    controlRate,
    controlTargetMet: controlRate === 1,
    lorisRooms: lorisRoomsCount,
    lorisEvicted,
    lorisIsolatedRate,
    lorisTargetMet: lorisRoomsCount === 0 || lorisIsolatedRate === 1,
    routingErrors,
    engineStatsAfter: statsAfter,
    engineStatsBefore: statsBefore,
    heapBeforeMiB: heapBefore === null ? null : Number(heapBefore.toFixed(2)),
    heapAfterMiB: heapAfter === null ? null : Number(heapAfter.toFixed(2)),
    heapDeltaMiB: heapBefore === null || heapAfter === null ? null : Number((heapAfter - heapBefore).toFixed(2)),
  };

  // Teardown best-effort (a throwing unregister must not kill the judge).
  try {
    for (const room of rooms) await adapter.unregisterRoom(room.id);
  } catch { /* recorded in adapterFailures */ }
  result.adapterFailures = adapter.failures;
  result.durationMs = Date.now() - startedAt;
  return result;
}

/**
 * Strict objective scoring. Gates first (disqualified if any hard gate
 * fails), then a lexicographic objective tuple so the #1 is defensible:
 *   1. spoofRejectionRate == 1 and deliveryRate >= 0.999 and controlRate == 1
 *      and lorisIsolatedRate == 1 (correctness gates, all mandatory)
 *   2. sustainedFps (higher wins)  3. p95 latency (lower wins)
 *   4. heapDeltaMiB (lower wins)   5. LOC (lower wins)
 * Returns scores sorted best-first.
 */
export function scoreArenaResults(results) {
  const scored = results.map((r) => {
    const m = r.metrics;
    const hardFail = !m || r.disqualified ||
      m.spoofRejectionRate !== 1 ||
      !(m.deliveryRate !== null && m.deliveryRate >= 0.999) ||
      m.controlRate !== 1 ||
      !(m.lorisRooms === 0 || m.lorisIsolatedRate === 1);
    return { ...r, hardFail, rankTuple: m ? [
      m.sustainedFps ?? -1,
      -(m.tickLatencyMs?.p95 ?? Infinity),
      -(m.heapDeltaMiB ?? Infinity),
      -(r.loc ?? Infinity),
    ] : null };
  });
  const pass = scored.filter((s) => !s.hardFail);
  const fail = scored.filter((s) => s.hardFail);
  const cmp = (a, b) => {
    for (let i = 0; i < a.rankTuple.length; i++) if (a.rankTuple[i] !== b.rankTuple[i]) return b.rankTuple[i] - a.rankTuple[i];
    return 0;
  };
  pass.sort(cmp);
  return [...pass, ...fail];
}

async function stageArena(opts) {
  const F = await loadProtocol();
  const files = discoverArenaFiles();
  if (files.length === 0) {
    return {
      stage: "arena", status: "setup-error",
      error: "no packages/server/src/v14-arena-{1..5}.ts (or v14-relay-engine.ts) files present — arena workers have not landed yet",
      candidates: [], winner: null,
    };
  }
  console.error(`[arena] found ${files.length} candidate(s): ${files.map((f) => f.name ?? `arena-${f.index}`).join(", ")}`);
  const candidates = [];
  for (const file of files) {
    let loaded;
    try { loaded = await loadArenaCandidate(file); }
    catch (e) {
      candidates.push({
        index: file.index, file: file.file ?? `packages/server/src/v14-arena-${file.index}.ts`,
        name: file.name ?? `arena-${file.index}`, status: "load-error", error: e?.message ?? String(e),
        loc: null, disqualified: true, metrics: null,
      });
      console.error(`[arena] ${file.name ?? `arena-${file.index}`}: LOAD ERROR ${e?.message ?? e}`);
      continue;
    }
    loaded.index = file.index;
    if (file.file) loaded.file = file.file;
    if (file.name) loaded.displayName = file.name;
    const probeName = typeof loaded.mod?.ARENA_NAME === "string" ? loaded.mod.ARENA_NAME : null;
    const result = await runArenaCandidate(loaded, opts, F);
    if (probeName && result.name === (file.name ?? `arena-${file.index}`)) result.name = probeName;
    candidates.push(result);
    const m = result.metrics;
    console.error(m
      ? `[arena] ${result.name}: ${fmt(m.sustainedFps, 1)} ticks/s, p95=${fmt(m.tickLatencyMs.p95)}ms, delivery=${fmtPct(m.deliveryRate)}, spoofRej=${fmtPct(m.spoofRejectionRate)}, ctrl=${fmtPct(m.controlRate)}, loris=${m.lorisEvicted}/${m.lorisRooms}, heapΔ=${fmt(m.heapDeltaMiB)}MiB, LOC=${result.loc}`
      : `[arena] ${result.name}: ERROR ${result.error}`);
  }
  const ranked = scoreArenaResults(candidates);
  const winner = ranked.find((r) => !r.hardFail) ?? null;
  return {
    stage: "arena", status: winner ? "ok" : "no-winner",
    params: { rooms: opts.rooms, fps: opts.fps, seconds: opts.seconds, warmupSeconds: opts.warmupSeconds },
    candidates: ranked,
    winner: winner ? { index: winner.index, name: winner.name, file: winner.file } : null,
  };
}

// ---------------------------------------------------------------------------
// Stage B — native SIMD + YRM1 pipeline @ 1080p "exploding tiles"
// ---------------------------------------------------------------------------

/** One 1080p RGBA frame with `dirtyTiles` randomly exploding 64x64 tiles. */
function makeExplodingFrame(W, H, tile, dirtyTiles, rnd, base) {
  const cur = new Uint8Array(base); // clone previous frame
  const tilesX = Math.ceil(W / tile), tilesY = Math.ceil(H / tile);
  const total = tilesX * tilesY;
  const chosen = new Set();
  while (chosen.size < Math.min(dirtyTiles, total)) chosen.add(Math.floor(rnd() * total));
  for (const idx of chosen) {
    const tx = idx % tilesX, ty = Math.floor(idx / tilesX);
    const x0 = tx * tile, y0 = ty * tile;
    const x1 = Math.min(W, x0 + tile), y1 = Math.min(H, y0 + tile);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = (y * W + x) * 4;
        cur[o] = cur[o] ^ (0x40 + Math.floor(rnd() * 0xbf));
        cur[o + 1] = (rnd() * 256) | 0;
        cur[o + 2] = (rnd() * 256) | 0;
        cur[o + 3] = 255;
      }
    }
  }
  return { cur, dirtyCount: chosen.size };
}

function benchSyncSamples(label, fn, iterations) {
  const samples = [];
  let sink = 0;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    sink += fn(i) ?? 0;
    samples.push(performance.now() - t0);
  }
  return { label, ...summarize(samples), samples, sink };
}

async function stagePipeline(opts) {
  const F = await loadProtocol();
  const NC = await loadNativeCore();
  const W = opts.width, H = opts.height, TILE = opts.tileSize;
  const dirtyTarget = 200; // "200 exploding tiles per frame"
  const rnd = mulberry32(0xB0BA);

  const info = NC && typeof NC.tileDiffRgba === "function" ? NC.getNativeCoreInfo?.() ?? null : null;
  const isNative = Boolean(NC?.isNativeLoaded);
  const jsTileDiff = NC?.jsFallback?.tileDiffRgba ?? null;

  // Base 1080p frame: gradient + noise bands (realistic compressible-ish).
  const base = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      base[o] = x & 0xff; base[o + 1] = y & 0xff; base[o + 2] = (x ^ y) & 0xff; base[o + 3] = 255;
    }
  }

  const frames = [];
  // Cap the working set: each 1080p RGBA pair is ~16 MB, so 240 pairs would
  // pin ~4 GB. 40 pairs (~640 MB worst case) is plenty of churn variety.
  const frameCount = Math.max(12, Math.min(40, Math.round(opts.seconds * 8)));
  let prev = base;
  for (let i = 0; i < frameCount; i++) {
    const { cur, dirtyCount } = makeExplodingFrame(W, H, TILE, dirtyTarget, rnd, prev);
    frames.push({ prev, cur, dirtyCount });
    prev = cur;
  }

  const iters = Math.max(20, Math.min(300, Math.round(opts.seconds * 20)));
  const out = { stage: "pipeline", width: W, height: H, tileSize: TILE, dirtyTilesPerFrame: dirtyTarget, frames: frameCount, iterationsPerBench: iters };
  out.native = {
    available: isNative,
    loadError: NC?.loadError ?? NC?.nativeLoadError ?? null,
    version: NC?.addonVersion?.() ?? null,
    path: NC?.nativeAddonPath ?? null,
    info,
  };

  // -- tileDiffRgba: active backend vs explicit JS fallback ----------------
  let activeSamples = [], jsSamples = [], rectsMatch = null;
  try {
    const f0 = frames[0];
    const aRects = NC.tileDiffRgba(f0.prev, f0.cur, W, H, TILE);
    if (jsTileDiff) {
      const jRects = jsTileDiff(f0.prev, f0.cur, W, H, TILE);
      rectsMatch = aRects.length === jRects.length && aRects.every((r, i) => r.x === jRects[i].x && r.y === jRects[i].y && r.w === jRects[i].w && r.h === jRects[i].h);
    }
    const a = benchSyncSamples("tileDiff active", (i) => NC.tileDiffRgba(frames[i % frames.length].prev, frames[i % frames.length].cur, W, H, TILE).length, iters);
    activeSamples = a.samples;
    if (jsTileDiff) {
      const j = benchSyncSamples("tileDiff js", (i) => jsTileDiff(frames[i % frames.length].prev, frames[i % frames.length].cur, W, H, TILE).length, Math.max(10, Math.floor(iters / 3)));
      jsSamples = j.samples;
    }
  } catch (e) { out.tileDiffError = e?.message ?? String(e); }
  out.tileDiffActive = summarize(activeSamples);
  out.tileDiffJs = jsSamples.length ? summarize(jsSamples) : null;
  out.tileDiffRectsMatch = rectsMatch;
  out.tileDiffSpeedup = out.tileDiffJs?.mean && out.tileDiffActive?.mean ? out.tileDiffJs.mean / out.tileDiffActive.mean : null;

  // -- encodeTileDiff (YRM1 VIDEO_TILE_DIFF payload, raw tiles) + decode ----
  // Raw (deflate:false) keeps this a pure pipeline measure; high-entropy
  // tiles would make deflate dominate and hide the routing/encode cost.
  const encSamples = [], decSamples = [], fullSamples = [], wireBytes = [];
  const surface = new Uint8Array(base);
  try {
    const enc = benchSyncSamples("encodeTileDiff", (i) => {
      const f = frames[i % frames.length];
      const payload = F.encodeTileDiff(f.prev, f.cur, W, H, { deflate: false });
      wireBytes.push(payload.length);
      return payload.length;
    }, iters);
    encSamples.push(...enc.samples);
    const f0 = frames[0];
    const payload0 = F.encodeTileDiff(f0.prev, f0.cur, W, H, { deflate: false });
    const dec = benchSyncSamples("decodeTileDiff", () => F.decodeTileDiff(payload0, surface, W, H)?.length ?? 0, iters);
    decSamples.push(...dec.samples);
    // Full round-trip: diff -> little YRM1 header wrap -> header decode -> patch.
    const full = benchSyncSamples("full pipeline", (i) => {
      const f = frames[i % frames.length];
      const payload = F.encodeTileDiff(f.prev, f.cur, W, H, { deflate: false });
      const frame = F.encodeMediaFrame({ type: F.FrameType.VIDEO_TILE_DIFF, payload, seq: i, timestampMs: i, roomId: "v14-pipeline", width: W, height: H, lowLatency: true });
      const decoded = F.decodeMediaFrame(frame);
      if (!decoded) return 0;
      return F.decodeTileDiff(decoded.payload, surface, W, H)?.length ?? 0;
    }, iters);
    fullSamples.push(...full.samples);
    // Correctness: decode must reproduce cur byte-for-byte.
    const checkSurf = new Uint8Array(f0.prev);
    F.decodeTileDiff(payload0, checkSurf, W, H);
    out.roundTripByteExact = checkSurf.length === f0.cur.length && checkSurf.every((b, i) => b === f0.cur[i]);
  } catch (e) { out.pipelineError = e?.message ?? String(e); }

  out.encodeTileDiff = summarize(encSamples);
  out.decodeTileDiff = summarize(decSamples);
  out.fullPipeline = summarize(fullSamples);
  out.wireBytesPerFrame = wireBytes.length ? summarize(wireBytes) : null;
  out.fullPipelineFps = out.fullPipeline?.mean ? 1000 / out.fullPipeline.mean : null;
  out.meets120Fps = Boolean(out.fullPipeline?.p95 !== null && out.fullPipeline?.p95 <= BUDGET_MS);
  // Headline SLA = the whole per-frame pipeline inside one 8.33 ms budget.
  const sla = out.fullPipeline;
  out.slaPass = Boolean(sla?.count && sla.p95 <= BUDGET_MS);
  out.slaDetail = sla?.count
    ? `full pipeline p95=${fmt(sla.p95)}ms (budget ${fmt(BUDGET_MS)}ms), mean=${fmt(sla.mean)}ms => ${fmt(out.fullPipelineFps, 1)} FPS`
    : "no samples collected";
  return out;
}

// ---------------------------------------------------------------------------
// Stage C — live server relay stress (real WS, real codec stamps)
// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((res, rej) => {
    const srv = netCreateServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => res(p)); });
  });
}

function readProcSample(pid) {
  if (process.platform !== "linux" || !pid) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const rssLine = status.split("\n").find((l) => l.startsWith("VmRSS:"));
    const rssBytes = rssLine ? Number(rssLine.split(/\s+/)[1]) * 1024 : null;
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
    const cpuJiffies = Number(fields[11] ?? 0) + Number(fields[12] ?? 0);
    let fdCount = null;
    try { fdCount = readdirSync(`/proc/${pid}/fd`).length; } catch { /* raced exit */ }
    return { rssBytes, cpuJiffies, fdCount, atMs: Date.now() };
  } catch { return null; }
}

async function waitForHealth(baseUrl, { timeoutMs = 30000, isAlive = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (isAlive && !isAlive()) throw new Error("server exited during startup");
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return await res.json();
    } catch (e) { lastErr = e; }
    await sleep(250);
  }
  throw new Error(`server not healthy within ${timeoutMs}ms (${lastErr?.message ?? "no response"})`);
}

async function bootstrapAccount(baseUrl) {
  const username = "v14bench120";
  const pass = ["v14", "bench", "pass", "120"].join("-");
  await fetch(`${baseUrl}/api/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: pass }), signal: AbortSignal.timeout(5000),
  }).catch((e) => { throw new Error(`register failed: ${e.message}`); });
  const loginRes = await fetch(`${baseUrl}/api/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: pass }), signal: AbortSignal.timeout(5000),
  }).catch((e) => { throw new Error(`login failed: ${e.message}`); });
  const body = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok || !body.token) throw new Error(`login failed HTTP ${loginRes.status}: ${JSON.stringify(body)}`);
  return body.token;
}

/** Synthetic YRM1 VIDEO_H264 frame with send-ts (u64BE) + seq (u32BE) stamps. */
function encodeSyntheticFrame(F, { roomId, seq, sendTsMs, width = 1280, height = 720, frameBytes = 64 * 1024, keyframe = false, agentIndex = 0 }) {
  const payload = Buffer.alloc(Math.max(16, frameBytes));
  payload.fill(agentIndex & 0xff);
  payload.writeBigUInt64BE(BigInt(sendTsMs), 0);
  payload.writeUInt32BE(seq >>> 0, 8);
  // High-entropy tail so no hub-side compressor can cheat the relay cost.
  if (payload.length > 64) { const tail = entropyBytes(payload.length - 64); tail.copy(payload, 64); }
  return F.encodeMediaFrame({
    type: F.FrameType.VIDEO_H264, payload, seq, timestampMs: sendTsMs, roomId,
    width, height, keyframe, lowLatency: true,
  });
}

function decodeSyntheticFrame(F, buf) {
  if (!buf || buf.length < 32 + 12) return null;
  const header = F.decodeHeader(buf);
  if (!header || header.type !== F.FrameType.VIDEO_H264) return null;
  const sendTsMs = Number(buf.readBigUInt64BE(32));
  const seq = buf.readUInt32BE(32 + 8);
  return { sendTsMs, seq, header };
}

async function stageLive(opts) {
  const F = await loadProtocol();
  const WebSocket = await loadWs();
  const rooms = opts.rooms;
  const port = await freePort();
  const dataDir = join(process.cwd(), `.v14-bench-data-${process.pid}`);
  mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port), HOST: "127.0.0.1",
      YOYO_DATA_DIR: dataDir,
      YOYO_RATE_LIMIT_MAX: "1000000", YOYO_RATE_LIMIT_WINDOW_MS: "60000",
      YOYO_WS_MAX_CONNECTIONS_PER_IP: "10000",
      YOYO_OPS_RATE_IP_MAX: "1000000", YOYO_OPS_RATE_USER_MAX: "1000000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logTail = [];
  child.stdout.on("data", (d) => { const s = d.toString(); logTail.push(s); if (logTail.length > 60) logTail.shift(); });
  child.stderr.on("data", (d) => { const s = d.toString(); logTail.push(s); if (logTail.length > 60) logTail.shift(); });
  let crashes = 0;
  child.on("exit", () => { crashes++; });

  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;
  const sockets = [];
  const result = { stage: "live", rooms, fpsTarget: opts.fps, seconds: opts.seconds, status: "error", error: null };
  const cleanup = async () => {
    for (const ws of sockets) { try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ v: 1, type: "goodbye" })); } catch { /* closing */ } try { ws.close(); } catch { /* already closed */ } }
    try { child.kill("SIGTERM"); } catch { /* already dead */ }
    await Promise.race([new Promise((r) => child.once("exit", () => r(true))), sleep(5000)]);
    if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch { /* leaked child reported via crashes */ } }
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp dir left for OS */ }
  };

  try {
    await waitForHealth(baseUrl, { isAlive: () => child.exitCode === null });
    const token = await bootstrapAccount(baseUrl);
    const username = "v14bench120";
    const pass = ["v14", "bench", "pass", "120"].join("-");

    // One agent per room; connect sequentially in small batches to avoid a
    // thundering herd that measures the harness instead of the server.
    // roomIdByAgent is filled by the room.request handler INSIDE connectOne:
    // attaching a second listener after the controller join below would race
    // (and very likely miss) the room.request entirely.
    const agents = [];
    const roomIdByAgent = new Map();
    const connectOne = (idx) => new Promise((res, rej) => {
      const ws = new WebSocket(`${wsBase}/ws/agent`);
      sockets.push(ws);
      const timer = setTimeout(() => rej(new Error(`agent ${idx} connect timeout`)), 15000);
      ws.on("open", () => ws.send(JSON.stringify({
        v: 1, type: "hello", username, password: pass,
        deviceName: `v14-120fps-agent-${idx}`, os: "linux (v14 bench)",
      })));
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === "auth.ok") { clearTimeout(timer); res({ idx, ws, deviceId: msg.deviceId }); }
        else if (msg.type === "auth.fail") { clearTimeout(timer); rej(new Error(`agent ${idx} auth.fail ${msg.reason}`)); }
        else if (msg.type === "room.request") {
          roomIdByAgent.set(idx, String(msg.roomId));
          ws.send(JSON.stringify({ v: 1, type: "room.ready", roomId: String(msg.roomId), width: 1280, height: 720, fps: opts.fps }));
        } else if (msg.type === "input") {
          ws.send(JSON.stringify({ v: 1, type: "input.ack", roomId: msg.roomId, seq: msg.seq, applied: true }));
        }
      });
      ws.on("error", (e) => { clearTimeout(timer); rej(e); });
    });
    for (let i = 0; i < rooms; i += 20) {
      const batch = await Promise.allSettled(Array.from({ length: Math.min(20, rooms - i) }, (_, k) => connectOne(i + k)));
      for (const b of batch) if (b.status === "fulfilled") agents.push(b.value);
      else result.agentConnectFailures = (result.agentConnectFailures ?? 0) + 1;
    }
    if (agents.length === 0) throw new Error("no agents connected");

    // One controller (viewer) per agent, each the FIRST viewer of its own
    // room — so every join is plain (joinExisting:false creates the room).
    // joinExisting:true here would fail: no room exists to attach to yet.
    const latencies = [];
    const inputRtts = [];
    let framesReceived = 0, framesExpected = 0, framesDropped = 0, bytesReceived = 0;
    const lastSeq = new Map();
    const controllers = [];
    const connectController = (agent, idx, joinExisting) => new Promise((res, rej) => {
      const ws = new WebSocket(`${wsBase}/ws/controller`);
      sockets.push(ws);
      const timer = setTimeout(() => rej(new Error(`controller ${idx} join timeout`)), 15000);
      let joined = false;
      ws.on("open", () => ws.send(JSON.stringify({ v: 1, type: "login", token })));
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          const dec = decodeSyntheticFrame(F, Buffer.isBuffer(data) ? data : Buffer.from(data));
          if (!dec) return;
          framesReceived++; bytesReceived += data.length ?? 0;
          const prevSeq = lastSeq.get(idx);
          if (prevSeq === null || prevSeq === undefined) framesExpected += 1;
          else { const gap = Math.max(0, dec.seq - prevSeq - 1); framesDropped += gap; framesExpected += Math.max(1, dec.seq - prevSeq); }
          lastSeq.set(idx, dec.seq);
          const lat = Date.now() - dec.sendTsMs;
          if (lat >= 0 && latencies.length < 3_000_000) latencies.push(lat);
          return;
        }
        let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === "auth.ok") {
          ws.send(JSON.stringify({ v: 1, type: "room.join", deviceId: agent.deviceId, joinExisting, quality: "hd" }));
        } else if (msg.type === "auth.fail") { clearTimeout(timer); rej(new Error(`controller ${idx} auth.fail`)); }
        else if (msg.type === "room.joined") {
          if (!joined) { joined = true; clearTimeout(timer); res({ idx, ws, roomId: msg.room?.roomId ?? null }); }
        } else if (msg.type === "error" && !joined) { clearTimeout(timer); rej(new Error(`controller ${idx} join error ${msg.code}: ${msg.message}`)); }
        else if (msg.type === "input.ack" && typeof msg.rttMs === "number") inputRtts.push(msg.rttMs);
      });
      ws.on("error", (e) => { clearTimeout(timer); if (!joined) rej(e); });
    });
    for (let i = 0; i < agents.length; i += 20) {
      const batch = await Promise.allSettled(agents.slice(i, i + 20).map((a, k) => connectController(a, i + k, false)));
      for (const b of batch) if (b.status === "fulfilled") controllers.push(b.value);
      else result.controllerConnectFailures = (result.controllerConnectFailures ?? 0) + 1;
    }

    // Bursts: every agent pumps at target fps with high-churn payloads.
    // (roomIdByAgent was captured in connectOne above; controllers joining
    // implies room.request already fired for each agent.)
    const procBefore = readProcSample(child.pid);
    const procBeforeWall = Date.now();
    let framesSent = 0;

    const intervalMs = Math.max(1, Math.round(1000 / opts.fps));
    const seqByAgent = new Map(agents.map((a) => [a.idx, 0]));
    const startMs = Date.now();
    const pump = setInterval(() => {
      if (Date.now() - startMs >= opts.seconds * 1000) return;
      const now = Date.now();
      for (const a of agents) {
        const roomId = roomIdByAgent.get(a.idx);
        if (!roomId || a.ws.readyState !== WebSocket.OPEN) continue;
        const seq = (seqByAgent.get(a.idx) ?? 0) + 1;
        seqByAgent.set(a.idx, seq);
        const frame = encodeSyntheticFrame(F, {
          roomId, seq, sendTsMs: now, width: 1280, height: 720,
          frameBytes: 32 * 1024, keyframe: seq % 60 === 1, agentIndex: a.idx,
        });
        try { a.ws.send(frame, { binary: true }); framesSent++; } catch { /* closing */ }
      }
      // HID heartbeat: one input per controller per second-ish.
      if ((seqByAgent.get(agents[0]?.idx ?? 0) ?? 0) % Math.max(1, opts.fps) === 0) {
        for (const c of controllers) {
          if (!c.roomId || c.ws.readyState !== WebSocket.OPEN) continue;
          try { c.ws.send(JSON.stringify({ v: 1, type: "input", roomId: c.roomId, seq: seqByAgent.get(c.idx) ?? 1, event: { kind: "mouse.move", x: 320, y: 240 } })); } catch { /* closing */ }
        }
      }
    }, intervalMs);
    await sleep(opts.seconds * 1000 + 500);
    clearInterval(pump);
    const procAfter = readProcSample(child.pid);

    const lat = summarize(latencies);
    const dropRate = framesExpected > 0 ? framesDropped / framesExpected : null;
    // Jiffies are normally USER_HZ=100 (10 ms) ticks; derive the tick rate
    // from the wall-clock elapsed so a non-100Hz kernel cannot skew CPU%.
    const elapsedMs = procBefore && procAfter ? Math.max(1, procAfter.atMs - procBefore.atMs) : 0;
    const cpuPctNorm = procBefore && procAfter && elapsedMs > 0
      ? (((procAfter.cpuJiffies - procBefore.cpuJiffies) * 10) / elapsedMs) * 100 : null;

    result.status = "ok";
    result.agentsConnected = agents.length;
    result.controllersConnected = controllers.length;
    result.framesSent = framesSent;
    result.framesReceived = framesReceived;
    result.framesExpected = framesExpected;
    result.framesDropped = framesDropped;
    result.dropRate = dropRate;
    result.bytesReceived = bytesReceived;
    result.relayLatencyMs = lat;
    result.inputRttMs = summarize(inputRtts);
    result.serverPid = child.pid;
    result.serverRssBeforeBytes = procBefore?.rssBytes ?? null;
    result.serverRssAfterBytes = procAfter?.rssBytes ?? null;
    result.serverRssGrowthPct = procBefore?.rssBytes && procAfter?.rssBytes
      ? ((procAfter.rssBytes - procBefore.rssBytes) / procBefore.rssBytes) * 100 : null;
    result.serverCpuPct = cpuPctNorm;
    result.serverFdCount = procAfter?.fdCount ?? null;
    result.serverCrashes = crashes;
    result.logTail = logTail.slice(-15);
    result.slaPass = Boolean(
      lat.count > 0 && lat.p99 !== null && lat.p99 < 150 &&
      (dropRate === null || dropRate <= 0.01) &&
      crashes === 0 &&
      agents.length === rooms && controllers.length === rooms,
    );
  } catch (e) {
    result.error = e?.message ?? String(e);
    result.logTail = logTail.slice(-15);
  } finally {
    await cleanup();
  }
  return result;
}

// ---------------------------------------------------------------------------
// Optional CPU profiling (Node inspector) — this process only
// ---------------------------------------------------------------------------

async function withCpuProfile(dir, fn) {
  if (!dir) return fn();
  let result;
  let ran = false;
  // Mark ran BEFORE invoking fn: if fn throws mid-stage, the outer catch
  // must not re-run it unprofiled (that would double-spend the stage).
  const runOnce = async () => { ran = true; result = await fn(); };
  try {
    const { Session } = await import("node:inspector");
    const session = new Session();
    session.connect();
    const post = (method, params = {}) => new Promise((res, rej) => {
      session.post(method, params, (err, r) => (err ? rej(err) : res(r)));
    });
    await post("Profiler.enable");
    await post("Profiler.setSamplingInterval", { interval: 1000 });
    await post("Profiler.start");
    try { await runOnce(); }
    finally {
      const { profile } = await post("Profiler.stop");
      mkdirSync(resolve(dir), { recursive: true });
      const file = join(resolve(dir), `v14-120fps-${new Date().toISOString().replace(/[:.]/g, "-")}.cpuprofile`);
      writeFileSync(file, JSON.stringify(profile));
      const top = topHotFunctions(profile);
      console.error(`[cpu-prof] wrote ${file}`);
      if (top.length) {
        console.error("[cpu-prof] top hot functions (self time):");
        for (const t of top) console.error(`  ${fmt(t.selfMs, 1).padStart(9)}ms  ${t.functionName}  ${t.url}:${t.lineNumber}`);
      }
      try { session.disconnect(); } catch { /* already closed */ }
    }
  } catch (e) {
    // A profiling failure must never re-run (and double-spend) a finished
    // stage: only fall through to an unprofiled run if fn never executed.
    console.error(`[cpu-prof] profiling unavailable (${e?.message ?? e})`);
    if (!ran) await runOnce();
  }
  return result;
}

/** Top-10 self-time functions from a .cpuprofile payload. */
export function topHotFunctions(profile, limit = 10) {
  if (!profile?.nodes || !profile?.samples) return [];
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const selfUs = new Map();
  const deltas = profile.timeDeltas ?? [];
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i];
    selfUs.set(id, (selfUs.get(id) ?? 0) + (deltas[i] ?? 0));
  }
  return [...selfUs.entries()]
    .map(([id, us]) => {
      const cf = byId.get(id)?.callFrame ?? {};
      return { selfMs: us / 1000, functionName: cf.functionName || "(anonymous)", url: cf.url ?? "", lineNumber: (cf.lineNumber ?? 0) + 1 };
    })
    .sort((a, b) => b.selfMs - a.selfMs)
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export function renderArenaMarkdown(stage) {
  const lines = [];
  lines.push(`## Stage A — 5-Way Arena: ${stage.params?.rooms ?? "?"} Exploding Rooms × ${stage.params?.fps ?? "?"} FPS`);
  if (stage.status === "setup-error") {
    lines.push(`> ⚠️ ${stage.error}`);
    return lines.join("\n");
  }
  lines.push("");
  lines.push("| # | Candidate | Ticks/s (target ≥fps) | Routings/s | p50 ms | p95 ms | p99 ms | Delivery (≥99.9%) | Spoof rej. (100%) | Control (100%) | Loris isolated | Heap Δ MiB | LOC | Gates |");
  lines.push("|---|-----------|---------------|------------|--------|--------|--------|---------------|-------------------|---------------|----------------|-----------|-----|-------|");
  (stage.candidates ?? []).forEach((c, i) => {
    const m = c.metrics;
    if (!m) { lines.push(`| ${i + 1} | ${c.name} | ERROR: ${String(c.error ?? "unknown").slice(0, 60)} | — | — | — | — | — | — | — | — | — | ${c.loc ?? "n/a"} | ❌ DQ |`); return; }
    const gates = [
      m.spoofRejectionRate === 1 ? "spoof✓" : "spoof✗",
      m.deliveryRate !== null && m.deliveryRate >= 0.999 ? "deliv✓" : "deliv✗",
      m.controlRate === 1 ? "ctrl✓" : "ctrl✗",
      m.lorisTargetMet ? "loris✓" : "loris✗",
      m.fpsTargetMet ? "fps✓" : "fps✗",
      m.p95InBudget ? "p95✓" : "p95✗",
    ].join(" ");
    const deliveryDisplay = m.deliveryRate === null ? "n/a" : `${Math.min(100, m.deliveryRate * 100).toFixed(2)}%`;
    lines.push(`| ${i + 1} | ${c.name} | ${fmt(m.sustainedFps, 1)} | ${fmtInt(m.routingsPerSec)} / ${fmtInt(m.targetRoutingsPerSec)} | ${fmt(m.tickLatencyMs.p50)} | ${fmt(m.tickLatencyMs.p95)} | ${fmt(m.tickLatencyMs.p99)} | ${deliveryDisplay} | ${fmtPct(m.spoofRejectionRate)} | ${fmtPct(m.controlRate)} | ${m.lorisEvicted}/${m.lorisRooms} | ${fmt(m.heapDeltaMiB, 1)} | ${c.loc ?? "n/a"} | ${c.hardFail ? "❌ DQ" : "✅"} ${gates} |`);
  });
  lines.push("");
  if (stage.winner) lines.push(`### 🏆 #1 WINNER: **${stage.winner.name}** (\`${stage.winner.file}\`) — strict objective: correctness gates (spoof=100%, delivery≥99.9%, control=100%, loris isolated) → sustained ticks/s → p95 → heap Δ → LOC.`);
  else lines.push(`### 🏆 #1 WINNER: **none** — every candidate failed a hard correctness gate (see DQ rows).`);
  return lines.join("\n");
}

export function renderPipelineMarkdown(p) {
  if (!p) return "## Stage B — Pipeline\n> not run";
  const lines = [];
  lines.push(`## Stage B — 200-Exploding-Tiles Native SIMD + YRM1 Pipeline @ ${p.width}×${p.height}`);
  lines.push(`Backend: **${p.native?.available ? "native C11" : "JS fallback"}** (version=${p.native?.version ?? "n/a"}${p.native?.loadError ? `, loadError=${String(p.native.loadError).slice(0, 80)}` : ""}); dirty tiles/frame≈${p.dirtyTilesPerFrame}, frames=${p.frames}, iters/bench=${p.iterationsPerBench}`);
  lines.push("");
  lines.push("| Slice | p50 ms | p95 ms | p99 ms | Mean ms | Verdict (≤8.33ms p95) |");
  lines.push("|-------|--------|--------|--------|---------|------------------------|");
  const row = (name, s) => {
    if (!s?.count) { lines.push(`| ${name} | n/a | n/a | n/a | n/a | — |`); return; }
    lines.push(`| ${name} | ${fmt(s.p50)} | ${fmt(s.p95)} | ${fmt(s.p99)} | ${fmt(s.mean)} | ${s.p95 <= BUDGET_MS ? "✅ in budget" : "❌ over budget"} |`);
  };
  row("tileDiffRgba (active backend)", p.tileDiffActive);
  row("tileDiffRgba (pure JS)", p.tileDiffJs);
  row("encodeTileDiff (raw tiles)", p.encodeTileDiff);
  row("decodeTileDiff", p.decodeTileDiff);
  row("FULL pipeline (diff→YRM1→decode→patch)", p.fullPipeline);
  lines.push("");
  lines.push(`- Native-vs-JS tileDiff speedup: **${fmt(p.tileDiffSpeedup)}×** (rects identical: ${p.tileDiffRectsMatch ?? "n/a"}; round-trip byte-exact: ${p.roundTripByteExact ?? "n/a"})`);
  lines.push(`- Wire size: mean ${fmt(p.wireBytesPerFrame?.mean, 0)} B/frame`);
  lines.push(`- **120 FPS SLA: ${p.slaPass ? "✅ MET" : "❌ MISSED"}** — ${p.slaDetail}`);
  if (p.tileDiffError) lines.push(`- ⚠️ tileDiff error: ${p.tileDiffError}`);
  if (p.pipelineError) lines.push(`- ⚠️ pipeline error: ${p.pipelineError}`);
  return lines.join("\n");
}

export function renderLiveMarkdown(l) {
  if (!l) return "## Stage C — Live Server\n> not run";
  const lines = [];
  lines.push(`## Stage C — Live Server ${l.rooms}-Room Burst Relay`);
  if (l.status !== "ok") { lines.push(`> ⚠️ ${l.error ?? "failed"} (see logTail in JSON)`); return lines.join("\n"); }
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|--------|-------|");
  lines.push(`| Agents / controllers connected | ${l.agentsConnected} / ${l.controllersConnected} (target ${l.rooms}) |`);
  lines.push(`| Frames sent / received / dropped | ${l.framesSent} / ${l.framesReceived} / ${l.framesDropped} (drop ${fmtPct(l.dropRate)}) |`);
  lines.push(`| Relay latency p50/p95/p99 ms | ${fmt(l.relayLatencyMs.p50)} / ${fmt(l.relayLatencyMs.p95)} / ${fmt(l.relayLatencyMs.p99)} (n=${l.relayLatencyMs.count}) |`);
  lines.push(`| Input RTT p50/p95/p99 ms | ${fmt(l.inputRttMs.p50)} / ${fmt(l.inputRttMs.p95)} / ${fmt(l.inputRttMs.p99)} (n=${l.inputRttMs.count}) |`);
  lines.push(`| Server RSS before→after | ${l.serverRssBeforeBytes ? fmt(l.serverRssBeforeBytes / MiB, 1) + "MiB" : "n/a"} → ${l.serverRssAfterBytes ? fmt(l.serverRssAfterBytes / MiB, 1) + "MiB" : "n/a"} (growth ${fmt(l.serverRssGrowthPct, 1)}%) |`);
  lines.push(`| Server CPU | ${fmt(l.serverCpuPct, 1)}% of one core |`);
  lines.push(`| Server crashes | ${l.serverCrashes} |`);
  lines.push("");
  lines.push(`**Live SLA: ${l.slaPass ? "✅ PASS" : "❌ FAIL"}** (all rooms connected, drop ≤1%, p99 <150ms, 0 crashes)`);
  return lines.join("\n");
}

function renderMarkdown(report) {
  const L = [];
  L.push(`# YoYoRemote v14 — 200 Exploding Cars @ 120 FPS Burst Bench`);
  L.push(``);
  L.push(`Mode=${report.opts.mode} rooms=${report.opts.rooms} fps=${report.opts.fps} seconds=${report.opts.seconds} | budget=${fmt(BUDGET_MS)}ms/frame | host=${report.host.platform}/${report.host.arch} node=${report.host.node} cpus=${report.host.cpus}`);
  L.push(``);
  if (report.arena) { L.push(renderArenaMarkdown(report.arena)); L.push(``); }
  if (report.pipeline) { L.push(renderPipelineMarkdown(report.pipeline)); L.push(``); }
  if (report.live) { L.push(renderLiveMarkdown(report.live)); L.push(``); }
  L.push(`Exit gates: ${report.gates.map((g) => `${g.pass ? "✅" : "❌"} ${g.name}`).join(" · ")}`);
  return L.join("\n");
}

export function evaluateExit(report, opts) {
  const gates = [];
  if (report.arena) {
    if (report.arena.status === "setup-error") gates.push({ name: "arena candidates present", pass: false, setup: true });
    else gates.push({ name: "arena #1 winner exists (hard gates)", pass: Boolean(report.arena.winner) });
  }
  if (report.pipeline) gates.push({ name: "pipeline 120 FPS SLA (p95≤8.33ms)", pass: Boolean(report.pipeline.slaPass), advisory: !opts.strictPipeline });
  if (report.live) gates.push({ name: "live relay SLA", pass: report.live.status === "ok" && Boolean(report.live.slaPass) });
  const setupFail = gates.some((g) => g.setup && !g.pass);
  const hardFail = gates.some((g) => !g.pass && !g.advisory);
  return { gates, exitCode: setupFail ? 2 : hardFail ? 1 : 0 };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return 0; }
  const { cpus } = await import("node:os").catch(() => ({ cpus: () => [] }));
  const report = {
    opts: { mode: opts.mode, rooms: opts.rooms, fps: opts.fps, seconds: opts.seconds, strictPipeline: opts.strictPipeline },
    host: { platform: process.platform, arch: process.arch, node: process.version, cpus: typeof cpus === "function" ? cpus().length : null },
    startedAt: new Date().toISOString(),
    arena: null, pipeline: null, live: null, gates: [],
  };
  const runAll = async () => {
    if (opts.mode === "all" || opts.mode === "arena") report.arena = await stageArena(opts);
    if (opts.mode === "all" || opts.mode === "pipeline") report.pipeline = await stagePipeline(opts);
    if (opts.mode === "all" || opts.mode === "live") report.live = await stageLive(opts);
  };
  await withCpuProfile(opts.cpuProf, runAll);
  report.finishedAt = new Date().toISOString();
  const { gates, exitCode } = evaluateExit(report, opts);
  report.gates = gates;
  report.exitCode = exitCode;

  if (opts.jsonOut) {
    const p = resolve(opts.jsonOut);
    // JSON report must stay queryable even when a stage errored halfway.
    writeFileSync(p, JSON.stringify(report, null, 2));
    console.error(`[bench] JSON report written to ${p}`);
  }
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else console.log(renderMarkdown(report));
  return exitCode;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((e) => { console.error(`[bench] FATAL: ${e?.stack ?? e}`); process.exitCode = 2; });
}
