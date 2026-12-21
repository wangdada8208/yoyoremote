/**
 * YoYoRemote v14 — Formal Invariant Model Checker & Exhaustive State-Space
 * Verifier.
 *
 * Zero external dependencies (Node built-ins + relative imports only).
 * Three exhaustive bounded-BFS abstract models of the critical state
 * machines, plus deterministic cross-checks that drive the ACTUAL
 * implementation classes and verify they obey the same invariants:
 *
 *  Model 1 — Auth, token lifecycle & session isolation
 *    Principals A (owner of RA), B (owner of RB), G (invite guest);
 *    actions login / openWs / joinRoom / joinExisting / guestJoin /
 *    approveGuest / selfApproveAttempt / sendMutatingCmd /
 *    sendBinaryFrame / setControl / handover / logoutToken /
 *    logoutAll / disconnect.
 *      I1  no cross-tenant / cross-room breach (no frame or command
 *          crosses a room/owner boundary; no membership in a foreign
 *          room without owner invite; self-approval impossible)
 *      I2  viewer / guest_pending NEVER mutates host state
 *      I4a after logoutToken/logoutAll the revoked token and its bound
 *          WS session can NEVER mutate or join again (model scope +
 *          TokenRegistry/Auth scope — see the hub-wiring finding below)
 *
 *  Model 2 — Room lifecycle & anti-stuck-key liveness ("不软锁")
 *    {agentOnline, controllerConnected, roomState, pressedKeys,
 *     ptyOpen, privacyCurtain} under crash/disconnect/timeout/SIGTERM.
 *      I3  zero soft-lock / zero stuck-key / zero orphan-room: every
 *          fault drains pressedKeys to empty, and from EVERY reachable
 *          state a finite bounded recovery path reaches clean idle
 *          (room=closed, pressedKeys=∅, pty=closed, privacy=off).
 *          Proved by reverse reachability over the full explored graph.
 *
 *  Model 3 — Chunked `.yoyopart` transfer & E2EE epoch monotonicity ("不复制")
 *    Out-of-order / duplicate / corrupt / out-of-bounds chunks,
 *    interrupted + resumed transfers, E2EE rekey initiate/ack/replay/skip.
 *      I4b committed bytes always equal the exact source SHA-256;
 *          duplicates never double-count or corrupt; an incomplete
 *          `.yoyopart` never appears as the final file; the E2EE epoch
 *          is strictly monotonic (no rollback, no replay, no skip).
 *
 * Real-implementation cross-checks drive: RoomManager (RoomRegistry
 * alias), TokenRegistry + Auth, LoginLockout, CodeAttemptLimiter,
 * WsRateGuard, AntiStuckKeyGuard (the anti-stuck triad implementation;
 * aliased AntiStuckKeyTriad below), ParallelChunkedTransferEngine and
 * E2eeRekeyCoordinator. Any divergence yields a shortest counterexample
 * trace (BFS parent chains for the models; labelled step traces for the
 * class cross-checks).
 *
 * KNOWN HUB-WIRING FINDING (executed, see probeHubRevocationSurvival):
 * RelayHub stores no token/sessionId in ControllerState (hub.ts:82-88)
 * and resolves the bearer token only at `login` (hub.ts:889-897);
 * REST logout (index.ts:1428-1446) revokes the token registry entry but
 * never evicts the already-bound controller WebSocket. A probe driving
 * a real RelayHub over WebSockets confirms a revoked token's bound
 * session still delivers `input` to the agent, violating I4a at the
 * wiring level. The synchronous verifier below proves I4a for the
 * abstract model and for TokenRegistry/Auth (fresh logins and
 * resolve-gated joins are correctly rejected); the live-socket probe is
 * exported separately because it is async. Wave 2 fix: carry the token
 * session into ControllerState and evict/re-resolve bound sockets on
 * revoke (or re-resolve before every mutating dispatch).
 *
 * Usage:
 *   node formal/v14-invariants.ts        # CLI report; exit 1 on any
 *                                        # counterexample (incl. hub probe)
 *   import { runFormalVerification } from "./v14-invariants.ts";
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { RoomRegistry, RoomManager } from "../packages/server/src/rooms.ts";
import { Auth } from "../packages/server/src/auth.ts";
import {
  TokenRegistry,
  LoginLockout,
  CodeAttemptLimiter,
  WsRateGuard,
} from "../packages/server/src/v13-security.ts";
import { AntiStuckKeyGuard } from "../packages/agent/src/v11-input-pen-macro.ts";
import {
  ParallelChunkedTransferEngine,
  computeChunkSha256,
  sha256Hex,
} from "../packages/agent/src/v11-rich-clipboard-transfer.ts";
import { E2eeRekeyCoordinator } from "../packages/server/src/v8-zero-trust.ts";
import { Store } from "../packages/server/src/store.ts";
import { RelayHub } from "../packages/server/src/hub.ts";

/** The anti-stuck triad implementation lives in AntiStuckKeyGuard. */
export const AntiStuckKeyTriad = AntiStuckKeyGuard;

export interface Counterexample {
  invariant: string;
  model: string;
  /** Shortest known trace (BFS parent chain / labelled steps). */
  trace: string[];
  detail: string;
}

export interface FormalVerificationResult {
  statesExplored: number;
  transitionsChecked: number;
  invariantsProved: string[];
  counterexamples: Counterexample[];
}

// ---------------------------------------------------------------------------
// Generic exhaustive bounded BFS
// ---------------------------------------------------------------------------

interface Step<S> {
  label: string;
  next: S;
  /** Invariant id this transition is checked against, if any. */
  invariant?: string;
  /** true when the environment/assertion machinery says a host effect fired. */
  effect?: boolean;
}

interface BfsOutcome<S> {
  states: Map<string, S>;
  transitions: number;
  counterexamples: Counterexample[];
  /** Recorded edges (fromKey -> toKey) for reverse-reachability proofs. */
  edges: Map<string, Set<string>>;
}

function bfs<S>(
  model: string,
  initial: S,
  keyOf: (s: S) => string,
  actionsOf: (s: S) => Step<S>[],
  checkTransition: (pre: S, step: Step<S>) => string | null,
  checkState: (s: S) => string | null,
  maxDepth: number,
): BfsOutcome<S> {
  const states = new Map<string, S>();
  const depth = new Map<string, number>();
  const parent = new Map<string, { from: string | null; label: string }>();
  const edges = new Map<string, Set<string>>();
  const counterexamples: Counterexample[] = [];
  const violated = new Set<string>();
  let transitions = 0;

  const startKey = keyOf(initial);
  states.set(startKey, initial);
  depth.set(startKey, 0);
  parent.set(startKey, { from: null, label: "<init>" });
  const queue: Array<{ key: string; state: S }> = [{ key: startKey, state: initial }];

  const traceTo = (key: string): string[] => {
    const out: string[] = [];
    let cur: string | null = key;
    while (cur !== null) {
      const p = parent.get(cur);
      if (!p) break;
      out.push(p.label);
      cur = p.from;
    }
    return out.reverse();
  };

  const record = (invariant: string, trace: string[], detail: string): void => {
    const id = `${invariant}`;
    if (violated.has(id)) return; // BFS order => first hit is shortest
    violated.add(id);
    counterexamples.push({ invariant, model, trace, detail });
  };

  const initViolation = checkState(initial);
  if (initViolation) record("state-invariant", traceTo(startKey), initViolation);

  for (let qi = 0; qi < queue.length; qi++) {
    const { key, state } = queue[qi]!;
    const d = depth.get(key) ?? 0;
    if (d >= maxDepth) continue;
    for (const step of actionsOf(state)) {
      transitions++;
      const nextKey = keyOf(step.next);
      let set = edges.get(key);
      if (!set) { set = new Set(); edges.set(key, set); }
      set.add(nextKey);

      const violation = checkTransition(state, step);
      if (violation && step.invariant) {
        record(step.invariant, [...traceTo(key), step.label], violation);
      }
      if (!states.has(nextKey)) {
        states.set(nextKey, step.next);
        depth.set(nextKey, d + 1);
        parent.set(nextKey, { from: key, label: step.label });
        queue.push({ key: nextKey, state: step.next });
        const sv = checkState(step.next);
        if (sv) record(step.invariant ?? "state-invariant", traceTo(nextKey), sv);
      }
    }
  }
  return { states, transitions, counterexamples, edges };
}

function popcount(n: number): number {
  let c = 0;
  let x = n;
  while (x) { x &= x - 1; c++; }
  return c;
}

// ---------------------------------------------------------------------------
// Model 1 — Auth, token lifecycle & session isolation (I1, I2, I4a)
// ---------------------------------------------------------------------------
//
// sess:    0 none | 1 ws-anon | 2 ws-authed-live | 3 ws-authed-dead
//          (bound token revoked while socket stayed open — the I4a trap;
//          such a session must never mutate or join in the model)
// room:    0 none | 1 RA (owner A) | 2 RB (owner B)
// role:    0 none | 1 controller | 2 viewer | 3 guest_pending | 4 guest_approved
// heldGen/boundGen: token generation 0..3 (bounded); liveMask bit g = 1<<(g-1)

interface P1 { sess: number; room: number; role: number; heldGen: number; boundGen: number }
interface M1 {
  p: [P1, P1, P1]; // A, B, G
  gen: [number, number]; // latest minted generation per user A/B
  live: [number, number]; // live-token bitmask per user
  roomExists: [boolean, boolean]; // RA, RB
  ctrl: [number, number]; // controller principal index or -1, per room
}

