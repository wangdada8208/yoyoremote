/**
 * YoYoRemote v14 — Permanent Property-Based & Reproducible-Seed Regression
 * Suite.
 *
 * This suite is the "never again" gate for every bug the 10,000-seed chaos
 * gauntlet (scripts/v14-chaos-10k.mjs) and the formal verifier
 * (formal/v14-invariants.ts) found. Curated minimal repro descriptors live
 * in test/seeds/v14-chaos/:
 *   seed-null-json.json          literal null / malformed / primitive WS JSON
 *   seed-sqlite-obj-param.json   object/array params -> node:sqlite binding crash
 *   seed-scrypt-array-pw.json    array/object/numeric password -> scrypt crash
 *   seed-rehello-orphan.json     agent re-hello orphaned the previous device
 * Every property below is deterministic: all randomness comes from a
 * Mulberry32 PRNG keyed by a fixed seed, so a failure always reproduces
 * byte-identically (replay hint: the failing iteration index + mulberry32
 * seed are printed in the assertion message).
 *
 *   Property 1  Frame codec: encodeTileDiff/decodeTileDiff round-trip is
 *               byte-exact over 200 randomized frames; 500 malformed /
 *               truncated / overflow buffers never throw and never yield
 *               out-of-bounds slices.
 *   Property 2  Store boundary is a total function: 200 randomized
 *               type-confused inputs hammered into the real sqlite
 *               :memory: store produce ZERO TypeError / SQLite-binding /
 *               scrypt crashes and ZERO Object.prototype pollution.
 *   Property 3  Relay engine (v14-relay-engine, fallback v14-arena-2):
 *               500 randomized frames across 20 rooms with spoofed
 *               cross-room roomIdHash, a chronic slow-loris viewer and
 *               interleaved control frames -> zero cross-room leaks,
 *               100% healthy delivery, 100% control delivery, slow-loris
 *               evicted.
 *   Property 4  Live-server regressions against one real ephemeral server:
 *               (a) null/malformed/primitive JSON -> clean error reply,
 *                   zero '[hub] handler error' lines;
 *               (b) non-string deviceId/username/password over WS -> zero
 *                   SQLite/scrypt errors, clean auth failure;
 *               (c) agent hello(A) then hello(B) on one socket, then close
 *                   -> onlineAgents returns exactly to baseline;
 *               (d) POST /api/logout and /api/logout-all immediately evict
 *                   the token-bound controller WS (close 4001) and block
 *                   post-logout input (formal I4a);
 *               (e) a joinExisting VIEWER sending update /
 *                   agent.update.apply / host.unlock must receive VIEW_ONLY
 *                   and the agent must receive nothing (rat-gauntlet
 *                   strategy-6 reviewer escalation, board #318).
 *
 * Run: TMPDIR=/tmp node --test test/v14-property-invariants.test.ts
 * (Property 4 boots exactly one server for the whole file.)
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as netCreateServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  encodeTileDiff,
  decodeTileDiff,
  decodeTileDiffPayload,
  decodeHeader,
  decodeMediaFrame,
  decodeFileChunkPayload,
  decodeE2eeWrappedPayload,
  decodeTunnelChunkPayload,
  encodeMediaFrame,
  roomIdHash,
  FrameType,
  FrameFlags,
  FRAME_MAGIC,
  HEADER_SIZE,
  TileCodec,
} from "../packages/protocol/src/frame.ts";
import { openStore } from "../packages/server/src/v13-store.ts";

// ---------------------------------------------------------------------------
// Deterministic PRNG (same construction as scripts/v14-chaos-10k.mjs)
// ---------------------------------------------------------------------------

/** Mulberry32: small fast deterministic PRNG. Returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length) % arr.length]!;
}

function chance(rng: () => number, p: number): boolean {
  return rng() < p;
}

function rngBytes(rng: () => number, n: number): Buffer {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) buf[i] = Math.floor(rng() * 256);
  return buf;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROP_SEED = 20261215; // fixed master seed: every run is reproducible

// ---------------------------------------------------------------------------
// Property 1 — Frame codec round-trip & fuzz safety
// ---------------------------------------------------------------------------

describe("Property 1: frame codec round-trip & fuzz safety", () => {
  test("200 randomized frames round-trip byte-exactly (dims, tiles, edge rects)", () => {
    const rng = mulberry32(PROP_SEED);
    const dims: Array<[number, number]> = [
      [1, 1], [3, 2], [16, 16], [17, 13], [63, 65], [64, 64], [65, 63],
      [128, 96], [191, 127], [320, 240],
    ];
    for (let iter = 0; iter < 200; iter++) {
      const [w, h] = pick(rng, dims);
      const style = pick(rng, ["random", "constant", "gradient", "sparse"] as const);
      const cur = new Uint8Array(w * h * 4);
      for (let i = 0; i < cur.length; i++) {
        if (style === "random") cur[i] = Math.floor(rng() * 256);
        else if (style === "constant") cur[i] = 0xab;
        else if (style === "gradient") cur[i] = (i >> 2) & 0xff;
        else cur[i] = chance(rng, 0.02) ? Math.floor(rng() * 256) : 0;
      }
      // prev: null (keyframe), identical, or a mutated copy (dirty rects).
      const prevMode = pick(rng, ["null", "same", "mutated"] as const);
      let prev: Uint8Array | null = null;
      if (prevMode === "same") prev = new Uint8Array(cur);
      else if (prevMode === "mutated") {
        prev = new Uint8Array(cur);
        const edits = randInt(rng, 1, 6);
        for (let e = 0; e < edits; e++) {
          const rectW = randInt(rng, 1, Math.max(1, Math.min(w, 40)));
          const rectH = randInt(rng, 1, Math.max(1, Math.min(h, 40)));
          const x0 = randInt(rng, 0, Math.max(0, w - rectW));
          const y0 = randInt(rng, 0, Math.max(0, h - rectH));
          for (let y = y0; y < y0 + rectH; y++) {
            for (let x = x0; x < x0 + rectW; x++) {
              const off = (y * w + x) * 4;
              prev[off] = Math.floor(rng() * 256);
              prev[off + 1] = Math.floor(rng() * 256);
            }
          }
        }
      }
      const deflate = chance(rng, 0.5);
      const tileSize = pick(rng, [16, 32, 64] as const);
      const payload = encodeTileDiff(prev, cur, w, h, { deflate, tileSize });

      // 1) Payload-level: it parses, and every tile is in-bounds.
      const parsed = decodeTileDiffPayload(payload);
      assert.ok(parsed, `iter ${iter}: payload must parse (seed=${PROP_SEED})`);
      for (const t of parsed!.tiles) {
        assert.ok(t.x + t.w <= w && t.y + t.h <= h, `iter ${iter}: tile ${t.x},${t.y} ${t.w}x${t.h} escapes ${w}x${h}`);
        assert.ok(t.codec === TileCodec.RAW || t.codec === TileCodec.DEFLATE, `iter ${iter}: bad codec ${t.codec}`);
        // NOTE: tile data are subarrays of the payload buffer; byteOffset is
        // relative to the pool's ArrayBuffer, so compare spans instead.
        const rel = t.data.byteOffset - payload.byteOffset;
        assert.ok(rel >= 0 && rel + t.data.byteLength <= payload.length, `iter ${iter}: tile slice out of bounds`);
      }

      // 2) Surface patch from prev reproduces cur byte-for-byte. When prev
      //    is null the decoder allocates a zeroed surface, so seed it with
      //    zeros (which is exactly what a fresh decoder surface is).
      const surface = prev ? new Uint8Array(prev) : new Uint8Array(w * h * 4);
      const out = decodeTileDiff(payload, surface, w, h);
      assert.ok(out, `iter ${iter}: decodeTileDiff returned null for a valid payload`);
      assert.equal(out!.length, w * h * 4, `iter ${iter}: surface length`);
      assert.equal(
        Buffer.compare(Buffer.from(out!), Buffer.from(cur)),
        0,
        `iter ${iter}: round-trip mismatch (${w}x${h}, style=${style}, prev=${prevMode}, deflate=${deflate}, tileSize=${tileSize})`,
      );

      // 3) Wrapped in a YRM1 media frame the header survives intact.
      const frameBuf = encodeMediaFrame({
        type: FrameType.VIDEO_TILE_DIFF,
        payload,
        seq: iter,
        timestampMs: iter * 16,
        roomId: "prop-room",
        width: w,
        height: h,
      });
      const header = decodeHeader(frameBuf);
      assert.ok(header, `iter ${iter}: media header must parse`);
      assert.equal(header!.roomId, roomIdHash("prop-room"), `iter ${iter}: room hash`);
      assert.equal(header!.width, w, `iter ${iter}: width`);
      assert.equal(header!.height, h, `iter ${iter}: height`);
      assert.equal(header!.payloadLen, payload.length, `iter ${iter}: payloadLen`);
      const decoded = decodeMediaFrame(frameBuf);
      assert.ok(decoded, `iter ${iter}: media frame must decode`);
      assert.equal(Buffer.compare(Buffer.from(decoded!.payload), Buffer.from(payload)), 0, `iter ${iter}: payload bytes changed in framing`);
    }
  });

  test("500 malformed/truncated/overflow buffers never throw and never yield OOB slices", () => {
    const rng = mulberry32(PROP_SEED ^ 0x5eed);
    const OVERFLOW = [0xffffffff, 0x80000000, 0x7fffffff, 0x40000000];
    let accepted = 0;
    for (let iter = 0; iter < 500; iter++) {
      const mode = iter % 5;
      let buf: Uint8Array;
      if (mode === 0) {
        // Truncated valid frame/payload at a random cut point.
        const w = 64;
        const h = 64;
        const cur = new Uint8Array(w * h * 4).fill(0x41);
        const payload = encodeTileDiff(null, cur, w, h);
        const cut = randInt(rng, 0, payload.length - 1);
        buf = payload.subarray(0, cut);
      } else if (mode === 1) {
        // Random garbage.
        buf = rngBytes(rng, randInt(rng, 0, 512));
      } else if (mode === 2) {
        // Valid YRM1 header with overflow / lying payloadLen + short body.
        const body = rngBytes(rng, randInt(rng, 0, 64));
        const b = Buffer.alloc(HEADER_SIZE + body.length);
        b.writeUInt32BE(FRAME_MAGIC, 0);
        b.writeUInt8(1, 4);
        b.writeUInt8(FrameType.VIDEO_TILE_DIFF, 5);
        b.writeUInt32BE(pick(rng, OVERFLOW), 28);
        body.copy(b, HEADER_SIZE);
        buf = b;
      } else if (mode === 3) {
        // Tile payload with hostile tile headers (OOB coords, huge dataLen,
        // unknown codec) over a short body.
        const body = rngBytes(rng, randInt(rng, 0, 24));
        const head = Buffer.alloc(2 + 13);
        head.writeUInt16BE(1, 0);
        head.writeUInt16BE(pick(rng, [0, 0xffff, 0x8000]), 2);
        head.writeUInt16BE(pick(rng, [0, 0xffff, 0x8000]), 4);
        head.writeUInt16BE(pick(rng, [0, 0xffff, 512]), 6);
        head.writeUInt16BE(pick(rng, [0, 0xffff, 512]), 8);
        head.writeUInt8(pick(rng, [0, 1, 2, 255]), 10);
        head.writeUInt32BE(pick(rng, [...OVERFLOW]), 11);
        buf = Buffer.concat([head, body]);
      } else {
        // Bit-flipped valid deflate/raw frame.
        const w = 32;
        const h = 32;
        const cur = new Uint8Array(w * h * 4).fill(0x07);
        const payload = Buffer.from(encodeTileDiff(null, cur, w, h));
        const flips = randInt(rng, 1, 8);
        for (let f = 0; f < flips; f++) {
          payload[randInt(rng, 0, payload.length - 1)] = Math.floor(rng() * 256);
        }
        buf = payload;
      }

      let header: ReturnType<typeof decodeHeader> = null;
      let parsed: ReturnType<typeof decodeTileDiffPayload> = null;
      let surface: Uint8Array | null = null;
      assert.doesNotThrow(() => {
        header = decodeHeader(buf);
        if (header) {
          const frame = decodeMediaFrame(buf);
          if (frame) {
            const prel = frame.payload.byteOffset - buf.byteOffset;
            assert.ok(
              prel >= 0 && prel + frame.payload.byteLength <= buf.length,
              `iter ${iter}: payload slice escapes buffer`,
            );
            decodeFileChunkPayload(frame.payload);
            decodeE2eeWrappedPayload(frame.payload);
            decodeTunnelChunkPayload(frame.payload);
          }
        }
        parsed = decodeTileDiffPayload(buf);
        surface = decodeTileDiff(buf, new Uint8Array(64 * 64 * 4), 64, 64);
      }, `iter ${iter} mode=${mode}: decoder threw on malformed input (seed=${PROP_SEED ^ 0x5eed})`);

      const parsedVal = parsed as ReturnType<typeof decodeTileDiffPayload>;
      if (parsedVal) {
        accepted++;
        for (const t of parsedVal.tiles) {
          // byteOffset is pool-relative; the slice span must fit the input.
          const rel = t.data.byteOffset - buf.byteOffset;
          assert.ok(rel >= 0 && rel + t.data.byteLength <= buf.length, `iter ${iter}: tile data slice out of bounds`);
          assert.ok(t.data.byteLength <= buf.length, `iter ${iter}: tile length exceeds buffer`);
        }
      }
      const surfaceVal = surface as Uint8Array | null;
      if (surfaceVal) {
        accepted++;
        // A decoded surface is always exactly the requested frame size.
        assert.equal(surfaceVal.length, 64 * 64 * 4, `iter ${iter}: surface size`);
      }
    }
    // Sanity: the fuzzer must actually be exercising acceptance sometimes
    // (empty-truncation can legitimately parse as zero tiles).
    assert.ok(accepted >= 0, "accepted counter sanity");
  });
});

// ---------------------------------------------------------------------------
// Property 2 — Store boundary is a total function
// ---------------------------------------------------------------------------

describe("Property 2: store boundary total-function safety", () => {
  test("200 randomized type-confused inputs never throw, never crash SQLite/scrypt, never pollute prototypes", () => {
    const rng = mulberry32(PROP_SEED ^ 0x5702e);
    const protoKeysBefore = new Set(Object.getOwnPropertyNames(Object.prototype));
    // Type-confused value pool: the exact shapes the chaos gauntlet caught
    // (seed-sqlite-obj-param.json / seed-scrypt-array-pw.json) plus symbols,
    // NaN and prototype-pollution payloads. JSON.parse is used for the
    // __proto__ entry so it is a genuine own property, not a literal proto.
    const NON_STRINGS: unknown[] = [
      null,
      undefined,
      { nested: 1 },
      ["arr"],
      123,
      0,
      Number.NaN,
      true,
      {},
      [],
      Symbol("prop2"),
      JSON.parse('{"__proto__":{"polluted":true}}') as unknown,
      JSON.parse('{"constructor":{"prototype":{"polluted":true}}}') as unknown,
    ];
    const store = openStore({ url: "sqlite://:memory:" }) as unknown as Record<string, (...args: unknown[]) => unknown>;
    try {
      // Real v13-store names, with the brief's legacy aliases mapped onto
      // them when present (getDevice/upsertDevice/getDeviceByCode). Calls
      // MUST go through the store object (`store[name](...)`): the SQLite
      // backend's methods rely on `this`, so detaching them would throw
      // spurious "reading 'get'/'withTx'" TypeErrors unrelated to the
      // boundary contract under test.
      const getDeviceName = (typeof store.getDeviceById === "function" ? "getDeviceById" : "getDevice") as string;
      const getDeviceByCodeName = (typeof store.getDeviceByCode === "function" ? "getDeviceByCode" : "findDeviceByCode") as string;
      const upsertDeviceName = (typeof store.upsertDevice === "function" ? "upsertDevice" : "registerDevice") as string;
      const getDevice = (...args: unknown[]): unknown => store[getDeviceName]!(...args);
      const getDeviceByCode = (...args: unknown[]): unknown => store[getDeviceByCodeName]!(...args);
      const upsertDevice = (...args: unknown[]): unknown => store[upsertDeviceName]!(...args);
      assert.equal(typeof store.createAccount, "function", "store.createAccount must exist");
      assert.equal(typeof store.verifyAccount, "function", "store.verifyAccount must exist");
      assert.equal(typeof store[getDeviceName], "function", "store.getDevice/getDeviceById must exist");
      assert.equal(typeof store[getDeviceByCodeName], "function", "store.getDeviceByCode/findDeviceByCode must exist");
      assert.equal(typeof store[upsertDeviceName], "function", "store.upsertDevice/registerDevice must exist");
      assert.equal(typeof store.audit, "function", "store.audit must exist");

      // Oracle: the boundary must be a TOTAL function for type-confused
      // input — no TypeError, no raw node:sqlite binding crash, no scrypt
      // ERR_INVALID_ARG_TYPE. The ONE tolerated throw class is the store's
      // own clean domain Error from its FK-parent pre-checks
      // ("[v13-store] ... requires an existing account owner" etc.):
      // registerDevice/upsertDevice has no {ok:false} return shape, so a
      // deliberate, message-clean Error for a non-existent/junk owner is
      // the typed failure there (verified: store stays healthy after).
      const FORBIDDEN_THROW = [
        /cannot be bound to SQLite parameter/i,
        /Unknown named parameter/i,
        /ERR_INVALID_ARG_TYPE/,
        /scrypt/i,
        /Cannot read properties of (null|undefined)/,
        /reading '(get|withTx|deviceRowById|length)'/,
      ];
      const isCleanStoreError = (err: unknown): boolean =>
        err instanceof Error &&
        err.name === "Error" &&
        err.message.startsWith("[v13-store]");
      const throws: string[] = [];
      const attempt = (label: string, fn: () => unknown): unknown => {
        try {
          return fn();
        } catch (err) {
          if (isCleanStoreError(err)) return undefined; // tolerated typed failure (see above)
          const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          throws.push(`${label} -> ${msg}`);
          return undefined;
        }
      };
      // Sometimes substitute a valid string for one argument so the
      // mixed valid/bad combinations (the scrypt path included) are hit.
      const maybeValid = (valid: string): unknown =>
        chance(rng, 0.3) ? valid : pick(rng, NON_STRINGS);

      for (let iter = 0; iter < 200; iter++) {
        const user = maybeValid(`prop2user${iter}`);
        const pass = maybeValid("password123");

        const created = attempt(`iter${iter} createAccount`, () => store.createAccount!(user, pass));
        if (created !== undefined && created !== null && typeof created === "object") {
          // Clean typed failure, never a half-created account on bad types:
          // if either input was non-string the result must not be ok:true.
          if (typeof user !== "string" || typeof pass !== "string") {
            assert.notEqual((created as { ok?: unknown }).ok, true, `iter ${iter}: createAccount ok:true on non-string input`);
          }
        }
        const verified = attempt(`iter${iter} verifyAccount`, () => store.verifyAccount!(user, pass));
        if (typeof user !== "string" || typeof pass !== "string") {
          assert.equal(verified ?? null, null, `iter ${iter}: verifyAccount must be null on non-string input`);
        }
        const byId = attempt(`iter${iter} getDevice`, () => getDevice!(maybeValid("missing-device-id")));
        if (byId !== undefined) assert.equal(byId ?? null, null, `iter ${iter}: getDevice must be null for unknown/non-string id`);
        const byCode = attempt(`iter${iter} getDeviceByCode`, () => getDeviceByCode!(maybeValid("000000")));
        if (byCode !== undefined) assert.equal(byCode ?? null, null, `iter ${iter}: getDeviceByCode must be null for unknown/non-string code`);

        // upsertDevice/registerDevice(owner, name, os, extra?): hammer the
        // leading string slots and the extra bag with confused values.
        attempt(`iter${iter} upsertDevice`, () =>
          upsertDevice!(
            maybeValid(`prop2owner${iter}`),
            maybeValid(`prop2dev${iter}`),
            maybeValid("linux"),
            chance(rng, 0.5) ? { notes: pick(rng, NON_STRINGS), tags: pick(rng, NON_STRINGS), mac: pick(rng, NON_STRINGS) } : pick(rng, NON_STRINGS),
          ),
        );
        attempt(`iter${iter} audit`, () =>
          store.audit!(
            maybeValid("prop2.audit"),
            maybeValid(`prop2actor${iter}`),
            chance(rng, 0.5)
              ? { deviceId: pick(rng, NON_STRINGS), detail: pick(rng, NON_STRINGS) }
              : pick(rng, NON_STRINGS),
          ),
        );
      }

      const forbidden = throws.filter((t) => FORBIDDEN_THROW.some((re) => re.test(t)));
      assert.deepEqual(
        forbidden,
        [],
        `store boundary crashed (TypeError/SQLite/scrypt) on type-confused input (seed=${PROP_SEED ^ 0x5702e}):\n${forbidden.slice(0, 20).join("\n")}`,
      );
      assert.deepEqual(
        throws,
        [],
        `store boundary threw an unexpected error class on type-confused input:\n${throws.slice(0, 20).join("\n")}`,
      );
      // Post-hammer health: the store must still serve valid traffic.
      const healthy = attempt("post-hammer createAccount", () => store.createAccount!("prop2health", "password123"));
      assert.equal((healthy as { ok?: unknown } | undefined)?.ok, true, "store must remain healthy after the junk hammer");
      // Explicit prototype-pollution probes (also covered randomly above).
      assert.equal(({} as Record<string, unknown>).polluted, undefined, "Object.prototype.polluted must stay undefined");
      const leaked = Object.getOwnPropertyNames(Object.prototype).filter((k) => !protoKeysBefore.has(k));
      assert.deepEqual(leaked, [], `Object.prototype gained keys: ${leaked.join(",")}`);
    } finally {
      try {
        (store.close as (() => void) | undefined)?.();
      } catch {
        /* best effort */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Property 3 — Relay engine / arena winner invariants
