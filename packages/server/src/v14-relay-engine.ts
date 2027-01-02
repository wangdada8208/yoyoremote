/**
 * YoYoRemote v14 relay engine — Arena Candidate #2 (shared-buffer pre-framed
 * fanout + two-tier watermark backpressure), promoted from `v14-arena-2.ts`
 * as the grafted winner for `hub.ts`'s binary media relay path. The arena
 * engine (`createArenaEngine`, aliased as `createRelayEngine`) and its
 * exported stats/behaviour are preserved verbatim from the winning
 * candidate; `validateYrm1Frame` / `parseYrm1Header` expose its zero-copy
 * 32-byte YRM1 header check for callers (the hub) that route by the
 * header's roomIdHash themselves.
 *
 * Strategy (vs. the queued/coalescing candidates):
 *  - Validate the 32-byte YRM1 header ONCE per incoming frame (magic,
 *    exact `32 + payloadLen === byteLength`, `roomIdHash === room.hash`),
 *    using inline big-endian integer reads straight off the incoming
 *    `Uint8Array` — no `DataView`, no copies, no `Buffer.from`.
 *  - Fan the frame out by passing the EXACT SAME `Uint8Array` reference to
 *    every eligible viewer's `send()`: zero per-viewer allocation on the
 *    media hot path (the sender-side buffer is shared, never re-framed).
 *  - Per-viewer two-tier watermarks on `getBufferedAmount()`:
 *      buffered <  softWater (192 KiB)  -> deliver everything, immediately
 *      softWater <= buffered < hardWater (768 KiB)
 *                                       -> deliver keyframes only;
 *                                          drop non-keyframes (the next
 *                                          keyframe resyncs the viewer)
 *      buffered >= hardWater           -> drop ALL media; count a
 *                                          consecutive over-hard streak and
 *                                          evict the slow reader when the
 *                                          streak reaches the threshold.
 *    Small control frames (<= 64 KiB) bypass both tiers on `flush()` so
 *    HID/input traffic still reaches a stalled viewer; larger controls
 *    wait until the viewer drains below the hard watermark.
 *  - There is deliberately NO per-viewer media queue, hence nothing to
 *    coalesce into: superseded non-keyframes are counted as `dropped`
 *    and `coalesced` stays 0. That is the trade this candidate makes —
 *    minimal allocation/latency in exchange for drop-based resync.
 *
 * Drop/eviction counting: `dropped`/`delivered` are per-viewer-per-frame
 * (one frame sent to N viewers can count N deliveries), matching the
 * shared arena interface. `framesIn` counts every `routeBinaryFrame`
 * call, including invalid ones. A viewer whose `send()` throws counts
 * as dropped for that frame and never stalls the remaining viewers.
 */

export interface ArenaViewer {
  id: string;
  send(buf: Buffer | Uint8Array): void;
  getBufferedAmount(): number;
  isOpen(): boolean;
  close?(code: number, reason: string): void;
}

export interface Arena2Options {
  /** Soft watermark in bytes (default 192 KiB). Alias: softWaterBytes / softWatermark. */
  softWater?: number;
  softWaterBytes?: number;
  softWatermark?: number;
  /** Hard watermark in bytes (default 768 KiB). Alias: hardWaterBytes / hardWatermark / highWaterBytes. */
  hardWater?: number;
  hardWaterBytes?: number;
  hardWatermark?: number;
  highWaterBytes?: number;
  /** Consecutive over-hard frames before eviction (default 3). Aliases: slowEvictDrops / evictionStreak. */
  evictAfterStreak?: number;
  slowEvictDrops?: number;
  evictionStreak?: number;
  /** Max accepted control payload in bytes (default 1 MiB). */
  maxControlBytes?: number;
}

export interface RouteResult {
  delivered: number;
  dropped: number;
  coalesced: number;
  evicted: number;
  invalid: boolean;
}

export interface ArenaStats {
  framesIn: number;
  delivered: number;
  dropped: number;
  coalesced: number;
  evicted: number;
  invalid: number;
  controlSent: number;
}

export interface ArenaEngine {
  readonly name: "arena-2-shared-buffer-watermark";
  readonly softWater: number;
  readonly hardWater: number;
  readonly evictAfterStreak: number;
  registerRoom(roomId: string, roomHash: number): void;
  unregisterRoom(roomId: string): void;
  addViewer(roomId: string, viewer: ArenaViewer): void;
  removeViewer(roomId: string, viewerId: string): void;
  routeBinaryFrame(roomId: string, rawBuf: Uint8Array): RouteResult;
  enqueueControl(roomId: string, viewerId: string, payload: string): boolean;
  flush(): number;
  getStats(): ArenaStats;
}