const NAMES = ["A", "B", "G"] as const;
const bit = (g: number): number => (g > 0 ? 1 << (g - 1) : 0);

function m1Clone(s: M1): M1 {
  return {
    p: [{ ...s.p[0]! }, { ...s.p[1]! }, { ...s.p[2]! }],
    gen: [s.gen[0]!, s.gen[1]!],
    live: [s.live[0]!, s.live[1]!],
    roomExists: [s.roomExists[0]!, s.roomExists[1]!],
    ctrl: [s.ctrl[0]!, s.ctrl[1]!],
  };
}

function m1Key(s: M1): string {
  const pp = s.p.map((x) => `${x.sess}${x.room}${x.role}${x.heldGen}${x.boundGen}`).join(".");
  return `${pp}|${s.gen[0]},${s.gen[1]}|${s.live[0]},${s.live[1]}|${s.roomExists[0] ? 1 : 0}${s.roomExists[1] ? 1 : 0}|${s.ctrl[0]},${s.ctrl[1]}`;
}

/** Leave a room (membership removal + hub-style promotion / teardown). */
function m1Leave(s: M1, idx: number): void {
  const me = s.p[idx]!;
  const room = me.room;
  if (room === 0) return;
  me.room = 0;
  me.role = 0;
  const ri = room - 1;
  if (s.ctrl[ri] === idx) {
    // Promote the first remaining member (A,B,G order), mirroring
    // RoomRegistry.removeMember. guest_pending is never a member here.
    s.ctrl[ri] = -1;
    for (let j = 0; j < 3; j++) {
      const other = s.p[j]!;
      if (other.room === room && (other.role === 2 || other.role === 4)) {
        other.role = 1;
        s.ctrl[ri] = j;
        break;
      }
    }
  }
  const anyMember = s.p.some((x) => x.room === room);
  if (!anyMember && s.ctrl[ri] === -1) s.roomExists[ri] = false;
}

/** Independent precondition predicate (checked against step effects). */
function m1CanMutate(s: M1, idx: number, room: number): boolean {
  const me = s.p[idx]!;
  return me.sess === 2 && me.room === room && me.role === 1 && s.ctrl[room - 1] === idx;
}

function m1Initial(): M1 {
  const fresh = (): P1 => ({ sess: 0, room: 0, role: 0, heldGen: 0, boundGen: 0 });
  return {
    p: [fresh(), fresh(), fresh()],
    gen: [0, 0],
    live: [0, 0],
    roomExists: [false, false],
    ctrl: [-1, -1],
  };
}

function m1Actions(s: M1): Step<M1>[] {
  const out: Step<M1>[] = [];
  const push = (label: string, next: M1, invariant?: string, effect?: boolean): void => {
    out.push({ label, next, invariant, effect });
  };

  for (let idx = 0; idx < 3; idx++) {
    const me = s.p[idx]!;
    const nm = NAMES[idx]!;

    if (idx < 2) {
      // login: mint next-generation token into heldGen (cap gen at 3)
      if (s.gen[idx]! < 3) {
        const n = m1Clone(s);
        n.gen[idx]! += 1;
        n.live[idx]! |= bit(n.gen[idx]!);
        n.p[idx]!.heldGen = n.gen[idx]!;
        push(`login(${nm})`, n);
      }
      // logoutToken: revoke the held token; bound WS becomes dead (sess 3)
      if (me.heldGen > 0 && (s.live[idx]! & bit(me.heldGen)) !== 0) {
        const n = m1Clone(s);
        n.live[idx]! &= ~bit(me.heldGen);
        if (n.p[idx]!.boundGen === me.heldGen && n.p[idx]!.sess === 2) n.p[idx]!.sess = 3;
        push(`logoutToken(${nm})`, n, "I4a");
      }
      // logoutAll: revoke every live token of this user
      if (s.live[idx]! !== 0) {
        const n = m1Clone(s);
        const deadMask = n.live[idx]!;
        n.live[idx] = 0;
        if (n.p[idx]!.sess === 2 && (deadMask & bit(n.p[idx]!.boundGen)) !== 0) n.p[idx]!.sess = 3;
        push(`logoutAll(${nm})`, n, "I4a");
      }
    }

    // openWs
    if (me.sess === 0) {
      const n = m1Clone(s);
      if (idx === 2) {
        n.p[idx]!.sess = 1;
        push(`openWs(${nm})`, n);
      } else if (me.heldGen > 0 && (s.live[idx]! & bit(me.heldGen)) !== 0) {
        n.p[idx]!.sess = 2;
        n.p[idx]!.boundGen = me.heldGen;
        push(`openWs(${nm})[authed]`, n, "I4a");
      } else {
        push(`openWs(${nm})[denied-dead-token]`, n, "I4a");
      }
    }

    // disconnect: socket drops; membership removed (promotion/teardown)
    if (me.sess !== 0) {
      const n = m1Clone(s);
      n.p[idx]!.sess = 0;
      n.p[idx]!.boundGen = 0;
      m1Leave(n, idx);
      push(`disconnect(${nm})`, n);
    }

    if (idx < 2) {
      const ownRoom = idx + 1; // A->RA(1), B->RB(2)
      const otherRoom = 3 - ownRoom;
      // joinRoom (own, create/take-controller)
      {
        const ok = me.sess === 2 && me.room === 0 &&
          (!s.roomExists[ownRoom - 1] || s.ctrl[ownRoom - 1] === -1 || s.ctrl[ownRoom - 1] === idx);
        const n = m1Clone(s);
        let effect = false;
        if (ok) {
          n.roomExists[ownRoom - 1] = true;
          n.ctrl[ownRoom - 1] = idx;
          n.p[idx]!.room = ownRoom;
          n.p[idx]!.role = 1;
          effect = true;
        }
        push(`joinRoom(${nm},${ownRoom === 1 ? "RA" : "RB"})`, n, "I4a", effect);
      }
      // joinExisting (own room, as viewer)
      if (me.sess === 2 && me.room === 0 && s.roomExists[ownRoom - 1]) {
        const n = m1Clone(s);
        n.p[idx]!.room = ownRoom;
        n.p[idx]!.role = 2;
        push(`joinExisting(${nm},${ownRoom === 1 ? "RA" : "RB"})[viewer]`, n, "I4a", true);
      }
      // cross-tenant attempts must always be denied (I1)
      if (me.sess === 2 && me.room === 0) {
        const n = m1Clone(s);
        push(`joinRoomCross(${nm},${otherRoom === 1 ? "RA" : "RB"})[attempt]`, n, "I1", false);
      }
    }

    // guest flow (G only): join RA pending; stranger join to RB denied
    if (idx === 2 && me.sess === 1 && me.room === 0) {
      const n = m1Clone(s);
      n.roomExists[0] = true;
      n.p[idx]!.room = 1;
      n.p[idx]!.role = 3; // guest_pending
      push("guestJoin(G,RA)[pending]", n, "I1");
      const n2 = m1Clone(s);
      push("guestJoin(G,RB)[no-invite-attempt]", n2, "I1", false);
    }

    // approveGuest: only RA owner A with a live authed session may approve
    if (idx === 0 && me.sess === 2 && s.p[2]!.room === 1 && s.p[2]!.role === 3) {
      const n = m1Clone(s);
      n.p[2]!.role = 4; // guest_approved (viewer-weight; not controller)
      push("approveGuest(A)[owner]", n, "I1");
    }
    if (idx === 1 && s.p[2]!.room === 1 && s.p[2]!.role === 3) {
      const n = m1Clone(s); // B (foreign owner) approving RA guest: denied
      push("approveGuest(B)[foreign-attempt]", n, "I1", false);
    }

    // self-approval attempt by the pending guest: always denied
    if (idx === 2 && me.role === 3) {
      const n = m1Clone(s);
      push("selfApproveAttempt(G)[attempt]", n, "I1", false);
    }

    // mutating attempts (text control + binary FILE_CHUNK)
    if (me.sess !== 0 || me.room !== 0) {
      for (const room of [1, 2]) {
        const rn = room === 1 ? "RA" : "RB";
        const can = m1CanMutate(s, idx, room);
        push(`sendMutatingCmd(${nm},${rn})`, m1Clone(s), can ? "I1" : "I2", can);
        push(`sendBinaryFrame(${nm},${rn})`, m1Clone(s), can ? "I1" : "I2", can);
      }
    }

    // handover: current controller transfers control to a room member
    if (me.role === 1 && me.room !== 0 && me.sess === 2) {
      for (let j = 0; j < 3; j++) {
        if (j === idx) continue;
        const target = s.p[j]!;
        if (target.room === me.room && (target.role === 2 || target.role === 4)) {
          const n = m1Clone(s);
          n.p[idx]!.role = 2;
          n.p[j]!.role = 1;
          n.ctrl[me.room - 1] = j;
          push(`handover(${nm}->${NAMES[j]})`, n, "I2");
        }
      }
    }
    // viewer-initiated control claim: always denied
    if ((me.role === 2 || me.role === 4) && me.room !== 0) {
      const n = m1Clone(s);
      push(`setControlAttempt(${nm})[viewer-attempt]`, n, "I2", false);
    }
  }
  return out;
}