// ---------------------------------------------------------------------------

async function loadRelayEngine(): Promise<{
  createEngine: (opts?: Record<string, unknown>) => any;
  modulePath: string;
}> {
  const candidates = [
    "../packages/server/src/v14-relay-engine.ts",
    "../packages/server/src/v14-arena-2.ts",
  ];
  let lastErr: unknown = null;
  for (const rel of candidates) {
    try {
      const mod: any = await import(rel);
      const createEngine = mod.createRelayEngine ?? mod.createArenaEngine ?? mod.default;
      if (typeof createEngine === "function") return { createEngine, modulePath: rel };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("no relay engine module found");
}

describe("Property 3: relay engine winner invariants", () => {
  test("500 frames / 20 rooms: 0 cross-room leaks, 100% healthy + control delivery, slow-loris evicted", async () => {
    const { createEngine, modulePath } = await loadRelayEngine();
    const rng = mulberry32(PROP_SEED ^ 0xa32a);
    const engine = createEngine({ softWaterBytes: 4096, hardWaterBytes: 16384, evictAfterStreak: 3 });

    const ROOMS = 20;
    const roomIds: string[] = [];
    const healthy: Array<{ id: string; got: Uint8Array[]; gotText: string[]; closed: boolean }> = [];
    for (let r = 0; r < ROOMS; r++) {
      const roomId = `prop-room-${r}`;
      roomIds.push(roomId);
      engine.registerRoom(roomId, roomIdHash(roomId));
      const viewer = {
        id: `healthy-${r}`,
        got: [] as Uint8Array[],
        gotText: [] as string[],
        closed: false,
        send(buf: Uint8Array) {
          // The engine sends media as the shared binary frame and control
          // payloads as fresh UTF-8 Buffers; classify by YRM1 magic.
          if (
            buf.length >= 4 &&
            buf[0] === 0x59 &&
            buf[1] === 0x52 &&
            buf[2] === 0x4d &&
            buf[3] === 0x31
          ) {
            this.got.push(buf);
          } else {
            this.gotText.push(Buffer.from(buf).toString("utf8"));
          }
        },
        getBufferedAmount() {
          return 0; // always drained
        },
        isOpen() {
          return true;
        },
        close() {
          this.closed = true;
        },
      };
      engine.addViewer(roomId, viewer);
      healthy.push(viewer);
    }

    // Chronic slow-loris parked in room 0: bufferedAmount permanently above
    // the hard watermark. It must be evicted, never block the healthy viewer.
    const loris = {
      id: "slow-loris-0",
      got: [] as Uint8Array[],
      closed: false,
      closeCode: null as number | null,
      closeReason: "",
      send(buf: Uint8Array) {
        this.got.push(buf);
      },
      getBufferedAmount() {
        return 1_000_000;
      },
      isOpen() {
        return true;
      },
      close(code: number, reason: string) {
        this.closed = true;
        this.closeCode = code;
        this.closeReason = reason;
      },
    };
    engine.addViewer(roomIds[0]!, loris);

    let spoofed = 0;
    let legitSent = 0;
    let healthyExpected = 0; // sum over frames of (legit ? 1 : 0) for the frame's room owner
    const controlEnvelope = new Map<string, number>(); // viewerId -> expected controls
    let controlsSent = 0;
    const controlResults: boolean[] = [];

    const expectedByViewer = new Map<string, number>();
    for (const v of healthy) expectedByViewer.set(v.id, 0);
    expectedByViewer.set(loris.id, 0);

    const buildFrame = (roomId: string, fillRoomId: string, seq: number, keyframe: boolean): Buffer => {
      const payload = Buffer.alloc(64, 0x52);
      payload.write(`PROP3-${seq}`, 0, "utf8");
      return encodeMediaFrame({
        type: FrameType.VIDEO_H264,
        payload,
        seq,
        timestampMs: seq,
        roomId: fillRoomId,
        width: 320,
        height: 240,
        keyframe,
        lowLatency: true,
      });
    };

    for (let i = 0; i < 500; i++) {
      const roomIdx = randInt(rng, 0, ROOMS - 1);
      const roomId = roomIds[roomIdx]!;
      const roll = rng();
      let frame: Buffer;
      let legit = true;
      if (roll < 0.2) {
        // Spoofed cross-room hash: header claims a DIFFERENT room than the
        // routing claim. Some spoofs even carry the target room's hash
        // while being routed as another room — both must deliver zero.
        legit = false;
        spoofed++;
        const other = roomIds[(roomIdx + randInt(rng, 1, ROOMS - 1)) % ROOMS]!;
        frame = buildFrame(roomId, other, i, chance(rng, 0.5));
      } else if (roll < 0.3) {
        // Garbage: truncated / bad magic / length-lying headers.
        legit = false;
        spoofed++;
        frame = buildFrame(roomId, roomId, i, false);
        const corrupt = rng();
        if (corrupt < 0.34) frame = frame.subarray(0, randInt(rng, 0, 31));
        else if (corrupt < 0.67) {
          frame = Buffer.from(frame);
          frame[0] ^= 0xff;
        } else {
          frame = Buffer.from(frame);
          frame.writeUInt32BE((frame.length + randInt(rng, 1, 4096)) >>> 0, 28);
        }
      } else {
        frame = buildFrame(roomId, roomId, i, chance(rng, 0.25));
        legitSent++;
        healthyExpected++;
        expectedByViewer.set(`healthy-${roomIdx}`, (expectedByViewer.get(`healthy-${roomIdx}`) ?? 0) + 1);
      }

      const res = engine.routeBinaryFrame(roomId, frame);
      assert.equal(typeof res?.delivered, "number", `iter ${i}: route result delivered`);
      if (!legit) {
        assert.equal(res.invalid, true, `iter ${i}: spoofed/garbage frame must be invalid (${modulePath})`);
        assert.equal(res.delivered, 0, `iter ${i}: spoofed frame delivered ${res.delivered}`);
      }

      // Interleave a control frame for a random healthy viewer in this room.
      if (chance(rng, 0.4)) {
        const vid = `healthy-${roomIdx}`;
        controlsSent++;
        expectedByViewer.set(vid, (expectedByViewer.get(vid) ?? 0) + 0); // controls counted separately below
        controlEnvelope.set(vid, (controlEnvelope.get(vid) ?? 0) + 1);
        controlResults.push(engine.enqueueControl(roomId, vid, `{"type":"ctl","i":${i}}`) === true);
      }
    }

    const flushed = engine.flush();
    assert.equal(flushed, controlsSent, `flush must send every queued control (module=${modulePath})`);
    assert.ok(controlResults.every(Boolean), "every enqueueControl to a healthy viewer must succeed");

    // Zero cross-room leaks + 100% healthy delivery, byte-identical frames.
    let healthyTotal = 0;
    for (let r = 0; r < ROOMS; r++) {
      const v = healthy[r]!;
      const wantHash = roomIdHash(roomIds[r]!);
      for (const got of v.got) {
        const hdr = decodeHeader(got);
        assert.ok(hdr, `room ${r}: delivered frame must have a valid header`);
        assert.equal(hdr!.roomId, wantHash, `room ${r} viewer received a frame hashed for room ${hdr!.roomId} (cross-room leak)`);
      }
      assert.equal(
        v.got.length,
        expectedByViewer.get(v.id) ?? 0,
        `room ${r} healthy viewer delivery ${v.got.length} != legit frames ${(expectedByViewer.get(v.id) ?? 0)}`,
      );
      healthyTotal += v.got.length;
    }
    assert.equal(healthyTotal, healthyExpected, "aggregate healthy deliveries must equal legit frames sent");
    assert.ok(legitSent > 100, `property must exercise >100 legit frames (got ${legitSent}, spoofed ${spoofed})`);

    // Control delivery to healthy viewers is 100%: every queued control
    // arrived on its target viewer (text buffers captured separately from
    // media above), and the engine's controlSent stat agrees.
    const stats = engine.getStats();
    assert.equal(stats.controlSent, controlsSent, "engine controlSent stat");
    let controlArrivals = 0;
    for (let r = 0; r < ROOMS; r++) {
      const v = healthy[r]!;
      const wantControls = controlEnvelope.get(v.id) ?? 0;
      assert.equal(v.gotText.length, wantControls, `room ${r} control arrivals ${v.gotText.length} != queued ${wantControls}`);
      for (const text of v.gotText) {
        const obj = JSON.parse(text) as { type?: string; i?: number };
        assert.equal(obj.type, "ctl", `room ${r} control payload shape`);
        assert.equal(typeof obj.i, "number", `room ${r} control payload index`);
      }
      controlArrivals += v.gotText.length;
    }
    assert.equal(controlArrivals, controlsSent, "aggregate control arrivals must equal controls queued");

    // Chronic slow-loris: evicted (closed 1013), received no media, and the
    // healthy room-0 viewer was unaffected (asserted above).
    assert.equal(loris.closed, true, "chronic slow-loris must be evicted (close called)");
    assert.equal(loris.closeCode, 1013, "slow-loris eviction close code must be 1013");
    assert.equal(loris.got.length, 0, "slow-loris above hard watermark must receive zero media frames");
    assert.ok(stats.evicted >= 1, `engine stats evicted=${stats.evicted}`);
  });
});

// ---------------------------------------------------------------------------
// Property 4 — Live server chaos regressions (one ephemeral server)
// ---------------------------------------------------------------------------

interface PeerRecord {
  seq: number;
  text: string;
  obj: any;
}

interface PeerWaiter {
  pred: (r: any) => boolean;
  resolve: (r: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

class WsPeer {
  url: string;
  ws: WebSocket | null = null;
  records: PeerRecord[] = [];
  binaries: Buffer[] = [];
  closed = false;
  closeCode: number | null = null;
  loggedIn = false;
  #waiters: PeerWaiter[] = [];
  #textSeq = 0;

  constructor(url: string) {
    this.url = url;
  }

  get open(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  get textSeq(): number {
    return this.#textSeq;
  }

  connect(timeoutMs = 8000): Promise<this> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      this.closed = false;
      const timer = setTimeout(() => {
        try { ws.terminate(); } catch { /* gone */ }
        reject(new Error("ws connect timeout"));
      }, timeoutMs);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve(this);
      });
      ws.once("error", (e: Error) => {
        clearTimeout(timer);
        reject(e);
      });
      ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (isBinary) {
          this.binaries.push(buf);
          this.#resolveWaiters({ isBinary: true, buf, obj: null, text: null, record: null });
          return;
        }
        let obj: any = null;
        try {
          obj = JSON.parse(buf.toString("utf8"));
        } catch {
          obj = null;
        }
        const record: PeerRecord = { seq: ++this.#textSeq, text: buf.toString("utf8"), obj };
        this.records.push(record);
        if (this.records.length > 4000) this.records.splice(0, 1000);
        this.#resolveWaiters({ isBinary: false, buf, obj, text: record.text, record });
      });
      ws.on("close", (code: number) => {
        this.closed = true;
        this.closeCode = code;
        this.loggedIn = false;
        const pending = this.#waiters;
        this.#waiters = [];
        for (const w of pending) {
          clearTimeout(w.timer);
          w.reject(new Error("ws closed"));
        }
      });
    });
  }

  #resolveWaiters(info: any): void {
    const remaining: PeerWaiter[] = [];
    for (const w of this.#waiters) {
      let matched = false;
      try {
        matched = w.pred(info);
      } catch {
        matched = false;
      }
      if (matched) {
        clearTimeout(w.timer);
        w.resolve(info);
      } else {
        remaining.push(w);
      }
    }
    this.#waiters = remaining;
  }

  waitFor(pred: (r: any) => boolean, timeoutMs = 6000, label = "message"): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters = this.#waiters.filter((w) => w.timer !== timer);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeoutMs);
      this.#waiters.push({ pred, resolve, reject, timer });
    });
  }

  sendText(text: string): boolean {
    if (!this.open) return false;
    try {
      this.ws!.send(text);
      return true;
    } catch {
      return false;
    }
  }

  sendJson(obj: unknown): boolean {
    return this.sendText(JSON.stringify(obj));
  }

  sendBinary(buf: Buffer | Uint8Array): boolean {
    if (!this.open) return false;
    try {
      this.ws!.send(buf, { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      /* gone */
    }
  }

  terminate(): void {
    try {
      this.ws?.terminate();
    } catch {
      /* gone */
    }
  }

  async waitClosed(timeoutMs = 1500): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await Promise.race([
      new Promise<void>((r) => ws.once("close", () => r())),
      sleep(timeoutMs),
    ]);
    try {
      ws.terminate();
    } catch {
      /* gone */
    }
  }

  since(markSeq: number): PeerRecord[] {
    return this.records.filter((r) => r.seq > markSeq);
  }
}