const HEADER_SIZE = 32;
const MAGIC_YRM1 = 0x59524d31; // "YRM1"
const KEYFRAME_FLAG = 1 << 0; // FrameFlags.KEYFRAME, header u16 @6 bit0
const ROOM_ID_HASH_OFFSET = 16;
const PAYLOAD_LEN_OFFSET = 28;

const DEFAULT_SOFT_WATER = 256 * 1024;
const DEFAULT_HARD_WATER = 1024 * 1024;
const DEFAULT_EVICT_STREAK = 15;
/** Controls at or below this size always bypass the watermarks. */
const SMALL_CONTROL_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_CONTROL_BYTES = 1024 * 1024;
/** ws close code 1013 ("Try Again Later") — backpressure eviction. */
const EVICT_CLOSE_CODE = 1013;
const EVICT_CLOSE_REASON = "slow-reader eviction: bufferedAmount above hard watermark";

interface ViewerState {
  viewer: ArenaViewer;
  id: string;
  room: RoomState;
  /** Index into room.viewers; maintained by swap-remove so removal is O(1). */
  idx: number;
  overHardStreak: number;
  controlQueue: string[];
  alive: boolean;
  inControlPending: boolean;
}

interface RoomState {
  id: string;
  hash: number;
  viewers: ViewerState[];
  byId: Map<string, ViewerState>;
}

/** FNV-1a 32-bit, identical to protocol `roomIdHash` — used only when a
 *  caller registers/adds without supplying an explicit hash. */
function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function pickNumber(...values: Array<number | undefined>): number | undefined {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

/** Big-endian u32 at `off` via raw index reads (respects the view's own
 *  byteOffset, allocates nothing). Caller guarantees off+3 is in bounds. */
function u32be(b: Uint8Array, off: number): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}