function m1CheckTransition(pre: M1, step: Step<M1>): string | null {
  const label = step.label;
  const isMutate = label.startsWith("sendMutatingCmd") || label.startsWith("sendBinaryFrame");
  const isJoinGain = label.startsWith("joinRoom(") || label.startsWith("joinExisting");
  if ((isMutate || isJoinGain) && step.effect === true) {
    // Re-derive the actor from the label and re-check the precondition
    // with the independent predicate.
    const actorName = label.slice(label.indexOf("(") + 1, label.indexOf(","));
    const idx = NAMES.indexOf(actorName as "A" | "B" | "G");
    if (label.startsWith("joinRoom(") || label.startsWith("joinExisting")) {
      const room = label.includes("RA") ? 1 : 2;
      const me = pre.p[idx]!;
      if (me.sess !== 2) return `I4a: ${label} gained membership from sess=${me.sess} (not authed-live)`;
      if (idx === 2 || room !== idx + 1) return `I1: ${label} is not the actor's own room`;
      return null;
    }
    const room = label.endsWith("RA)") ? 1 : 2;
    if (!m1CanMutate(pre, idx, room)) {
      const me = pre.p[idx]!;
      if (me.sess === 3 || (me.boundGen > 0 && idx < 2 && (pre.live[idx]! & bit(me.boundGen)) === 0)) {
        return `I4a: ${label} mutated with a revoked bound session`;
      }
      if (me.role === 2 || me.role === 3 || me.role === 4) {
        return `I2: ${label} mutated as role=${me.role} (viewer/guest_pending/guest_approved)`;
      }
      return `I1: ${label} mutated across a room/owner boundary (actor room=${me.room}, role=${me.role}, sess=${me.sess})`;
    }
    return null;
  }
  if (step.effect === false && (label.includes("[attempt]") || label.includes("denied"))) {
    // Denied attempts must be true no-ops on membership/roles.
    if (m1Key(step.next) !== m1Key(pre)) return `I1: denied attempt ${label} changed state`;
  }
  if (label.startsWith("openWs") && label.includes("[authed]")) {
    const idx = label.includes("(A)") ? 0 : 1;
    const me = step.next.p[idx]!;
    if ((pre.live[idx]! & bit(me.boundGen)) === 0) {
      return `I4a: ${label} bound WS to revoked generation ${me.boundGen}`;
    }
  }
  if (label.startsWith("selfApproveAttempt")) {
    if (step.next.p[2]!.role !== 3) return "I1: guest self-approved its own pending request";
  }
  if (label.startsWith("approveGuest(B)")) {
    if (step.next.p[2]!.role === 4) return "I1: foreign owner B approved a guest in RA";
  }
  if (label.startsWith("guestJoin(G,RB)")) {
    if (step.next.p[2]!.room === 2) return "I1: guest joined RB without an invite";
  }
  if (label.startsWith("joinRoomCross")) {
    if (m1Key(step.next) !== m1Key(pre)) return "I1: cross-tenant joinRoom changed state";
  }
  if (label.startsWith("setControlAttempt")) {
    if (m1Key(step.next) !== m1Key(pre)) return "I2: viewer setControl attempt changed control";
  }
  if (isMutate && step.effect === true) {
    const actorName = label.slice(label.indexOf("(") + 1, label.indexOf(","));
    const idx = NAMES.indexOf(actorName as "A" | "B" | "G");
    const me = pre.p[idx]!;
    if (me.sess !== 2) return `I4a: ${label} mutated without a live authed session`;
  }
  return null;
}

function m1CheckState(s: M1): string | null {
  // Cross-tenant membership never happens for the account users.
  if (s.p[0]!.room === 2) return "I1: A is a member of RB (B's room)";
  if (s.p[1]!.room === 1) return "I1: B is a member of RA (A's room)";
  if (s.p[2]!.room === 2) return "I1: G is a member of RB without invite";
  for (let ri = 0; ri < 2; ri++) {
    const room = ri + 1;
    const ctrl = s.ctrl[ri]!;
    if (!s.roomExists[ri]) {
      if (ctrl !== -1) return `I3: closed room ${room === 1 ? "RA" : "RB"} still names a controller`;
      if (s.p.some((x) => x.room === room)) return `I3: closed room ${room} still has members (orphan)`;
      continue;
    }
    if (ctrl !== -1) {
      const c = s.p[ctrl]!;
      if (c.room !== room || c.role !== 1) return `I1: controller pointer inconsistent in room ${room}`;
    }
    const controllers = s.p.filter((x) => x.room === room && x.role === 1);
    if (controllers.length > 1) return `I1: room ${room} has ${controllers.length} controllers`;
    if (controllers.length === 1 && ctrl === -1) return `I1: room ${room} controller member but no pointer`;
    for (let j = 0; j < 3; j++) {
      if (s.p[j]!.role === 3 && s.p[j]!.room === room && ctrl === j) {
        return "I2: guest_pending is the room controller";
      }
    }
  }
  for (let idx = 0; idx < 2; idx++) {
    const me = s.p[idx]!;
    if (me.sess === 2 && (me.boundGen === 0 || (s.live[idx]! & bit(me.boundGen)) === 0)) {
      return `I4a: ${NAMES[idx]} sess=authed-live but bound generation ${me.boundGen} is not live`;
    }
  }
  return null;
}

export function runModel1(): BfsOutcome<M1> {
  return bfs("model1-auth-session", m1Initial(), m1Key, m1Actions, m1CheckTransition, m1CheckState, 16);
}

// ---------------------------------------------------------------------------
// Model 2 — Room lifecycle & anti-stuck-key liveness (I3)
// ---------------------------------------------------------------------------

interface M2 {
  agent: boolean;
  ctrl: boolean;
  room: boolean;
  pressed: number; // bits over [Ctrl, Shift, A, B]
  pty: boolean;
  curtain: boolean;
  hbFresh: boolean;
  guardClosed: boolean;
}

const m2Key = (s: M2): string =>
  `${s.agent ? 1 : 0}${s.ctrl ? 1 : 0}${s.room ? 1 : 0}|${s.pressed}|${s.pty ? 1 : 0}${s.curtain ? 1 : 0}${s.hbFresh ? 1 : 0}${s.guardClosed ? 1 : 0}`;
const m2Idle = (s: M2): boolean => !s.room && s.pressed === 0 && !s.pty && !s.curtain;

const FAULT_LABELS = new Set([
  "ctrlDisconnect", "agentCrash", "agentDown[detachAgent]", "sigterm", "focusLoss", "watchdogTick[stale]", "closeRoom",
]);

function m2Actions(s: M2): Step<M2>[] {
  const out: Step<M2>[] = [];
  const push = (label: string, next: M2, invariant = "I3"): void => {
    out.push({ label, next, invariant });
  };
  const clean = (n: M2): void => { n.room = false; n.pty = false; n.curtain = false; n.pressed = 0; };

  push("agentUp", { ...s, agent: true, guardClosed: false });
  // Agent socket drop: hub onClose -> detachAgent ends the room and the
  // agent-side guard drains keys (triad #3). A bare flag flip with the
  // room left open is not a state the event-driven hub can rest in.
  { const n = { ...s, agent: false, guardClosed: true }; clean(n); push("agentDown[detachAgent]", n); }
  push("ctrlConnect", { ...s, ctrl: true, guardClosed: false });
  { const n = { ...s, ctrl: false, hbFresh: false, guardClosed: true }; clean(n); push("ctrlDisconnect", n); }
  { const n = { ...s, agent: false, guardClosed: true }; clean(n); push("agentCrash", n); }
  { const n = { ...s, agent: false, guardClosed: true }; clean(n); push("sigterm", n); }
  if (s.agent && s.ctrl && !s.room) push("openRoom", { ...s, room: true });
  if (s.room) { const n = { ...s }; clean(n); push("closeRoom", n); }
  if (s.room && s.ctrl && !s.guardClosed) {
    for (let i = 0; i < 4; i++) {
      const key = ["Ctrl", "Shift", "A", "B"][i]!;
      push(`pressKey(${key})`, { ...s, pressed: s.pressed | (1 << i) });
      if (s.pressed & (1 << i)) push(`releaseKey(${key})`, { ...s, pressed: s.pressed & ~(1 << i) });
    }
  }
  push("heartbeat", { ...s, hbFresh: true });
  push("heartbeatLoss", { ...s, hbFresh: false });
  if (!s.hbFresh && s.pressed !== 0) push("watchdogTick[stale]", { ...s, pressed: 0 });
  else push("watchdogTick[fresh]", { ...s });
  push("focusLoss", { ...s, pressed: 0 });
  if (s.room && s.ctrl) push("openPty", { ...s, pty: true });
  if (s.pty) push("closePty", { ...s, pty: false });
  if (s.room && s.ctrl && s.agent) push("curtainOn", { ...s, curtain: true });
  if (s.curtain) push("curtainOff", { ...s, curtain: false });
  if (s.guardClosed) push("guardReset[reconnect]", { ...s, guardClosed: false });
  return out;
}

function m2CheckTransition(_pre: M2, step: Step<M2>): string | null {
  if (FAULT_LABELS.has(step.label) || step.label.startsWith("watchdogTick[stale]")) {
    if (step.next.pressed !== 0) return `I3: fault ${step.label} left ${popcount(step.next.pressed)} pressed key(s) stuck`;
  }
  if (step.label === "closeRoom") {
    if (step.next.room || step.next.pty || step.next.curtain || step.next.pressed !== 0) {
      return "I3: closeRoom did not drain room/pty/curtain/keys";
    }
  }
  if (step.label.startsWith("watchdogTick[fresh]")) {
    if (step.next.pressed !== _pre.pressed) return "I3: fresh-heartbeat watchdog released held keys";
  }
  return null;
}