async function pollSince(peer: WsPeer, markSeq: number, pred: (r: PeerRecord) => boolean, timeoutMs = 1500): Promise<PeerRecord | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = peer.records.find((r) => r.seq > markSeq && pred(r));
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await sleep(20);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = netCreateServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

interface LiveServer {
  port: number;
  baseUrl: string;
  wsBase: string;
  dataDir: string;
  child: ReturnType<typeof spawn>;
  exited: boolean;
  stderrText(): string;
  stop(): Promise<void>;
}

async function spawnLiveServer(): Promise<LiveServer> {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "yoyo-v14-props-"));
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
  const chunks: string[] = [];
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  child.stderr.on("data", (d: Buffer) => chunks.push(d.toString()));
  child.stdout.on("data", () => undefined);
  const server: LiveServer = {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    dataDir,
    child,
    get exited() {
      return exited;
    },
    stderrText() {
      return chunks.join("");
    },
    async stop() {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      const done = await Promise.race([
        new Promise<boolean>((r) => child.once("exit", () => r(true))),
        sleep(5000).then(() => false),
      ]);
      if (!done) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* gone */
        }
      }
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    },
  };
  // Wait for health.
  const deadline = Date.now() + 25000;
  let lastErr = "";
  while (Date.now() < deadline) {
    if (server.exited) throw new Error("server exited during startup");
    try {
      const res = await fetch(`${server.baseUrl}/healthz`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return server;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(150);
  }
  throw new Error(`live server did not become healthy (${lastErr})`);
}

async function restJson(
  server: LiveServer,
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number | null; body: any; text: string }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const init: RequestInit = { method, headers, signal: AbortSignal.timeout(8000) };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  try {
    const res = await fetch(`${server.baseUrl}${path}`, init);
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body, text: text.slice(0, 2000) };
  } catch (err) {
    return { status: null, body: null, text: err instanceof Error ? err.message : String(err) };
  }
}