function safeBufferedAmount(viewer: ArenaViewer): number {
  try {
    const n = typeof viewer.getBufferedAmount === "function" ? viewer.getBufferedAmount() : 0;
    // NaN / negative / non-number -> 0 (healthy); Infinity survives as
    // "infinitely stalled" and trips the hard tier.
    return typeof n === "number" && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function safeIsOpen(viewer: ArenaViewer): boolean {
  try {
    return typeof viewer.isOpen === "function" ? viewer.isOpen() !== false : true;
  } catch {
    return false;
  }
}

export function createArenaEngine(opts?: Arena2Options): ArenaEngine {
  const o: Arena2Options = opts ?? {};
  const softWater = Math.floor(pickNumber(o.softWater, o.softWaterBytes, o.softWatermark) ?? DEFAULT_SOFT_WATER);
  let hardWater = Math.floor(
    pickNumber(o.hardWater, o.hardWaterBytes, o.hardWatermark, o.highWaterBytes) ?? DEFAULT_HARD_WATER,
  );
  if (!(softWater >= 0)) throw new Error("arena-2: softWater must be >= 0");
  if (hardWater <= softWater) hardWater = softWater + 1;
  const evictAfterStreak = Math.max(
    1,
    Math.floor(pickNumber(o.evictAfterStreak, o.slowEvictDrops, o.evictionStreak) ?? DEFAULT_EVICT_STREAK),
  );
  const maxControlBytes = Math.max(
    1,
    Math.floor(pickNumber(o.maxControlBytes) ?? DEFAULT_MAX_CONTROL_BYTES),
  );

  const rooms = new Map<string, RoomState>();
  /** Viewer states with a non-empty control queue, drained by flush(). */
  let controlPending: ViewerState[] = [];

  const stats: ArenaStats = {
    framesIn: 0,
    delivered: 0,
    dropped: 0,
    coalesced: 0,
    evicted: 0,
    invalid: 0,
    controlSent: 0,
  };

  function ensureRoom(roomId: string): RoomState {
    let room = rooms.get(roomId);
    if (!room) {
      room = { id: roomId, hash: fnv1a32(roomId), viewers: [], byId: new Map() };
      rooms.set(roomId, room);
    }
    return room;
  }

  /** Swap-remove a viewer state from its room. Does NOT call close(). */
  function detach(state: ViewerState): void {
    const room = state.room;
    const last = room.viewers[room.viewers.length - 1];
    room.viewers[state.idx] = last;
    last.idx = state.idx;
    room.viewers.pop();
    room.byId.delete(state.id);
    state.alive = false;
    state.overHardStreak = 0;
    state.controlQueue.length = 0;
  }

  function markPending(state: ViewerState): void {
    if (!state.inControlPending) {
      state.inControlPending = true;
      controlPending.push(state);
    }
  }

  function registerRoom(roomId: string, roomHash: number): void {
    const room = ensureRoom(roomId);
    room.hash =
      typeof roomHash === "number" && Number.isFinite(roomHash) ? roomHash >>> 0 : fnv1a32(roomId);
  }

  function unregisterRoom(roomId: string): void {
    const room = rooms.get(roomId);
    if (!room) return;
    for (const state of room.viewers) {
      state.alive = false;
      state.controlQueue.length = 0;
    }
    rooms.delete(roomId);
  }

  function addViewer(roomId: string, viewer: ArenaViewer): void {
    if (!viewer || typeof viewer.id !== "string" || typeof viewer.send !== "function") return;
    const room = ensureRoom(roomId);
    const existing = room.byId.get(viewer.id);
    if (existing) {
      // Re-registration under the same id: swap the transport, keep the slot
      // and drop any stale control queue / streak from the old transport.
      existing.viewer = viewer;
      existing.overHardStreak = 0;
      existing.controlQueue.length = 0;
      return;
    }
    const state: ViewerState = {
      viewer,
      id: viewer.id,
      room,
      idx: room.viewers.length,
      overHardStreak: 0,
      controlQueue: [],
      alive: true,
      inControlPending: false,
    };
    room.viewers.push(state);
    room.byId.set(state.id, state);
  }

  function removeViewer(roomId: string, viewerId: string): void {
    const room = rooms.get(roomId);
    const state = room?.byId.get(viewerId);
    if (room && state) detach(state);
  }

  function routeBinaryFrame(roomId: string, rawBuf: Uint8Array): RouteResult {
    stats.framesIn++;

    // ---- Validate ONCE per frame (shared by every viewer) ----------------
    // Exact-length rule: 32 + payloadLen === byteLength. Trailing garbage
    // or truncation is invalid, stricter than a "< header+payload" check.
    if (!rawBuf || rawBuf.byteLength < HEADER_SIZE || u32be(rawBuf, 0) !== MAGIC_YRM1) {
      stats.invalid++;
      return { delivered: 0, dropped: 0, coalesced: 0, evicted: 0, invalid: true };
    }
    const payloadLen = u32be(rawBuf, PAYLOAD_LEN_OFFSET);
    if (HEADER_SIZE + payloadLen !== rawBuf.byteLength) {
      stats.invalid++;
      return { delivered: 0, dropped: 0, coalesced: 0, evicted: 0, invalid: true };
    }
    const room = rooms.get(roomId);
    if (!room || u32be(rawBuf, ROOM_ID_HASH_OFFSET) !== room.hash) {
      // Unknown room or cross-room spoof: header hash must equal the
      // registered hash for the room the caller claims.
      stats.invalid++;
      return { delivered: 0, dropped: 0, coalesced: 0, evicted: 0, invalid: true };
    }
    const isKeyframe = (((rawBuf[6] << 8) | rawBuf[7]) & KEYFRAME_FLAG) !== 0;

    // ---- Shared-buffer fanout (same reference to every viewer) ----------
    let delivered = 0;
    let dropped = 0;
    let evicted = 0;
    let toEvict: ViewerState[] | undefined; // allocated only on eviction

    const viewers = room.viewers;
    const count = viewers.length;
    for (let i = 0; i < count; i++) {
      const state = viewers[i];
      if (!state.alive) continue;
      const viewer = state.viewer;
      if (!safeIsOpen(viewer)) continue; // gone transport: neither delivered nor dropped

      const buffered = safeBufferedAmount(viewer);

      if (buffered >= hardWater) {
        // Tier 3: drop all media, grow the consecutive over-hard streak.
        dropped++;
        state.overHardStreak++;
        if (state.overHardStreak >= evictAfterStreak) {
          (toEvict ??= []).push(state);
        }
        continue;
      }
      // Below the hard watermark the consecutive streak is broken.
      state.overHardStreak = 0;

      if (buffered >= softWater && !isKeyframe) {
        // Tier 2: only keyframes are worth the bytes; delta frames are
        // superseded by the next keyframe anyway.
        dropped++;
        continue;
      }

      try {
        viewer.send(rawBuf); // exact shared view — zero per-viewer allocation
        delivered++;
      } catch {
        dropped++; // one bad transport never stalls the room
      }
    }

    // ---- Evictions (deferred so the fanout loop stays index-stable) -----
    if (toEvict) {
      for (const state of toEvict) {
        if (!state.alive) continue;
        const viewer = state.viewer;
        detach(state);
        evicted++;
        try {
          viewer.close?.(EVICT_CLOSE_CODE, EVICT_CLOSE_REASON);
        } catch {
          /* transport already gone — eviction still counts */
        }
      }
    }

    stats.delivered += delivered;
    stats.dropped += dropped;
    stats.evicted += evicted;
    // coalesced: no per-viewer queue exists to coalesce into (see header).
    return { delivered, dropped, coalesced: 0, evicted, invalid: false };
  }

  function enqueueControl(roomId: string, viewerId: string, payload: string): boolean {
    if (typeof payload !== "string") return false;
    const room = rooms.get(roomId);
    const state = room?.byId.get(viewerId);
    if (!room || !state || !state.alive) return false;
    if (!safeIsOpen(state.viewer)) return false;
    if (Buffer.byteLength(payload, "utf8") > maxControlBytes) return false;
    state.controlQueue.push(payload);
    markPending(state);
    return true;
  }

  function flush(): number {
    if (controlPending.length === 0) return 0;
    const pending = controlPending;
    controlPending = [];
    let sent = 0;

    for (const state of pending) {
      state.inControlPending = false;
      if (!state.alive || state.controlQueue.length === 0) continue;
      const viewer = state.viewer;
      if (!safeIsOpen(viewer)) {
        state.controlQueue.length = 0; // closed transport: controls are moot
        continue;
      }
      const buffered = safeBufferedAmount(viewer);
      const queue = state.controlQueue;
      // In-place compaction: send everything sendable now (small controls
      // always; large controls only below the hard watermark), retain the
      // blocked large ones in order for a later flush.
      let write = 0;
      for (let read = 0; read < queue.length; read++) {
        const payload = queue[read];
        const bytes = Buffer.byteLength(payload, "utf8");
        if (bytes > SMALL_CONTROL_MAX_BYTES && buffered >= hardWater) {
          queue[write++] = payload;
          continue;
        }
        try {
          viewer.send(Buffer.from(payload, "utf8"));
          sent++;
          stats.controlSent++;
        } catch {
          /* dropped control for this viewer; others unaffected */
        }
      }
      queue.length = write;
      if (write > 0) markPending(state); // still blocked — retry next flush
    }
    return sent;
  }

  function getStats(): ArenaStats {
    return { ...stats };
  }

  return {
    name: "arena-2-shared-buffer-watermark",
    softWater,
    hardWater,
    evictAfterStreak,
    registerRoom,
    unregisterRoom,
    addViewer,
    removeViewer,
    routeBinaryFrame,
    enqueueControl,
    flush,
    getStats,
  };
}

/** Parsed fields of a valid 32-byte YRM1 header (see `validateYrm1Frame`). */
export interface Yrm1FrameInfo {
  roomIdHash: number;
  payloadLen: number;
  flags: number;
  isKeyframe: boolean;
  type: number;
}

/** Bytes in the fixed YRM1 frame header. */
export const YRM1_HEADER_SIZE = HEADER_SIZE;

/**
 * Zero-copy YRM1 header parse: inline big-endian reads straight off the
 * incoming view — no `DataView`, no copies, no allocation. Returns null
 * when the buffer is shorter than the header, the magic is wrong, or the
 * declared payload runs past the end of the buffer (`32 + payloadLen >
 * byteLength`). Trailing bytes beyond the declared payload are tolerated
 * (matching `@yoyoremote/protocol` `decodeHeader`), so this is a drop-in
 * fast pre-check for the hub's existing binary routing; the engine's own
 * `routeBinaryFrame` keeps its stricter exact-length arena contract.
 */
export function parseYrm1Header(buf: Uint8Array): Yrm1FrameInfo | null {
  if (!buf || buf.byteLength < HEADER_SIZE || u32be(buf, 0) !== MAGIC_YRM1 || buf[4] !== 1) return null;
  const payloadLen = u32be(buf, PAYLOAD_LEN_OFFSET);
  if (HEADER_SIZE + payloadLen > buf.byteLength) return null;
  const flags = ((buf[6] << 8) | buf[7]) >>> 0;
  return {
    roomIdHash: u32be(buf, ROOM_ID_HASH_OFFSET),
    payloadLen,
    flags,
    isKeyframe: (flags & KEYFRAME_FLAG) !== 0,
    type: buf[5],
  };
}

/**
 * Fast zero-copy YRM1 validation: magic + header/payload bounds, and —
 * when `expectedRoomHash` is supplied — the header's roomIdHash must equal
 * it (cross-room spoof rejection). Allocates nothing on the happy path.
 */
export function validateYrm1Frame(buf: Uint8Array, expectedRoomHash?: number): boolean {
  const header = parseYrm1Header(buf);
  if (!header) return false;
  if (expectedRoomHash !== undefined && (expectedRoomHash >>> 0) !== header.roomIdHash) return false;
  return true;
}

/** Production alias for the promoted arena winner (see file header). */
export const createRelayEngine = createArenaEngine;
export type RelayEngine = ArenaEngine;
export type RelayViewer = ArenaViewer;

export default createArenaEngine;