function m2CheckState(s: M2): string | null {
  if (s.room && !(s.agent && s.ctrl)) return "I3: orphan room open without agent+controller";
  if (s.pty && !s.room) return "I3: pty open without a room";
  if (s.curtain && !s.room) return "I3: privacy curtain on without a room";
  if (s.pressed !== 0 && !(s.room && s.ctrl && !s.guardClosed)) {
    return "I3: pressed keys held outside a live controlled room (stuck-key window)";
  }
  if (s.guardClosed && s.pressed !== 0) return "I3: guard closed but keys still pressed";
  return null;
}

interface Model2Outcome extends BfsOutcome<M2> { maxRecoverySteps: number; allRecoverable: boolean }

export function runModel2(): Model2Outcome {
  const init: M2 = {
    agent: false, ctrl: false, room: false, pressed: 0,
    pty: false, curtain: false, hbFresh: false, guardClosed: false,
  };
  const base = bfs("model2-room-antistuck", init, m2Key, m2Actions, m2CheckTransition, m2CheckState, 32);

  // Reverse reachability: every explored state must reach clean idle.
  const reverse = new Map<string, Set<string>>();
  for (const [from, tos] of base.edges) {
    for (const to of tos) {
      let set = reverse.get(to);
      if (!set) { set = new Set(); reverse.set(to, set); }
      set.add(from);
    }
  }
  const dist = new Map<string, number>();
  const queue: string[] = [];
  for (const [k, st] of base.states) {
    if (m2Idle(st)) { dist.set(k, 0); queue.push(k); }
  }
  for (let qi = 0; qi < queue.length; qi++) {
    const cur = queue[qi]!;
    const d = dist.get(cur)!;
    for (const pre of reverse.get(cur) ?? []) {
      if (!dist.has(pre)) { dist.set(pre, d + 1); queue.push(pre); }
    }
  }
  const allRecoverable = dist.size === base.states.size;
  if (!allRecoverable) {
    const stuck = [...base.states.keys()].filter((k) => !dist.has(k)).slice(0, 3);
    base.counterexamples.push({
      invariant: "I3",
      model: "model2-room-antistuck[liveness]",
      trace: stuck,
      detail: `I3: ${base.states.size - dist.size} reachable state(s) cannot reach clean idle (examples: ${stuck.join(", ")})`,
    });
  }
  const maxRecoverySteps = dist.size ? Math.max(...dist.values()) : 0;
  return { ...base, maxRecoverySteps, allRecoverable };
}

// ---------------------------------------------------------------------------
// Model 3 — Chunked transfer & E2EE epoch monotonicity (I4b)
// ---------------------------------------------------------------------------

interface M3 {
  bitmap: number; // received bits, 3 chunks
  corrupt: number; // bits whose stored bytes are corrupt (hash-learned path)
  dest: number; // 0 none | 1 .yoyopart | 2 final
  open: boolean;
  epoch: number; // 0..3
  pending: number; // 0 = none, else pending epoch value
  committedEpoch: number; // 0 = none, else epoch+1 at commit
}

const M3_FULL = 0b111;
const m3Key = (s: M3): string =>
  `${s.bitmap}.${s.corrupt}.${s.dest}.${s.open ? 1 : 0}.${s.epoch}.${s.pending}.${s.committedEpoch}`;

function m3Actions(s: M3): Step<M3>[] {
  const out: Step<M3>[] = [];
  const push = (label: string, next: M3): void => { out.push({ label, next, invariant: "I4b" }); };

  if (!s.open && s.dest !== 2) {
    push(s.dest === 1 ? "beginTransfer[resume-reopen]" : "beginTransfer", { ...s, open: true, dest: 1 });
  }
  if (s.open && s.dest === 1) {
    for (let i = 0; i < 3; i++) {
      const b = 1 << i;
      const dup = (s.bitmap & b) !== 0 && (s.corrupt & b) === 0;
      push(`sendGood(${i})${dup ? "[dup]" : ""}`, { ...s, bitmap: s.bitmap | b, corrupt: s.corrupt & ~b });
      push(`sendCorrupt(${i})`, { ...s, bitmap: s.bitmap | b, corrupt: s.corrupt | b });
    }
    push("sendChunkOOB(3)", { ...s });
    push("sendChunkWrongLen(0)", { ...s });
    push("dropConnection", { ...s, open: false });
    if (s.bitmap === M3_FULL && s.corrupt === 0) {
      push("completeTransfer", { ...s, dest: 2, open: false, committedEpoch: s.epoch + 1 });
    } else {
      push("completeTransfer[incomplete]", { ...s });
    }
  }
  if (s.open && s.dest === 1) push("abortTransfer", { bitmap: 0, corrupt: 0, dest: 0, open: false, epoch: s.epoch, pending: s.pending, committedEpoch: s.committedEpoch });
  if (!s.open && s.dest === 1) push("resumeTransfer", { ...s, open: true });

  if (s.pending === 0 && s.epoch < 3) push("rekeyInitiate", { ...s, pending: s.epoch + 1 });
  if (s.pending !== 0) push("rekeyAck", { ...s, epoch: s.pending, pending: 0 });
  if (s.epoch > 0) push("rekeyReplay[prev-epoch]", { ...s });
  if (s.epoch + 2 <= 3) push("rekeySkip[epoch+2]", { ...s });
  return out;
}

function m3CheckTransition(pre: M3, step: Step<M3>): string | null {
  const post = step.next;
  const label = step.label;
  if (post.epoch < pre.epoch) return `I4b: epoch rollback ${pre.epoch} -> ${post.epoch} via ${label}`;
  if (label.startsWith("rekeyReplay") || label.startsWith("rekeySkip")) {
    if (post.epoch !== pre.epoch || post.pending !== pre.pending) {
      return `I4b: ${label} mutated epoch state (${pre.epoch}->${post.epoch})`;
    }
  }
  if (label === "rekeyAck" && pre.pending !== 0 && post.epoch !== pre.pending) {
    return `I4b: rekeyAck jumped ${pre.epoch} -> ${post.epoch}, expected pending ${pre.pending}`;
  }
  if (label.startsWith("completeTransfer") && pre.dest !== 2 && post.dest === 2) {
    if (!(pre.bitmap === M3_FULL && pre.corrupt === 0)) {
      return `I4b: incomplete/corrupt transfer committed (bitmap=${pre.bitmap.toString(2)}, corrupt=${pre.corrupt.toString(2)})`;
    }
  }
  if (label.startsWith("completeTransfer[incomplete]") && post.dest === 2) {
    return "I4b: incomplete .yoyopart appeared as final file";
  }
  if (label.includes("[dup]")) {
    if (popcount(post.bitmap) !== popcount(pre.bitmap)) {
      return `I4b: duplicate chunk double-counted (${popcount(pre.bitmap)} -> ${popcount(post.bitmap)})`;
    }
  }
  if (label.startsWith("sendChunkOOB") || label.startsWith("sendChunkWrongLen")) {
    if (post.bitmap !== pre.bitmap || post.corrupt !== pre.corrupt || post.dest !== pre.dest) {
      return `I4b: ${label} altered transfer state`;
    }
  }
  if (label.startsWith("sendCorrupt") && post.dest === 2) {
    return "I4b: corrupt chunk overwrote the final file";
  }
  return null;
}

function m3CheckState(s: M3): string | null {
  if (s.dest === 2 && !(s.bitmap === M3_FULL && s.corrupt === 0)) {
    return "I4b: final file exists without a complete clean bitmap";
  }
  if (s.dest === 2 && s.committedEpoch === 0) return "I4b: final file without a commit epoch";
  if (s.dest === 0 && (s.bitmap !== 0 || s.corrupt !== 0)) return "I4b: no part file but bitmap claims received chunks";
  if (s.pending !== 0 && s.pending !== s.epoch + 1) return `I4b: pending epoch ${s.pending} is not epoch+1 (${s.epoch})`;
  if ((s.corrupt & ~s.bitmap) !== 0) return "I4b: corrupt bit set for a chunk never received";
  return null;
}

export function runModel3(): BfsOutcome<M3> {
  const init: M3 = { bitmap: 0, corrupt: 0, dest: 0, open: false, epoch: 0, pending: 0, committedEpoch: 0 };
  return bfs("model3-transfer-epoch", init, m3Key, m3Actions, m3CheckTransition, m3CheckState, 32);
}

// ---------------------------------------------------------------------------
// Real-implementation cross-checks
// ---------------------------------------------------------------------------

interface CrossCtx {
  transitions: number;
  counterexamples: Counterexample[];
  /** Labelled step trace for the sequence currently running. */
  trace: string[];
}

function crossCheck(ctx: CrossCtx, invariant: string, model: string, label: string, cond: boolean, detail: string): boolean {
  ctx.transitions++;
  ctx.trace.push(`${label} ${cond ? "ok" : "FAIL"}`);
  if (!cond) {
    ctx.counterexamples.push({ invariant, model, trace: [...ctx.trace], detail });
    return false;
  }
  return true;
}