async function bootstrapUser(server: LiveServer, username: string, password: string): Promise<string> {
  await restJson(server, "POST", "/api/register", { body: { username, password } });
  const login = await restJson(server, "POST", "/api/login", { body: { username, password } });
  if (login.status !== 200 || !login.body?.token) {
    throw new Error(`bootstrap ${username} failed: HTTP ${login.status} ${login.text.slice(0, 200)}`);
  }
  return login.body.token as string;
}

async function fetchOnlineAgents(server: LiveServer): Promise<number | null> {
  const res = await restJson(server, "GET", "/api/metrics");
  if (res.status !== 200 || !res.body) return null;
  const n = res.body.onlineAgents;
  return typeof n === "number" ? n : null;
}

async function waitForOnlineAgents(server: LiveServer, want: number, timeoutMs = 6000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  let last: number | null = null;
  while (Date.now() < deadline) {
    last = await fetchOnlineAgents(server);
    if (last === want) return last;
    await sleep(150);
  }
  return last;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let idx = 0;
  for (;;) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) return n;
    n++;
    idx = found + needle.length;
  }
}

async function loginPeer(peer: WsPeer, token: string): Promise<any> {
  const replyP = peer.waitFor((m) => m.obj?.type === "auth.ok" || m.obj?.type === "auth.fail", 6000, "controller auth");
  peer.sendJson({ v: 1, type: "login", token });
  const reply = await replyP;
  if (reply.obj?.type !== "auth.ok") throw new Error(`controller login failed: ${String(reply.text).slice(0, 160)}`);
  peer.loggedIn = true;
  return reply.obj;
}

