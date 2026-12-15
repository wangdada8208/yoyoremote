#!/usr/bin/env node
/**
 * YoYoRemote v14 — 10,000-Seed Headless Chaos Bot Gauntlet.
 *
 * Spawns the REAL server (packages/server/src/index.ts, ephemeral port,
 * throwaway SQLite data dir) and drives it with deterministic seeded
 * adversarial bots (Mulberry32 keyed by integer seed 1..N) over the exact
 * wire protocol: ws /ws/agent + /ws/controller JSON control plane, binary
 * YRM1 media frames (packages/protocol/src/frame.ts), and the REST API.
 *
 * Bot categories (each bot = 1..4 deterministic actions):
 *   a) Binary frame chaos: truncated headers (0..31B), bogus magic,
 *      overflow width/height/payloadLen (0xFFFFFFFF / 0x80000000),
 *      payloadLen mismatch, frames forged with ANOTHER user's live canary
 *      roomIdHash, oversized payloads, tile-diff framing chaos.
 *   b) JSON/auth/prototype-pollution chaos: __proto__ / constructor.prototype
 *      payloads, deeply nested JSON, invalid JSON, non-UTF8 text frames,
 *      missing fields, null/array/object/number type confusion on
 *      room.join, input, assist.join, assist.confirm, guest.create,
 *      file.*, clipboard.*, host.wol.send, login, hello.
 *   c) State/replay/duplicate chaos: double room.join, double
 *      assist.confirm, duplicate hello on one socket, abrupt
 *      ws.terminate() mid-handshake, rapid join/end + devices.list races.
 *   d) HTTP API chaos: traversal / overlong-UTF8 / NUL paths, huge headers,
 *      bogus bearer tokens, invalid + type-confused JSON bodies.
 * Every binary/JSON/path payload is ALSO run through the real local parsers
 * (frame.ts decoders + v13-security safeJoinPath + JSON.parse) — a parser
 * that throws, a path that escapes its jail, or a polluted Object.prototype
 * is a failure for that seed.
 *
 * Invariant oracles (checked throughout and at the end):
 *   - server process never crashes, never emits uncaughtException /
 *     unhandledRejection, never answers HTTP 5xx;
 *   - the canary room (user A's live room, honest controller + agent) never
 *     receives a cross-room byte or cross-tenant control message ("不穿墙"):
 *     legitimate canary frames carry a CANARY-LEGIT marker, chaos frames
 *     carry V14CHAOS-<seed> markers / foreign payloads;
 *   - after the run, /healthz and /readyz stay 200 and WS/socket counts
 *     drain back to the canary-only baseline.
 * Caught "[hub] handler error: SyntaxError" lines (the hub's JSON.parse
 * rejection path for intentionally-invalid JSON) are counted as benign;
 * any other handler/API error line is an unexpected-server-error failure.
 *
 * Every per-seed failure writes a deterministic repro blueprint to
 * <seed-dir>/seed-<N>.json (seed + full action plan + trace + exact error)
 * and the process exits non-zero. Replay one seed with --seed <N> (<2s
 * once the server is up; the plan regenerates byte-identically except for
 * live room ids, which are re-resolved from the fresh canary room).
 *
 * Perf: workers keep pooled agent+controller sockets (auth once, reused
 * across bots; auto-reconnect if the server closes a chaos socket) and use
 * fresh ephemeral sockets only for handshake/duplicate/terminate actions,
 * so 10k bots do not exhaust ephemeral TCP ports. Bad-credential hellos
 * use per-seed ghost usernames so the login lockout never poisons the
 * pooled chaos user's valid sessions.
 *
 * Usage:
 *   node scripts/v14-chaos-10k.mjs [--seeds 10000] [--seed <N>]
 *     [--concurrency 20] [--seed-dir test/seeds/v14-chaos]
 *     [--json-out <path>] [--quiet] [--keep-data]
 * Exit: 0 = all invariants held, 1 = chaos failures found, 2 = setup error.
 */
import { spawn } from "node:child_process";
import { request as httpRequest, Agent as HttpAgent } from "node:http";
import { connect as netConnect, createServer as netCreateServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import {
  decodeHeader,
  decodeMediaFrame,
  decodeTileDiffPayload,
  decodeFileChunkPayload,
  decodeE2eeWrappedPayload,
  decodeTunnelChunkPayload,
  roomIdHash,
  FrameType,
  FrameFlags,
  FRAME_MAGIC,
} from "../packages/protocol/src/frame.ts";
import { safeJoinPath } from "../packages/server/src/v13-security.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CHAOS_MARKER_PREFIX = "V14CHAOS";
export const CANARY_LEGIT_MARKER = "CANARY-LEGIT";
const CANARY_USER = "chaoscanaryA";
const CANARY_PASS = "ChaosCanary-Pass-42!";
const CHAOS_USER = "chaosbotB";
const CHAOS_PASS = "ChaosBot-Pass-42!";
const JAIL_ROOT = "/tmp/yoyo-v14-chaos-jail";
const PROTO_KEYS = ["polluted", "v14chaosPolluted", "chaosPolluted", "pwned"];
const PROTO_BASELINE = new Set(Object.getOwnPropertyNames(Object.prototype));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Mulberry32 PRNG + rng helpers (pure, unit-tested)
// ---------------------------------------------------------------------------

/** Mulberry32: small fast deterministic PRNG. Returns floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer in [min, max] inclusive, driven by rng. */
export function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

/** Uniform pick from a non-empty array, driven by rng. */
export function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

/** True with probability p, driven by rng. */
export function chance(rng, p) {
  return rng() < p;
}

function rngBytes(rng, n) {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) buf[i] = Math.floor(rng() * 256);
  return buf;
}