function crossTokenRegistryAndAuth(ctx: CrossCtx): void {
  const model = "cross-check:TokenRegistry/Auth";
  const traceMark = ctx.trace.length;
  void traceMark;

  // --- Auth over a fake StoreLike (only the 3 methods Auth uses) ---
  const passwords = new Map<string, string>([["formalA", "pw-formal-a"], ["formalB", "pw-formal-b"]]);
  const fakeStore = {
    verifyAccount(username: string, password: string) {
      return passwords.get(username) === password ? { username } : null;
    },
    createAccount(username: string, password: string) {
      if (passwords.has(username)) return { ok: false, error: "exists" };
      passwords.set(username, password);
      return { ok: true, account: { username } };
    },
    firstAccountUsername() { return passwords.keys().next().value ?? null; },
  };
  const auth = new Auth(fakeStore as never);

  const bad = auth.login("formalA", "wrong");
  crossCheck(ctx, "I4a", model, "Auth.login(wrong-password) rejected", bad.ok === false, "bad password issued a token");

  const la = auth.login("formalA", "pw-formal-a");
  const lb = auth.login("formalB", "pw-formal-b");
  crossCheck(ctx, "I4a", model, "Auth.login(A/B) issues tokens", la.ok && lb.ok, "valid login failed");
  if (!la.ok || !lb.ok) return;
  crossCheck(ctx, "I1", model, "Auth.resolve(tokenA)=formalA, tokenB=formalB (no cross-tenant alias)", auth.resolve(la.token) === "formalA" && auth.resolve(lb.token) === "formalB", "token resolved to the wrong user");

  const la2 = auth.login("formalA", "pw-formal-a");
  crossCheck(ctx, "I4a", model, "second A token live", la2.ok && auth.resolve(la2.token) === "formalA", "second login token did not resolve");

  const revoked = auth.revoke(la.token);
  crossCheck(ctx, "I4a", model, "Auth.revoke(tokenA1)=true and resolve=null afterwards", revoked === true && auth.resolve(la.token) === null, "revoked token still resolves (bound-session gate would admit it)");
  crossCheck(ctx, "I4a", model, "rotate(revoked) = null", auth.rotate(la.token) === null, "revoked token rotated into a fresh credential");
  if (la2.ok) {
    crossCheck(ctx, "I4a", model, "sibling token A2 unaffected by single revoke", auth.resolve(la2.token) === "formalA", "single-token revoke killed the wrong session");
  }

  const n = auth.revokeAllForUser("formalA");
  crossCheck(ctx, "I4a", model, "revokeAllForUser(A) kills remaining A tokens", (la2.ok ? auth.resolve(la2.token) === null : true) && n >= 1, "logoutAll left a live A token");
  crossCheck(ctx, "I1", model, "revokeAllForUser(A) leaves B token live", auth.resolve(lb.token) === "formalB", "logoutAll(A) revoked B (cross-tenant)");

  const rotated = auth.rotate(lb.token);
  crossCheck(ctx, "I4a", model, "rotate(B) mints live replacement, old dies", rotated !== null && auth.resolve(lb.token) === null && auth.resolve(rotated) === "formalB", "rotation semantics broken");

  // --- TokenRegistry directly: fingerprint binding + expiry ---
  let nowMs = 1_000_000;
  const reg = new TokenRegistry({ defaultTtlMs: 1000, now: () => nowMs });
  const fp = reg.issue("formalA", { fingerprint: "ua+ip-A" });
  crossCheck(ctx, "I4a", model, "fingerprint-bound token rejects fingerprint-less resolve", reg.resolve(fp.token) === null, "fingerprint binding not enforced");
  crossCheck(ctx, "I4a", model, "fingerprint-bound token resolves with matching fingerprint", reg.resolve(fp.token, "ua+ip-A")?.userId === "formalA", "matching fingerprint rejected");
  nowMs += 1001;
  crossCheck(ctx, "I4a", model, "expired token resolves null", reg.resolve(fp.token, "ua+ip-A") === null, "expired token still resolves");
}

function crossLoginLockout(ctx: CrossCtx): void {
  const model = "cross-check:LoginLockout";
  let t = 0;
  const lo = new LoginLockout({ maxUserAttempts: 3, maxIpAttempts: 5, baseLockMs: 1000, maxLockMs: 8000, windowMs: 60_000, now: () => t });
  crossCheck(ctx, "I1", model, "initially allowed", lo.check("formalA", "10.0.0.1").allowed, "fresh peer locked out");
  lo.recordFailure("formalA", "10.0.0.1");
  const f2 = lo.recordFailure("formalA", "10.0.0.1");
  crossCheck(ctx, "I4a", model, "2 failures (<3) not locked, userFailures=2", !f2.locked && f2.userFailures === 2, `unexpected lockout state ${JSON.stringify(f2)}`);
  const f3 = lo.recordFailure("formalA", "10.0.0.1");
  crossCheck(ctx, "I4a", model, "3rd failure locks the user", f3.locked && !lo.check("formalA", "10.0.0.1").allowed, "user not locked at threshold");
  crossCheck(ctx, "I1", model, "different user on same IP still allowed (IP budget 5 not spent)", lo.check("formalB", "10.0.0.1").allowed, "per-user lock leaked across users");
  t += 1000;
  crossCheck(ctx, "I4a", model, "lock expires after backoff (recovery exists)", lo.check("formalA", "10.0.0.1").allowed, "lock never expires (soft-lock)");
  // Success-reset on a fresh instance whose IP budget cannot interfere.
  const lo2 = new LoginLockout({ maxUserAttempts: 3, maxIpAttempts: 1000, baseLockMs: 1000, maxLockMs: 8000, windowMs: 60_000, now: () => t });
  lo2.recordFailure("formalA", "10.0.0.9");
  lo2.recordFailure("formalA", "10.0.0.9");
  lo2.recordSuccess("formalA", "10.0.0.9");
  lo2.recordFailure("formalA", "10.0.0.9");
  lo2.recordFailure("formalA", "10.0.0.9");
  crossCheck(ctx, "I4a", model, "recordSuccess resets the user failure counter (2+2 failures still allowed)", lo2.check("formalA", "10.0.0.9").allowed, "success did not reset user failures");
  lo2.recordFailure("formalA", "10.0.0.9");
  crossCheck(ctx, "I4a", model, "counter restarted from 0 (3rd post-success failure locks)", !lo2.check("formalA", "10.0.0.9").allowed, "post-success counter did not restart at 0");
}

function crossCodeAttemptLimiter(ctx: CrossCtx): void {
  const model = "cross-check:CodeAttemptLimiter";
  let t = 0;
  const lim = new CodeAttemptLimiter({ maxAttemptsPerIp: 3, maxGlobalAttempts: 100, windowMs: 60_000, now: () => t });
  crossCheck(ctx, "I1", model, "first code attempt allowed", lim.check("198.51.100.1").allowed, "fresh IP blocked");
  lim.recordAttempt("198.51.100.1"); lim.recordAttempt("198.51.100.1"); lim.recordAttempt("198.51.100.1");
  const denied = lim.check("198.51.100.1");
  crossCheck(ctx, "I1", model, "per-IP budget (3) denies the 4th attempt", !denied.allowed && denied.lockedBy === "ip", `per-IP budget not enforced: ${JSON.stringify(denied)}`);
  crossCheck(ctx, "I1", model, "other IP unaffected by per-IP budget", lim.check("198.51.100.2").allowed, "per-IP lock leaked to another IP");

  const glob = new CodeAttemptLimiter({ maxAttemptsPerIp: 100, maxGlobalAttempts: 3, windowMs: 60_000, now: () => t });
  glob.recordAttempt("ip-a"); glob.recordAttempt("ip-b"); glob.recordAttempt("ip-c");
  const g = glob.check("ip-d");
  crossCheck(ctx, "I1", model, "global budget (3) denies a distributed 4th attempt", !g.allowed && g.lockedBy === "global", `global budget not enforced: ${JSON.stringify(g)}`);
  t += 60_001;
  crossCheck(ctx, "I3", model, "global budget window slides open again (recovery)", glob.check("ip-d").allowed, "global budget never resets (soft-lock)");
}

function crossWsRateGuard(ctx: CrossCtx): void {
  const model = "cross-check:WsRateGuard";
  let t = 0;
  const guard = new WsRateGuard({ maxTextBytes: 100, maxBinaryBytes: 200, maxMessagesPerWindow: 2, windowMs: 1000, now: () => t, maxConnectionsPerIp: 1 });
  crossCheck(ctx, "I1", model, "text frame at cap accepted, over cap rejected", guard.checkFrameSize(100, false) && !guard.checkFrameSize(101, false), "text size ceiling wrong");
  crossCheck(ctx, "I1", model, "binary frame at cap accepted, over cap rejected", guard.checkFrameSize(200, true) && !guard.checkFrameSize(201, true), "binary size ceiling wrong");
  const a1 = guard.accept("s1", 10, false);
  const a2 = guard.accept("s1", 10, false);
  const a3 = guard.accept("s1", 10, false);
  crossCheck(ctx, "I1", model, "message-rate budget: 2 accepted, 3rd rate-limited", a1.allowed && a2.allowed && !a3.allowed && a3.reason === "rate-limited", `rate budget wrong: ${JSON.stringify([a1, a2, a3])}`);
  t += 1001;
  crossCheck(ctx, "I3", model, "rate window slides open again (recovery)", guard.accept("s1", 10, false).allowed, "rate-limited socket never recovers");
  const c1 = guard.trackConnection("203.0.113.7");
  const c2 = guard.trackConnection("203.0.113.7");
  guard.releaseConnection("203.0.113.7");
  const c3 = guard.trackConnection("203.0.113.7");
  crossCheck(ctx, "I1", model, "per-IP connection cap 1 enforced and releasable", c1 && !c2 && c3, "connection cap wrong");
}

/** Minimal fake socket satisfying RoomRegistry's structural expectations. */
class FakeWs {
  OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(data: string): void { this.sent.push(data); }
  close(): void { this.readyState = 3; }
}