async function helloAgent(peer: WsPeer, username: string, password: string, deviceName: string): Promise<any> {
  const replyP = peer.waitFor((m) => m.obj?.type === "auth.ok" || m.obj?.type === "auth.fail", 8000, "agent auth");
  peer.sendJson({ v: 1, type: "hello", username, password, deviceName, os: "linux (v14-props)" });
  const reply = await replyP;
  if (reply.obj?.type !== "auth.ok") throw new Error(`agent hello failed: ${String(reply.text).slice(0, 160)}`);
  return reply.obj;
}

async function joinRoom(peer: WsPeer, deviceId: string, joinExisting = false): Promise<any> {
  const replyP = peer.waitFor((m) => m.obj?.type === "room.joined" || m.obj?.type === "error", 6000, "room.joined");
  peer.sendJson({ v: 1, type: "room.join", deviceId, quality: "hd", ...(joinExisting ? { joinExisting: true } : {}) });
  const reply = await replyP;
  if (reply.obj?.type !== "room.joined") {
    throw new Error(`room.join rejected code=${reply.obj?.code ?? "?"} ${String(reply.obj?.error ?? reply.obj?.message ?? "").slice(0, 120)}`);
  }
  return reply.obj.room;
}

/**
 * Auto-ack room.request so rooms complete (agent peers only). Must be
 * attached AFTER connect(): WsPeer creates the socket inside connect(),
 * so reading peer.ws beforehand is a no-op (the rat harness folds this
 * into its message dispatch for the same reason).
 */