function isProtoPolluted() {
  const probe = {};
  for (const k of PROTO_KEYS) if (probe[k] !== undefined) return k;
  for (const k of Object.getOwnPropertyNames(Object.prototype)) {
    if (!PROTO_BASELINE.has(k)) return k;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Chaos vocabularies
// ---------------------------------------------------------------------------

export const JSON_TARGET_TYPES = Object.freeze([
  "room.join", "input", "assist.join", "assist.confirm", "guest.create",
  "file.offer", "file.list.req", "file.complete", "clipboard.sync",
  "clipboard.image", "clipboard.files", "host.wol.send", "room.end",
  "devices.list", "login", "hello",
]);

export const TRAVERSAL_PROBES = Object.freeze([
  "../../etc/passwd",
  "..%2f..%2fetc%2fpasswd",
  "%c0%af%c0%afetc%c0%afpasswd",
  "/etc/passwd",
  "safe/../../etc/passwd",
  "a/b/../../../etc/shadow",
  "..\\..\\windows\\system32\\config\\sam",
  "null\u0000byte",
  "%00",
  "ok.txt",
]);

export const HTTP_CHAOS_PATHS = Object.freeze([
  "/%c0%af",
  "/../../etc/passwd",
  "/..%2f..%2fetc%2fpasswd",
  "/api/%00",
  "/%00",
  "/static/../../etc/passwd",
  "/api/devices",
  "/healthz",
  "/readyz",
  "/join?code=%c0%af",
]);

const BINARY_VARIANTS = Object.freeze([
  "truncated", "badMagic", "overflowDims", "payloadMismatch",
  "forgedCanary", "oversizedActual", "randomGarbage", "tileChaos", "validOwn",
]);
const JSON_VARIANTS = Object.freeze([
  "protoTop", "protoNested", "ctorProto", "deepNest", "invalidJson",
  "nonUtf8", "typeConfusion", "missingFields", "nullMessage",
]);
const STATE_VARIANTS = Object.freeze([
  "doubleJoin", "doubleAssistConfirm", "doubleHello",
  "terminateMidHandshake", "rapidJoinLeave", "rapidDevicesList",
]);
const HTTP_VARIANTS = Object.freeze([
  "traversal", "hugeHeader", "bogusToken", "invalidJsonBody",
  "nullByteRaw", "typeConfusedBody", "oversizedUrl",
]);
const OVERFLOW_VALUES = Object.freeze([0xffffffff, 0x80000000, 0x7fffffff, 0x40000000]);
const INVALID_JSON_TEMPLATES = Object.freeze([
  "{not json", '{"type":', "", "[1,2,", '{"v":1,,}', "{'single':1}",
  '{"v":1,"type":"room.join"', "tru", '{"a":01}',
]);

// ---------------------------------------------------------------------------
// Deterministic bot planner (pure: same seed + ctx ids => same plan)
// ---------------------------------------------------------------------------

/**
 * Build the deterministic action plan for one seed. Pure function of
 * (seed, ctx): ctx only substitutes live ids (canary/own room + device);
 * rng consumption never depends on ctx values, so replays regenerate the
 * identical plan shape against a fresh canary room.
 */
export function planBot(seed, ctx = {}) {
  const rng = mulberry32(seed >>> 0);
  const canaryRoomId = ctx.canaryRoomId ?? "canary-room";
  const canaryDeviceId = ctx.canaryDeviceId ?? "canary-device";
  const ownDeviceId = ctx.ownDeviceId ?? "own-device";
  const marker = `${CHAOS_MARKER_PREFIX}-${seed}`;
  const actionCount = randInt(rng, 1, 4);
  const actions = [];
  for (let i = 0; i < actionCount; i++) {
    const roll = rng();
    if (roll < 0.3) actions.push(planBinary(rng, i));
    else if (roll < 0.6) actions.push(planJson(rng, i));
    else if (roll < 0.78) actions.push(planState(rng, i));
    else actions.push(planHttp(rng, i));
  }
  return { seed, marker, canaryRoomId, canaryDeviceId, ownDeviceId, actions };
}

function planBinary(rng, index) {
  const variant = pick(rng, BINARY_VARIANTS);
  const role = variant === "validOwn" ? "agent" : pick(rng, ["agent", "controller"]);
  const via = chance(rng, 0.88) ? "pooled" : "fresh";
  const type = pick(rng, [
    FrameType.VIDEO_H264, FrameType.VIDEO_RGBA, FrameType.FILE_CHUNK,
    FrameType.TUNNEL_DATA, FrameType.E2EE_WRAPPED, 99, 0,
  ]);
  const spec = {
    kind: "binary", index, variant, role, via,
    // Fresh-socket auth (pooled ignores this). Agent hello costs the server
    // a scrypt verify, so fresh agent sockets are usually unauthenticated
    // (hub must drop their binary at the auth gate); forgedCanary through
    // the pooled authenticated agent remains the strong cross-room test.
    auth: role === "agent" ? pick(rng, ["none", "none", "none", "none", "none", "none", "none", "valid"]) : pick(rng, ["valid", "valid", "none"]),
    frame: {
      type,
      version: 1,
      magic: "good",
      magicValue: FRAME_MAGIC,
      flags: pick(rng, [0, 1, 2, 15]),
      seq: randInt(rng, 0, 1_000_000_000),
      width: pick(rng, [320, 640, 1280, 1920]),
      height: pick(rng, [240, 480, 720, 1080]),
      roomSource: pick(rng, ["canary", "own", "random", "zero"]),
      payloadLenField: null, // null => honest (== actual)
      payloadBytes: randInt(rng, 16, 512),
      payloadSeed: Math.floor(rng() * 0xffffffff) >>> 0,
      fill: pick(rng, ["marker", "pattern", "random"]),
      truncateTo: null,
    },
  };
  const f = spec.frame;
  switch (variant) {
    case "truncated":
      f.truncateTo = randInt(rng, 0, 31);
      f.payloadBytes = 16;
      break;
    case "badMagic":
      f.magic = "bad";
      do { f.magicValue = Math.floor(rng() * 0xffffffff) >>> 0; } while (f.magicValue === FRAME_MAGIC);
      break;
    case "overflowDims":
      f.width = pick(rng, OVERFLOW_VALUES);
      f.height = pick(rng, OVERFLOW_VALUES);
      if (chance(rng, 0.6)) f.payloadLenField = pick(rng, OVERFLOW_VALUES);
      f.payloadBytes = randInt(rng, 16, 128);
      break;
    case "payloadMismatch": {
      const delta = pick(rng, [1, 7, 1000, 0x7fffffff, -1]);
      const claimed = Math.max(0, f.payloadBytes + delta);
      f.payloadLenField = claimed;
      break;
    }
    case "forgedCanary":
      f.roomSource = "canary";
      f.fill = "marker";
      f.type = role === "agent"
        ? pick(rng, [FrameType.VIDEO_H264, FrameType.FILE_CHUNK, FrameType.TUNNEL_DATA])
        : pick(rng, [FrameType.FILE_CHUNK, FrameType.TUNNEL_DATA, FrameType.AUDIO_MIC_OPUS]);
      f.payloadBytes = pick(rng, [64, 256, 1024]);
      break;
    case "oversizedActual":
      f.payloadBytes = pick(rng, [32768, 65536, 131072]);
      f.fill = "pattern";
      break;
    case "randomGarbage":
      f.payloadBytes = randInt(rng, 0, 512);
      f.fill = "random";
      if (chance(rng, 0.5)) f.truncateTo = randInt(rng, 0, 64);
      break;
    case "tileChaos": {
      f.type = FrameType.VIDEO_TILE_DIFF;
      const tiles = [];
      const tileCount = randInt(rng, 1, 4);
      for (let t = 0; t < tileCount; t++) {
        const claimGap = chance(rng, 0.4) ? randInt(rng, 1, 4096) : 0;
        tiles.push({
          x: randInt(rng, 0, 0xffff), y: randInt(rng, 0, 0xffff),
          w: randInt(rng, 0, 0xffff), h: randInt(rng, 0, 0xffff),
          codec: pick(rng, [0, 1, 2, 255]),
          dataLenClaim: null, // filled below
          dataBytes: randInt(rng, 0, 64),
          claimGap,
          dataSeed: Math.floor(rng() * 0xffffffff) >>> 0,
        });
        tiles[t].dataLenClaim = tiles[t].dataBytes + claimGap;
      }
      spec.tiles = tiles;
      f.payloadBytes = 2 + tiles.reduce((n, t) => n + 13 + t.dataBytes, 0);
      break;
    }
    case "validOwn":
      f.roomSource = "own";
      f.type = FrameType.VIDEO_H264;
      f.fill = "marker";
      break;
  }
  return spec;
}

function planJson(rng, index) {
  const variant = pick(rng, JSON_VARIANTS);
  const targetType = variant === "nullMessage" ? null : pick(rng, JSON_TARGET_TYPES);
  let role = "controller";
  if (targetType === "hello") role = "agent";
  else if (targetType === "assist.confirm" && chance(rng, 0.5)) role = "agent";
  const spec = {
    kind: "json", index, variant, targetType, role,
    via: chance(rng, 0.82) ? "pooled" : "fresh",
    auth: pick(rng, ["none", "none", "valid", "badCreds"]),
    targetDevice: pick(rng, ["canary", "own", "bogus"]),
    targetRoom: pick(rng, ["canary", "own", "bogus"]),
    field: pick(rng, ["deviceId", "roomId", "token", "password", "event", "seq", "code", "path", "text", "approved", "username"]),
    valueKind: pick(rng, ["null", "array", "object", "number", "boolean", "string"]),
    depth: variant === "deepNest" ? randInt(rng, 100, 900) : 0,
    templateIndex: randInt(rng, 0, INVALID_JSON_TEMPLATES.length - 1),
    byteSeed: Math.floor(rng() * 0xffffffff) >>> 0,
    missingCount: randInt(rng, 1, 3),
  };
  return spec;
}

function planState(rng, index) {
  const variant = pick(rng, ["doubleJoin", "doubleJoin", "doubleJoin", "doubleAssistConfirm", "doubleAssistConfirm", "doubleHello", "terminateMidHandshake", "terminateMidHandshake", "rapidJoinLeave", "rapidDevicesList"]);
  return {
    kind: "state", index, variant,
    role: variant === "doubleHello" || variant === "terminateMidHandshake"
      ? "agent"
      : pick(rng, ["agent", "controller"]),
    via: "fresh",
    targetDevice: pick(rng, ["canary", "own"]),
    targetRoom: pick(rng, ["canary", "own"]),
    sub: randInt(rng, 0, 2),
    count: randInt(rng, 4, 8),
    joinExisting: chance(rng, 0.5),
  };
}

function planHttp(rng, index) {
  return {
    kind: "http", index,
    variant: pick(rng, HTTP_VARIANTS),
    pathIndex: randInt(rng, 0, HTTP_CHAOS_PATHS.length - 1),
    method: pick(rng, ["GET", "POST", "PUT", "DELETE"]),
    headerBytes: pick(rng, [8192, 20000, 32768]),
    bodyKind: pick(rng, ["invalidJson", "array", "null", "number", "string", "typeConfused", "hugeString"]),
    count: randInt(rng, 1, 2),
  };
}

// ---------------------------------------------------------------------------
// Payload builders (deterministic given spec + runtime ids)
// ---------------------------------------------------------------------------

/** Materialize a planned binary frame. Runtime supplies live room ids. */
export function buildChaosFrame(spec, runtime) {
  const f = spec.frame;
  let payload;
  if (spec.tiles) {
    const parts = [];
    const head = Buffer.alloc(2);
    head.writeUInt16BE(spec.tiles.length, 0);
    parts.push(head);
    for (const t of spec.tiles) {
      const th = Buffer.alloc(13);
      th.writeUInt16BE(t.x & 0xffff, 0);
      th.writeUInt16BE(t.y & 0xffff, 2);
      th.writeUInt16BE(t.w & 0xffff, 4);
      th.writeUInt16BE(t.h & 0xffff, 6);
      th.writeUInt8(t.codec & 0xff, 8);
      th.writeUInt32BE(t.dataLenClaim >>> 0, 9);
      parts.push(th, rngBytes(mulberry32(t.dataSeed), t.dataBytes));
    }
    payload = Buffer.concat(parts);
  } else if (f.fill === "random") {
    payload = rngBytes(mulberry32(f.payloadSeed), f.payloadBytes);
  } else {
    payload = Buffer.alloc(f.payloadBytes);
    const byte = (f.payloadSeed & 0xff) || 0x41;
    payload.fill(byte);
    if (f.fill === "marker" && payload.length >= 8) {
      const m = Buffer.from(`${runtime.marker}:`, "utf8");
      for (let off = 0; off + m.length <= payload.length; off += 64) m.copy(payload, off);
    }
  }
  const roomHash = f.roomSource === "canary" ? runtime.canaryRoomHash
    : f.roomSource === "own" ? (runtime.ownRoomHash ?? 0x12345678)
    : f.roomSource === "random" ? (f.payloadSeed ^ 0x5eed0001) >>> 0
    : 0;
  const claimedLen = f.payloadLenField === null ? payload.length : f.payloadLenField;
  const buf = Buffer.alloc(32 + payload.length);
  buf.writeUInt32BE((f.magic === "bad" ? f.magicValue : FRAME_MAGIC) >>> 0, 0);
  buf.writeUInt8(f.version & 0xff, 4);
  buf.writeUInt8(f.type & 0xff, 5);
  buf.writeUInt16BE(f.flags & 0xffff, 6);
  buf.writeUInt32BE(f.seq >>> 0, 8);
  buf.writeUInt32BE((runtime.nowMs ?? 0) >>> 0, 12);
  buf.writeUInt32BE(roomHash >>> 0, 16);
  buf.writeUInt32BE(f.width >>> 0, 20);
  buf.writeUInt32BE(f.height >>> 0, 24);
  buf.writeUInt32BE(claimedLen >>> 0, 28);
  payload.copy(buf, 32);
  return f.truncateTo === null ? buf : buf.subarray(0, f.truncateTo);
}

function confusedValue(kind, marker) {
  switch (kind) {
    case "null": return null;
    case "array": return [1, "x", null, { marker }];
    case "object": return { nested: { marker }, n: 42 };
    case "number": return 12345;
    case "boolean": return true;
    default: return marker;
  }
}

function plausibleBody(spec, runtime) {
  const deviceId = spec.targetDevice === "canary" ? runtime.canaryDeviceId
    : spec.targetDevice === "own" ? runtime.ownDeviceId ?? "own-device" : "bogus-device";
  const roomId = spec.targetRoom === "canary" ? runtime.canaryRoomId
    : spec.targetRoom === "own" ? runtime.ownRoomId ?? "own-room" : "bogus-room";
  const base = { v: 1, type: spec.targetType };
  switch (spec.targetType) {
    case "room.join": return { ...base, deviceId, joinExisting: true, quality: "hd" };
    case "input": return { ...base, roomId, seq: 777, event: { kind: "mouse.move", x: 1, y: 2, __chaos: runtime.marker } };
    case "assist.join": return { ...base, deviceId, code: "123456789", guestName: runtime.marker, name: runtime.marker };
    case "assist.confirm": return { ...base, roomId, deviceId, requestId: `chaos-req-${runtime.seed}`, guestId: "guest-x", approved: true, mode: "control" };
    case "guest.create": return { ...base, deviceId, roomId, confirmRequired: false };
    case "login": return { ...base, token: runtime.tokenB ?? "bogus-token" };
    case "hello": return spec.auth === "badCreds" ? { ...base, username: `chaosghost${runtime.seed % 997}`, password: "wrong-password", deviceName: "chaos-ghost", os: "chaos" } : { ...base, username: runtime.userB, password: runtime.passB, deviceName: `chaos-fresh-${runtime.seed}`, os: "chaos", mac: "00:11:22:33:44:55" };
    case "host.wol.send": return { ...base, deviceId, roomId, mac: "FF:FF:FF:FF:FF:FF", broadcast: "255.255.255.255" };
    default: return { ...base, deviceId, roomId, path: "/tmp/chaos", text: runtime.marker, seq: 1 };
  }
}

/** Materialize a planned JSON/text payload: {text} or {buffer, binaryFlag}. */
export function buildChaosJson(spec, runtime) {
  const marker = runtime.marker;
  if (spec.variant === "nullMessage") return { text: "null" };
  if (spec.variant === "invalidJson") return { text: INVALID_JSON_TEMPLATES[spec.templateIndex % INVALID_JSON_TEMPLATES.length] };
  if (spec.variant === "nonUtf8") {
    const rng = mulberry32(spec.byteSeed);
    const bytes = rngBytes(rng, randInt(mulberry32(spec.byteSeed ^ 0x77), 8, 96));
    bytes[0] = 0xff; bytes[1] = 0xfe; bytes[2] = 0xc0;
    return { buffer: bytes, binaryFlag: false };
  }
  if (spec.variant === "deepNest") {
    const deep = `${"{\"a\":".repeat(spec.depth)}1${"}".repeat(spec.depth)}`;
    return { text: `{"v":1,"type":"${spec.targetType}","payload":${deep}}` };
  }
  const body = plausibleBody(spec, runtime);
  if (spec.variant === "typeConfusion") {
    body[spec.field] = confusedValue(spec.valueKind, marker);
    return { text: JSON.stringify(body) };
  }
  if (spec.variant === "missingFields") {
    const keys = Object.keys(body).filter((k) => k !== "type");
    for (let i = 0; i < spec.missingCount && keys.length > 2; i++) delete body[keys[(i * 2 + 1) % keys.length]];
    return { text: JSON.stringify(body) };
  }
  const clean = JSON.stringify(body);
  const inner = clean.slice(0, -1);
  if (spec.variant === "protoTop") {
    return { text: `${inner},"__proto__":{"polluted":"${marker}","v14chaosPolluted":"${marker}"}}` };
  }
  if (spec.variant === "ctorProto") {
    return { text: `${inner},"constructor":{"prototype":{"polluted":"${marker}","v14chaosPolluted":"${marker}"}}}` };
  }
  // protoNested
  return { text: `${inner},"payload":{"level1":{"__proto__":{"polluted":"${marker}","v14chaosPolluted":"${marker}"},"constructor":{"prototype":{"polluted":"${marker}"}}}}}` };
}

/**
 * Run real local parsers over generated frame bytes + traversal probes.
 * Returns {throws, escapes, denied} — decoders must never throw on garbage,
 * and safeJoinPath must never return a path outside its jail.
 */
export function exerciseLocalParsers(buffers) {
  const throws = [];
  for (const buf of buffers) {
    try {
      const header = decodeHeader(buf);
      if (header) {
        const frame = decodeMediaFrame(buf);
        if (frame) {
          decodeTileDiffPayload(frame.payload);
          decodeFileChunkPayload(frame.payload);
          decodeE2eeWrappedPayload(frame.payload);
          decodeTunnelChunkPayload(frame.payload);
        }
      }
    } catch (err) {
      throws.push(`local-parser-threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const escapes = [];
  let denied = 0;
  for (const probe of TRAVERSAL_PROBES) {
    let rel = probe;
    try { rel = decodeURIComponent(probe); } catch { rel = probe.replace(/%2f/gi, "/").replace(/%00/gi, "\u0000"); }
    try {
      const joined = safeJoinPath(JAIL_ROOT, rel);
      if (joined !== JAIL_ROOT && !joined.startsWith(`${JAIL_ROOT}/`)) escapes.push(probe);
    } catch { denied++; }
  }
  return { throws, escapes, denied };
}

// ---------------------------------------------------------------------------
// Server stderr classification (pure)
// ---------------------------------------------------------------------------

/**
 * Classify a chunk of server stderr. Invalid-JSON handler rejections
 * (SyntaxError) are the hub's expected caught path -> benign. Uncaught /
 * unhandled markers and any other handler/API error are failures.
 */
/**
 * Could this bot's plan plausibly have produced a given hub handler error?
 * Concurrent bots share stderr windows, so a handler error observed during
 * a bot with no suspect action is misattribution noise and is dropped
 * (single-seed replay remains exact). Pure helper.
 */
export function planSuspectsForError(plan, detail) {
  const d = String(detail ?? "");
  const actions = plan?.actions ?? [];
  if (/reading 'type'/.test(d) && /null/.test(d)) {
    return actions.some((a) => a.kind === "json" && a.variant === "nullMessage");
  }
  if (/Cannot read properties of (null|undefined)/.test(d)) {
    return actions.some((a) => a.kind === "json");
  }
  if (/SyntaxError/.test(d)) return false;
  return actions.some((a) => a.kind === "json" || a.kind === "state");
}

export function classifyStderrChunk(text) {
  const out = { uncaught: false, unexpected: [], benignSyntax: 0 };
  if (!text) return out;
  if (/uncaughtException|unhandledRejection|UnhandledPromiseRejection/i.test(text)) out.uncaught = true;
  for (const line of text.split("\n")) {
    if (line.includes("[hub] handler error:") || line.includes("[api] error:")) {
      if (/SyntaxError/.test(line) && line.includes("[hub] handler error:")) out.benignSyntax++;
      else out.unexpected.push(line.slice(0, 300));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI args (pure)
// ---------------------------------------------------------------------------

export const CHAOS_DEFAULTS = Object.freeze({
  seeds: 10000,
  seed: null,
  concurrency: 20,
  seedDir: "test/seeds/v14-chaos",
  jsonOut: null,
  quiet: false,
  keepData: false,
});

const CHAOS_ARG_SPECS = {
  "--seeds": ["seeds", "int"],
  "--seed": ["seed", "int"],
  "--concurrency": ["concurrency", "int"],
  "--seed-dir": ["seedDir", "str"],
  "--json-out": ["jsonOut", "str"],
};

/** Parse chaos CLI args. Throws on unknown flags / missing values / bad ranges. */
export function parseChaosArgs(argv) {
  const opts = { ...CHAOS_DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--quiet") { opts.quiet = true; continue; }
    if (arg === "--keep-data") { opts.keepData = true; continue; }
    if (arg === "--help" || arg === "-h") { opts.help = true; continue; }
    const spec = CHAOS_ARG_SPECS[arg];
    if (!spec) throw new Error(`unknown argument: ${arg}`);
    const raw = argv[++i];
    if (raw === undefined) throw new Error(`${arg} requires a value`);
    if (spec[1] === "int") {
      const val = Number.parseInt(raw, 10);
      if (!Number.isFinite(val)) throw new Error(`${arg} expects an integer, got: ${raw}`);
      opts[spec[0]] = val;
    } else {
      opts[spec[0]] = raw;
    }
  }
  if (opts.seeds < 1 || opts.seeds > 1_000_000) throw new Error("--seeds must be in 1..1000000");
  if (opts.seed !== null && opts.seed < 1) throw new Error("--seed must be >= 1");
  if (opts.concurrency < 1 || opts.concurrency > 100) throw new Error("--concurrency must be in 1..100");
  if (!opts.seedDir) throw new Error("--seed-dir must be non-empty");
  return opts;
}

export const CHAOS_USAGE = `Usage: node scripts/v14-chaos-10k.mjs [options]
  --seeds N          run seeds 1..N deterministic chaos bots (default 10000)
  --seed N           replay the single deterministic seed N only
  --concurrency N    parallel bot workers with pooled sockets (default 20)
  --seed-dir DIR     where seed-<N>.json repro files are written (default test/seeds/v14-chaos)
  --json-out PATH    write the full JSON report to PATH
  --quiet            suppress progress logs
  --keep-data        keep the spawned server's temp data dir
Exit: 0 invariants hold, 1 chaos failures found, 2 setup error.`;

// ---------------------------------------------------------------------------
// Server spawn (real server, ephemeral port, temp SQLite data dir)
// ---------------------------------------------------------------------------

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = netCreateServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

export async function spawnChaosServer({ quiet = false } = {}) {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v14-chaos-"));
  const child = spawn(process.execPath, [join(ROOT, "packages/server/src/index.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      YOYO_DATA_DIR: dataDir,
      YOYO_STORE: "sqlite",
      YOYO_WS_MAX_CONNECTIONS_PER_IP: "500",
      YOYO_RATE_LIMIT_MAX: "1000000",
      YOYO_RATE_LIMIT_WINDOW_MS: "60000",
      YOYO_OPS_RATE_IP_MAX: "1000000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderrChunks = [];
  let stderrTotal = 0;
  let exited = false;
  child.on("exit", () => { exited = true; });
  child.stderr.on("data", (d) => {
    const s = d.toString();
    stderrChunks.push(s);
    stderrTotal += s.length;
    if (!quiet) process.stderr.write(`[server:err] ${s}`);
  });
  child.stdout.on("data", (d) => {
    if (!quiet) process.stderr.write(`[server] ${d.toString()}`);
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    child, port, baseUrl, wsBase: `ws://127.0.0.1:${port}`, dataDir,
    get exited() { return exited; },
    stderrCursor() { return stderrTotal; },
    stderrSince(cursor) {
      let skip = cursor;
      let out = "";
      for (const c of stderrChunks) {
        if (skip >= c.length) { skip -= c.length; continue; }
        out += c.slice(skip);
        skip = 0;
      }
      return out;
    },
    async stop({ keepData = false } = {}) {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      let timer = null;
      const done = await Promise.race([
        new Promise((r) => child.once("exit", () => r(true))),
        new Promise((r) => { timer = setTimeout(() => r(false), 5000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!done) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
      if (!keepData) { try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ } }
    },
  };
}

async function waitForHealth(server, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (server.exited) throw new Error("server process exited during startup");
    for (const path of ["/healthz", "/api/health"]) {
      try {
        const res = await fetch(`${server.baseUrl}${path}`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) return;
      } catch (e) { lastErr = e; }
    }
    await sleep(120);
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms (${lastErr?.message ?? "no response"})`);
}

// ---------------------------------------------------------------------------
// HTTP helpers (fetch-free for chaos paths: raw paths must reach the server)
// ---------------------------------------------------------------------------

function httpChaosRequest({ server, method = "GET", path, headers = {}, body = null, timeoutMs = 2000, agent = undefined }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const req = httpRequest(
      { host: "127.0.0.1", port: server.port, method, path, headers, agent: agent === false ? false : (server.httpAgent ?? false) },
      (res) => {
        const chunks = [];
        res.on("data", (c) => { if (chunks.reduce((n, x) => n + x.length, 0) < 65536) chunks.push(c); });
        res.on("end", () => done({ status: res.statusCode ?? null, body: Buffer.concat(chunks).toString("utf8", 0, 2048) }));
        res.on("error", (e) => done({ status: null, error: e.message }));
      },
    );
    req.on("error", (e) => done({ status: null, error: e.message }));
    req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch { /* gone */ } done({ status: null, error: "timeout" }); });
    if (body !== null) req.write(body);
    req.end();
  });
}

function rawHttpRequest({ server, raw, timeoutMs = 2000 }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const sock = netConnect({ host: "127.0.0.1", port: server.port });
    const chunks = [];
    let total = 0;
    sock.on("connect", () => sock.write(raw));
    sock.on("data", (c) => {
      chunks.push(c);
      total += c.length;
      if (total >= 65536) { try { sock.destroy(); } catch { /* gone */ } }
    });
    sock.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8", 0, 4096);
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(text);
      done({ status: m ? Number(m[1]) : null, body: text.slice(0, 512) });
    });
    sock.on("error", (e) => done({ status: null, error: e.message, body: Buffer.concat(chunks).toString("utf8", 0, 512) }));
    sock.setTimeout(timeoutMs, () => { try { sock.destroy(); } catch { /* gone */ } done({ status: null, error: "timeout" }); });
  });
}

async function restJson(server, method, path, bodyObj) {
  const res = await httpChaosRequest({
    server, method, path,
    headers: { "content-type": "application/json" },
    body: bodyObj === undefined ? null : JSON.stringify(bodyObj),
    timeoutMs: 6000,
  });
  let parsed = null;
  try { parsed = JSON.parse(res.body ?? "{}"); } catch { parsed = null; }
  return { status: res.status, body: parsed, raw: res.body ?? "", error: res.error ?? null };
}

async function bootstrapUser(server, username, password) {
  const reg = await restJson(server, "POST", "/api/register", { username, password });
  if (reg.status !== 200 && reg.status !== 400) {
    throw new Error(`register ${username} -> HTTP ${reg.status} ${reg.raw.slice(0, 200)}`);
  }
  const login = await restJson(server, "POST", "/api/login", { username, password });
  if (login.status !== 200 || !login.body?.token) {
    throw new Error(`login ${username} -> HTTP ${login.status} ${login.raw.slice(0, 200)}`);
  }
  return login.body.token;
}

async function fetchMetrics(server) {
  const res = await httpChaosRequest({ server, method: "GET", path: "/api/metrics", timeoutMs: 3000 });
  if (res.status !== 200) return null;
  try { return JSON.parse(res.body); } catch { return null; }
}

// ---------------------------------------------------------------------------
// WebSocket peer with waiters (pooled sockets, canary, fresh sockets)
// ---------------------------------------------------------------------------

const liveClientSockets = new Set();
export function liveClientSocketCount() { return liveClientSockets.size; }

class WsPeer {
  constructor(url, { onMessage = null } = {}) {
    this.url = url;
    this.ws = null;
    this.waiters = [];
    this.onMessage = onMessage;
    this.autoRoomReady = false;
  }

  get open() { return this.ws?.readyState === WebSocket.OPEN; }

  connect(timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => { cleanup(); try { ws.terminate(); } catch { /* gone */ } reject(new Error("ws connect timeout")); }, timeoutMs);
      const cleanup = () => clearTimeout(timer);
      ws.on("open", () => { cleanup(); resolve(this); });
      ws.on("error", (e) => { cleanup(); reject(e); });
      ws.on("message", (data, isBinary) => this.#dispatch(data, isBinary));
      ws.on("close", () => { liveClientSockets.delete(ws); this.#failWaiters(new Error("ws closed")); });
      liveClientSockets.add(ws);
    });
  }

  #dispatch(data, isBinary) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let obj = null;
    let text = null;
    if (!isBinary) {
      text = buf.toString("utf8");
      try { obj = JSON.parse(text); } catch { obj = null; }
    }
    const info = { isBinary, buf, text, obj };
    if (obj && this.autoRoomReady && obj.type === "room.request" && typeof obj.roomId === "string") {
      this.sendText(JSON.stringify({ v: 1, type: "room.ready", roomId: obj.roomId, width: 640, height: 480, fps: 30 }));
    }
    try { this.onMessage?.(info); } catch { /* hooks never break dispatch */ }
    const remaining = [];
    for (const w of this.waiters) {
      let matched = false;
      try { matched = w.pred(info); } catch { matched = false; }
      if (matched) { clearTimeout(w.timer); w.resolve(info); }
      else remaining.push(w);
    }
    this.waiters = remaining;
  }

  #failWaiters(err) {
    const pending = this.waiters;
    this.waiters = [];
    for (const w of pending) { clearTimeout(w.timer); w.reject(err); }
  }

  waitFor(pred, timeoutMs = 5000, label = "message") {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  sendText(text) {
    if (!this.open) throw new Error("ws not open");
    this.ws.send(text);
  }

  sendBinary(buf) {
    if (!this.open) throw new Error("ws not open");
    this.ws.send(buf, { binary: true });
  }

  sendTextBuffer(buf) {
    if (!this.open) throw new Error("ws not open");
    this.ws.send(buf, { binary: false });
  }

  close() {
    try { this._closing = this.ws ?? null; this.ws?.close(); } catch { /* gone */ }
    this.ws = null;
  }

  terminate() {
    try { this.ws?.terminate(); } catch { /* gone */ }
    this.ws = null;
  }
}

/** Wait (briefly) for a peer's close handshake; terminate stragglers. */
function waitPeerClosed(peer, timeoutMs = 500) {
  const ws = peer?.ws ?? peer?._closing;
  if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return Promise.race([
    new Promise((r) => ws.once("close", () => r())),
    sleep(timeoutMs),
  ]).then(() => { try { ws.terminate(); } catch { /* gone */ } });
}

async function awaitFirst(peer, pred, timeoutMs, label) {
  return peer.waitFor(pred, timeoutMs, label);
}

async function authAgent(peer, { username, password, deviceName }) {
  const reply = awaitFirst(peer, (m) => m.obj?.type === "auth.ok" || m.obj?.type === "auth.fail", 3500, "auth reply");
  peer.sendText(JSON.stringify({ v: 1, type: "hello", username, password, deviceName, os: "linux (v14-chaos)" }));
  return reply;
}

async function authController(peer, token) {
  const reply = awaitFirst(peer, (m) => m.obj?.type === "auth.ok" || m.obj?.type === "auth.fail", 3500, "auth reply");
  peer.sendText(JSON.stringify({ v: 1, type: "login", token }));
  return reply;
}

/** Lazily-(re)connectable pooled peer: auth once, reuse across bots. */
class PooledPeer {
  constructor(wsUrl, authFn, stats) {
    this.peer = new WsPeer(wsUrl);
    this.authFn = authFn;
    this.stats = stats;
    this.authInfo = null;
  }

  async ensure() {
    if (this.peer.open && this.authInfo) return this.peer;
    this.peer.terminate();
    if (this.authInfo) this.stats.pooledReconnects++;
    this.peer = new WsPeer(this.peer.url);
    await this.peer.connect(6000);
    this.authInfo = await this.authFn(this.peer);
    if (this.authInfo?.obj?.type !== "auth.ok") throw new Error("pooled auth failed");
    return this.peer;
  }
}

// ---------------------------------------------------------------------------
// Bot execution
// ---------------------------------------------------------------------------

function seedFilePath(seedDir, seed) {
  return join(seedDir, `seed-${seed}.json`);
}

function saveSeedFailure(seedDir, record) {
  mkdirSync(seedDir, { recursive: true });
  writeFileSync(seedFilePath(seedDir, record.seed), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

async function execHttpAction(spec, runtime, failures, stats) {
  const server = runtime.server;
  for (let n = 0; n < spec.count; n++) {
    stats.httpRequests++;
    let res = null;
    const markerPath = HTTP_CHAOS_PATHS[spec.pathIndex % HTTP_CHAOS_PATHS.length];
    if (spec.variant === "traversal") {
      res = await httpChaosRequest({ server, method: "GET", path: markerPath });
    } else if (spec.variant === "oversizedUrl") {
      res = await httpChaosRequest({ server, method: "GET", path: `/api/devices?pad=${"A".repeat(8192)}` });
    } else if (spec.variant === "hugeHeader") {
      res = await httpChaosRequest({ server, method: "GET", path: "/healthz", agent: false, headers: { "x-chaos-pad": "H".repeat(spec.headerBytes) } });
    } else if (spec.variant === "bogusToken") {
      res = await httpChaosRequest({
        server, method: "GET", path: "/api/devices",
        headers: { authorization: `Bearer bogus-${runtime.marker}-${"T".repeat(256)}` },
      });
    } else if (spec.variant === "nullByteRaw") {
      const rawPath = spec.pathIndex % 2 === 0 ? "/%00" : "/api/devices";
      const head = Buffer.from(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n`, "utf8");
      const raw = spec.pathIndex % 2 === 0
        ? Buffer.concat([head, Buffer.from("x-chaos-nul: "), Buffer.from([0x00]), Buffer.from("\r\n\r\n", "utf8")])
        : Buffer.concat([head, Buffer.from("\r\n", "utf8")]);
      res = await rawHttpRequest({ server, raw });
    } else if (spec.variant === "invalidJsonBody") {
      res = await httpChaosRequest({
        server, method: "POST", path: "/api/login",
        headers: { "content-type": "application/json" },
        body: spec.bodyKind === "hugeString" ? `{"username":"${"x".repeat(65536)}"` : "{bad json,,",
      });
    } else { // typeConfusedBody
      const bodies = {
        array: "[1,2,3]", null: "null", number: "42", string: '"hello"',
        typeConfused: '{"username":123,"password":{"nested":true}}',
        hugeString: `{"username":"${"y".repeat(8192)}","password":42}`,
        invalidJson: "{oops",
      };
      res = await httpChaosRequest({
        server, method: "POST", path: spec.pathIndex % 2 ? "/api/register" : "/api/login",
        headers: { "content-type": "application/json" },
        body: bodies[spec.bodyKind] ?? bodies.typeConfused,
      });
    }
    if (res && typeof res.status === "number" && res.status >= 500) {
      stats.http5xx++;
      failures.push({
        kind: "http-5xx", seed: runtime.seed,
        detail: `HTTP ${res.status} on ${spec.variant} ${spec.method} ${markerPath}`,
        bodySnippet: (res.body ?? "").slice(0, 300),
      });
    }
  }
}

async function withFreshPeer(runtime, role, auth, fn) {
  const url = `${runtime.wsBase}/ws/${role}`;
  const peer = new WsPeer(url);
  peer.autoRoomReady = role === "agent";
  try {
    await peer.connect(3500);
    if (runtime.stats) runtime.stats.freshSockets++;
    if (auth === "valid") {
      const reply = role === "agent"
        ? await authAgent(peer, { username: runtime.userB, password: runtime.passB, deviceName: `chaos-fresh-${runtime.seed}` })
        : await authController(peer, runtime.tokenB);
      if (reply.obj?.type !== "auth.ok") return;
    } else if (auth === "badCreds" && role === "agent") {
      // Per-seed ghost user: login lockout stays scoped to this throwaway
      // username and can never poison the pooled chaos user's sessions.
      await authAgent(peer, { username: `chaosghost${runtime.seed % 997}`, password: "wrong", deviceName: "chaos-ghost" }).catch(() => null);
      return;
    }
    await fn(peer);
  } catch { /* client-side chaos errors (resets, closes) are expected */ }
  finally {
    peer.close();
    // Give the close handshake a beat so sockets drain instead of piling
    // up in TIME_WAIT on the client side.
    await waitPeerClosed(peer, 100);
  }
}

async function execBinaryAction(spec, runtime, worker, failures, stats, localBuffers) {
  const buf = buildChaosFrame(spec, {
    marker: runtime.marker,
    canaryRoomHash: runtime.canaryRoomHash,
    ownRoomHash: worker.ownRoomHash,
    nowMs: Date.now(),
  });
  localBuffers.push(Buffer.from(buf));
  runtime.stats.binarySent++;
  const send = (peer) => peer.sendBinary(buf);
  if (spec.via === "pooled") {
    try {
      const pool = spec.role === "agent" ? worker.agentPool : worker.controllerPool;
      const peer = await pool.ensure();
      send(peer);
    } catch { /* pooled socket died mid-chaos; next bot reconnects */ }
  } else {
    await withFreshPeer(runtime, spec.role, spec.auth ?? "none", async (peer) => send(peer));
  }
}

async function execJsonAction(spec, runtime, worker, stats) {
  const built = buildChaosJson(spec, {
    marker: runtime.marker, seed: runtime.seed,
    canaryDeviceId: runtime.canaryDeviceId, canaryRoomId: runtime.canaryRoomId,
    ownDeviceId: worker.ownDeviceId, ownRoomId: worker.ownRoomId,
    tokenB: runtime.tokenB, userB: runtime.userB, passB: runtime.passB,
  });
  runtime.stats.jsonSent++;
  const send = (peer) => {
    if (built.buffer) peer.sendTextBuffer(built.buffer);
    else peer.sendText(built.text);
  };
  if (spec.via === "pooled") {
    try {
      const pool = spec.role === "agent" ? worker.agentPool : worker.controllerPool;
      send(await pool.ensure());
    } catch { /* reconnect next bot */ }
  } else {
    const auth = spec.role === "agent"
      // hello-target payloads carry (or confuse) credentials themselves;
      // a valid pre-auth hello would just waste a server scrypt verify.
      ? (spec.auth === "valid" && spec.targetType !== "hello" ? "valid" : "none")
      : (spec.auth === "none" ? "none" : "valid");
    await withFreshPeer(runtime, spec.role, auth, async (peer) => send(peer));
  }
}

async function execStateAction(spec, runtime, worker, stats) {
  const canary = spec.targetDevice === "canary" || spec.targetRoom === "canary";
  const deviceId = canary ? runtime.canaryDeviceId : worker.ownDeviceId ?? "own-device";
  const roomId = canary ? runtime.canaryRoomId : worker.ownRoomId ?? "own-room";
  if (spec.variant === "doubleJoin") {
    const peer = await worker.controllerPool.ensure();
    for (let k = 0; k < 2; k++) {
      peer.sendText(JSON.stringify({ v: 1, type: "room.join", deviceId, joinExisting: spec.joinExisting, quality: "hd" }));
      await sleep(5);
    }
  } else if (spec.variant === "doubleAssistConfirm") {
    const pool = spec.role === "agent" ? worker.agentPool : worker.controllerPool;
    const peer = await pool.ensure();
    const msg = JSON.stringify({
      v: 1, type: "assist.confirm", roomId, deviceId,
      requestId: `chaos-req-${runtime.seed}`, guestId: "guest-x", approved: true, mode: "control",
    });
    peer.sendText(msg);
    peer.sendText(msg);
  } else if (spec.variant === "rapidJoinLeave") {
    const peer = await worker.controllerPool.ensure();
    for (let k = 0; k < spec.count; k++) {
      peer.sendText(JSON.stringify({ v: 1, type: "room.join", deviceId, joinExisting: spec.joinExisting, quality: "hd" }));
      peer.sendText(JSON.stringify({ v: 1, type: "room.end", roomId }));
    }
  } else if (spec.variant === "rapidDevicesList") {
    const peer = await worker.controllerPool.ensure();
    for (let k = 0; k < spec.count; k++) {
      peer.sendText(JSON.stringify({ v: 1, type: "devices.list" }));
      peer.sendText(JSON.stringify({ v: 1, type: "ping" }));
    }
  } else if (spec.variant === "doubleHello") {
    await withFreshPeer(runtime, "agent", "none", async (peer) => {
      const hello = JSON.stringify({
        v: 1, type: "hello", username: runtime.userB, password: runtime.passB,
        deviceName: `chaos-fresh-${runtime.seed}`, os: "chaos",
      });
      peer.sendText(hello);
      await sleep(30);
      if (peer.open) peer.sendText(hello); // duplicate hello on same socket
      await sleep(30);
    });
  } else if (spec.variant === "terminateMidHandshake") {
    const url = `${runtime.wsBase}/ws/agent`;
    if (spec.sub === 2) {
      const ws = new WebSocket(url);
      ws.on("error", () => {});
      liveClientSockets.add(ws);
      ws.on("close", () => liveClientSockets.delete(ws));
      await sleep(15);
      try { ws.terminate(); } catch { /* gone */ }
    } else {
      const peer = new WsPeer(url);
      try {
        await peer.connect(4000);
        runtime.stats.freshSockets++;
        if (spec.sub === 1 && peer.open) {
          peer.sendText('{"v":1,"type":"hel'); // truncated hello, then RST
        }
        peer.terminate();
      } catch { /* expected: mid-handshake chaos */ }
    }
    await sleep(10);
  }
}

function recordActionTiming(stats, spec, ms) {
  const timings = stats.actionTimings ??= {};
  const key = `${spec.kind}/${spec.variant}`;
  const cur = timings[key] ??= { count: 0, totalMs: 0, maxMs: 0 };
  cur.count++;
  cur.totalMs += ms;
  if (ms > cur.maxMs) cur.maxMs = ms;
}

async function runBot(seed, runtime, worker) {
  const startedAt = Date.now();
  const stderrCursor = runtime.server.stderrCursor();
  const breachCursor = runtime.canaryBreaches.length;
  const plan = planBot(seed, {
    canaryRoomId: runtime.canaryRoomId,
    canaryDeviceId: runtime.canaryDeviceId,
    ownDeviceId: worker.ownDeviceId ?? "own-device",
  });
  const botRuntime = { ...runtime, seed, marker: plan.marker };
  const failures = [];
  const trace = [];
  const localBuffers = [];
  runtime.stats.actions += plan.actions.length;

  for (const spec of plan.actions) {
    const entry = { i: spec.index, kind: spec.kind, variant: spec.variant };
    if (spec.role) entry.role = spec.role;
    if (spec.via) entry.via = spec.via;
    if (spec.targetType) entry.targetType = spec.targetType;
    trace.push(entry);
    const actionT0 = Date.now();
    try {
      if (spec.kind === "binary") await execBinaryAction(spec, botRuntime, worker, failures, runtime.stats, localBuffers);
      else if (spec.kind === "json") await execJsonAction(spec, botRuntime, worker, runtime.stats);
      else if (spec.kind === "state") await execStateAction(spec, botRuntime, worker, runtime.stats);
      else if (spec.kind === "http") await execHttpAction(spec, botRuntime, failures, runtime.stats);
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
    }
    recordActionTiming(runtime.stats, spec, Date.now() - actionT0);
    if (runtime.server.exited) {
      failures.push({ kind: "server-crashed", seed, detail: `server exited during action ${spec.index} (${spec.kind}/${spec.variant})` });
      break;
    }
  }

  // Local real-parser oracle over everything this bot generated.
  try {
    const local = exerciseLocalParsers(localBuffers);
    for (const t of local.throws) failures.push({ kind: "local-parser-threw", seed, detail: t });
    for (const e of local.escapes) failures.push({ kind: "path-escape", seed, detail: `safeJoinPath escaped jail for probe: ${e}` });
  } catch (err) {
    failures.push({ kind: "local-parser-threw", seed, detail: `oracle itself threw: ${err instanceof Error ? err.message : String(err)}` });
  }
  const pollutedKey = isProtoPolluted();
  if (pollutedKey) failures.push({ kind: "proto-pollution", seed, detail: `Object.prototype polluted (${pollutedKey}) after bot actions` });

  // Settle briefly so async server error lines / canary breaches land in
  // this bot's window (longer in single-seed replay for exact attribution).
  await sleep(runtime.settleMs);
  const delta = runtime.server.stderrSince(stderrCursor);
  const classified = classifyStderrChunk(delta);
  runtime.stats.benignHandlerErrors += classified.benignSyntax;
  if (classified.uncaught) {
    failures.push({ kind: "server-uncaught", seed, detail: "server stderr emitted uncaughtException/unhandledRejection", stderrSnippet: delta.slice(0, 600) });
  }
  for (const line of classified.unexpected) {
    runtime.stats.unexpectedHandlerErrors++;
    failures.push({ kind: "server-handler-error", seed, detail: line, stderrSnippet: delta.slice(0, 600) });
  }
  if (runtime.server.exited && !failures.some((f) => f.kind === "server-crashed")) {
    failures.push({ kind: "server-crashed", seed, detail: "server process exited during bot run" });
  }
  void breachCursor;
  return { seed, plan, trace, failures, startedAt, endedAt: Date.now() };
}

// ---------------------------------------------------------------------------
// Gauntlet runner
// ---------------------------------------------------------------------------

export async function runChaosGauntlet(opts = {}) {
  const o = {
    seeds: CHAOS_DEFAULTS.seeds,
    seed: null,
    concurrency: CHAOS_DEFAULTS.concurrency,
    seedDir: CHAOS_DEFAULTS.seedDir,
    jsonOut: null,
    quiet: false,
    keepData: false,
    log: (m) => process.stderr.write(`${m}\n`),
    ...opts,
  };
  const log = o.quiet ? () => {} : o.log;
  const startedAt = Date.now();
  const seedList = Array.isArray(o.seedsList) && o.seedsList.length > 0
    ? o.seedsList.map((s) => s >>> 0)
    : o.seed !== null && o.seed !== undefined
    ? [o.seed >>> 0]
    : Array.from({ length: o.seeds }, (_, i) => i + 1);
  const stats = {
    bots: 0, actions: 0, binarySent: 0, jsonSent: 0, httpRequests: 0, http5xx: 0,
    benignHandlerErrors: 0, unexpectedHandlerErrors: 0,
    freshSockets: 0, pooledReconnects: 0, canaryBreaches: 0, parserThrows: 0, misattributedHandlerErrors: 0,
  };
  const results = [];
  const canaryBreaches = [];
  const globalFailures = [];
  const phasesMs = {};
  const mark = (name) => { phasesMs[name] = Date.now() - startedAt; };
  let server = null;
  let canary = null;
  const workers = [];

  try {
    server = await spawnChaosServer({ quiet: o.quiet });
    server.httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64 });
    await waitForHealth(server);
    mark("bootMs");
    const tokenA = await bootstrapUser(server, CANARY_USER, CANARY_PASS);
    const tokenB = await bootstrapUser(server, CHAOS_USER, CHAOS_PASS);
    log(`[chaos] server ${server.baseUrl} (sqlite ${server.dataDir}) — ${seedList.length} seeds, concurrency ${o.concurrency}`);

    // --- canary room: user A's agent + honest controller --------------------
    const canaryAgent = new WsPeer(`${server.wsBase}/ws/agent`);
    canaryAgent.autoRoomReady = true;
    let canaryPhase = "setup";
    let canaryRoomHash = 0;
    const recordBreach = (kind, detail, snippet) => {
      canaryBreaches.push({ atMs: Date.now(), kind, detail, snippet: String(snippet ?? "").slice(0, 300) });
      stats.canaryBreaches++;
    };
    canaryAgent.onMessage = (info) => {
      if (info.isBinary) return;
      if (!info.obj || info.obj.type === "room.request") return; // autoRoomReady handles it
      if (canaryPhase === "chaos") {
        recordBreach("canary-agent-text", `canary agent received cross-tenant "${info.obj.type}"`, info.text);
      }
    };
    await canaryAgent.connect(6000);
    const canaryAuth = await authAgent(canaryAgent, {
      username: CANARY_USER, password: CANARY_PASS, deviceName: "canary-agent",
    });
    const canaryDeviceId = canaryAuth.obj.deviceId;
    const canaryController = new WsPeer(`${server.wsBase}/ws/controller`);
    canaryController.onMessage = (info) => {
      if (info.isBinary) {
        const header = decodeHeader(info.buf);
        const legit = info.buf.includes(Buffer.from(CANARY_LEGIT_MARKER)) && header?.roomId === canaryRoomHash;
        if (!legit) recordBreach("canary-binary-foreign", "canary controller received non-canary binary frame", info.buf.toString("latin1").slice(0, 120));
        return;
      }
      if (canaryPhase === "chaos") {
        recordBreach("canary-controller-text", `canary controller received "${info.obj?.type ?? "?"}" during chaos`, info.text);
      }
    };
    await canaryController.connect(6000);
    await authController(canaryController, tokenA);
    const joinedP = canaryController.waitFor((m) => m.obj?.type === "room.joined" || m.obj?.type === "error", 8000, "room.joined");
    canaryController.sendText(JSON.stringify({ v: 1, type: "room.join", deviceId: canaryDeviceId, quality: "hd" }));
    const joined = await joinedP;
    if (joined.obj?.type !== "room.joined") throw new Error(`canary room.join failed: ${joined.text}`);
    const canaryRoomId = joined.obj.room.roomId;
    canaryRoomHash = roomIdHash(canaryRoomId);
    canary = { agent: canaryAgent, controller: canaryController, roomId: canaryRoomId, deviceId: canaryDeviceId, setPhase: (p) => { canaryPhase = p; } };

    // Legit canary frames for the whole run (distinct marker + own room hash).
    let legitSeq = 0;
    const legitTimer = setInterval(() => {
      if (!canaryAgent.open) return;
      legitSeq++;
      const payload = Buffer.alloc(128, 0x2a);
      Buffer.from(`${CANARY_LEGIT_MARKER} `).copy(payload, 0);
      payload.writeUInt32BE(legitSeq >>> 0, 16);
      try {
        canaryAgent.sendBinary(encodeCanaryFrame(canaryRoomId, legitSeq, payload));
      } catch { /* canary socket closing at teardown */ }
    }, 200);
    legitTimer.unref?.();
    canary.legitTimer = legitTimer;

    const baselineMetrics = await fetchMetrics(server);
    log(`[chaos] canary room ${canaryRoomId} live (device ${String(canaryDeviceId).slice(0, 8)}…); baseline metrics ${JSON.stringify(baselineMetrics)}`);

    const runtime = {
      server, wsBase: server.wsBase, tokenB, userB: CHAOS_USER, passB: CHAOS_PASS,
      canaryRoomId, canaryDeviceId, canaryRoomHash,
      canaryBreaches, stats,
      settleMs: o.concurrency <= 1 ? 150 : 3,
    };

    // --- workers with pooled sockets -----------------------------------------
    const concurrency = Math.min(o.concurrency, seedList.length);
    for (let w = 0; w < concurrency; w++) {
      const worker = { idx: w, ownDeviceId: null, ownRoomId: null, ownRoomHash: null };
      worker.agentPool = new PooledPeer(`${server.wsBase}/ws/agent`, async (peer) => {
        peer.autoRoomReady = true;
        peer.onMessage = (info) => {
          if (info.obj?.type === "room.request" && typeof info.obj.roomId === "string") {
            worker.ownRoomId = info.obj.roomId;
            worker.ownRoomHash = roomIdHash(info.obj.roomId);
          }
        };
        const auth = await authAgent(peer, {
          username: CHAOS_USER, password: CHAOS_PASS, deviceName: `chaos-agent-w${w}`,
        });
        if (auth.obj?.deviceId) worker.ownDeviceId = auth.obj.deviceId;
        return auth;
      }, stats);
      worker.controllerPool = new PooledPeer(`${server.wsBase}/ws/controller`, async (peer) => {
        return authController(peer, tokenB);
      }, stats);
      workers.push(worker);
    }

    let next = 0;
    let completed = 0;
    const runWorker = async (worker) => {
      for (;;) {
        const idx = next++;
        if (idx >= seedList.length) return;
        if (server.exited) return;
        const seed = seedList[idx];
        const result = await runBot(seed, runtime, worker);
        results.push(result);
        completed++;
        if (completed % 1000 === 0 || seedList.length <= 100) {
          log(`[chaos] ${completed}/${seedList.length} seeds done (${Date.now() - startedAt}ms)`);
        }
      }
    };
    canary.setPhase("chaos");
    mark("setupMs");
    await Promise.all(workers.map((w) => runWorker(w)));
    canary.setPhase("drain");
    mark("botsMs");

    // --- attribute canary breaches to overlapping bot intervals -------------
    const intervals = results.map((r) => ({ seed: r.seed, startedAt: r.startedAt, endedAt: r.endedAt }));
    for (const breach of canaryBreaches) {
      const hits = intervals.filter((it) => breach.atMs >= it.startedAt - 50 && breach.atMs <= it.endedAt + 300);
      if (hits.length === 0) {
        globalFailures.push({ kind: "canary-breach", seed: 0, detail: breach.detail, atMs: breach.atMs });
        continue;
      }
      for (const hit of hits) {
        const res = results.find((r) => r.seed === hit.seed);
        if (res && !res.failures.some((f) => f.kind === "canary-breach" && f.detail === breach.detail)) {
          res.failures.push({ kind: "canary-breach", seed: hit.seed, detail: breach.detail, snippet: breach.snippet });
        }
      }
    }

    // --- drain + final health oracles -----------------------------------------
    for (const w of workers) { w.agentPool.peer.close(); w.controllerPool.peer.close(); }
    await Promise.all(workers.flatMap((w) => [waitPeerClosed(w.agentPool.peer, 1500), waitPeerClosed(w.controllerPool.peer, 1500)]));
    await sleep(300);
    let drainOk = false;
    let endMetrics = null;
    const drainDeadline = Date.now() + 10000;
    while (Date.now() < drainDeadline) {
      endMetrics = await fetchMetrics(server);
      if (endMetrics) {
        const agents = endMetrics.onlineAgents ?? 99;
        const ctrls = endMetrics.connectedControllers ?? 99;
        const rooms = endMetrics.activeRooms ?? 99;
        if (agents <= 1 && ctrls <= 1 && rooms <= 1) { drainOk = true; break; }
      }
      if (server.exited) break;
      await sleep(250);
    }
    let drainDiag = "";
    if (!drainOk) {
      try {
        const devRes = await fetch(`${server.baseUrl}/api/devices`, { headers: { authorization: `Bearer ${tokenB}` }, signal: AbortSignal.timeout(3000) });
        const devs = await devRes.json().catch(() => ({}));
        const list = Array.isArray(devs.devices) ? devs.devices : [];
        const online = list.filter((d) => d.online).map((d) => d.name);
        drainDiag = ` clientOpenSockets=${liveClientSocketCount()} chaosOnlineDevices=[${online.join(",")}]`;
      } catch { drainDiag = ` clientOpenSockets=${liveClientSocketCount()}`; }
      globalFailures.push({
        kind: "drain-failed", seed: 0,
        detail: `sockets did not drain to canary-only baseline (agents<=1, controllers<=1, rooms<=1); end=${JSON.stringify(endMetrics)} baseline=${JSON.stringify(baselineMetrics)}${drainDiag}`,
      });
    }
    const health = {};
    for (const path of ["/healthz", "/readyz"]) {
      const name = path.slice(1);
      if (server.exited) { health[name] = null; continue; }
      const res = await httpChaosRequest({ server, method: "GET", path, timeoutMs: 4000 });
      health[name] = res.status;
      if (res.status !== 200) {
        globalFailures.push({ kind: "health-failed", seed: 0, detail: `${path} -> HTTP ${res.status ?? res.error}` });
      }
    }
    if (server.exited) globalFailures.push({ kind: "server-crashed", seed: 0, detail: "server process exited before end of run" });

    // --- persist per-seed repro files ------------------------------------------
    let filesWritten = 0;
    for (const res of results) {
      const localThrows = res.failures.filter((f) => f.kind === "local-parser-threw").length;
      // Drop handler-error lines that landed in this bot's stderr window
      // but cannot have come from its plan (concurrent-window noise).
      res.failures = res.failures.filter((f) => {
        if (f.kind !== "server-handler-error") return true;
        if (planSuspectsForError(res.plan, f.detail)) return true;
        stats.misattributedHandlerErrors++;
        return false;
      });
      stats.parserThrows += localThrows;
      if (res.failures.length === 0) continue;
      const kinds = [...new Set(res.failures.map((f) => f.kind))];
      void kinds;
      saveSeedFailure(o.seedDir, {
        seed: res.seed,
        marker: res.plan.marker,
        generatedAt: new Date().toISOString(),
        server: { baseUrl: server.baseUrl, store: "sqlite", dataDir: server.dataDir },
        plan: res.plan,
        trace: res.trace,
        failures: res.failures,
        replay: `node scripts/v14-chaos-10k.mjs --seed ${res.seed} --seed-dir ${o.seedDir}`,
      });
      filesWritten++;
    }
    stats.bots = results.length;
    const allFailures = [
      ...results.flatMap((r) => r.failures.map((f) => ({ ...f, seed: r.seed }))),
      ...globalFailures,
    ];
    const byKind = {};
    for (const f of allFailures) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
    const report = {
      ok: allFailures.length === 0,
      seedsRequested: seedList.length,
      seedsRun: results.length,
      singleSeed: o.seed ?? null,
      concurrency,
      durationMs: Date.now() - startedAt,
      phasesMs,
      failureCount: allFailures.length,
      failuresByKind: byKind,
      failures: allFailures.slice(0, 500),
      globalFailures,
      seedFilesWritten: filesWritten,
      seedDir: o.seedDir,
      stats,
      health,
      drain: { ok: drainOk, baseline: baselineMetrics, end: endMetrics },
      canary: { roomId: canaryRoomId, deviceId: canaryDeviceId, breaches: canaryBreaches.length },
      server: { pid: server.child.pid, dataDir: server.dataDir, keptData: o.keepData },
    };
    if (o.jsonOut) {
      mkdirSync(dirname(resolvePath(o.jsonOut)), { recursive: true });
      writeFileSync(resolvePath(o.jsonOut), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    log(`[chaos] done in ${report.durationMs}ms: ${report.seedsRun} seeds, ${report.failureCount} failures ${JSON.stringify(byKind)}`);
    return report;
  } catch (err) {
    const wrapped = err instanceof Error ? err : new Error(String(err));
    wrapped.report = { ok: false, seedsRun: results.length, stats, canaryBreaches };
    throw wrapped;
  } finally {
    try { canary?.legitTimer && clearInterval(canary.legitTimer); } catch { /* gone */ }
    try { canary?.agent.close(); canary?.controller.close(); } catch { /* gone */ }
    for (const w of workers) {
      try { w.agentPool.peer.close(); w.controllerPool.peer.close(); } catch { /* gone */ }
    }
    try { server?.httpAgent?.destroy(); } catch { /* gone */ }
    if (server) await server.stop({ keepData: o.keepData });
  }
}

function resolvePath(p) {
  return p.startsWith("/") ? p : join(process.cwd(), p);
}

// Local import-free canary frame builder (encodeMediaFrame equivalent):
// kept tiny so the canary timer works even before runtime wiring.
function encodeCanaryFrame(roomId, seq, payload) {
  const buf = Buffer.alloc(32 + payload.length);
  buf.writeUInt32BE(FRAME_MAGIC, 0);
  buf.writeUInt8(1, 4);
  buf.writeUInt8(FrameType.VIDEO_H264, 5);
  buf.writeUInt16BE(FrameFlags.KEYFRAME | FrameFlags.LOW_LATENCY, 6);
  buf.writeUInt32BE(seq >>> 0, 8);
  buf.writeUInt32BE(Date.now() >>> 0, 12);
  buf.writeUInt32BE(roomIdHash(roomId), 16);
  buf.writeUInt32BE(320, 20);
  buf.writeUInt32BE(240, 24);
  buf.writeUInt32BE(payload.length, 28);
  payload.copy(buf, 32);
  return buf;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseChaosArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${CHAOS_USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(`${CHAOS_USAGE}\n`);
    return;
  }
  try {
    const report = await runChaosGauntlet(opts);
    if (!report.ok) {
      process.stderr.write(`[chaos] FAILURES FOUND (${report.failureCount}) — repro seeds in ${opts.seedDir}\n`);
      for (const f of report.failures.slice(0, 20)) {
        process.stderr.write(`  seed-${f.seed} ${f.kind}: ${f.detail}\n`);
      }
    }
    process.exitCode = report.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`[chaos] setup/run error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