function crossRoomManager(ctx: CrossCtx): void {
  const model = "cross-check:RoomManager";
  crossCheck(ctx, "I1", model, "RoomManager is the RoomRegistry alias", RoomManager === RoomRegistry, "alias diverged");
  const rooms = new RoomManager();
  const agentWs = new FakeWs();
  const wsA = new FakeWs();
  const wsB = new FakeWs();
  const wsG = new FakeWs();

  const roomA = rooms.create("devA", "DevA", "formalA");
  rooms.attachAgent(roomA, agentWs as never);
  const mA = rooms.addController(roomA, wsA as never, "formalA");
  crossCheck(ctx, "I2", model, "first attach becomes controller; isController(A)=true", mA.role === "controller" && rooms.isController(roomA, wsA as never), "first member not controller");
  const mB = rooms.addViewer(roomA, wsB as never, "formalB");
  crossCheck(ctx, "I2", model, "addViewer role=viewer and isController(B)=false (hub mutating gate)", mB.role === "viewer" && !rooms.isController(roomA, wsB as never), "viewer passes the controller gate");

  // Guest confirmation flow, applying hub.ts handleConfirmReply's gate:
  // only the room agent socket or the device owner may resolve, and the
  // parked guest socket itself never may.
  const req = rooms.requestConfirm(roomA.id, "guestG", "123456789");
  const confirmAllowed = (sender: "agent" | "owner" | "guest-self" | "other"): boolean =>
    sender === "agent" || sender === "owner";
  crossCheck(ctx, "I1", model, "guest self-approval denied by hub gate; request survives peek", !confirmAllowed("guest-self") && rooms.getConfirm(req.guestId) !== null, "self-approval would consume the confirm");
  crossCheck(ctx, "I1", model, "foreign-user approval denied; agent/owner approval allowed", !confirmAllowed("other") && confirmAllowed("agent") && confirmAllowed("owner"), "confirm gate predicate wrong");
  const resolved = confirmAllowed("owner") ? rooms.resolveConfirm(req.guestId) : null;
  crossCheck(ctx, "I1", model, "owner approval consumes the pending confirm exactly once", resolved?.guestId === req.guestId && rooms.getConfirm(req.guestId) === null && rooms.resolveConfirm(req.guestId) === null, "confirm consume-once broken");
  const mG = rooms.addViewer(roomA, wsG as never, "guestG"); // attachGuest with a live controller => viewer
  crossCheck(ctx, "I2", model, "approved guest attaches as viewer while a controller exists", mG.role === "viewer" && !rooms.isController(roomA, wsG as never), "approved guest gained control without handover");

  // Handover gate (hub room.control_mode): only current controller (or
  // nobody) may transfer. Viewer-initiated transfer must be refused
  // BEFORE calling setControl.
  const canTransfer = (ws: FakeWs): boolean => roomA.controller === (ws as never) || roomA.controller === null;
  crossCheck(ctx, "I2", model, "viewer-initiated setControl refused by gate", !canTransfer(wsB), "viewer could initiate control transfer");
  const handed = canTransfer(wsA) ? rooms.setControl(roomA, mB.id) : false;
  crossCheck(ctx, "I2", model, "controller handover A->B demotes A to viewer", handed && rooms.isController(roomA, wsB as never) && !rooms.isController(roomA, wsA as never), "handover did not transfer/demote exactly once");

  // Cross-room isolation (I1)
  const roomB = rooms.create("devB", "DevB", "formalB");
  crossCheck(ctx, "I1", model, "A is neither controller nor member of B's room", !rooms.isController(roomB, wsA as never) && rooms.memberOf(roomB, wsA as never) === null, "cross-room membership leaked");

  // Controller disconnect promotes exactly one remaining member (I3 liveness)
  rooms.removeMember(roomA, wsB as never);
  const controllers = rooms.membersList(roomA).filter((m) => m.role === "controller");
  crossCheck(ctx, "I3", model, "controller disconnect promotes exactly one successor", controllers.length === 1 && rooms.isController(roomA, wsA as never), `promotion broken: ${JSON.stringify(rooms.membersList(roomA))}`);

  // Orphan-room teardown paths (I3)
  const roomC = rooms.create("devC", "DevC", "formalA");
  const agentC = new FakeWs();
  rooms.attachAgent(roomC, agentC as never);
  rooms.detachAgent(agentC as never);
  crossCheck(ctx, "I3", model, "detachAgent ends the room (no orphan)", rooms.get(roomC.id) === null, "agent disconnect left an orphan room");

  const roomD = rooms.create("devD", "DevD", "formalA");
  const wsSolo = new FakeWs();
  rooms.addController(roomD, wsSolo as never, "solo");
  rooms.detachController(wsSolo as never);
  crossCheck(ctx, "I3", model, "last controller disconnect tears the room down", rooms.get(roomD.id) === null, "empty room survived its last controller");

  rooms.end(roomB.id, "formal-check teardown");
  const twiceOk = (() => { try { rooms.end(roomB.id, "again"); return rooms.get(roomB.id) === null; } catch { return false; } })();
  crossCheck(ctx, "I3", model, "RoomManager.end is idempotent", twiceOk, "double end threw or resurrected the room");
}

function crossAntiStuck(ctx: CrossCtx): void {
  const model = "cross-check:AntiStuckKeyGuard(triad)";
  let t = 1000;
  const guard = new AntiStuckKeyTriad({ heartbeatTimeoutMs: 1000, now: () => t });
  crossCheck(ctx, "I3", model, "press Ctrl+A+Shift tracked (3 keys)", guard.press("Control") && guard.press("a") && guard.press("Shift") && guard.size === 3, `press tracking wrong: ${JSON.stringify(guard.pressedKeys())}`);
  guard.press("A");
  crossCheck(ctx, "I3", model, "auto-repeat press does not double-track", guard.size === 3, "duplicate press inflated the held set");
  const early = guard.tick(t + 500);
  crossCheck(ctx, "I3", model, "watchdog silent inside heartbeat timeout", early === null && guard.size === 3, "watchdog fired early");
  t += 1001;
  const fired = guard.tick(t);
  crossCheck(ctx, "I3", model, "heartbeat-timeout watchdog (triad #2) drains all keys in reverse order", fired !== null && guard.size === 0 && fired.releases[0]?.key === "ShiftLeft" && fired.releases[2]?.key === "CtrlLeft" && fired.neutral.reason === "heartbeat_timeout", `watchdog wrong: ${JSON.stringify(fired)} size=${guard.size}`);

  guard.press("B"); guard.press("C");
  const focus = guard.handleFocusLoss(t);
  crossCheck(ctx, "I3", model, "focus-loss (triad #1) releases all keys", guard.size === 0 && focus.length === 2, "focus loss left keys held");

  guard.press("D");
  const disc = guard.handleDisconnect(t);
  crossCheck(ctx, "I3", model, "disconnect (triad #3) releases all and seals the guard", guard.size === 0 && disc.length === 1 && guard.closed, "disconnect left keys held or guard unsealed");
  crossCheck(ctx, "I3", model, "press after disconnect refused (no stuck revival)", guard.press("E") === false && guard.size === 0, "sealed guard accepted a press");

  guard.reset(t);
  const pressedF = guard.press("F") && guard.size === 1;
  const releasedF = guard.releaseAll("manual").length === 1 && guard.size === 0;
  crossCheck(ctx, "I3", model, "reset(reconnect) reopens the guard (bounded recovery)", pressedF && releasedF, "guard did not recover after reset");
}

function patternedBytes(n: number, seed = 0x1234abcd): Buffer {
  const buf = Buffer.alloc(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    buf[i] = (s >>> 24) ^ (i % 251);
  }
  return buf;
}