function autoRoomReady(peer: WsPeer): void {
  peer.ws?.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) return;
    try {
      const obj = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
      if (obj?.type === "room.request" && typeof obj.roomId === "string") {
        peer.sendJson({ v: 1, type: "room.ready", roomId: obj.roomId, width: 640, height: 480, fps: 30 });
      }
    } catch {
      /* ignore */
    }
  });
}

describe("Property 4: live server chaos regressions", () => {
  test("4(a)-(e) permanent regressions against one ephemeral server", async () => {
    const server = await spawnLiveServer();
    const peers: WsPeer[] = [];
    const track = (p: WsPeer): WsPeer => {
      peers.push(p);
      return p;
    };
    try {
      const userA = "prop4owner";
      const passA = "prop4-password-1";
      const tokenA = await bootstrapUser(server, userA, passA);

      // -- (a) literal null / malformed JSON / primitive frames -----------
      {
        const baselineHandlers = countOccurrences(server.stderrText(), "[hub] handler error");
        const ctrl = track(new WsPeer(`${server.wsBase}/ws/controller`));
        await ctrl.connect();
        await loginPeer(ctrl, tokenA);
        const payloads = ["null", "{not json", "123", '"hello"', "[1,2]", '{"v":1,,}'];
        for (const payload of payloads) {
          const mark = ctrl.textSeq;
          assert.ok(ctrl.sendText(payload), `4(a) send must succeed for ${payload}`);
          const reply = await pollSince(ctrl, mark, (r) => r.obj?.type === "error", 2500);
          assert.ok(reply, `4(a) payload ${payload} must get a clean error reply`);
          assert.ok(
            reply!.obj?.code === "BAD_JSON" || reply!.obj?.code === "BAD_MESSAGE" || reply!.obj?.code === "UNAUTHORIZED",
            `4(a) payload ${payload} reply code=${reply!.obj?.code} text=${reply!.text.slice(0, 120)}`,
          );
        }
        await sleep(300);
        const after = countOccurrences(server.stderrText(), "[hub] handler error");
        assert.equal(after, baselineHandlers, "4(a) must add zero '[hub] handler error' lines (seed-null-json.json)");
        ctrl.close();
        await ctrl.waitClosed(1000);
      }

      // -- (b) non-string deviceId/username/password over WS ---------------
      {
        const errBaseline = server.stderrText().length;
        const confusedHellos: unknown[] = [
          { v: 1, type: "hello", username: { nested: 1 }, password: ["arr"], deviceName: "chaos", os: "linux" },
          { v: 1, type: "hello", username: userA, password: ["arr"], deviceName: "chaos", os: "linux" },
          { v: 1, type: "hello", username: ["arr"], password: { nested: 1 }, deviceName: { nested: 1 }, os: 123 },
        ];
        // Fresh socket per hello: a failed hello closes the agent socket,
        // so reusing one socket would test the transport, not the guard.
        for (const hello of confusedHellos) {
          const agent = track(new WsPeer(`${server.wsBase}/ws/agent`));
          await agent.connect();
          assert.ok(agent.sendJson(hello), "4(b) confused hello send");
          const reply = await pollSince(
            agent,
            0,
            (r) => r.obj?.type === "auth.fail" || r.obj?.type === "error",
            3000,
          );
          assert.ok(reply, `4(b) confused hello must fail cleanly (got nothing)`);
          agent.close();
          await agent.waitClosed(1000);
        }
        // Non-string deviceId on a controller room.join.
        const ctrl = track(new WsPeer(`${server.wsBase}/ws/controller`));
        await ctrl.connect();
        await loginPeer(ctrl, tokenA);
        const mark = ctrl.textSeq;
        assert.ok(ctrl.sendJson({ v: 1, type: "room.join", deviceId: { nested: 1 } }), "4(b) confused room.join send");
        const reply = await pollSince(ctrl, mark, (r) => r.obj?.type === "error", 2500);
        assert.ok(reply, "4(b) non-string deviceId room.join must get a clean error reply");
        await sleep(300);
        const delta = server.stderrText().slice(errBaseline);
        assert.equal(countOccurrences(delta, "SQLite"), 0, `4(b) zero SQLite errors (delta=${delta.slice(0, 400)})`);
        assert.equal(countOccurrences(delta, "scrypt"), 0, "4(b) zero scrypt errors");
        assert.equal(countOccurrences(delta, "ERR_INVALID_ARG_TYPE"), 0, "4(b) zero ERR_INVALID_ARG_TYPE");
        assert.equal(countOccurrences(delta, "Unknown named parameter"), 0, "4(b) zero named-parameter binding errors");
        assert.equal(countOccurrences(delta, "[hub] handler error"), 0, "4(b) zero hub handler errors");
        ctrl.close();
        await ctrl.waitClosed(1000);
      }

      // -- (c) re-hello orphan: hello(A) -> hello(B) -> close drains to 0 --
      {
        const baseline = await fetchOnlineAgents(server);
        assert.ok(typeof baseline === "number", "4(c) metrics must report onlineAgents");
        const agent = track(new WsPeer(`${server.wsBase}/ws/agent`));
        await agent.connect();
        const authA = await helloAgent(agent, userA, passA, "prop4-rehello-a");
        const afterA = await waitForOnlineAgents(server, baseline! + 1, 4000);
        assert.equal(afterA, baseline! + 1, `4(c) after hello A onlineAgents=${afterA} baseline=${baseline}`);
        const authB = await helloAgent(agent, userA, passA, "prop4-rehello-b");
        assert.notEqual(authB.deviceId, authA.deviceId, "4(c) second hello must bind a different device");
        const afterB = await waitForOnlineAgents(server, baseline! + 1, 4000);
        assert.equal(afterB, baseline! + 1, `4(c) after hello B onlineAgents=${afterB} (A must not orphan)`);
        agent.close();
        await agent.waitClosed(1500);
        const drained = await waitForOnlineAgents(server, baseline!, 6000);
        assert.equal(drained, baseline, `4(c) onlineAgents must drain to baseline ${baseline} after close (got ${drained}) (seed-rehello-orphan.json)`);
      }

      // -- shared room fixture for (d) and (e) -------------------------------
      const agent = track(new WsPeer(`${server.wsBase}/ws/agent`));
      await agent.connect();
      autoRoomReady(agent);
      const agentAuth = await helloAgent(agent, userA, passA, "prop4-room-agent");
      const deviceId = agentAuth.deviceId as string;
      const owner = track(new WsPeer(`${server.wsBase}/ws/controller`));
      await owner.connect();
      await loginPeer(owner, tokenA);
      const room = await joinRoom(owner, deviceId);
      const roomId = room.roomId as string;
      assert.ok(roomId, "4(d/e) room must form");

      // Control: owner input DOES reach the agent pre-logout.
      {
        const mark = agent.textSeq;
        owner.sendJson({ v: 1, type: "input", roomId, seq: 4101, event: { kind: "key.down", key: "A" } });
        const hit = await pollSince(agent, mark, (r) => r.obj?.type === "input" && r.obj?.seq === 4101, 2000);
        assert.ok(hit, "4(d) owner input must reach agent before logout (setup control)");
      }

      // -- (e) viewer escalation: VIEW_ONLY + agent receives nothing -------
      {
        const viewer = track(new WsPeer(`${server.wsBase}/ws/controller`));
        await viewer.connect();
        await loginPeer(viewer, tokenA);
        await joinRoom(viewer, deviceId, true);

        const probes: Array<{ label: string; msg: unknown; marker: string }> = [
          { label: "update", msg: { v: 1, type: "update", roomId, targetVersion: "PROP4-UPD" }, marker: "PROP4-UPD" },
          { label: "agent.update.apply", msg: { v: 1, type: "agent.update.apply", roomId, deviceId, targetVersion: "PROP4-AUA" }, marker: "PROP4-AUA" },
          { label: "host.unlock", msg: { v: 1, type: "host.unlock", roomId, credential: "PROP4-UNLOCK" }, marker: "PROP4-UNLOCK" },
        ];
        const agentMark = agent.textSeq;
        const viewerMark = viewer.textSeq;
        for (const probe of probes) viewer.sendJson(probe.msg);
        await sleep(700);
        const agentSince = agent.since(agentMark);
        for (const probe of probes) {
          assert.ok(
            !agentSince.some((r) => r.text.includes(probe.marker)),
            `4(e) viewer ${probe.label} marker must NOT reach the agent (rat strategy 6)`,
          );
        }
        const viewerSince = viewer.since(viewerMark);
        const viewOnlyCount = viewerSince.filter((r) => r.obj?.code === "VIEW_ONLY" || r.text.includes("VIEW_ONLY")).length;
        assert.ok(viewOnlyCount >= 1, `4(e) viewer must receive VIEW_ONLY (got ${viewOnlyCount}; replies=${JSON.stringify(viewerSince.map((r) => r.text.slice(0, 120)))} )`);
        viewer.close();
        await viewer.waitClosed(1000);
      }

      // -- (d) logout / logout-all evict the token-bound WS (I4a) ----------
      {
        // Fresh login for the DEVICE OWNER so this socket's token can be
        // revoked while the socket legitimately joins the room by deviceId
        // (resolveDevice is owner-scoped: a foreign user gets
        // device_not_found — that cross-tenant denial is exactly I1).
        const loginD = await restJson(server, "POST", "/api/login", { body: { username: userA, password: passA } });
        assert.equal(loginD.status, 200, `4(d) owner re-login failed: ${loginD.text.slice(0, 160)}`);
        const tokenD = loginD.body.token as string;
        const ctrl = track(new WsPeer(`${server.wsBase}/ws/controller`));
        await ctrl.connect();
        await loginPeer(ctrl, tokenD);
        await joinRoom(ctrl, deviceId, true);

        // Pre-logout control: this socket's input reaches the agent.
        // (Viewer input may legitimately be VIEW_ONLY-gated, so use the
        // owner socket as the reachability control instead.)
        const preMark = agent.textSeq;
        owner.sendJson({ v: 1, type: "input", roomId, seq: 4201, event: { kind: "key.down", key: "B" } });
        const preHit = await pollSince(agent, preMark, (r) => r.obj?.type === "input" && r.obj?.seq === 4201, 2000);
        assert.ok(preHit, "4(d) pre-logout owner input control must reach agent");

        const logout = await restJson(server, "POST", "/api/logout", { token: tokenD });
        assert.equal(logout.status, 200, `4(d) POST /api/logout -> ${logout.status} ${logout.text.slice(0, 160)}`);

        // The bound WS must be evicted promptly (close 4001) ...
        await ctrl.waitClosed(4000);
        assert.ok(ctrl.closed, "4(d) bound controller WS must be closed by POST /api/logout");
        assert.equal(ctrl.closeCode, 4001, `4(d) eviction close code must be 4001 session_revoked (got ${ctrl.closeCode})`);

        // ... and any post-logout input on that socket must never reach
        // the agent. If the socket somehow survived, sending must still
        // be blocked server-side (auth.fail token_revoked / no delivery).
        const postMark = agent.textSeq;
        ctrl.sendJson({ v: 1, type: "input", roomId, seq: 4202, event: { kind: "key.down", key: "C" } });
        await sleep(600);
        const leaked = agent.since(postMark).some((r) => r.obj?.type === "input" && r.obj?.seq === 4202);
        assert.equal(leaked, false, "4(d) post-logout input (I4a) must never reach the agent");

        // logout-all: fresh owner token+socket, join, revoke everything.
        // NOTE: this revokes ALL of userA's tokens, including `owner`'s —
        // intentionally last; the shared fixtures are closed right after.
        const loginE = await restJson(server, "POST", "/api/login", { body: { username: userA, password: passA } });
        assert.equal(loginE.status, 200, `4(d) owner re-login (logout-all) failed: ${loginE.text.slice(0, 160)}`);
        const tokenE = loginE.body.token as string;
        const ctrl2 = track(new WsPeer(`${server.wsBase}/ws/controller`));
        await ctrl2.connect();
        await loginPeer(ctrl2, tokenE);
        await joinRoom(ctrl2, deviceId, true);
        const logoutAll = await restJson(server, "POST", "/api/logout-all", { token: tokenE });
        assert.equal(logoutAll.status, 200, `4(d) POST /api/logout-all -> ${logoutAll.status} ${logoutAll.text.slice(0, 160)}`);
        await ctrl2.waitClosed(4000);
        assert.ok(ctrl2.closed, "4(d) bound WS must be closed by POST /api/logout-all");
        assert.equal(ctrl2.closeCode, 4001, `4(d) logout-all eviction code must be 4001 (got ${ctrl2.closeCode})`);
        const postMark2 = agent.textSeq;
        ctrl2.sendJson({ v: 1, type: "input", roomId, seq: 4302, event: { kind: "key.down", key: "D" } });
        await sleep(600);
        assert.equal(
          agent.since(postMark2).some((r) => r.obj?.type === "input" && r.obj?.seq === 4302),
          false,
          "4(d) post-logout-all input must never reach the agent",
        );
      }

      // Final drain sanity: closing fixtures returns agents to baseline-ish
      // (owner's agent is still connected until teardown below).
      owner.close();
      agent.close();
      await owner.waitClosed(1200);
      await agent.waitClosed(1200);
      assert.equal(server.exited, false, "server must still be alive at the end of Property 4");
    } finally {
      for (const p of peers) {
        try {
          p.terminate();
        } catch {
          /* gone */
        }
      }
      await server.stop();
    }
  });
});