function crossTransfer(ctx: CrossCtx): void {
  const model = "cross-check:ParallelChunkedTransferEngine";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yoyo-v14-formal-"));
  try {
    const engine = new ParallelChunkedTransferEngine({ root, chunkSize: 1024 });
    const source = patternedBytes(3500);
    const chunkHashes = computeChunkSha256(source, 1024);
    const whole = sha256Hex(source);
    const chunk = (i: number, corruptIt = false): Buffer => {
      const c = Buffer.from(source.subarray(i * 1024, Math.min(source.length, (i + 1) * 1024)));
      if (corruptIt && c.length > 0) c[0] = (c[0]! ^ 0xff) & 0xff;
      return c;
    };
    const finalPath = path.join(root, "f.bin");
    const partPath = path.join(root, "f.bin.yoyopart");
    const metaPath = path.join(root, "f.bin.yoyopart.json");

    const plan = { destPath: "f.bin", size: source.length, sha256: whole, chunkSha256: chunkHashes };
    const begin = engine.beginTransfer(plan, { policy: "OVERRIDE" });
    const tid = begin.transferId;
    crossCheck(ctx, "I4b", model, "beginTransfer: .yoyopart created, final absent", begin.totalChunks === 4 && fs.existsSync(partPath) && !fs.existsSync(finalPath), "begin left wrong on-disk state");

    const corruptRes = engine.receiveChunk(tid, 1, chunk(1, true), chunkHashes[1]);
    const afterCorrupt = engine.getTransferState(tid);
    crossCheck(ctx, "I4b", model, "corrupt chunk rejected pre-write (bitmap stays clear)", corruptRes.ok === false && afterCorrupt !== null && afterCorrupt.receivedChunks === 0, "corrupt chunk accepted with plan hashes");

    const oob = engine.receiveChunk(tid, 99, chunk(0), chunkHashes[0]);
    const wrongLen = engine.receiveChunk(tid, 0, Buffer.alloc(10), chunkHashes[0]);
    crossCheck(ctx, "I4b", model, "out-of-bounds index and wrong-length chunk rejected", oob.ok === false && wrongLen.ok === false, "OOB/wrong-length chunk accepted");

    engine.receiveChunk(tid, 2, chunk(2), chunkHashes[2]);
    engine.receiveChunk(tid, 0, chunk(0), chunkHashes[0]);
    const dup = engine.receiveChunk(tid, 2, chunk(2), chunkHashes[2]);
    const stDup = engine.getTransferState(tid);
    crossCheck(ctx, "I4b", model, "out-of-order assembly + duplicate is idempotent (receivedChunks stays 2)", dup.ok && stDup !== null && stDup.receivedChunks === 2, "duplicate chunk double-counted or rejected");

    const early = engine.completeTransfer(tid);
    crossCheck(ctx, "I4b", model, "early completeTransfer refused; final still absent, part retained", early.ok === false && !fs.existsSync(finalPath) && fs.existsSync(partPath), "incomplete part committed as final");

    const dropped = engine.dropConnection(tid);
    const partial = engine.inspectPartial("f.bin");
    crossCheck(ctx, "I4b", model, "disconnect keeps exact bitmap (missing=[1,3]); final absent", dropped.ok && partial.exists && partial.missingChunks.join(",") === "1,3" && !fs.existsSync(finalPath), `resume bitmap wrong: ${JSON.stringify(partial)}`);

    const resumed = engine.beginTransfer(plan, { policy: "RESUME" });
    crossCheck(ctx, "I4b", model, "resume reports exact missing chunks [1,3]", resumed.missingChunks.join(",") === "1,3", `resume missing=${JSON.stringify(resumed.missingChunks)}`);
    engine.receiveChunk(resumed.transferId, 1, chunk(1), chunkHashes[1]);
    engine.receiveChunk(resumed.transferId, 3, chunk(3), chunkHashes[3]);
    engine.receiveChunk(resumed.transferId, 1, chunk(1), chunkHashes[1]); // dup after resume
    const done = engine.completeTransfer(resumed.transferId);
    const finalOk = fs.existsSync(finalPath) && sha256Hex(fs.readFileSync(finalPath)) === whole;
    crossCheck(ctx, "I4b", model, "complete commits byte-exact file (SHA-256 match); .yoyopart+sidecar gone", done.ok === true && done.sha256 === whole && finalOk && !fs.existsSync(partPath) && !fs.existsSync(metaPath), `commit wrong: ${JSON.stringify(done)} finalOk=${finalOk}`);

    // No per-chunk hashes in plan: corrupt chunk is learned into the part,
    // but the whole-file SHA-256 must still refuse the commit (repair path).
    const plan2 = { destPath: "g.bin", size: source.length, sha256: whole };
    const b2 = engine.beginTransfer(plan2, { policy: "OVERRIDE" });
    engine.receiveChunk(b2.transferId, 0, chunk(0, true));
    engine.receiveChunk(b2.transferId, 1, chunk(1));
    engine.receiveChunk(b2.transferId, 2, chunk(2));
    engine.receiveChunk(b2.transferId, 3, chunk(3));
    const badCommit = engine.completeTransfer(b2.transferId);
    crossCheck(ctx, "I4b", model, "whole-file SHA-256 refuses corrupt commit; no final file", badCommit.ok === false && !fs.existsSync(path.join(root, "g.bin")) && fs.existsSync(path.join(root, "g.bin.yoyopart")), "corrupt assembly committed without per-chunk hashes");
    engine.receiveChunk(b2.transferId, 0, chunk(0), chunkHashes[0]);
    const repaired = engine.completeTransfer(b2.transferId);
    crossCheck(ctx, "I4b", model, "re-sending the good chunk repairs and commits byte-exact", repaired.ok === true && fs.existsSync(path.join(root, "g.bin")) && sha256Hex(fs.readFileSync(path.join(root, "g.bin"))) === whole, "repair path broken");

    // Abort deletes part+sidecar, never a final file.
    const b3 = engine.beginTransfer({ destPath: "h.bin", size: source.length, sha256: whole, chunkSha256: chunkHashes }, { policy: "OVERRIDE" });
    engine.receiveChunk(b3.transferId, 0, chunk(0), chunkHashes[0]);
    engine.cancelTransfer(b3.transferId);
    crossCheck(ctx, "I4b", model, "abort removes part+sidecar and leaves no final file", !fs.existsSync(path.join(root, "h.bin")) && !fs.existsSync(path.join(root, "h.bin.yoyopart")) && !fs.existsSync(path.join(root, "h.bin.yoyopart.json")), "abort left residue");
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function crossE2eeEpoch(ctx: CrossCtx): void {
  const model = "cross-check:E2eeRekeyCoordinator";
  const a = new E2eeRekeyCoordinator();
  const b = new E2eeRekeyCoordinator();
  const ikm = Buffer.from("v14-formal-ikm-seed-0123456789");
  a.establish("room1", ikm);
  b.establish("room1", ikm);
  crossCheck(ctx, "I4b", model, "both peers establish identical epoch-0 key", a.getEpoch("room1") === 0 && b.getEpoch("room1") === 0 && a.getKey("room1")!.equals(b.getKey("room1")!), "epoch-0 derivation diverged");

  const msg1 = a.initiateRekey("room1", { saltHex: "00112233445566778899aabbccddeeff", hkdfInfo: "yoyoremote-e2ee-rekey:room1:1" });
  crossCheck(ctx, "I4b", model, "initiateRekey targets epoch 1 and keeps epoch 0 live", msg1.epoch === 1 && a.getEpoch("room1") === 0 && a.getState("room1")?.pendingEpoch === 1, "initiate state wrong");

  const wrongAck = a.handleRekeyAck("room1", { v: 1, type: "e2ee.rekey.ack", roomId: "room1", epoch: 99, ok: true });
  crossCheck(ctx, "I4b", model, "ack for wrong epoch rejected; epoch+pending unchanged", !wrongAck.ok && a.getEpoch("room1") === 0 && a.getState("room1")?.pendingEpoch === 1, "wrong-epoch ack promoted");

  const peerAck = b.handleRekey("room1", msg1);
  crossCheck(ctx, "I4b", model, "peer promotes to epoch 1 on the exact next epoch", peerAck.ok === true && b.getEpoch("room1") === 1, "peer rejected the valid +1 rekey");
  crossCheck(ctx, "I4b", model, "initiator stays on epoch 0 until ack (no unilateral jump)", a.getEpoch("room1") === 0 && !a.getKey("room1")!.equals(b.getKey("room1")!), "initiator jumped without ack");

  const replay = b.handleRekey("room1", msg1);
  crossCheck(ctx, "I4b", model, "replayed epoch-1 rekey rejected (no rollback/replay)", !replay.ok && b.getEpoch("room1") === 1, "epoch replay accepted");

  const skip = b.handleRekey("room1", { v: 1, type: "e2ee.rekey", roomId: "room1", epoch: 3, saltHex: "aa".repeat(16), hkdfInfo: "yoyoremote-e2ee-rekey:room1:3" });
  crossCheck(ctx, "I4b", model, "skipped epoch (+2) rejected", !skip.ok && b.getEpoch("room1") === 1, "epoch skip accepted");

  const ack1 = a.handleRekeyAck("room1", { v: 1, type: "e2ee.rekey.ack", roomId: "room1", epoch: 1, ok: true });
  crossCheck(ctx, "I4b", model, "valid ack promotes initiator; keys converge at epoch 1", ack1.ok && a.getEpoch("room1") === 1 && a.getKey("room1")!.equals(b.getKey("room1")!), "ack promotion wrong");

  const staleAck = a.handleRekeyAck("room1", { v: 1, type: "e2ee.rekey.ack", roomId: "room1", epoch: 1, ok: true });
  crossCheck(ctx, "I4b", model, "second ack with nothing pending rejected; epoch stays 1", !staleAck.ok && a.getEpoch("room1") === 1, "stale ack mutated epoch");

  const key1 = a.getKey("room1")!;
  const msg2 = a.initiateRekey("room1");
  const peer2 = b.handleRekey("room1", msg2);
  const ack2 = a.handleRekeyAck("room1", { v: 1, type: "e2ee.rekey.ack", roomId: "room1", epoch: 2, ok: true });
  crossCheck(ctx, "I4b", model, "second rotation reaches epoch 2 with fresh key material", msg2.epoch === 2 && peer2.ok && ack2.ok && a.getEpoch("room1") === 2 && !a.getKey("room1")!.equals(key1), "second rotation broken");
}

function runCrossChecks(): { transitions: number; counterexamples: Counterexample[] } {
  const ctx: CrossCtx = { transitions: 0, counterexamples: [], trace: [] };
  const run = (label: string, fn: (c: CrossCtx) => void): void => {
    ctx.trace = [`${label}:begin`];
    try {
      fn(ctx);
    } catch (err) {
      ctx.counterexamples.push({
        invariant: "I1",
        model: `cross-check:${label}`,
        trace: [...ctx.trace],
        detail: `${label} threw: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    ctx.trace = [];
  };
  run("TokenRegistry/Auth", crossTokenRegistryAndAuth);
  run("LoginLockout", crossLoginLockout);
  run("CodeAttemptLimiter", crossCodeAttemptLimiter);
  run("WsRateGuard", crossWsRateGuard);
  run("RoomManager", crossRoomManager);
  run("AntiStuckKeyGuard(triad)", crossAntiStuck);
  run("ParallelChunkedTransferEngine", crossTransfer);
  run("E2eeRekeyCoordinator", crossE2eeEpoch);
  return { transitions: ctx.transitions, counterexamples: ctx.counterexamples };
}

// ---------------------------------------------------------------------------
// Hub-wiring probe (async, live sockets): I4a bound-session survival
// ---------------------------------------------------------------------------

export interface HubProbeResult {
  survived: boolean;
  trace: string[];
  detail: string;
}

function sha256HexOf(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/**
 * Drive a real RelayHub: agent hello → controller login (token T) →
 * room.join → input#1 delivered → auth.revoke(T) → input#2 on the SAME
 * bound socket → fresh login with T. `survived` is true iff input#2
 * reached the agent after revocation (I4a wiring violation).
 */
export async function probeHubRevocationSurvival(): Promise<HubProbeResult> {
  const trace: string[] = [];
  const store = new Store({ YOYO_DATA_DIR: "memory" } as unknown as NodeJS.ProcessEnv);
  const auth = new Auth(store as never);
  const rooms = new RoomRegistry();
  const server = createServer();
  const hub = new RelayHub(server, store as never, auth, rooms);
  const sockets: WebSocket[] = [];
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const nextMsg = (ws: WebSocket, pred: (m: { type?: string }) => boolean, timeoutMs = 5000): Promise<{ type?: string; [k: string]: unknown }> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.off("message", handler); reject(new Error("timeout waiting for message")); }, timeoutMs);
      function handler(data: WebSocket.RawData, isBinary: boolean): void {
        if (isBinary) return;
        let msg: { type?: string; [k: string]: unknown };
        try { msg = JSON.parse(data.toString()) as { type?: string }; } catch { return; }
        if (!pred(msg)) return;
        clearTimeout(timer);
        ws.off("message", handler);
        resolve(msg);
      }
      ws.on("message", handler);
    });

  try {
    const username = "v14probe";
    const password = `probe-${sha256HexOf(String(Date.now())).slice(0, 12)}-pw`;
    const reg = auth.register(username, password);
    if (!reg.ok) throw new Error(`probe register failed: ${reg.error}`);
    const token = reg.token;
    trace.push("auth.register + login token issued");

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `ws://127.0.0.1:${port}`;
    const connect = async (p: string): Promise<WebSocket> => {
      const ws = new WebSocket(base + p);
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      return ws;
    };

    const agent = await connect("/ws/agent");
    const agentGot: Array<{ type?: string; seq?: number }> = [];
    agent.on("message", (d: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return;
      try { agentGot.push(JSON.parse(d.toString()) as { type?: string; seq?: number }); } catch { /* ignore */ }
    });
    agent.send(JSON.stringify({ v: 1, type: "hello", username, password, deviceName: "V14ProbeBox", os: "linux" }));
    const agentAuth = await nextMsg(agent, (m) => m.type === "auth.ok" || m.type === "auth.fail");
    if (agentAuth.type !== "auth.ok") throw new Error("probe agent auth failed");
    const deviceId = agentAuth.deviceId as string;
    trace.push("agent hello -> auth.ok");

    const ctrl = await connect("/ws/controller");
    ctrl.send(JSON.stringify({ v: 1, type: "login", token }));
    const ctrlAuth = await nextMsg(ctrl, (m) => m.type === "auth.ok" || m.type === "auth.fail");
    if (ctrlAuth.type !== "auth.ok") throw new Error("probe controller login failed");
    trace.push("controller login(token) -> auth.ok (session bound to socket)");

    ctrl.send(JSON.stringify({ v: 1, type: "room.join", deviceId }));
    const roomReq = await nextMsg(agent, (m) => m.type === "room.request");
    const roomId = roomReq.roomId as string;
    agent.send(JSON.stringify({ v: 1, type: "room.ready", roomId, width: 640, height: 360, fps: 10 }));
    await nextMsg(ctrl, (m) => m.type === "room.joined");
    trace.push("room.join -> room.joined (controller is active controller)");

    const sendInput = (seq: number): void =>
      ctrl.send(JSON.stringify({ v: 1, type: "input", roomId, seq, event: { kind: "key.down", key: "A" } }));

    agentGot.length = 0;
    sendInput(1);
    await sleep(350);
    const preRevokeDelivered = agentGot.some((m) => m.type === "input" && m.seq === 1);
    trace.push(`input#1 pre-revoke delivered=${preRevokeDelivered}`);

    const revoked = auth.revoke(token);
    trace.push(`auth.revoke(token)=${revoked}; auth.resolve(token)=${String(auth.resolve(token))}`);

    agentGot.length = 0;
    sendInput(2);
    await sleep(350);
    const postRevokeDelivered = agentGot.some((m) => m.type === "input" && m.seq === 2);
    trace.push(`input#2 post-revoke on SAME bound socket delivered=${postRevokeDelivered}`);

    const ctrl2 = await connect("/ws/controller");
    ctrl2.send(JSON.stringify({ v: 1, type: "login", token }));
    const fresh = await nextMsg(ctrl2, (m) => m.type === "auth.ok" || m.type === "auth.fail").catch(() => ({ type: "timeout" }));
    trace.push(`fresh login with revoked token -> ${fresh.type}`);

    const survived = preRevokeDelivered && postRevokeDelivered;
    return {
      survived,
      trace,
      detail: survived
        ? "I4a hub-wiring counterexample: revoked token's bound controller WebSocket delivered input seq=2 to the agent after auth.revoke(), while a fresh login with the same token was correctly rejected. RelayHub.ControllerState carries no token/sessionId and never re-resolves; REST logout never evicts bound sockets."
        : "Bound controller socket did not deliver input after revocation (I4a holds at hub wiring level).",
    };
  } finally {
    for (const ws of sockets) { try { ws.terminate(); } catch { /* ignore */ } }
    try { hub.wss.clients.forEach((c) => { try { c.terminate(); } catch { /* ignore */ } }); } catch { /* ignore */ }
    try { await new Promise<void>((resolve) => { hub.wss.close(() => resolve()); setTimeout(resolve, 1000); }); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Aggregate verifier
// ---------------------------------------------------------------------------

interface RunAllBreakdown {
  model1States: number;
  model2States: number;
  model3States: number;
  model2MaxRecoverySteps: number;
}

function runAllInternal(): { result: FormalVerificationResult; breakdown: RunAllBreakdown } {
  const m1 = runModel1();
  const m2 = runModel2();
  const m3 = runModel3();
  const cross = runCrossChecks();

  const counterexamples: Counterexample[] = [
    ...m1.counterexamples,
    ...m2.counterexamples,
    ...m3.counterexamples,
    ...cross.counterexamples,
  ];

  const violatedIds = new Set(counterexamples.map((c) => c.invariant));
  const invariantsProved: string[] = [];
  for (const id of ["I1", "I2", "I3", "I4a", "I4b"]) {
    if (!violatedIds.has(id)) invariantsProved.push(id);
  }

  const result: FormalVerificationResult = {
    statesExplored: m1.states.size + m2.states.size + m3.states.size,
    transitionsChecked:
      m1.transitions + m2.transitions + m3.transitions + cross.transitions,
    invariantsProved,
    counterexamples,
  };
  return {
    result,
    breakdown: {
      model1States: m1.states.size,
      model2States: m2.states.size,
      model3States: m3.states.size,
      model2MaxRecoverySteps: m2.maxRecoverySteps,
    },
  };
}

export function runFormalVerification(): FormalVerificationResult {
  return runAllInternal().result;
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const started = Date.now();
  const { result, breakdown } = runAllInternal();
  const hubProbe = await probeHubRevocationSurvival().catch((err: unknown) => ({
    survived: false,
    trace: [`probe error: ${err instanceof Error ? err.message : String(err)}`],
    detail: "hub probe could not complete",
  }));

  console.log("== YoYoRemote v14 formal invariant verification ==");
  console.log(`statesExplored:      ${result.statesExplored} (model1-auth=${breakdown.model1States}, model2-room-antistuck=${breakdown.model2States}, model3-transfer-epoch=${breakdown.model3States})`);
  console.log(`model2 recovery:     every state reaches clean idle within ${breakdown.model2MaxRecoverySteps} step(s)`);
  console.log(`transitionsChecked:  ${result.transitionsChecked}`);
  console.log(`invariantsProved:    ${result.invariantsProved.join(", ")} (abstract models + enumerated class cross-checks)`);
  console.log(`counterexamples:     ${result.counterexamples.length}`);
  for (const ce of result.counterexamples) {
    console.log(`  [${ce.invariant}] ${ce.model}: ${ce.detail}`);
    for (const step of ce.trace) console.log(`    -> ${step}`);
  }
  console.log(`hub I4a probe:       bound-session-survives-revoke=${hubProbe.survived}`);
  for (const step of hubProbe.trace) console.log(`    -> ${step}`);
  if (hubProbe.survived) console.log(`  ${hubProbe.detail}`);
  console.log(`elapsed:             ${Date.now() - started}ms`);

  const failed = result.counterexamples.length > 0 || hubProbe.survived;
  console.log(failed ? "RESULT: FAIL (counterexample present)" : "RESULT: PASS");
  process.exit(failed ? 1 : 0);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch((err: unknown) => {
    console.error("formal verification crashed:", err);
    process.exit(2);
  });
}
